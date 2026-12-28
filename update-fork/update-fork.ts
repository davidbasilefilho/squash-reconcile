import { appendFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

import { Console, Data, Effect } from "effect"

import {
  isPlainBranch,
  readFlag,
  readRepository,
  readToken,
  reportErrors,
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
  readonly candidate: string
  readonly target: string
  readonly leaveOut: ReadonlyArray<string>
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
  readonly candidate: string
  readonly target: string
  readonly leaveOut: ReadonlyArray<string>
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
 * `UPDATE_FORK_CANDIDATE`, `UPDATE_FORK_TARGET`, `UPDATE_FORK_LEAVE_OUT`,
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

    const allowLeftOut = yield* readFlag(
      "allow-left-out",
      input("UPDATE_FORK_ALLOW_LEFT_OUT", "false"),
    )
    const leaveOut = yield* parseLeaveOut(env["UPDATE_FORK_LEAVE_OUT"] ?? "")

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
      candidate,
      target,
      leaveOut,
      allowLeftOut,
      tempRoot,
      ...(upstream === undefined ? {} : { upstream }),
      ...(follow === undefined ? {} : { follow }),
      ...(commit === undefined ? {} : { commit }),
    } satisfies Inputs
  })

// --- Markdown summary -----------------------------------------------------------------------

/** Formats arbitrary text as one inline Markdown code span so it cannot break out of its place. */
export const mdCode = (text: string): string => {
  const oneLine = text.replace(/[\r\n\p{Cc}]+/gu, " ")
  const longest = Math.max(0, ...[...oneLine.matchAll(/`+/g)].map((match) => match[0].length))
  const fence = "`".repeat(longest + 1)
  const pad =
    oneLine.startsWith("`") ||
    oneLine.endsWith("`") ||
    oneLine.startsWith(" ") ||
    oneLine.endsWith(" ")
      ? " "
      : ""
  return `${fence}${pad}${oneLine}${pad}${fence}`
}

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
    `- Following: ${mdCode(followLabel)} at ${mdCode(upstreamCommit.slice(0, 12))}`,
    failed
      ? "- Status: Stopped because a patch conflicted; nothing was pushed."
      : changed
        ? `- Status: Pushed candidate ${mdCode((resultCommit ?? "").slice(0, 12))}.`
        : `- Status: Already up to date at ${mdCode((resultCommit ?? "").slice(0, 12))}; nothing was pushed.`,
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
    applied.map((branch) => mdCode(branch)),
  )
  list(
    "Left out (conflict)",
    leftOut.map((patch) =>
      patch.files.length === 0
        ? mdCode(patch.branch)
        : `${mdCode(patch.branch)}: ${patch.files.map(mdCode).join(", ")}`,
    ),
  )
  list(
    "Gone (already in original)",
    taken.map((branch) => mdCode(branch)),
  )
  list(
    "Worth a look (a third or more already in original)",
    review.map((branch) => mdCode(branch)),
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

const firstOwnCommit = (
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
  ]).pipe(Effect.map((output) => output.split("\n").find((line) => fullSha.test(line)) ?? branch))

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
    const [forkOwner = "", forkRepo = ""] = ctx.repository.split("/")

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
    const fetched = yield* fetchBranches(repo, toFetch, { partial: true })

    const applied: Array<{ name: string; sha: string }> = []
    const taken: Array<{ name: string; sha: string }> = []
    const leftOut: LeftOutPatch[] = []
    const review: string[] = []
    let now = up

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

      const merged = yield* api.mergedPulls(forkOwner, forkRepo, name)
      let wasTaken = false
      for (const pull of merged) {
        const mergeCommit = pull.merge_commit_sha
        if (mergeCommit === null || !fullSha.test(mergeCommit)) continue
        if (!(yield* isAncestor(repo, mergeCommit, up))) continue
        if (pull.head.sha === sha || (yield* isAncestor(repo, sha, pull.head.sha))) {
          wasTaken = true
          break
        }
      }
      if (wasTaken) {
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
      const base = stacked ?? baseOfBranch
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

      const first = yield* firstOwnCommit(repo, base, sha, upstreamBaseRefs)
      const { subject, meta } = yield* commitDetails(repo, first, sha)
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
          "chore: leave out configured upstream paths",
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
      resultCommit = yield* commitTreeWith(
        repo,
        finalTree,
        [now, last],
        `chore: compose ${followLabel} ${up.slice(0, 12)}\n\n${trailers}`,
        { authorDate: nowDate, committerDate: nowDate },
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
        `- ${mdCode(ctx.target)} is already at ${mdCode(commit.slice(0, 12))}; nothing was pushed.`,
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
      `- Moved ${mdCode(ctx.target)} forward to ${mdCode(commit.slice(0, 12))}.`,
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
    yield* Console.log(`::add-mask::${inputs.token}`)
    yield* Console.log(`::add-mask::${authHeaderSecret(inputs.token)}`)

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
        candidate: inputs.candidate,
        target: inputs.target,
        leaveOut: inputs.leaveOut,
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

    yield* Console.log(outcome.summary)

    if (inputs.mode === "compose" && outcome.leftOut.length > 0 && !inputs.allowLeftOut) {
      const detail = outcome.leftOut
        .map((patch) =>
          patch.files.length === 0 ? patch.branch : `${patch.branch} (${patch.files.join(", ")})`,
        )
        .join("; ")
      return yield* fail(`Left out by a conflict: ${detail}`)
    }
  }).pipe(Effect.catch((error: Failure) => reportErrors([`${error._tag}: ${error.message}`])))
