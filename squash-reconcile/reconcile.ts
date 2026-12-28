import { appendFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

import { $ } from "bun"
import { Effect, Option } from "effect"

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
  checkOutIn,
  commitFilesOf,
  fetchBranch,
  fetchBranches,
  git,
  GitError,
  gitEnv,
  gitOut,
  type GitRepo,
  isAncestor,
  merge,
  mergeOurs,
  mergePreferOurs,
  parentsOf,
  push,
  textOf,
  treeOf,
} from "../src/git.ts"
import { type ApiError, makeGitHub, type Pull } from "../src/github.ts"
import { fillTemplate, readTemplate } from "../src/template.ts"
import {
  type Branches,
  conflictComment,
  conflictMarker,
  type Context,
  countOf,
  defaultPullMergeMessage,
  defaultReleaseMergeMessage,
  defaultStabilizationMergeMessage,
  type Failure,
  footer,
  ineligible,
  listByFolder,
  type PullOutcome,
  pullMergeMessage,
  type RebuildTarget,
  ReconcileError,
  releaseMergeMessage,
  releaseSources,
  safeName,
  setupDocs,
  stabilizationMergeMessage,
  type Texts,
  withoutNumber,
  writtenFiles,
} from "./context.ts"
import {
  applyRebuilds,
  artifactName,
  buildDirFor,
  buildGenerated,
  decodeRebuildTarget,
  decodeRebuildTargets,
  mergeForRebuild,
} from "./generated.ts"

const fail = (detail: string) => Effect.fail(new ReconcileError({ detail }))

const fullSha = /^[0-9a-f]{40}$/

/** A branch's head: the one this run fetched, or a fetch of it when there is none. */
const headOf = (ctx: Context, name: string) =>
  ctx.heads?.has(name) === true
    ? Effect.succeed(ctx.heads.get(name))
    : fetchBranch(ctx.repo, name).pipe(
        Effect.tap((sha) => Effect.sync(() => ctx.heads?.set(name, sha))),
      )

const needBranch = (ctx: Context, name: string) =>
  headOf(ctx, name).pipe(
    Effect.flatMap((sha) =>
      sha === undefined ? fail(`The branch ${name} does not exist on origin`) : Effect.succeed(sha),
    ),
  )

/**
 * The context with every branch of `names` fetched, in one round trip for those not fetched yet.
 * The heads stay current for the rest of the run: a push this run makes records its commit, and a
 * push that loses a race forgets the heads it raced on, so they are fetched again.
 */
const withHeads = (ctx: Context, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const heads = ctx.heads ?? new Map<string, string | undefined>()
    const missing = names.filter((name) => !heads.has(name))
    for (const [name, sha] of yield* fetchBranches(ctx.repo, missing)) heads.set(name, sha)
    return { ...ctx, heads } satisfies Context
  })

// --- release into the branch it came from ---------------------------------------------------

/** What `reconcileReleaseIntoIntegration` did. */
export type ReleaseOutcome =
  | { readonly _tag: "AlreadyReconciled" }
  | { readonly _tag: "Reconciled"; readonly merge: string }

/** How many times a merge is built again on a branch that moved before the push. */
const pushAttempts = 3

/** The one merged release pull request whose result is the release branch's head. */
const releasePull = (ctx: Context, head: string) =>
  Effect.gen(function* () {
    const { release } = ctx.branches
    const sources = releaseSources(ctx.branches)
    const pulls = yield* ctx.api.commitPulls(head)
    const releases = pulls.filter(
      (pull) =>
        pull.merged_at !== null &&
        pull.merge_commit_sha === head &&
        pull.base.ref === release &&
        sources.includes(pull.head.ref) &&
        pull.head.repo !== null &&
        pull.head.repo.id === pull.base.repo?.id &&
        fullSha.test(pull.head.sha),
    )
    const [found] = releases
    if (releases.length !== 1 || found === undefined)
      return yield* fail(
        `${release} ${head} is not the merge of exactly one pull request from ${sources.join(" or ")}; it needs a person, not an automatic reconcile`,
      )
    return found
  })

/**
 * After a squash into the release branch, makes the release branch an ancestor of the integration
 * branch without changing the integration branch, and opens no pull request. It verifies that the
 * release branch's tree is the tree of the released integration head, merges the release branch
 * into the current integration branch with `-s ours`, checks that the merge keeps exactly the
 * integration branch's tree, and pushes it as a fast-forward leased on the head it was built on, so
 * it lands only while the integration branch is still that head. If the integration branch moved
 * first, in either direction, the push is refused and the merge is built again on the new head. It
 * is idempotent and driven by the current heads, not by the event: a run that finds the release
 * branch already in the integration branch does nothing.
 *
 * A release that came from the stabilization branch is merged there in the same way, and reaches
 * the integration branch with the rest of that branch (`reconcileStabilizationIntoIntegration`).
 */
export const reconcileReleaseIntoIntegration = (base: Context) =>
  Effect.gen(function* () {
    const repo = base.repo
    const { release } = base.branches
    const sources = releaseSources(base.branches)
    const ctx = yield* withHeads(base, [release, ...sources])
    const head = yield* needBranch(ctx, release)
    yield* needBranch(ctx, base.branches.integration)
    for (const source of sources) {
      const tip = yield* headOf(ctx, source)
      if (tip === undefined || !(yield* isAncestor(repo, head, tip))) continue
      yield* showInLog(`${release} ${head} is already an ancestor of ${source} ${tip}`)
      return { _tag: "AlreadyReconciled" } as const satisfies ReleaseOutcome
    }

    const pull = yield* releasePull(ctx, head)
    // The branch the release came from, which is the integration branch without a stabilization one.
    const integration = pull.head.ref
    let target = yield* needBranch(ctx, integration)
    const released = pull.head.sha
    const [releaseTree, releasedTree] = yield* Effect.all([
      treeOf(repo, head),
      treeOf(repo, released),
    ]).pipe(
      Effect.mapError(
        () =>
          new ReconcileError({
            detail: `The released ${integration} head ${released} is not in the clone`,
          }),
      ),
    )
    if (releaseTree !== releasedTree)
      return yield* fail(
        `${release}'s tree ${releaseTree} differs from the tree ${releasedTree} of the released ${integration} head ${released}; ${release} holds content ${integration} never had, so an ours merge would drop it. A person must reconcile`,
      )

    for (let attempt = 1; attempt <= pushAttempts; attempt++) {
      if (!(yield* isAncestor(repo, released, target)))
        return yield* fail(
          `The released ${integration} head ${released} is not part of ${integration}'s history`,
        )

      const created = yield* mergeOurs(
        repo,
        target,
        head,
        releaseMergeMessage(ctx, release, integration, pull.number),
      )
      if ((yield* treeOf(repo, created)) !== (yield* treeOf(repo, target)))
        return yield* fail(`The -s ours merge changed ${integration}'s content; not pushing it`)
      if (ctx.beforePush !== undefined) yield* ctx.beforePush

      // The lease makes GitHub update the branch only while it is still exactly `target`, so a
      // branch that moved in any direction since it was read is never overwritten: the push is
      // refused and the merge is decided again on the new head.
      const pushed = yield* push(repo, created, integration, target)
      if (pushed._tag === "Pushed") {
        ctx.heads.set(integration, created)
        if (!(yield* isAncestor(repo, head, created)))
          return yield* fail(
            `Pushed ${created} but ${release} is still not an ancestor of ${integration}`,
          )
        yield* showInLog(`Pushed ${created}: ${release} is now an ancestor of ${integration}`)
        return { _tag: "Reconciled", merge: created } as const satisfies ReleaseOutcome
      }
      if (pushed._tag === "Protected")
        return yield* fail(
          `GitHub refused the push to ${integration}: ${pushed.detail}. The GitHub App must be an always bypass actor on the ${integration} ruleset (${setupDocs})`,
        )
      if (pushed._tag === "Refused")
        return yield* fail(`Could not push to ${integration}: ${pushed.detail}`)

      yield* showInLog(`Attempt ${attempt}: ${integration} moved before the push; deciding again`)
      ctx.heads.delete(integration)
      target = yield* needBranch(ctx, integration)
      if (yield* isAncestor(repo, head, target)) {
        yield* showInLog(`${release} ${head} is now an ancestor of ${integration} ${target}`)
        return { _tag: "AlreadyReconciled" } as const satisfies ReleaseOutcome
      }
    }
    return yield* fail(
      `${integration} kept moving; ${release} is not in ${integration} after ${pushAttempts} attempts`,
    )
  })

// --- stabilization into integration ---------------------------------------------------------

/** What `reconcileStabilizationIntoIntegration` did. `kept` names the pull requests that lost lines. */
export type StabilizationOutcome =
  | { readonly _tag: "NoBranch" }
  | { readonly _tag: "AlreadyReconciled" }
  | {
      readonly _tag: "Reconciled"
      readonly merge: string
      readonly kept: ReadonlyArray<KeptConflict>
    }

/** The files where a pull request into the stabilization branch lost to the integration branch. */
export interface KeptConflict {
  readonly number: number
  readonly files: ReadonlyArray<string>
}

/**
 * Merges one first-parent commit of the stabilization branch into `tip`. The squash of the
 * integration branch and a merge that changed nothing hold only what the integration branch already
 * has, so its files stay. The squash of any other pull request brings its change, except where both
 * changed the same lines: there the integration branch stays. Anything else fails, because a commit
 * that no pull request made was reviewed by nobody.
 */
const bringCommit = (
  ctx: Context,
  stabilization: string,
  target: string,
  tip: string,
  commit: string,
) =>
  Effect.gen(function* () {
    const repo = ctx.repo
    const { integration } = ctx.branches
    const [parent, ...others] = yield* parentsOf(repo, commit)
    if (parent === undefined || others.length > 1)
      return yield* fail(`${stabilization} holds ${commit}, which is neither a squash nor a merge`)
    const tree = yield* treeOf(repo, commit)
    if (others.length === 1) {
      if (tree !== (yield* treeOf(repo, parent)))
        return yield* fail(`${stabilization} holds ${commit}, a merge that changes files`)
      const message = stabilizationMergeMessage(ctx, stabilization, integration)
      return { tip: yield* mergeOurs(repo, tip, commit, message), brought: undefined }
    }

    const pull = (yield* ctx.api.commitPulls(commit)).find(
      (entry) =>
        entry.merged_at !== null &&
        entry.merge_commit_sha === commit &&
        entry.base.ref === stabilization &&
        fullSha.test(entry.head.sha),
    )
    if (pull === undefined)
      return yield* fail(
        `${stabilization} holds ${commit}, which is not the squash of a pull request into it; it needs a person`,
      )
    const message = stabilizationMergeMessage(ctx, stabilization, integration, pull.number)
    if (pull.head.ref === integration && pull.head.repo?.id === pull.base.repo?.id) {
      if (!(yield* isAncestor(repo, pull.head.sha, target)))
        return yield* fail(
          `The ${integration} head ${pull.head.sha} that #${pull.number} squashed is not part of ${integration}'s history`,
        )
      if (tree !== (yield* treeOf(repo, pull.head.sha)))
        return yield* fail(
          `${commit} differs from the ${integration} head ${pull.head.sha} that #${pull.number} squashed; it needs a person`,
        )
      return { tip: yield* mergeOurs(repo, tip, commit, message), brought: undefined }
    }
    const merged = yield* mergePreferOurs(repo, tip, commit, message)
    return {
      tip: merged.commit,
      brought: { number: pull.number, branch: pull.head.ref, files: merged.files },
    }
  })

/**
 * The Bash script with which a repository finishes a merge of the stabilization branch into the
 * integration branch, for example to build generated files again. What it changes becomes part of
 * the merge, and its failure keeps the merge from being pushed.
 */
const afterMergeScript = ".github/squash-reconcile/after-merge.sh"

/**
 * What the after-merge script never gets: the action's own inputs, and the files through which a
 * step changes the environment of the steps after it.
 */
const withheld = /^(RECONCILE_.*|GITHUB_(ENV|PATH|OUTPUT|STATE))$/

/**
 * Runs the after-merge `script` on the files of `merged` and returns the merge with what the script
 * changed. The script runs in a folder of its own, without the token or the Git credential, and
 * finds the integration branch's commit in `RECONCILE_INTEGRATION_COMMIT`.
 */
const finishMerge = (ctx: Context, script: string, merged: string, target: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(dirname(ctx.repo.dir), "squash-reconcile-files-")),
      catch: () => new GitError({ detail: "Cannot create a folder for the after-merge script" }),
    }),
    (dir) =>
      Effect.gen(function* () {
        yield* checkOutIn(ctx.repo, dir, merged, target)
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !withheld.test(name)),
        )
        const result = yield* Effect.tryPromise({
          try: () =>
            $`bash -eo pipefail -c ${script}`
              .cwd(dir)
              .env({ ...env, RECONCILE_INTEGRATION_COMMIT: target })
              .quiet()
              .nothrow(),
          catch: () => new ReconcileError({ detail: "Cannot run the after-merge script" }),
        })
        if (result.exitCode !== 0) {
          const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim()
          return yield* fail(
            `${afterMergeScript} failed (${result.exitCode}) on the merged files, so nothing was pushed: ${output.slice(-600)}`,
          )
        }
        return yield* commitFilesOf(ctx.repo, dir, merged)
      }),
    removeFolder,
  )

/** The comment on a pull request whose change met other changes on the integration branch. */
const keptComment = (ctx: Context, change: KeptConflict, branch: string) => {
  const { integration } = ctx.branches
  const safeBase = safeName(integration)
  const template = ctx.texts?.keptComment
  if (template !== undefined)
    return fillTemplate(template, {
      base: safeBase,
      branch: safeName(branch),
      count: String(change.files.length),
      files: listByFolder(change.files).join("\n"),
      run: ctx.runUrl ?? "",
    })
  return [
    `### This is in \`${safeBase}\` too, except for some lines`,
    "",
    `This and \`${safeBase}\` did not fit together in **${countOf(change.files.length, "file")}**. What \`${safeBase}\` had changed there stays. A file that was renamed here may be missing in \`${safeBase}\`, or there again.`,
    "",
    ...listByFolder(change.files),
    "",
    `**Check** that what this pull request fixes is also fixed in \`${safeBase}\`. If it is not, bring the change there with a pull request.`,
    "",
    footer(ctx),
  ].join("\n")
}

/**
 * Brings what the stabilization branch gained into the integration branch, one pull request at a
 * time, so the version in development has every fix of the one being closed. Where both changed the
 * same lines the integration branch stays, and the pull request gets a comment that names the
 * files. The repository's after-merge script then finishes the files, as the integration branch has
 * that script. The push has the same lease as every other, and an integration branch that moved is
 * decided again.
 */
export const reconcileStabilizationIntoIntegration = (base: Context) =>
  Effect.gen(function* () {
    const { integration, stabilization } = base.branches
    if (stabilization === undefined) return { _tag: "NoBranch" } as const
    const repo = base.repo
    const ctx = yield* withHeads(base, [stabilization, integration])
    for (let attempt = 1; attempt <= pushAttempts; attempt++) {
      const head = yield* headOf(ctx, stabilization)
      if (head === undefined) return { _tag: "NoBranch" } as const satisfies StabilizationOutcome
      const target = yield* needBranch(ctx, integration)
      if (yield* isAncestor(repo, head, target)) {
        yield* showInLog(`${stabilization} ${head} is already an ancestor of ${integration}`)
        return { _tag: "AlreadyReconciled" } as const satisfies StabilizationOutcome
      }

      // GitHub vouches only for the branch that was pushed. An open branch here would let anyone who
      // can write to the repository put files on the integration branch without its rules.
      if (!(yield* ctx.api.isProtected(stabilization)))
        return yield* fail(
          `${stabilization} is not a protected branch; protect every long-lived branch before running the reconcile (${setupDocs})`,
        )

      const range = `${target}..${head}`
      const commits = yield* gitOut(repo, ["rev-list", "--first-parent", "--reverse", range])
      const brought: Array<KeptConflict & { readonly branch: string }> = []
      let tip = target
      for (const commit of commits.split("\n")) {
        const step = yield* bringCommit(ctx, stabilization, target, tip, commit)
        tip = step.tip
        if (step.brought !== undefined) brought.push(step.brought)
      }
      if (brought.length === 0 && (yield* treeOf(repo, tip)) !== (yield* treeOf(repo, target)))
        return yield* fail(`The history of ${stabilization} changed ${integration}'s files`)

      const script = brought.length > 0 ? yield* textOf(repo, target, afterMergeScript) : undefined
      if (script !== undefined) tip = yield* finishMerge(ctx, script, tip, target)
      else if (brought.length > 0)
        yield* showInLog(
          `${integration} has no ${afterMergeScript}, so the merged files stay as they are`,
        )
      const kept: KeptConflict[] = []
      const keptComments: Array<{ readonly change: KeptConflict; readonly branch: string }> = []
      for (const change of brought) {
        // The comment shortens a long list and leaves generated files out; this has them all.
        if (change.files.length > 0)
          yield* showInLog(
            `#${change.number} did not fit ${integration} in ${JSON.stringify(change.files)}`,
          )
        const files = yield* writtenFiles(repo, target, change.files)
        if (files.length > 0) {
          const entry: KeptConflict = { number: change.number, files }
          kept.push(entry)
          keptComments.push({ change: entry, branch: change.branch })
        }
      }
      if (ctx.beforePush !== undefined) yield* ctx.beforePush

      const pushed = yield* push(repo, tip, integration, target)
      if (pushed._tag === "Pushed") {
        ctx.heads.set(integration, tip)
        yield* showInLog(`Pushed ${tip}: ${stabilization} is now an ancestor of ${integration}`)
        for (const entry of keptComments)
          yield* ctx.api.comment(entry.change.number, keptComment(ctx, entry.change, entry.branch))
        return { _tag: "Reconciled", merge: tip, kept } as const satisfies StabilizationOutcome
      }
      if (pushed._tag === "Protected")
        return yield* fail(
          `GitHub refused the push to ${integration}: ${pushed.detail}. The GitHub App must be an always bypass actor on the ${integration} ruleset (${setupDocs})`,
        )
      if (pushed._tag === "Refused")
        return yield* fail(`Could not push to ${integration}: ${pushed.detail}`)
      yield* showInLog(`Attempt ${attempt}: ${integration} moved before the push; deciding again`)
      ctx.heads.delete(integration)
      ctx.heads.delete(stabilization)
    }
    return yield* fail(
      `${integration} kept moving; ${stabilization} is not in it after ${pushAttempts} attempts`,
    )
  })

// --- integration or stabilization into open pull requests -----------------------------------

/**
 * Decides whether a conflicting merge of `targetBranch` into a branch is only the squash's doing.
 * That holds when every commit `targetBranch` gained since the branch diverged is a content-free
 * merge or the exact squash of a merged pull request whose head the branch already contains: the
 * tree of the squash commit equals Git's own merge of that head onto the squash's parent. Keeping
 * the branch's tree is then right, and a later squash of the branch carries only its own changes.
 */
const squashOnlyConflict = (
  ctx: Context,
  tip: string,
  target: string,
  merged: ReadonlyArray<Pull>,
  targetBranch: string,
) =>
  Effect.gen(function* () {
    const repo = ctx.repo
    const base = yield* gitOut(repo, ["merge-base", tip, target])
    const chain = (yield* gitOut(repo, ["rev-list", "--first-parent", "--max-count=200", target]))
      .split("\n")
      .filter((line) => line !== "")
    const index = chain.indexOf(base)
    if (index <= 0) return `${targetBranch}'s new history is not on its first-parent line`
    for (const commit of chain.slice(0, index)) {
      const parents = yield* parentsOf(repo, commit)
      const [parent] = parents
      if (parent === undefined) return `${commit} has no parent`
      const tree = yield* treeOf(repo, commit)
      if (parents.length === 2) {
        if (tree === (yield* treeOf(repo, parent))) continue
        return `${commit} is a merge that changes content`
      }
      if (parents.length !== 1) return `${commit} is not a squash commit`
      const squashed = merged.find((pull) => pull.merge_commit_sha === commit)
      if (squashed === undefined || !fullSha.test(squashed.head.sha))
        return `${commit} is not the squash of a known pull request`
      if (!(yield* isAncestor(repo, squashed.head.sha, tip)))
        return `the branch does not contain #${squashed.number}, which ${targetBranch} gained in ${commit}`
      const result = yield* git(repo, ["merge-tree", "--write-tree", parent, squashed.head.sha])
      if (result.code !== 0 || result.stdout.split("\n")[0] !== tree)
        return `${commit} is not the exact squash of #${squashed.number}`
    }
    return undefined
  })

/**
 * Whether `tip` holds the commits of a pull request that the integration branch has since gained as
 * a squash. Until the integration branch is merged into such a branch, its pull request lists the
 * squashed changes as its own.
 */
const holdsSquashedWork = (
  ctx: Context,
  tip: string,
  target: string,
  merged: ReadonlyArray<Pull>,
) =>
  Effect.gen(function* () {
    const gained = new Set(
      (yield* gitOut(ctx.repo, ["rev-list", "--first-parent", `${tip}..${target}`])).split("\n"),
    )
    for (const pull of merged)
      if (
        pull.merge_commit_sha !== null &&
        gained.has(pull.merge_commit_sha) &&
        fullSha.test(pull.head.sha) &&
        (yield* isAncestor(ctx.repo, pull.head.sha, tip))
      )
        return true
    return false
  })

const updatePull = (
  ctx: Context & { readonly heads: Map<string, string | undefined> },
  pull: Pull,
  mergedPulls: Effect.Effect<ReadonlyArray<Pull>, ApiError>,
  targetBranch: string,
) =>
  Effect.gen(function* () {
    const repo = ctx.repo
    const branch = pull.head.ref
    const outcome = (
      result: PullOutcome["result"],
      detail: string,
      rebuild?: RebuildTarget,
    ): PullOutcome => ({
      number: pull.number,
      branch,
      result,
      detail,
      ...(rebuild === undefined ? {} : { rebuild }),
    })
    for (let attempt = 1; attempt <= 3; attempt++) {
      const target = yield* needBranch(ctx, targetBranch)
      const tip = yield* headOf(ctx, branch)
      if (tip === undefined) return outcome("skipped", "its branch no longer exists")
      if (yield* isAncestor(repo, target, tip))
        return outcome("up-to-date", `already holds ${targetBranch} ${target}`)

      const message = pullMergeMessage(
        ctx.texts?.pullMergeMessage,
        targetBranch,
        branch,
        pull.number,
      )
      const attemptMerge = yield* merge(repo, tip, target, message)
      let result: "merged" | "ours"
      let commit: string
      if (attemptMerge._tag === "Merged") {
        // GitHub tests and merges the pull request as its merge with the target branch, so a push
        // here would only start its checks again.
        if (!(yield* holdsSquashedWork(ctx, tip, target, yield* mergedPulls)))
          return outcome("mergeable", "merges cleanly as it is")
        result = "merged"
        commit = attemptMerge.commit
      } else {
        const reason = yield* squashOnlyConflict(ctx, tip, target, yield* mergedPulls, targetBranch)
        if (reason !== undefined) {
          if (ctx.rebuildGenerated === true) {
            const sides = { baseSha: target, headSha: tip }
            const { merged } = yield* mergeForRebuild(repo, sides, attemptMerge.files, message)
            if (merged !== undefined)
              return outcome(
                "rebuild",
                `conflicts only in generated files (${attemptMerge.files.join(", ")}); queued for rebuild`,
                { number: pull.number, base: targetBranch, baseSha: target, branch, headSha: tip },
              )
          }
          const marker = conflictMarker(tip, attemptMerge.files)
          const comments = yield* ctx.api.comments(pull.number)
          if (comments.some((comment) => comment.body?.includes(marker) === true))
            return outcome(
              "conflict-known",
              `conflicts in ${attemptMerge.files.join(", ")}; already commented (${reason})`,
            )
          yield* ctx.api.comment(
            pull.number,
            conflictComment(ctx, branch, attemptMerge.files, marker, targetBranch),
          )
          return outcome(
            "conflict",
            `conflicts in ${attemptMerge.files.join(", ")}; commented (${reason})`,
          )
        }
        commit = yield* mergeOurs(repo, tip, target, message)
        if ((yield* treeOf(repo, commit)) !== (yield* treeOf(repo, tip)))
          return outcome("failed", "the ours merge changed the branch's content; not pushing it")
        result = "ours"
      }

      // The pull request may have changed while the merge was prepared: push only to the same open
      // pull request into the target branch. The push itself is never forced, so a branch that
      // moved is refused.
      const fresh = yield* ctx.api.pull(pull.number)
      const changed = ineligible(ctx, fresh, targetBranch)
      if (changed !== undefined || fresh.head.ref !== branch)
        return outcome("skipped", `changed while it was updated: ${changed ?? "other branch"}`)
      const pushed = yield* push(repo, commit, branch, tip)
      if (pushed._tag === "Pushed") {
        ctx.heads.set(branch, commit)
        return outcome(result, `pushed ${commit}`)
      }
      if (pushed._tag === "Protected")
        return outcome("skipped", `its branch is protected: ${pushed.detail}`)
      if (pushed._tag === "Refused") return outcome("failed", `push refused: ${pushed.detail}`)
      yield* showInLog(`#${pull.number}: ${branch} moved (attempt ${attempt}); deciding again`)
      ctx.heads.delete(branch)
      ctx.heads.delete(targetBranch)
    }
    return outcome(
      "failed",
      `its branch kept moving; the next squash into ${targetBranch} tries again`,
    )
  })

/**
 * After a squash into `targetBranch` (by default the integration branch), keeps every open
 * same-repository pull request into it mergeable. One that merges cleanly is left alone, unless its
 * branch holds the squashed commits: then `targetBranch` is merged into it. When the conflict is
 * only the squash's own (see `squashOnlyConflict`) the branch keeps its tree. When
 * `rebuildGenerated` is enabled and only `linguist-generated` files (per `targetBranch`'s
 * `.gitattributes`) conflict, the pull request is queued for the separate build job. Any other
 * conflict leaves the branch untouched and comments once.
 */
export const reconcileIntegrationIntoPulls = (
  base: Context,
  listed?: ReadonlyArray<Pull>,
  targetBranch = base.branches.integration,
) =>
  Effect.gen(function* () {
    const pulls = listed ?? (yield* base.api.openPulls(targetBranch))
    const eligible = pulls.filter((pull) => ineligible(base, pull, targetBranch) === undefined)
    // One fetch for the target branch and every branch that may be updated.
    const ctx = yield* withHeads(base, [targetBranch, ...eligible.map((pull) => pull.head.ref)])
    const tip = yield* headOf(ctx, targetBranch)
    if (tip === undefined) {
      if (targetBranch === base.branches.stabilization) return [] as ReadonlyArray<PullOutcome>
      return yield* fail(`The branch ${targetBranch} does not exist on origin`)
    }
    if (
      targetBranch === base.branches.stabilization &&
      eligible.length > 0 &&
      !(yield* ctx.api.isProtected(targetBranch))
    )
      return yield* fail(
        `${targetBranch} is not a protected branch; protect every long-lived branch before running the reconcile (${setupDocs})`,
      )
    // Read only when a branch lacks the target branch, and then once.
    let merged: ReadonlyArray<Pull> | undefined
    const mergedPulls = Effect.suspend(() =>
      merged !== undefined
        ? Effect.succeed(merged)
        : ctx.api.mergedPulls(targetBranch).pipe(
            Effect.tap((found) =>
              Effect.sync(() => {
                merged = found
              }),
            ),
          ),
    )
    const outcomes: PullOutcome[] = []
    for (const pull of pulls) {
      const reason = ineligible(ctx, pull, targetBranch)
      if (reason !== undefined) {
        outcomes.push({
          number: pull.number,
          branch: pull.head.ref,
          result: "skipped",
          detail: reason,
        })
        continue
      }
      outcomes.push(
        yield* updatePull(ctx, pull, mergedPulls, targetBranch).pipe(
          Effect.catch((error: Failure) =>
            Effect.succeed<PullOutcome>({
              number: pull.number,
              branch: pull.head.ref,
              result: "failed",
              detail: error.message,
            }),
          ),
        ),
      )
    }
    for (const entry of outcomes)
      yield* showInLog(
        `#${entry.number} ${entry.branch}: ${entry.result} (${entry.detail.replace(/\s+/g, " ")})`,
      )
    const failed = outcomes.filter((entry) => entry.result === "failed")
    if (failed.length > 0)
      return yield* fail(
        `Could not update ${failed.map((entry) => `#${entry.number}`).join(", ")}; the others were handled`,
      )
    return outcomes
  })

// --- a push to the integration branch -------------------------------------------------------

/**
 * After a push to the integration or the stabilization branch: first makes the release branch an
 * ancestor of the one it came from when it is not (the same `reconcileReleaseIntoIntegration`, with
 * every guard), then brings the stabilization branch into the integration branch, then brings the
 * open pull requests into each of those branches up to date. Returns any pull requests queued for
 * the separate generated-file rebuild job. Every step runs even when an earlier one fails, and the
 * run fails if any did.
 */
export const reconcileIntegration = (ctx: Context) =>
  Effect.gen(function* () {
    const { release, integration, stabilization } = ctx.branches
    const targets = releaseSources(ctx.branches)
    const settle = <A>(step: Effect.Effect<A, Failure>) =>
      step.pipe(
        Effect.map((value) => ({ value, failure: undefined as string | undefined })),
        Effect.catch((error: Failure) =>
          Effect.succeed({ value: undefined as A | undefined, failure: error.message }),
        ),
      )
    // Open pull requests are listed first, so one fetch brings every branch the steps read.
    // When listing or fetching fails here, each step reads for itself and reports the failure.
    const listedByTarget = new Map<string, ReadonlyArray<Pull> | undefined>()
    const eligibleBranches: string[] = []
    for (const target of targets) {
      const listed = Option.getOrUndefined(yield* ctx.api.openPulls(target).pipe(Effect.option))
      listedByTarget.set(target, listed)
      for (const pull of listed ?? [])
        if (ineligible(ctx, pull, target) === undefined) eligibleBranches.push(pull.head.ref)
    }
    const shared = yield* withHeads(ctx, [release, ...targets, ...eligibleBranches]).pipe(
      Effect.orElseSucceed(() => ctx),
    )
    const releaseStep = yield* settle(reconcileReleaseIntoIntegration(shared))
    const stabilizationStep = yield* settle(reconcileStabilizationIntoIntegration(shared))
    const rebuilds: RebuildTarget[] = []
    const pullFailures: string[] = []
    for (const target of targets) {
      const step = yield* settle(
        reconcileIntegrationIntoPulls(shared, listedByTarget.get(target), target),
      )
      if (step.failure !== undefined) pullFailures.push(step.failure)
      for (const entry of step.value ?? [])
        if (entry.rebuild !== undefined) rebuilds.push(entry.rebuild)
    }
    const failures = [
      ...(releaseStep.failure === undefined
        ? []
        : [`${release} is not an ancestor of ${targets.join(" or ")}: ${releaseStep.failure}`]),
      ...(stabilizationStep.failure === undefined
        ? []
        : [`${stabilization} is not an ancestor of ${integration}: ${stabilizationStep.failure}`]),
      ...pullFailures,
    ]
    if (failures.length > 0) return yield* fail(failures.join("; "))
    return rebuilds as ReadonlyArray<RebuildTarget>
  })

// --- where the merges run -------------------------------------------------------------------

const removeFolder = (dir: string) =>
  Effect.promise(() => rm(dir, { recursive: true, force: true }))

/**
 * Runs `use` in a new, empty clone under `tempRoot` whose `origin` is `originUrl`, and removes it
 * afterwards. The clone holds only what the reconcile fetches, and it is not the folder the action
 * runs from, so a branch's files are checked out and cleaned where they can never replace or
 * configure the program that holds the token.
 */
export const withClone = <A, E, R>(
  base: Omit<GitRepo, "dir">,
  tempRoot: string,
  originUrl: string,
  use: (repo: GitRepo) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const dir = yield* Effect.tryPromise({
        try: () => mkdtemp(join(tempRoot, "squash-reconcile-")),
        catch: () => new GitError({ detail: `Cannot create a work folder in ${tempRoot}` }),
      })
      const repo: GitRepo = { ...base, dir }
      yield* gitOut(repo, ["init", "--quiet"]).pipe(
        Effect.andThen(gitOut(repo, ["remote", "add", "origin", originUrl])),
        Effect.tapError(() => removeFolder(dir)),
      )
      return repo
    }),
    use,
    (repo) => removeFolder(repo.dir),
  )

/**
 * Which reconciliation a run does: the one for a push to the release branch, or the one for a push
 * to the integration branch, which a push to the stabilization branch needs too.
 */
export type Mode = "release" | "integration"

/** Runs the reconciliation for `mode` in a new clone under `tempRoot` (see `withClone`). */
export const reconcileIn = (
  mode: Mode,
  ctx: Omit<Context, "repo">,
  base: Omit<GitRepo, "dir">,
  tempRoot: string,
  originUrl: string,
) =>
  withClone(base, tempRoot, originUrl, (repo) =>
    mode === "release"
      ? reconcileReleaseIntoIntegration({ ...ctx, repo }).pipe(
          Effect.as([] as ReadonlyArray<RebuildTarget>),
        )
      : reconcileIntegration({ ...ctx, repo }),
  )

// --- entry point ----------------------------------------------------------------------------

/** The most skip patterns accepted, and the longest one. */
const maxSkipPatterns = 50
const maxSkipPattern = 200

/** Bounds on customizable merge messages, notes and comments. */
const maxMessageLength = 2000
const maxNoteLength = 2000
const maxCommentLength = 65_536
const commentHeadroom = 100

const messageFields = ["from", "into", "number"]
const conflictCommentFields = ["base", "branch", "count", "files", "run", "note"]
const keptCommentFields = ["base", "branch", "count", "files", "run"]
const buildFailedNoteFields = ["run"]
const disallowedControl = /(?!\n)\p{Cc}/u

/** Longest folder list `listByFolder` can emit (8 folders of 5 files plus overflow summary). */
const longestFolderList = listByFolder(
  Array.from({ length: 9 }, (_, folder) =>
    Array.from(
      { length: 6 },
      (_, file) => `${"d".repeat(205)}-${folder}/${"f".repeat(205)}-${file}`,
    ),
  ).flat(),
).join("\n")

const readMessageTemplate = (
  inputName: string,
  envValue: string | undefined,
  fallback: string,
  optionalNumber = false,
) =>
  Effect.gen(function* () {
    const raw = envValue ?? ""
    const value = raw.trim() === "" ? fallback : raw.trimEnd()
    if (disallowedControl.test(value))
      return yield* usage(`${inputName} must not contain control characters other than line breaks`)
    const template = yield* readTemplate(inputName, value, messageFields)
    const sample = { from: "a".repeat(200), into: "b".repeat(200), number: "9".repeat(20) }
    const withNumber = fillTemplate(template, sample)
    if ((withNumber.split("\n", 1)[0] ?? "").trim() === "")
      return yield* usage(`${inputName} must have a non-empty first line`)
    if (withNumber.length > maxMessageLength)
      return yield* usage(
        `${inputName} can exceed ${maxMessageLength} characters with long branch names; shorten the template`,
      )
    if (optionalNumber) {
      const noNumber = fillTemplate(withoutNumber(template), { ...sample, number: "" })
      if ((noNumber.split("\n", 1)[0] ?? "").trim() === "")
        return yield* usage(
          `${inputName} must have a non-empty first line even when there is no pull request number`,
        )
      if (noNumber.length > maxMessageLength)
        return yield* usage(
          `${inputName} can exceed ${maxMessageLength} characters with long branch names; shorten the template`,
        )
    }
    return template
  })

const usage = (detail: string) => Effect.fail(new Usage({ detail }))

const readOptionalTemplate = (
  inputName: string,
  envValue: string | undefined,
  allowed: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const raw = envValue ?? ""
    if (raw.trim() === "") return undefined
    const value = raw.trimEnd()
    if (disallowedControl.test(value))
      return yield* usage(`${inputName} must not contain control characters other than line breaks`)
    return yield* readTemplate(inputName, value, allowed)
  })

/** Which job of a reconcile workflow is running: `reconcile`, `build` or `push`. */
export type Phase = "reconcile" | "build" | "push"

/** The checked inputs of a run. */
export interface Inputs {
  readonly phase: Phase
  readonly mode: Mode
  readonly branches: Branches
  readonly skip: ReadonlyArray<string>
  readonly rebuildGenerated: boolean
  readonly buildCommand?: string
  readonly buildTarget?: RebuildTarget
  readonly rebuilds?: ReadonlyArray<RebuildTarget>
  readonly texts: Texts
  readonly token: string
  readonly repository: string
  readonly runUrl?: string
  readonly tempRoot: string
}

/**
 * Reads and checks the inputs from the environment the action sets: `RECONCILE_TOKEN`,
 * `RECONCILE_RELEASE_BRANCH`, `RECONCILE_INTEGRATION_BRANCH`, `RECONCILE_STABILIZATION_BRANCH`,
 * `RECONCILE_SKIP_BRANCHES`, `RECONCILE_REBUILD_GENERATED`, `RECONCILE_PHASE`,
 * `RECONCILE_BUILD_COMMAND`, `RECONCILE_REBUILDS`, `RECONCILE_RELEASE_MERGE_MESSAGE`,
 * `RECONCILE_STABILIZATION_MERGE_MESSAGE`, `RECONCILE_PULL_MERGE_MESSAGE`,
 * `RECONCILE_CONFLICT_COMMENT`, `RECONCILE_KEPT_COMMENT`, `RECONCILE_BUILD_FAILED_NOTE`, and the
 * runner environment (`GITHUB_REF`, `GITHUB_REPOSITORY`, `GITHUB_REF_PROTECTED`, `RUNNER_TEMP`,
 * `GITHUB_RUN_ID`).
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const input = (name: string, fallback: string) => {
      const value = (env[name] ?? "").trim()
      return value === "" ? fallback : value
    }

    const phaseRaw = input("RECONCILE_PHASE", "reconcile")
    if (phaseRaw !== "reconcile" && phaseRaw !== "build" && phaseRaw !== "push")
      return yield* usage(`phase must be reconcile, build or push, not ${JSON.stringify(phaseRaw)}`)
    const phase: Phase = phaseRaw

    const release = input("RECONCILE_RELEASE_BRANCH", "main")
    const integration = input("RECONCILE_INTEGRATION_BRANCH", "dev")
    const stabilization = input("RECONCILE_STABILIZATION_BRANCH", "") || undefined
    for (const [name, value] of [
      ["release-branch", release],
      ["integration-branch", integration],
      ["stabilization-branch", stabilization],
    ] as const)
      if (value !== undefined && !isPlainBranch(value))
        return yield* usage(`${name} is not a plain branch name`)
    if (release === integration)
      return yield* usage("release-branch and integration-branch must differ")
    if (stabilization === release || stabilization === integration)
      return yield* usage("stabilization-branch must differ from the other two branches")
    const branches: Branches = {
      release,
      integration,
      ...(stabilization === undefined ? {} : { stabilization }),
    }

    const skip = (env["RECONCILE_SKIP_BRANCHES"] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    if (skip.length > maxSkipPatterns)
      return yield* usage(`skip-branches has more than ${maxSkipPatterns} patterns`)
    if (skip.some((pattern) => pattern.length > maxSkipPattern))
      return yield* usage(`a skip-branches pattern is longer than ${maxSkipPattern} characters`)

    const rebuildGenerated = yield* readFlag(
      "rebuild-generated",
      input("RECONCILE_REBUILD_GENERATED", "false"),
    )

    const releaseMergeMessageText = yield* readMessageTemplate(
      "release-merge-message",
      env["RECONCILE_RELEASE_MERGE_MESSAGE"],
      defaultReleaseMergeMessage,
    )
    const stabilizationMergeMessageText = yield* readMessageTemplate(
      "stabilization-merge-message",
      env["RECONCILE_STABILIZATION_MERGE_MESSAGE"],
      defaultStabilizationMergeMessage,
      true,
    )
    const pullMergeMessageText = yield* readMessageTemplate(
      "pull-merge-message",
      env["RECONCILE_PULL_MERGE_MESSAGE"],
      defaultPullMergeMessage,
    )
    const buildFailedNoteText = yield* readOptionalTemplate(
      "build-failed-note",
      env["RECONCILE_BUILD_FAILED_NOTE"],
      buildFailedNoteFields,
    )
    const conflictCommentText = yield* readOptionalTemplate(
      "conflict-comment",
      env["RECONCILE_CONFLICT_COMMENT"],
      conflictCommentFields,
    )
    const keptCommentText = yield* readOptionalTemplate(
      "kept-comment",
      env["RECONCILE_KEPT_COMMENT"],
      keptCommentFields,
    )
    const worstRun = `https://github.com/${"o".repeat(100)}/${"r".repeat(100)}/actions/runs/${"9".repeat(20)}`
    const worstNote =
      buildFailedNoteText === undefined
        ? `The automatic build of the generated files failed in [this run](${worstRun}).`
        : fillTemplate(buildFailedNoteText, { run: worstRun })
    if (buildFailedNoteText !== undefined && worstNote.length > maxNoteLength)
      return yield* usage(
        `build-failed-note can exceed ${maxNoteLength} characters with a long run address; shorten the template`,
      )
    if (conflictCommentText !== undefined) {
      const worstConflict = `${fillTemplate(conflictCommentText, {
        base: "a".repeat(200),
        branch: "b".repeat(203),
        count: "9999999",
        files: longestFolderList,
        run: worstRun,
        note: worstNote,
      })}\n<!-- squash-reconcile-conflict:${"0".repeat(16)} -->`
      if (worstConflict.length > maxCommentLength - commentHeadroom)
        return yield* usage(
          `conflict-comment can exceed GitHub's ${maxCommentLength}-character comment limit with a long file list; shorten the template or use {files} once`,
        )
    }
    if (keptCommentText !== undefined) {
      const worstKept = fillTemplate(keptCommentText, {
        base: "a".repeat(200),
        branch: "b".repeat(203),
        count: "9999999",
        files: longestFolderList,
        run: worstRun,
      })
      if (worstKept.length > maxCommentLength - commentHeadroom)
        return yield* usage(
          `kept-comment can exceed GitHub's ${maxCommentLength}-character comment limit with a long file list; shorten the template or use {files} once`,
        )
    }
    const texts: Texts = {
      releaseMergeMessage: releaseMergeMessageText,
      stabilizationMergeMessage: stabilizationMergeMessageText,
      pullMergeMessage: pullMergeMessageText,
      ...(conflictCommentText === undefined ? {} : { conflictComment: conflictCommentText }),
      ...(keptCommentText === undefined ? {} : { keptComment: keptCommentText }),
      ...(buildFailedNoteText === undefined ? {} : { buildFailedNote: buildFailedNoteText }),
    }

    const ref = env["GITHUB_REF"] ?? ""
    const detectedMode: Mode | undefined =
      ref === `refs/heads/${release}`
        ? "release"
        : releaseSources(branches).some((branch) => ref === `refs/heads/${branch}`)
          ? "integration"
          : undefined
    if (phase !== "build" && detectedMode === undefined)
      return yield* usage(
        `The run is for ${ref || "no ref"}, not a push to ${[release, ...releaseSources(branches)].join(" or ")}; run the action on pushes to those ${stabilization === undefined ? "two" : "three"} branches only`,
      )
    const mode: Mode = detectedMode ?? "integration"

    const token = yield* readToken(
      env["RECONCILE_TOKEN"],
      phase === "build"
        ? "The token input is empty. Pass github.token (with contents: read) for the build phase"
        : `The token input is empty. It must be a GitHub App installation token: the workflow token cannot push past the ${integration} ruleset or start the required checks (${setupDocs})`,
    )
    const repository = yield* readRepository(env)
    // GitHub sets it on every run; phases that write with a bypass key run only for a branch that a
    // ruleset or branch protection guards.
    if (phase !== "build" && env["GITHUB_REF_PROTECTED"] === "false")
      return yield* usage(
        `${ref.slice("refs/heads/".length)} is not a protected branch; protect every long-lived branch before running the reconcile (${setupDocs})`,
      )
    // GitHub sets RUNNER_TEMP to a folder of the job; a person running the script by hand gets the
    // system's temporary folder.
    const tempRoot = env["RUNNER_TEMP"] || tmpdir()
    if (!isAbsolute(tempRoot)) return yield* usage("RUNNER_TEMP is not an absolute path")
    const runId = env["GITHUB_RUN_ID"] ?? ""
    const runUrl = /^[0-9]{1,20}$/.test(runId)
      ? `https://github.com/${repository}/actions/runs/${runId}`
      : undefined

    let buildCommand: string | undefined
    let buildTarget: RebuildTarget | undefined
    let rebuilds: ReadonlyArray<RebuildTarget> | undefined

    if (phase === "build") {
      buildCommand = (env["RECONCILE_BUILD_COMMAND"] ?? "").trim()
      if (buildCommand === "") return yield* usage("build-command is required when phase is build")
      buildTarget = yield* decodeRebuildTarget((env["RECONCILE_REBUILDS"] ?? "").trim())
    }
    if (phase === "push")
      rebuilds = yield* decodeRebuildTargets((env["RECONCILE_REBUILDS"] ?? "").trim())

    return {
      phase,
      mode,
      branches,
      skip,
      rebuildGenerated,
      texts,
      token,
      repository,
      tempRoot,
      ...(runUrl === undefined ? {} : { runUrl }),
      ...(buildCommand === undefined ? {} : { buildCommand }),
      ...(buildTarget === undefined ? {} : { buildTarget }),
      ...(rebuilds === undefined ? {} : { rebuilds }),
    } satisfies Inputs
  })

/**
 * The Git environments of a run: `env` for local commands, with no credential, and `auth` for fetch
 * and push, with the token as the header scoped to github.com.
 */
export const gitAccess = (token: string): Omit<GitRepo, "dir"> => ({
  env: gitEnv(botIdentity),
  auth: gitEnv(botIdentity, token),
})

/** Writes one single-line step output `name=value` to `file`, which GitHub reads when the step ends. */
export const writeStepOutput = (file: string, name: string, value: string) =>
  Effect.tryPromise({
    try: () => appendFile(file, `${name}=${value}\n`),
    catch: () =>
      new ReconcileError({
        detail: `The step succeeded, but its ${name} output could not be written`,
      }),
  })

/**
 * Runs the phase the environment asks for (see `readInputs`) in a new clone of
 * `https://github.com/<repository>`, writes step outputs to `GITHUB_OUTPUT`, and reports a failure
 * as a workflow error with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* hideInLog(env, inputs.token, authHeaderSecret(inputs.token))
    const originUrl = `https://github.com/${inputs.repository}.git`
    const access = gitAccess(inputs.token)
    const output = env["GITHUB_OUTPUT"] ?? ""
    if (inputs.phase === "build") {
      const target = inputs.buildTarget!
      yield* withClone(access, inputs.tempRoot, originUrl, (repo) =>
        buildGenerated(
          repo,
          target,
          inputs.buildCommand!,
          buildDirFor(inputs.tempRoot),
          inputs.texts.pullMergeMessage === undefined
            ? undefined
            : { pullMergeMessage: inputs.texts.pullMergeMessage },
        ),
      )
      if (output !== "") yield* writeStepOutput(output, "artifact", artifactName(target.number))
      return
    }
    const baseCtx = {
      repository: inputs.repository,
      api: makeGitHub({ repository: inputs.repository, token: inputs.token }),
      branches: inputs.branches,
      skip: inputs.skip,
      rebuildGenerated: inputs.rebuildGenerated,
      texts: inputs.texts,
      ...(inputs.runUrl === undefined ? {} : { runUrl: inputs.runUrl }),
    }
    if (inputs.phase === "push") {
      yield* withClone(access, inputs.tempRoot, originUrl, (repo) =>
        applyRebuilds({ ...baseCtx, repo }, inputs.rebuilds!, buildDirFor(inputs.tempRoot)),
      )
      return
    }
    const rebuilds = yield* reconcileIn(inputs.mode, baseCtx, access, inputs.tempRoot, originUrl)
    if (output !== "") yield* writeStepOutput(output, "rebuilds", JSON.stringify(rebuilds))
  }).pipe(
    Effect.catch((error: Failure | Usage) => reportErrors([`${error._tag}: ${error.message}`])),
  )
