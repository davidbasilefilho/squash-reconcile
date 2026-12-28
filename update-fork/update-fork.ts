import { appendFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

import { Data, Effect } from "effect"

import {
  hideInLog,
  isPlainBranch,
  readFlag,
  readRepository,
  readToken,
  reportErrors,
  showInLog,
  Usage,
} from "../src/action.ts"
import {
  authHeaderSecret,
  botIdentity,
  type CommitMeta,
  commitTreeWith,
  createBranch,
  fetchBranches,
  fetchRemoteRefs,
  git,
  GitError,
  gitEnv,
  gitOut,
  type GitRepo,
  isAncestor,
  listRemoteHeads,
  mergeWithBase,
  push,
  treeOf,
  treeWithout,
} from "../src/git.ts"
import { type ApiError } from "../src/github.ts"
import { inlineCode } from "../src/markdown.ts"
import { fillTemplate, readTemplate } from "../src/template.ts"
import { makeUpstream, type UpstreamApi } from "./github.ts"

/** An update cannot proceed safely; the run fails so a person looks at it. */
export class UpdateForkError extends Data.TaggedError("UpdateForkError")<{
  readonly detail: string
}> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** Every way an update run can fail. */
export type Failure = UpdateForkError | Usage | GitError | ApiError

const fail = (detail: string) => Effect.fail(new UpdateForkError({ detail }))
const usage = (detail: string) => Effect.fail(new Usage({ detail }))

const fullSha = /^[0-9a-f]{40}$/
const defaultComposeMessage = "chore: compose {follow} {commit}"
const defaultLeaveOutMessage = "chore: leave out configured upstream paths"
const composeMessageFields = ["follow", "commit"] as const
const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const safeTag = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,199}$/
const maxPatterns = 100
const maxPatternLength = 200

/** Whether `tag` is safe to pass to Git as a tag ref name. */
export const isSafeTag = (tag: string): boolean =>
  safeTag.test(tag) &&
  !tag.includes("..") &&
  !tag.includes("//") &&
  !/[/.]$|\.lock$/.test(tag) &&
  tag !== "HEAD"

/** Which step of the three-job workflow this run performs. */
export type Mode = "compose" | "publish"

/** What in the original repository the fork follows. */
export type Follow =
  | { readonly _tag: "Branch"; readonly name: string }
  | { readonly _tag: "Release"; readonly glob: string }

/** The checked inputs of a run. */
export interface Inputs {
  readonly mode: Mode
  readonly repository: string
  readonly token: string
  readonly upstream?: string
  readonly follow?: Follow
  readonly patches: string
  readonly pullSuffix: string
  readonly candidate: string
  readonly target: string
  readonly leaveOut: ReadonlyArray<string>
  readonly composeMessage: string
  readonly leaveOutMessage: string
  readonly allowLeftOut: boolean
  readonly commit?: string
  readonly tempRoot: string
}

/** A patch branch skipped because it conflicted with the followed version. */
export interface LeftOutPatch {
  readonly branch: string
  readonly files: ReadonlyArray<string>
}

/** What a run produced for its outputs and summary. */
export interface Outcome {
  readonly commit: string
  readonly changed: boolean
  readonly applied: ReadonlyArray<string>
  readonly leftOut: ReadonlyArray<LeftOutPatch>
  readonly taken: ReadonlyArray<string>
  readonly review: ReadonlyArray<string>
  readonly followLabel?: string
  readonly upstreamCommit?: string
  readonly summary: string
}

/** Everything `compose` and `publish` need beside the clone. */
export interface Context {
  readonly repository: string
  readonly repo: GitRepo
  readonly api?: UpstreamApi
  readonly upstream?: string
  readonly follow?: Follow
  readonly patches: string
  readonly pullSuffix?: string
  readonly candidate: string
  readonly target: string
  readonly leaveOut: ReadonlyArray<string>
  readonly composeMessage?: string
  readonly leaveOutMessage?: string
  readonly allowLeftOut: boolean
  readonly commit?: string
  /** Optional hook run after building the commit and before pushing; tests use it to simulate races. */
  readonly beforePush?: Effect.Effect<void>
}

const compileGlob = (name: string, pattern: string) =>
  Effect.try({
    try: () => new Bun.Glob(pattern),
    catch: () =>
      new Usage({ detail: `${name} has an invalid pattern: ${JSON.stringify(pattern)}` }),
  })

const parseLeaveOut = (raw: string) =>
  Effect.gen(function* () {
    const patterns = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    if (patterns.length > maxPatterns)
      return yield* usage(`leave-out has more than ${maxPatterns} patterns`)
    for (const pattern of patterns) {
      if (pattern.length > maxPatternLength || /\p{Cc}/u.test(pattern))
        return yield* usage(
          `a leave-out pattern must be one line of at most ${maxPatternLength} characters`,
        )
      const body = pattern.startsWith("!") ? pattern.slice(1) : pattern
      if (body === "") return yield* usage("leave-out cannot contain a bare !")
      yield* compileGlob("leave-out", body)
    }
    return patterns
  })

const parseFollow = (raw: string) =>
  Effect.gen(function* () {
    if (raw.startsWith("release:")) {
      const glob = raw.slice("release:".length)
      if (glob === "" || glob.length > maxPatternLength || /\p{Cc}/u.test(glob))
        return yield* usage(
          `follow release: pattern must be one non-empty line of at most ${maxPatternLength} characters`,
        )
      if (glob.startsWith("!")) return yield* usage("follow release: pattern cannot start with !")
      yield* compileGlob("follow", glob)
      return { _tag: "Release", glob } as const satisfies Follow
    }
    if (!isPlainBranch(raw)) return yield* usage("follow is not a plain branch name")
    return { _tag: "Branch", name: raw } as const satisfies Follow
  })

/**
 * Reads and checks the inputs from the environment the action sets: `UPDATE_FORK_TOKEN`,
 * `UPDATE_FORK_MODE`, `UPDATE_FORK_UPSTREAM`, `UPDATE_FORK_FOLLOW`, `UPDATE_FORK_PATCHES`,
 * `UPDATE_FORK_PULL_SUFFIX`, `UPDATE_FORK_CANDIDATE`, `UPDATE_FORK_TARGET`,
 * `UPDATE_FORK_LEAVE_OUT`, `UPDATE_FORK_COMPOSE_MESSAGE`, `UPDATE_FORK_LEAVE_OUT_MESSAGE`,
 * `UPDATE_FORK_ALLOW_LEFT_OUT`, `UPDATE_FORK_COMMIT`, `GITHUB_REPOSITORY` and optionally
 * `RUNNER_TEMP`.
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const input = (name: string, fallback = "") => {
      const value = (env[name] ?? "").trim()
      return value === "" ? fallback : value
    }

    const rawMode = input("UPDATE_FORK_MODE")
    if (rawMode !== "compose" && rawMode !== "publish")
      return yield* usage(`mode must be compose or publish, not ${JSON.stringify(rawMode)}`)
    const mode: Mode = rawMode

    const candidate = input("UPDATE_FORK_CANDIDATE", "patched/candidate")
    const target = input("UPDATE_FORK_TARGET", "patched/main")
    if (!isPlainBranch(candidate)) return yield* usage("candidate is not a plain branch name")
    if (!isPlainBranch(target)) return yield* usage("target is not a plain branch name")
    if (candidate === target) return yield* usage("candidate and target must differ")

    const patches = input("UPDATE_FORK_PATCHES", "patches/**")
    if (patches.length > maxPatternLength || /\p{Cc}/u.test(patches))
      return yield* usage(`patches must be one line of at most ${maxPatternLength} characters`)
    if (patches.startsWith("!")) return yield* usage("patches pattern cannot start with !")
    const patchGlob = yield* compileGlob("patches", patches)
    if (patchGlob.match(candidate))
      return yield* usage(`candidate (${candidate}) cannot match patches (${patches})`)
    if (patchGlob.match(target))
      return yield* usage(`target (${target}) cannot match patches (${patches})`)

    const pullSuffix = input("UPDATE_FORK_PULL_SUFFIX", "")
    if (pullSuffix.length > 50 || /[\s\p{Cc}]/u.test(pullSuffix))
      return yield* usage("pull-suffix must be at most 50 characters with no spaces")

    const allowLeftOut = yield* readFlag(
      "allow-left-out",
      input("UPDATE_FORK_ALLOW_LEFT_OUT", "false"),
    )
    const leaveOut = yield* parseLeaveOut(env["UPDATE_FORK_LEAVE_OUT"] ?? "")
    const composeMessage = yield* readTemplate(
      "compose-message",
      input("UPDATE_FORK_COMPOSE_MESSAGE", defaultComposeMessage),
      composeMessageFields,
    )
    if (composeMessage.length > maxPatternLength || /\p{Cc}/u.test(composeMessage))
      return yield* usage(
        `compose-message must be one line of at most ${maxPatternLength} characters with no control characters`,
      )
    const leaveOutMessage = yield* readTemplate(
      "leave-out-message",
      input("UPDATE_FORK_LEAVE_OUT_MESSAGE", defaultLeaveOutMessage),
      [],
    )
    if (leaveOutMessage.length > maxPatternLength || /\p{Cc}/u.test(leaveOutMessage))
      return yield* usage(
        `leave-out-message must be one line of at most ${maxPatternLength} characters with no control characters`,
      )

    const rawFollow = input("UPDATE_FORK_FOLLOW")
    let follow: Follow | undefined
    if (mode === "compose") {
      if (rawFollow === "") return yield* usage("follow is required in compose mode")
      follow = yield* parseFollow(rawFollow)
      if (follow._tag === "Branch") {
        if (candidate === follow.name)
          return yield* usage(`candidate (${candidate}) cannot be the followed branch`)
        if (target === follow.name)
          return yield* usage(`target (${target}) cannot be the followed branch`)
      }
    }

    const rawUpstream = input("UPDATE_FORK_UPSTREAM")
    let upstream: string | undefined
    if (mode === "compose") {
      if (
        !repositoryName.test(rawUpstream) ||
        rawUpstream.split("/").some((part) => /^\.+$/.test(part))
      )
        return yield* usage("upstream must be owner/name on github.com")
      upstream = rawUpstream
    }

    const rawCommit = input("UPDATE_FORK_COMMIT")
    let commit: string | undefined
    if (mode === "publish") {
      if (!fullSha.test(rawCommit))
        return yield* usage("commit must be a 40-character hexadecimal commit id in publish mode")
      commit = rawCommit
    }

    const token = yield* readToken(
      env["UPDATE_FORK_TOKEN"],
      "The token input is empty. Leave it out to use the workflow's own token",
    )
    const repository = yield* readRepository(env)
    const tempRoot = env["RUNNER_TEMP"] || tmpdir()
    if (!isAbsolute(tempRoot)) return yield* usage("RUNNER_TEMP is not an absolute path")

    return {
      mode,
      repository,
      token,
      patches,
      pullSuffix,
      candidate,
      target,
      leaveOut,
      composeMessage,
      leaveOutMessage,
      allowLeftOut,
      tempRoot,
      ...(upstream === undefined ? {} : { upstream }),
      ...(follow === undefined ? {} : { follow }),
      ...(commit === undefined ? {} : { commit }),
    } satisfies Inputs
  })

// --- Markdown summary -----------------------------------------------------------------------

const formatComposeSummary = (
  followLabel: string,
  upstreamCommit: string,
  resultCommit: string | undefined,
  changed: boolean,
  applied: ReadonlyArray<string>,
  leftOut: ReadonlyArray<LeftOutPatch>,
  taken: ReadonlyArray<string>,
  review: ReadonlyArray<string>,
  failed: boolean,
) => {
  const lines = [
    "### Update fork",
    "",
    `- Following: ${inlineCode(followLabel)} at ${inlineCode(upstreamCommit.slice(0, 12))}`,
    failed
      ? "- Status: Stopped because a patch conflicted; nothing was pushed."
      : changed
        ? `- Status: Pushed candidate ${inlineCode((resultCommit ?? "").slice(0, 12))}.`
        : `- Status: Already up to date at ${inlineCode((resultCommit ?? "").slice(0, 12))}; nothing was pushed.`,
    "",
  ]
  const list = (title: string, items: ReadonlyArray<string>) => {
    lines.push(`**${title}**`)
    if (items.length === 0) lines.push("- None")
    else for (const item of items) lines.push(`- ${item}`)
    lines.push("")
  }
  list(
    "Patches in",
    applied.map((branch) => inlineCode(branch)),
  )
  list(
    "Left out (conflict)",
    leftOut.map((patch) =>
      patch.files.length === 0
        ? inlineCode(patch.branch)
        : `${inlineCode(patch.branch)}: ${patch.files.map(inlineCode).join(", ")}`,
    ),
  )
  list(
    "Gone (already in original)",
    taken.map((branch) => inlineCode(branch)),
  )
  list(
    "Worth a look (a third or more already in original)",
    review.map((branch) => inlineCode(branch)),
  )
  return lines.join("\n")
}

// --- Git helpers for patch composition ------------------------------------------------------

const compareRefname = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0)

const mergeBase = (repo: GitRepo, one: string, other: string) =>
  git(repo, ["merge-base", one, other]).pipe(
    Effect.map((result) => {
      const sha = result.stdout.trim()
      return result.code === 0 && fullSha.test(sha) ? sha : undefined
    }),
  )

const mergeTreeOnly = (repo: GitRepo, one: string, other: string) =>
  git(repo, ["merge-tree", "--write-tree", "--no-messages", one, other]).pipe(
    Effect.map((result) => {
      const sha = result.stdout.trim()
      return result.code === 0 && fullSha.test(sha) ? sha : undefined
    }),
  )

/** Counts added lines across text files in `git diff --numstat -z from to`. */
const addedLines = (repo: GitRepo, from: string, to: string) =>
  gitOut(repo, ["diff", "--numstat", "-z", from, to]).pipe(
    Effect.map((output) => {
      const parts = output.split("\0")
      let total = 0
      for (let index = 0; index < parts.length; index++) {
        const entry = parts[index] ?? ""
        if (entry === "") continue
        const firstTab = entry.indexOf("\t")
        if (firstTab === -1) continue
        const secondTab = entry.indexOf("\t", firstTab + 1)
        const added = Number.parseInt(entry.slice(0, firstTab), 10)
        if (Number.isFinite(added) && added > 0) total += added
        // In `-z` mode, a rename emits `<added>\t<deleted>\t\0<old>\0<new>\0`.
        if (secondTab !== -1 && entry.slice(secondTab + 1) === "") index += 2
      }
      return total
    }),
  )

const pullNumberOf = (branch: string, suffix: string): number | undefined => {
  if (suffix === "") return undefined
  const at = branch.lastIndexOf(suffix)
  if (at <= 0) return undefined
  const tail = branch.slice(at + suffix.length)
  if (!/^[1-9][0-9]{0,9}$/.test(tail)) return undefined
  const number = Number.parseInt(tail, 10)
  return Number.isSafeInteger(number) ? number : undefined
}

const ownCommitsOf = (
  repo: GitRepo,
  base: string,
  branch: string,
  notRefs: ReadonlyArray<string>,
) =>
  gitOut(repo, [
    "rev-list",
    "--reverse",
    "--no-merges",
    `${base}..${branch}`,
    "--not",
    ...notRefs,
  ]).pipe(
    Effect.map((output) =>
      output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => fullSha.test(line)),
    ),
  )

const commitDetails = (repo: GitRepo, first: string, tip: string) =>
  Effect.gen(function* () {
    const info = yield* git(repo, ["show", "-s", "--format=%s%x00%an%x00%ae%x00%aI", first])
    if (info.code !== 0)
      return yield* new GitError({
        detail: `git show failed (${info.code}): ${info.stderr.trim().slice(-400)}`,
      })
    const [subject = "", authorName = "", authorEmail = "", rawAuthorDate = ""] =
      info.stdout.split("\0")
    const committerDate = yield* gitOut(repo, ["show", "-s", "--format=%cI", tip])
    const meta: CommitMeta = {
      authorName,
      authorEmail,
      authorDate: rawAuthorDate.replace(/\n$/, ""),
      committerDate,
    }
    return { subject, meta }
  })

const committerDateOf = (repo: GitRepo, commit: string) =>
  gitOut(repo, ["show", "-s", "--format=%cI", commit])

const upstreamRef = "refs/update-fork/upstream"
const upstreamDefaultRef = "refs/update-fork/upstream-default"

// --- compose --------------------------------------------------------------------------------

/**
 * Fetches the followed version from `upstream` (without credentials) and the fork's patch,
 * candidate and target branches from `origin` (with credentials), composes every patch as one
 * commit, removes `leaveOut` paths, and pushes the candidate branch when something changed.
 */
export const compose = (ctx: Context) =>
  Effect.gen(function* () {
    const { repo, follow, api } = ctx
    if (follow === undefined) return yield* fail("follow is required in compose mode")
    if (api === undefined) return yield* fail("Upstream GitHub client is required in compose mode")

    let followLabel: string
    let releaseVersion: string | undefined
    const refspecs: string[] = []
    if (follow._tag === "Branch") {
      if (!isPlainBranch(follow.name))
        return yield* fail(`${follow.name} is not a plain branch name`)
      followLabel = follow.name
      refspecs.push(`+refs/heads/${follow.name}:${upstreamRef}`)
    } else {
      const tag = yield* api.latestRelease(follow.glob)
      if (tag === undefined)
        return yield* fail(
          `No published release in ${ctx.upstream ?? "upstream"} matches ${follow.glob}`,
        )
      if (!isSafeTag(tag)) return yield* fail(`Matched release tag is not a safe ref name`)
      const defaultBranch = yield* api.defaultBranch()
      followLabel = tag
      releaseVersion = tag
      refspecs.push(`+refs/tags/${tag}:${upstreamRef}`)
      if (isPlainBranch(defaultBranch))
        refspecs.push(`+refs/heads/${defaultBranch}:${upstreamDefaultRef}`)
    }

    // Fetched from `upstream` without credentials, partial (blobless) and with no extra tags.
    yield* fetchRemoteRefs(repo, "upstream", refspecs, { partial: true })
    const up = yield* gitOut(repo, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${upstreamRef}^{commit}`,
    ])
    if (!fullSha.test(up))
      return yield* fail(`Could not resolve followed commit for ${followLabel}`)
    const defaultCommit =
      follow._tag === "Release"
        ? yield* git(repo, [
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            upstreamDefaultRef,
          ]).pipe(
            Effect.map((result) => {
              const sha = result.stdout.trim()
              return result.code === 0 && fullSha.test(sha) ? sha : undefined
            }),
          )
        : undefined
    const upstreamBaseRefs = defaultCommit === undefined ? [up] : [up, defaultCommit]

    // List fork branches with `origin`'s token, validate every matching name before fetching.
    const patchGlob = yield* compileGlob("patches", ctx.patches)
    const remoteHeads = yield* listRemoteHeads(repo)
    const headMap = new Map(remoteHeads.map((head) => [head.name, head.sha]))
    const patchNames = remoteHeads
      .map((head) => head.name)
      .filter((name) => patchGlob.match(name))
      .sort(compareRefname)
    for (const name of patchNames)
      if (!isPlainBranch(name))
        return yield* fail(`Patch branch ${JSON.stringify(name)} is not a plain branch name`)

    const candidateHead = headMap.get(ctx.candidate)
    const targetHead = headMap.get(ctx.target)
    const toFetch = [
      ...patchNames,
      ...(candidateHead === undefined ? [] : [ctx.candidate]),
      ...(targetHead === undefined ? [] : [ctx.target]),
    ]
    // Fetched after the partial upstream fetch, without a filter: Git transfers only objects the
    // original does not have (using the fork token), so local commands never fetch fork blobs lazily.
    const fetched = yield* fetchBranches(repo, toFetch)

    const pullSuffix = ctx.pullSuffix ?? ""
    const planned: Array<{
      readonly name: string
      readonly sha: string
      readonly baseOfBranch: string
      readonly ownCommits: ReadonlyArray<string>
      readonly pullNumber: number | undefined
    }> = []
    const allCommits: string[] = []
    const allPullNumbers: number[] = []
    const leftOut: LeftOutPatch[] = []

    for (const name of patchNames) {
      const sha = fetched.get(name)
      if (sha === undefined) continue
      const baseUp = yield* mergeBase(repo, sha, up)
      const baseDefault =
        defaultCommit === undefined ? undefined : yield* mergeBase(repo, sha, defaultCommit)
      let baseOfBranch: string | undefined
      if (baseUp !== undefined && baseDefault !== undefined)
        baseOfBranch = (yield* isAncestor(repo, baseUp, baseDefault)) ? baseDefault : baseUp
      else baseOfBranch = baseUp ?? baseDefault
      if (baseOfBranch === undefined) {
        leftOut.push({ branch: name, files: ["(no common ancestor)"] })
        continue
      }
      const ownCommits = yield* ownCommitsOf(repo, baseOfBranch, sha, upstreamBaseRefs)
      const pullNumber = pullNumberOf(name, pullSuffix)
      planned.push({ name, sha, baseOfBranch, ownCommits, pullNumber })
      allCommits.push(...ownCommits)
      if (pullNumber !== undefined) allPullNumbers.push(pullNumber)
    }

    const mergedInfo =
      allCommits.length === 0 && allPullNumbers.length === 0
        ? { commits: new Map(), pulls: new Map() }
        : yield* api.mergedInfo(allCommits, allPullNumbers)

    const ancestorCache = new Map<string, boolean>()
    const inUpstream = (mergeCommit: string) =>
      Effect.gen(function* () {
        const cached = ancestorCache.get(mergeCommit)
        if (cached !== undefined) return cached
        const found = yield* isAncestor(repo, mergeCommit, up)
        ancestorCache.set(mergeCommit, found)
        return found
      })
    const isCommitTaken = (oid: string) =>
      Effect.gen(function* () {
        for (const ref of mergedInfo.commits.get(oid) ?? [])
          if (yield* inUpstream(ref.mergeCommit)) return true
        return false
      })
    const isPullTaken = (number: number) =>
      Effect.gen(function* () {
        const ref = mergedInfo.pulls.get(number)
        return ref !== undefined && (yield* inUpstream(ref.mergeCommit))
      })

    const applied: Array<{ name: string; sha: string }> = []
    const taken: Array<{ name: string; sha: string }> = []
    const review: string[] = []
    let now = up

    for (const patch of planned) {
      const { name, sha, baseOfBranch, pullNumber } = patch

      if (pullNumber !== undefined && (yield* isPullTaken(pullNumber))) {
        taken.push({ name, sha })
        continue
      }

      // A patch built on top of another patch adds only its own part, even when it also merged a
      // newer upstream commit than the patch beneath it.
      let stacked: string | undefined
      for (const below of [...applied, ...taken])
        if (
          (yield* isAncestor(repo, below.sha, sha)) &&
          (stacked === undefined || !(yield* isAncestor(repo, below.sha, stacked)))
        )
          stacked = below.sha
      let base = stacked ?? baseOfBranch

      // Advance past the leading own commits that the original already merged.
      const ownCommits =
        stacked === undefined
          ? patch.ownCommits
          : yield* ownCommitsOf(repo, base, sha, upstreamBaseRefs)
      let firstRemaining = ownCommits.length
      for (let index = 0; index < ownCommits.length; index++) {
        const oid = ownCommits[index]!
        if (!(yield* isCommitTaken(oid))) {
          firstRemaining = index
          break
        }
        base = oid
      }
      if (ownCommits.length > 0 && firstRemaining === ownCommits.length) {
        taken.push({ name, sha })
        continue
      }
      const remainingFirst = ownCommits[firstRemaining] ?? sha

      const from =
        base === baseOfBranch ? base : ((yield* mergeTreeOnly(repo, base, baseOfBranch)) ?? base)

      const mergedTree = yield* mergeWithBase(repo, from, now, sha)
      if (mergedTree._tag === "Conflict") {
        leftOut.push({ branch: name, files: mergedTree.files })
        continue
      }

      const nowTree = yield* treeOf(repo, now)
      if (mergedTree.tree === nowTree) {
        taken.push({ name, sha })
        continue
      }

      const addedAfter = yield* addedLines(repo, now, mergedTree.tree)
      const addedPatch = yield* addedLines(repo, from, sha)
      if (addedPatch > 0 && addedAfter * 3 <= addedPatch * 2) review.push(name)

      const { subject, meta } = yield* commitDetails(repo, remainingFirst, sha)
      now = yield* commitTreeWith(repo, mergedTree.tree, [now], `${subject}\n\nFrom ${name}`, meta)
      applied.push({ name, sha })
    }

    if (ctx.leaveOut.length > 0) {
      const prunedTree = yield* treeWithout(repo, now, ctx.leaveOut)
      if (prunedTree !== (yield* treeOf(repo, now))) {
        const nowDate = yield* committerDateOf(repo, now)
        now = yield* commitTreeWith(
          repo,
          prunedTree,
          [now],
          ctx.leaveOutMessage ?? defaultLeaveOutMessage,
          { authorDate: nowDate, committerDate: nowDate },
        )
      }
    }

    const appliedNames = applied.map((entry) => entry.name)
    const takenNames = taken.map((entry) => entry.name)

    if (leftOut.length > 0 && !ctx.allowLeftOut) {
      const summary = formatComposeSummary(
        followLabel,
        up,
        undefined,
        false,
        appliedNames,
        leftOut,
        takenNames,
        review,
        true,
      )
      return {
        commit: "",
        changed: false,
        applied: appliedNames,
        leftOut,
        taken: takenNames,
        review,
        followLabel,
        upstreamCommit: up,
        summary,
      } satisfies Outcome
    }

    const finalTree = yield* treeOf(repo, now)
    const fetchedCandidate = fetched.get(ctx.candidate)
    const fetchedTarget = fetched.get(ctx.target)
    const last = fetchedCandidate ?? fetchedTarget

    let resultCommit: string
    let pushedCandidate: boolean
    let shouldPush = false

    if (
      fetchedCandidate !== undefined &&
      (yield* treeOf(repo, fetchedCandidate)) === finalTree &&
      (yield* isAncestor(repo, up, fetchedCandidate))
    ) {
      resultCommit = fetchedCandidate
      pushedCandidate = false
    } else if (
      fetchedCandidate === undefined &&
      fetchedTarget !== undefined &&
      (yield* treeOf(repo, fetchedTarget)) === finalTree &&
      (yield* isAncestor(repo, up, fetchedTarget))
    ) {
      resultCommit = fetchedTarget
      pushedCandidate = false
      shouldPush = true
    } else if (last === undefined) {
      resultCommit = now
      pushedCandidate = true
      shouldPush = true
    } else {
      const nowDate = yield* committerDateOf(repo, now)
      const trailers = [
        `Upstream: ${up}`,
        ...(releaseVersion === undefined ? [] : [`Version: ${releaseVersion}`]),
        `Left out: ${leftOut.map((patch) => patch.branch).join(" ") || "none"}`,
        `Taken: ${takenNames.join(" ") || "none"}`,
        `Review: ${review.join(" ") || "none"}`,
      ].join("\n")
      const title = fillTemplate(ctx.composeMessage ?? defaultComposeMessage, {
        follow: followLabel,
        commit: up.slice(0, 12),
      })
      resultCommit = yield* commitTreeWith(
        repo,
        finalTree,
        [now, last],
        `${title}\n\n${trailers}`,
        {
          authorDate: nowDate,
          committerDate: nowDate,
        },
      )
      pushedCandidate = true
      shouldPush = true
    }

    // Stay `true` while the target has not received this candidate yet, so a failed or cancelled
    // test job is retried on the next run instead of leaving the candidate stuck unpublished.
    const changed = resultCommit !== fetchedTarget

    if (shouldPush) {
      if (ctx.beforePush !== undefined) yield* ctx.beforePush
      const pushed =
        fetchedCandidate === undefined
          ? yield* createBranch(repo, resultCommit, ctx.candidate)
          : yield* push(repo, resultCommit, ctx.candidate, fetchedCandidate)
      if (pushed._tag !== "Pushed")
        return yield* fail(`Could not push ${ctx.candidate}: ${pushed.detail}`)
    }

    const summary = formatComposeSummary(
      followLabel,
      up,
      resultCommit,
      pushedCandidate,
      appliedNames,
      leftOut,
      takenNames,
      review,
      false,
    )
    return {
      commit: resultCommit,
      changed,
      applied: appliedNames,
      leftOut,
      taken: takenNames,
      review,
      followLabel,
      upstreamCommit: up,
      summary,
    } satisfies Outcome
  })

// --- publish --------------------------------------------------------------------------------

/**
 * Moves `target` forward to `commit` only if `commit` is still the head of `candidate` and is a
 * fast-forward of `target`, using the leased push from `src/git.ts`.
 */
export const publish = (ctx: Context) =>
  Effect.gen(function* () {
    const commit = ctx.commit
    if (commit === undefined || !fullSha.test(commit))
      return yield* fail("commit is required in publish mode")

    const fetched = yield* fetchBranches(ctx.repo, [ctx.candidate, ctx.target])
    const candidateHead = fetched.get(ctx.candidate)
    if (candidateHead !== commit)
      return yield* fail(
        `Refusing to publish ${commit}: ${ctx.candidate} is at ${candidateHead ?? "nothing"}, not ${commit}`,
      )

    const targetHead = fetched.get(ctx.target)
    if (targetHead === commit) {
      const summary = [
        "### Update fork",
        "",
        `- ${inlineCode(ctx.target)} is already at ${inlineCode(commit.slice(0, 12))}; nothing was pushed.`,
        "",
      ].join("\n")
      return {
        commit,
        changed: false,
        applied: [],
        leftOut: [],
        taken: [],
        review: [],
        summary,
      } satisfies Outcome
    }

    if (targetHead !== undefined && !(yield* isAncestor(ctx.repo, targetHead, commit)))
      return yield* fail(
        `Refusing to move ${ctx.target} to ${commit}: it is not a fast-forward of ${targetHead}`,
      )

    if (ctx.beforePush !== undefined) yield* ctx.beforePush
    const pushed =
      targetHead === undefined
        ? yield* createBranch(ctx.repo, commit, ctx.target)
        : yield* push(ctx.repo, commit, ctx.target, targetHead)
    if (pushed._tag !== "Pushed")
      return yield* fail(`Could not push ${ctx.target}: ${pushed.detail}`)

    const summary = [
      "### Update fork",
      "",
      `- Moved ${inlineCode(ctx.target)} forward to ${inlineCode(commit.slice(0, 12))}.`,
      "",
    ].join("\n")
    return {
      commit,
      changed: true,
      applied: [],
      leftOut: [],
      taken: [],
      review: [],
      summary,
    } satisfies Outcome
  })

// --- clone lifecycle & entry point ----------------------------------------------------------

const removeFolder = (dir: string) =>
  Effect.tryPromise({
    try: () => rm(dir, { recursive: true, force: true }),
    catch: () => undefined,
  }).pipe(Effect.ignore)

/** Runs `use` inside a fresh empty clone under `tempRoot` and deletes the folder afterwards. */
export const withClone = <A, E>(
  base: Omit<GitRepo, "dir">,
  tempRoot: string,
  originUrl: string,
  upstreamUrl: string | undefined,
  use: (repo: GitRepo) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const dir = yield* Effect.tryPromise({
        try: () => mkdtemp(join(tempRoot, "update-fork-")),
        catch: () => new GitError({ detail: `Cannot create a work folder in ${tempRoot}` }),
      })
      const repo: GitRepo = { ...base, dir }
      yield* gitOut(repo, ["init", "--quiet"]).pipe(
        Effect.andThen(gitOut(repo, ["remote", "add", "origin", originUrl])),
        Effect.andThen(
          upstreamUrl === undefined
            ? Effect.void
            : gitOut(repo, ["remote", "add", "upstream", upstreamUrl]),
        ),
        Effect.tapError(() => removeFolder(dir)),
      )
      return repo
    }),
    use,
    (repo) => removeFolder(repo.dir),
  )

/**
 * The Git environments of a run: `env` for local commands and `upstream` fetches (no credential),
 * and `auth` for `origin` fetch and push (token header scoped to `host`).
 */
export const gitAccess = (token: string, host = "github.com"): Omit<GitRepo, "dir"> => ({
  env: gitEnv(botIdentity),
  auth: gitEnv(botIdentity, token, host),
})

/** Runs `compose` or `publish` in a fresh clone under `tempRoot`. */
export const runIn = (
  mode: Mode,
  ctx: Omit<Context, "repo">,
  base: Omit<GitRepo, "dir">,
  tempRoot: string,
  originUrl: string,
  upstreamUrl?: string,
): Effect.Effect<Outcome, Failure> =>
  withClone<Outcome, Failure>(base, tempRoot, originUrl, upstreamUrl, (repo) =>
    mode === "compose" ? compose({ ...ctx, repo }) : publish({ ...ctx, repo }),
  )

const writeOutputs = (file: string, outcome: Outcome) => {
  const delimiter = `ghadelimiter_${crypto.randomUUID()}`
  const line = (name: string, value: string) => `${name}<<${delimiter}\n${value}\n${delimiter}\n`
  const text = [
    line("commit", outcome.commit),
    line("changed", String(outcome.changed)),
    line("left-out", outcome.leftOut.map((patch) => patch.branch).join(" ")),
    line("taken", outcome.taken.join(" ")),
    line("review", outcome.review.join(" ")),
  ].join("")
  return Effect.tryPromise({
    try: () => appendFile(file, text),
    catch: () => new UpdateForkError({ detail: "Could not write step outputs" }),
  })
}

const writeSummary = (file: string, summary: string) =>
  Effect.tryPromise({
    try: () => appendFile(file, `${summary}\n`),
    catch: () => new UpdateForkError({ detail: "Could not write step summary" }),
  })

/**
 * Runs `update-fork` from the environment (see `readInputs`), writes outputs to `GITHUB_OUTPUT` and
 * the summary to `GITHUB_STEP_SUMMARY`, and reports a failure as a workflow error with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* hideInLog(env, inputs.token, authHeaderSecret(inputs.token))

    const originUrl = `https://github.com/${inputs.repository}.git`
    const upstreamUrl =
      inputs.upstream === undefined ? undefined : `https://github.com/${inputs.upstream}.git`
    const outcome = yield* runIn(
      inputs.mode,
      {
        repository: inputs.repository,
        ...(inputs.upstream === undefined ? {} : { upstream: inputs.upstream }),
        ...(inputs.follow === undefined ? {} : { follow: inputs.follow }),
        ...(inputs.upstream === undefined
          ? {}
          : { api: makeUpstream({ repository: inputs.upstream, token: inputs.token }) }),
        patches: inputs.patches,
        pullSuffix: inputs.pullSuffix,
        candidate: inputs.candidate,
        target: inputs.target,
        leaveOut: inputs.leaveOut,
        composeMessage: inputs.composeMessage,
        leaveOutMessage: inputs.leaveOutMessage,
        allowLeftOut: inputs.allowLeftOut,
        ...(inputs.commit === undefined ? {} : { commit: inputs.commit }),
      },
      gitAccess(inputs.token),
      inputs.tempRoot,
      originUrl,
      upstreamUrl,
    )

    const outputFile = env["GITHUB_OUTPUT"] ?? ""
    if (outputFile !== "") yield* writeOutputs(outputFile, outcome)
    const summaryFile = env["GITHUB_STEP_SUMMARY"] ?? ""
    if (summaryFile !== "") yield* writeSummary(summaryFile, outcome.summary)

    yield* showInLog(outcome.summary)

    if (inputs.mode === "compose" && outcome.leftOut.length > 0 && !inputs.allowLeftOut) {
      const detail = outcome.leftOut
        .map((patch) =>
          patch.files.length === 0 ? patch.branch : `${patch.branch} (${patch.files.join(", ")})`,
        )
        .join("; ")
      return yield* fail(`Left out by a conflict: ${detail}`)
    }
  }).pipe(Effect.catch((error: Failure) => reportErrors([`${error._tag}: ${error.message}`])))
