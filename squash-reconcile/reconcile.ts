import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

import { $ } from "bun"
import { Console, Data, Effect, Option } from "effect"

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
  treeOf,
  textOf,
} from "../src/git.ts"
import { type ApiError, type GitHubApi, makeGitHub, type Pull } from "../src/github.ts"

/** A reconciliation cannot proceed safely; the run fails so a person looks at it. */
export class ReconcileError extends Data.TaggedError("ReconcileError")<{
  readonly detail: string
}> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** The inputs or the branch to reconcile are not usable. */
export class Usage extends Data.TaggedError("Usage")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** Every way a reconciliation step can fail. */
export type Failure = ReconcileError | GitError | ApiError

const fail = (detail: string) => Effect.fail(new ReconcileError({ detail }))

/** Where the one-time setup is described; error messages point there. */
export const setupDocs = "https://github.com/davidbasilefilho/worker-app/blob/main/docs/setup.md"

/**
 * The long-lived branches. Pull requests squash into `integration`, and `integration` squashes into
 * `release` through a release pull request. With `stabilization`, `integration` first squashes into
 * that branch, which takes the last fixes of a version while `integration` moves on to the next
 * one, and the release comes from there.
 */
export interface Branches {
  readonly release: string
  readonly integration: string
  readonly stabilization?: string
}

/** What a reconciliation needs: the clone, GitHub, the branches and the link back to the run. */
export interface Context {
  readonly repository: string
  readonly repo: GitRepo
  readonly api: GitHubApi
  readonly branches: Branches
  /** Glob patterns of pull request branches that are never updated, matched with `Bun.Glob`. */
  readonly skip: ReadonlyArray<string>
  readonly runUrl?: string
  /**
   * Runs once per push attempt, after the reconcile commit exists and before the push, which is
   * where a real race with another push lands. A run leaves it unset; tests use it to move the
   * branch at that moment.
   */
  readonly beforePush?: Effect.Effect<void>
  /**
   * The branch heads this run already fetched, by name (undefined: the remote has no such branch).
   * A head is fetched again only after a push showed it moved; see `withHeads`.
   */
  readonly heads?: Map<string, string | undefined>
}

const fullSha = /^[0-9a-f]{40}$/

const project = "[squash-reconcile](https://github.com/davidbasilefilho/worker-app)"

const footer = (ctx: Context) =>
  ctx.runUrl === undefined
    ? `Posted by ${project}.`
    : `Posted by ${project} in [this run](${ctx.runUrl}).`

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

// --- branch names ---------------------------------------------------------------------------

const safeBranch = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

/**
 * Whether `name` is a plain branch name: letters, digits, `.`, `_`, `-` and `/`, starting with a
 * letter or digit, with no `..`, `//`, trailing `/` or `.`, or `.lock` ending. Anything else never
 * reaches Git, whether it comes from an input or from a pull request.
 */
export const isPlainBranch = (name: string): boolean =>
  safeBranch.test(name) &&
  !name.includes("..") &&
  !name.includes("//") &&
  !/[/.]$|\.lock$/.test(name) &&
  name !== "HEAD"

// --- release into the branch it came from ---------------------------------------------------

/** What `reconcileReleaseIntoIntegration` did. */
export type ReleaseOutcome =
  | { readonly _tag: "AlreadyReconciled" }
  | { readonly _tag: "Reconciled"; readonly merge: string }

/** How many times a merge is built again on a branch that moved before the push. */
const pushAttempts = 3

/** The branches a release can come from: the stabilization branch, when there is one, comes first. */
const releaseSources = ({ integration, stabilization }: Branches) =>
  stabilization === undefined ? [integration] : [stabilization, integration]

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
      yield* Console.log(`${release} ${head} is already an ancestor of ${source} ${tip}`)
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
        `chore: reconcile ${release} into ${integration} after the release squash (#${pull.number})`,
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
        yield* Console.log(`Pushed ${created}: ${release} is now an ancestor of ${integration}`)
        return { _tag: "Reconciled", merge: created } as const satisfies ReleaseOutcome
      }
      if (pushed._tag === "Protected")
        return yield* fail(
          `GitHub refused the push to ${integration}: ${pushed.detail}. The GitHub App must be an always bypass actor on the ${integration} ruleset (${setupDocs})`,
        )
      if (pushed._tag === "Refused")
        return yield* fail(`Could not push to ${integration}: ${pushed.detail}`)

      yield* Console.log(`Attempt ${attempt}: ${integration} moved before the push; deciding again`)
      ctx.heads.delete(integration)
      target = yield* needBranch(ctx, integration)
      if (yield* isAncestor(repo, head, target)) {
        yield* Console.log(`${release} ${head} is now an ancestor of ${integration} ${target}`)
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
    const title = `chore: reconcile ${stabilization} into ${integration}`
    const [parent, ...others] = yield* parentsOf(repo, commit)
    if (parent === undefined || others.length > 1)
      return yield* fail(`${stabilization} holds ${commit}, which is neither a squash nor a merge`)
    const tree = yield* treeOf(repo, commit)
    if (others.length === 1) {
      if (tree !== (yield* treeOf(repo, parent)))
        return yield* fail(`${stabilization} holds ${commit}, a merge that changes files`)
      return { tip: yield* mergeOurs(repo, tip, commit, title), brought: undefined }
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
    const message = `${title} (#${pull.number})`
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
    return { tip: merged.commit, brought: { number: pull.number, files: merged.files } }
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

/**
 * The files of `files` that a person wrote: all but those `.gitattributes` marks as
 * `linguist-generated`, the mark GitHub reads too. A build writes those again, so whose lines they
 * kept says nothing to a reader.
 */
const writtenFiles = (repo: GitRepo, commit: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (files.length === 0) return files
    const attribute = "linguist-generated"
    const args = ["check-attr", `--source=${commit}`, "-z", attribute, "--", ...files]
    // Three fields for each file: its path, the attribute and the value.
    const fields = (yield* gitOut(repo, args)).split("\0")
    return files.filter((_, index) => !/^(set|true)$/.test(fields[index * 3 + 2] ?? ""))
  })

/** The comment on a pull request whose change met other changes on the integration branch. */
const keptComment = (ctx: Context, change: KeptConflict) => {
  const { integration } = ctx.branches
  return [
    `### This is in \`${integration}\` too, except for some lines`,
    "",
    `This and \`${integration}\` did not fit together in **${countOf(change.files.length, "file")}**. What \`${integration}\` had changed there stays. A file that was renamed here may be missing in \`${integration}\`, or there again.`,
    "",
    ...listByFolder(change.files),
    "",
    `**Check** that what this pull request fixes is also fixed in \`${integration}\`. If it is not, bring the change there with a pull request.`,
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
        yield* Console.log(`${stabilization} ${head} is already an ancestor of ${integration}`)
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
      const brought: KeptConflict[] = []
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
        yield* Console.log(
          `${integration} has no ${afterMergeScript}, so the merged files stay as they are`,
        )
      const kept: KeptConflict[] = []
      for (const change of brought) {
        // The comment shortens a long list and leaves generated files out; this has them all.
        if (change.files.length > 0)
          yield* Console.log(
            `#${change.number} did not fit ${integration} in ${JSON.stringify(change.files)}`,
          )
        const files = yield* writtenFiles(repo, target, change.files)
        if (files.length > 0) kept.push({ number: change.number, files })
      }
      if (ctx.beforePush !== undefined) yield* ctx.beforePush

      const pushed = yield* push(repo, tip, integration, target)
      if (pushed._tag === "Pushed") {
        ctx.heads.set(integration, tip)
        yield* Console.log(`Pushed ${tip}: ${stabilization} is now an ancestor of ${integration}`)
        for (const change of kept) yield* ctx.api.comment(change.number, keptComment(ctx, change))
        return { _tag: "Reconciled", merge: tip, kept } as const satisfies StabilizationOutcome
      }
      if (pushed._tag === "Protected")
        return yield* fail(
          `GitHub refused the push to ${integration}: ${pushed.detail}. The GitHub App must be an always bypass actor on the ${integration} ruleset (${setupDocs})`,
        )
      if (pushed._tag === "Refused")
        return yield* fail(`Could not push to ${integration}: ${pushed.detail}`)
      yield* Console.log(`Attempt ${attempt}: ${integration} moved before the push; deciding again`)
      ctx.heads.delete(integration)
      ctx.heads.delete(stabilization)
    }
    return yield* fail(
      `${integration} kept moving; ${stabilization} is not in it after ${pushAttempts} attempts`,
    )
  })

// --- integration into open pull requests ----------------------------------------------------

/** What happened to one open pull request. */
export interface PullOutcome {
  readonly number: number
  readonly branch: string
  readonly result:
    | "up-to-date"
    | "mergeable"
    | "merged"
    | "ours"
    | "conflict"
    | "conflict-known"
    | "skipped"
    | "failed"
  readonly detail: string
}

/**
 * Why a pull request is left alone, or undefined when it is a same-repository pull request into the
 * integration branch whose branch may be updated.
 */
const ineligible = (ctx: Context, pull: Pull): string | undefined => {
  const { release, integration, stabilization } = ctx.branches
  const branch = pull.head.ref
  if (pull.state !== "open" || pull.base.ref !== integration)
    return `not an open pull request into ${integration}`
  if (pull.head.repo === null || pull.head.repo.id !== pull.base.repo?.id)
    return "its branch is not in this repository"
  if (!isPlainBranch(branch)) return "its branch name is not a plain branch name"
  if (branch === release || branch === integration || branch === stabilization)
    return "its branch is one of the long-lived branches"
  if (ctx.skip.some((pattern) => new Bun.Glob(pattern).match(branch)))
    return "its branch matches skip-branches"
  return undefined
}

/**
 * Decides whether a conflicting merge of the integration branch into a branch is only the squash's
 * doing. That holds when every commit the integration branch gained since the branch diverged is a
 * content-free merge or the exact squash of a merged pull request whose head the branch already
 * contains: the tree of the squash commit equals Git's own merge of that head onto the squash's
 * parent. Keeping the branch's tree is then right, and a later squash of the branch carries only
 * its own changes.
 */
const squashOnlyConflict = (
  ctx: Context,
  tip: string,
  target: string,
  merged: ReadonlyArray<Pull>,
) =>
  Effect.gen(function* () {
    const repo = ctx.repo
    const integration = ctx.branches.integration
    const base = yield* gitOut(repo, ["merge-base", tip, target])
    const chain = (yield* gitOut(repo, ["rev-list", "--first-parent", "--max-count=200", target]))
      .split("\n")
      .filter((line) => line !== "")
    const index = chain.indexOf(base)
    if (index <= 0) return `${integration}'s new history is not on its first-parent line`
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
        return `the branch does not contain #${squashed.number}, which ${integration} gained in ${commit}`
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

/**
 * The hidden marker of the conflict comment: it covers the conflicting files and the branch tip, so
 * a rerun on the same branch does not post again, while a branch the author pushed to and that
 * conflicts again gets a new comment.
 */
const conflictMarker = (tip: string, files: ReadonlyArray<string>) => {
  const hasher = new Bun.CryptoHasher("sha256")
  hasher.update([tip, ...[...files].sort()].join("\0"))
  return `<!-- squash-reconcile-conflict:${hasher.digest("hex").slice(0, 16)} -->`
}

/**
 * The most folders and files of a folder the comment names, and the longest name: the comment stays
 * readable on a phone and far below GitHub's 65536 characters.
 */
const maxShownFolders = 8
const maxShownFiles = 5
const maxShownName = 200

const safeName = (name: string) => {
  const chars = Array.from(name, (char) =>
    char === "`" || char < " " || char === "\u007f" ? "?" : char,
  )
  return chars.length > maxShownName
    ? `${chars.slice(0, maxShownName).join("")}...`
    : chars.join("")
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

/**
 * The files as a Markdown list with one entry per folder, so a long path is written once. The
 * folders with the fewest files come first: a file someone wrote is not lost under a folder of
 * generated ones.
 */
const listByFolder = (files: ReadonlyArray<string>) => {
  const folders = Map.groupBy(files, (file) => file.slice(0, file.lastIndexOf("/") + 1))
  const sorted = [...folders].sort(([, one], [, other]) => one.length - other.length)
  const shown = sorted.slice(0, maxShownFolders).map(([folder, paths]) => {
    const names = paths
      .slice(0, maxShownFiles)
      .map((path) => `\`${safeName(path.slice(folder.length))}\``)
    if (paths.length > names.length) names.push(`and ${paths.length - names.length} more`)
    const title = folder === "" ? "Top folder" : `\`${safeName(folder.slice(0, -1))}\``
    return `- **${title}** (${countOf(paths.length, "file")})<br>${names.join(", ")}`
  })
  const rest = sorted.slice(maxShownFolders)
  if (rest.length > 0) {
    const count = rest.reduce((sum, [, paths]) => sum + paths.length, 0)
    shown.push(`- and ${countOf(count, "file")} in ${countOf(rest.length, "more folder")}`)
  }
  return shown
}

/**
 * The one comment a conflicting pull request gets; the marker keeps a rerun from posting it again.
 * It is often read in an email on a phone, so it says what happened and what to do in short parts,
 * with nothing that needs GitHub's own page to fold or style it.
 */
export const conflictComment = (
  ctx: Context,
  branch: string,
  files: ReadonlyArray<string>,
  marker: string,
) => {
  const integration = ctx.branches.integration
  return [
    `### This pull request conflicts with \`${integration}\``,
    "",
    `Both changed the same parts of **${countOf(files.length, "file")}**. Your branch is as you left it.`,
    "",
    ...listByFolder(files),
    "",
    "**To fix it**, run this, resolve the conflicts, then commit and push:",
    "",
    "```sh",
    "git fetch origin",
    `git switch ${branch}`,
    `git merge origin/${integration}`,
    "```",
    "",
    footer(ctx),
    marker,
  ].join("\n")
}

const updatePull = (
  ctx: Context & { readonly heads: Map<string, string | undefined> },
  pull: Pull,
  mergedPulls: Effect.Effect<ReadonlyArray<Pull>, ApiError>,
) =>
  Effect.gen(function* () {
    const repo = ctx.repo
    const integration = ctx.branches.integration
    const branch = pull.head.ref
    const outcome = (result: PullOutcome["result"], detail: string): PullOutcome => ({
      number: pull.number,
      branch,
      result,
      detail,
    })
    for (let attempt = 1; attempt <= 3; attempt++) {
      const target = yield* needBranch(ctx, integration)
      const tip = yield* headOf(ctx, branch)
      if (tip === undefined) return outcome("skipped", "its branch no longer exists")
      if (yield* isAncestor(repo, target, tip))
        return outcome("up-to-date", `already holds ${integration} ${target}`)

      const message = `Merge branch '${integration}' into ${branch}`
      const attemptMerge = yield* merge(repo, tip, target, message)
      let result: "merged" | "ours"
      let commit: string
      if (attemptMerge._tag === "Merged") {
        // GitHub tests and merges the pull request as its merge with the integration branch, so a
        // push here would only start its checks again.
        if (!(yield* holdsSquashedWork(ctx, tip, target, yield* mergedPulls)))
          return outcome("mergeable", "merges cleanly as it is")
        result = "merged"
        commit = attemptMerge.commit
      } else {
        const reason = yield* squashOnlyConflict(ctx, tip, target, yield* mergedPulls)
        if (reason !== undefined) {
          const marker = conflictMarker(tip, attemptMerge.files)
          const comments = yield* ctx.api.comments(pull.number)
          if (comments.some((comment) => comment.body?.includes(marker) === true))
            return outcome(
              "conflict-known",
              `conflicts in ${attemptMerge.files.join(", ")}; already commented (${reason})`,
            )
          yield* ctx.api.comment(
            pull.number,
            conflictComment(ctx, branch, attemptMerge.files, marker),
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
      // pull request into the integration branch. The push itself is never forced, so a branch that
      // moved is refused.
      const fresh = yield* ctx.api.pull(pull.number)
      const changed = ineligible(ctx, fresh)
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
      yield* Console.log(`#${pull.number}: ${branch} moved (attempt ${attempt}); deciding again`)
      ctx.heads.delete(branch)
      ctx.heads.delete(integration)
    }
    return outcome(
      "failed",
      `its branch kept moving; the next squash into ${integration} tries again`,
    )
  })

/**
 * After a squash into the integration branch, keeps every open same-repository pull request into it
 * mergeable. One that merges cleanly is left alone, unless its branch holds the squashed commits:
 * then the integration branch is merged into it. When the conflict is only the squash's own (see
 * `squashOnlyConflict`) the branch keeps its tree, and any other conflict leaves the branch
 * untouched and comments once. The work is driven by the current open pull requests, so reruns and
 * skipped events converge.
 */
export const reconcileIntegrationIntoPulls = (base: Context, listed?: ReadonlyArray<Pull>) =>
  Effect.gen(function* () {
    const integration = base.branches.integration
    const pulls = listed ?? (yield* base.api.openPulls(integration))
    // One fetch for the integration branch and every branch that may be updated.
    const ctx = yield* withHeads(base, [
      integration,
      ...pulls.filter((pull) => ineligible(base, pull) === undefined).map((pull) => pull.head.ref),
    ])
    yield* needBranch(ctx, integration)
    // Read only when a branch lacks the integration branch, and then once.
    let merged: ReadonlyArray<Pull> | undefined
    const mergedPulls = Effect.suspend(() =>
      merged !== undefined
        ? Effect.succeed(merged)
        : ctx.api.mergedPulls(integration).pipe(
            Effect.tap((found) =>
              Effect.sync(() => {
                merged = found
              }),
            ),
          ),
    )
    const outcomes: PullOutcome[] = []
    for (const pull of pulls) {
      const reason = ineligible(ctx, pull)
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
        yield* updatePull(ctx, pull, mergedPulls).pipe(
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
      yield* Console.log(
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
 * open pull requests up to date. A rerun on the release branch repeats that run's own workflow and
 * action version; healing here lets the next push to the integration branch restore ancestry with a
 * fixed one. Every step runs even when an earlier one fails, and the run fails if any did.
 */
export const reconcileIntegration = (ctx: Context) =>
  Effect.gen(function* () {
    const { release, integration, stabilization } = ctx.branches
    const settle = <A>(step: Effect.Effect<A, Failure>) =>
      step.pipe(
        Effect.as(undefined),
        Effect.catch((error: Failure) => Effect.succeed(error.message)),
      )
    // The open pull requests are listed first, so one fetch brings every branch the steps read.
    // When listing or fetching fails here, each step reads for itself and reports the failure.
    const listed = Option.getOrUndefined(yield* ctx.api.openPulls(integration).pipe(Effect.option))
    const shared = yield* withHeads(ctx, [
      release,
      ...releaseSources(ctx.branches),
      ...(listed ?? [])
        .filter((pull) => ineligible(ctx, pull) === undefined)
        .map((pull) => pull.head.ref),
    ]).pipe(Effect.orElseSucceed(() => ctx))
    const releaseFailure = yield* settle(reconcileReleaseIntoIntegration(shared))
    const stabilizationFailure = yield* settle(reconcileStabilizationIntoIntegration(shared))
    const pullsFailure = yield* settle(reconcileIntegrationIntoPulls(shared, listed))
    const failures = [
      ...(releaseFailure === undefined
        ? []
        : [
            `${release} is not an ancestor of ${releaseSources(ctx.branches).join(" or ")}: ${releaseFailure}`,
          ]),
      ...(stabilizationFailure === undefined
        ? []
        : [`${stabilization} is not an ancestor of ${integration}: ${stabilizationFailure}`]),
      ...(pullsFailure === undefined ? [] : [pullsFailure]),
    ]
    if (failures.length > 0) return yield* fail(failures.join("; "))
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
      ? Effect.asVoid(reconcileReleaseIntoIntegration({ ...ctx, repo }))
      : reconcileIntegration({ ...ctx, repo }),
  )

// --- entry point ----------------------------------------------------------------------------

const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/**
 * What a usable token looks like: 20 to 4096 visible ASCII characters, so it cannot break the
 * header it travels in. GitHub documents tokens as opaque and their length changes (installation
 * tokens grew from 40 characters to about 520, `ghs_<app id>_<JWT>`, in 2026), so no length or
 * format beyond that is assumed.
 */
const tokenShape = /^[\x21-\x7e]{20,4096}$/

/** The most skip patterns accepted, and the longest one. */
const maxSkipPatterns = 50
const maxSkipPattern = 200

/** The checked inputs of a run. */
export interface Inputs {
  readonly mode: Mode
  readonly branches: Branches
  readonly skip: ReadonlyArray<string>
  readonly token: string
  readonly repository: string
  readonly runUrl?: string
  readonly tempRoot: string
}

/**
 * Reads and checks the inputs from the environment the action sets: `RECONCILE_TOKEN` (the GitHub
 * App installation token), `RECONCILE_RELEASE_BRANCH` and `RECONCILE_INTEGRATION_BRANCH` (default
 * `main` and `dev`), `RECONCILE_STABILIZATION_BRANCH` (default none), `RECONCILE_SKIP_BRANCHES`
 * (one glob per line), `GITHUB_REF` (the pushed branch, which picks the mode), `GITHUB_REPOSITORY`,
 * and optionally `GITHUB_SERVER_URL` and `GITHUB_RUN_ID` for the link in comments and `RUNNER_TEMP`
 * for the folder of the clone.
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const usage = (detail: string) => Effect.fail(new Usage({ detail }))
    const input = (name: string, fallback: string) => {
      const value = (env[name] ?? "").trim()
      return value === "" ? fallback : value
    }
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

    const ref = env["GITHUB_REF"] ?? ""
    const mode: Mode | undefined =
      ref === `refs/heads/${release}`
        ? "release"
        : releaseSources(branches).some((branch) => ref === `refs/heads/${branch}`)
          ? "integration"
          : undefined
    if (mode === undefined)
      return yield* usage(
        `The run is for ${ref || "no ref"}, not a push to ${[release, ...releaseSources(branches)].join(" or ")}; run the action on pushes to those ${stabilization === undefined ? "two" : "three"} branches only`,
      )

    const token = env["RECONCILE_TOKEN"] ?? ""
    if (token === "")
      return yield* usage(
        `The token input is empty. It must be a GitHub App installation token: the workflow token cannot push past the ${integration} ruleset or start the required checks (${setupDocs})`,
      )
    if (!tokenShape.test(token))
      return yield* usage(
        `The token is malformed: expected 20 to 4096 visible ASCII characters with no spaces or line breaks, got ${token.length} characters`,
      )
    const repository = env["GITHUB_REPOSITORY"] ?? ""
    if (
      !repositoryName.test(repository) ||
      repository.split("/").some((part) => /^\.+$/.test(part))
    )
      return yield* usage("GITHUB_REPOSITORY is not owner/name")
    if (env["GITHUB_SERVER_URL"] !== undefined && env["GITHUB_SERVER_URL"] !== "https://github.com")
      return yield* usage("Only github.com is supported")
    // GitHub sets it on every run; the reconcile writes with a bypass key, so only for a branch
    // that a ruleset or branch protection guards.
    if (env["GITHUB_REF_PROTECTED"] === "false")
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
    return {
      mode,
      branches,
      skip,
      token,
      repository,
      tempRoot,
      ...(runUrl === undefined ? {} : { runUrl }),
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

/**
 * Runs the reconciliation the environment asks for (see `readInputs`) in a new clone of
 * `https://github.com/<repository>`, and reports a failure as a workflow error with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* Console.log(`::add-mask::${inputs.token}`)
    yield* Console.log(`::add-mask::${authHeaderSecret(inputs.token)}`)
    yield* reconcileIn(
      inputs.mode,
      {
        repository: inputs.repository,
        api: makeGitHub({ repository: inputs.repository, token: inputs.token }),
        branches: inputs.branches,
        skip: inputs.skip,
        ...(inputs.runUrl === undefined ? {} : { runUrl: inputs.runUrl }),
      },
      gitAccess(inputs.token),
      inputs.tempRoot,
      `https://github.com/${inputs.repository}.git`,
    )
  }).pipe(
    Effect.catch((error: Failure | Usage) =>
      Console.error(`::error::${error._tag}: ${error.message.replace(/\s+/g, " ")}`).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1
          }),
        ),
      ),
    ),
  )
