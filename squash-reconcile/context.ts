import { Data, Effect } from "effect"

import { isPlainBranch } from "../src/action.ts"
import { GitError, gitInput, type GitRepo } from "../src/git.ts"
import { type ApiError, type GitHubApi, type Pull } from "../src/github.ts"
import { fillTemplate } from "../src/template.ts"

/** A reconciliation cannot proceed safely; the run fails so a person looks at it. */
export class ReconcileError extends Data.TaggedError("ReconcileError")<{
  readonly detail: string
}> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** Every way a reconciliation step can fail. */
export type Failure = ReconcileError | GitError | ApiError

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

/** Default template for the merge that brings the release branch back into its source. */
export const defaultReleaseMergeMessage =
  "chore: reconcile {from} into {into} after the release squash (#{number})"
/** Default template for merges that bring the stabilization branch into the integration branch. */
export const defaultStabilizationMergeMessage = "chore: reconcile {from} into {into} (#{number})"
/** Default template for merges that bring a base branch into an open pull request. */
export const defaultPullMergeMessage = "Merge branch '{from}' into {into}"

/** Customizable merge commit messages and pull request comment templates. */
export interface Texts {
  readonly releaseMergeMessage?: string
  readonly stabilizationMergeMessage?: string
  readonly pullMergeMessage?: string
  readonly conflictComment?: string
  readonly keptComment?: string
  readonly buildFailedNote?: string
}

/** What a reconciliation needs: the clone, GitHub, the branches and the link back to the run. */
export interface Context {
  readonly repository: string
  readonly repo: GitRepo
  readonly api: GitHubApi
  readonly branches: Branches
  /** Glob patterns of pull request branches that are never updated, matched with `Bun.Glob`. */
  readonly skip: ReadonlyArray<string>
  /** When true, pull requests conflicting only in `linguist-generated` files are queued to rebuild. */
  readonly rebuildGenerated?: boolean
  readonly runUrl?: string
  /** Custom merge commit messages and pull request comments; unset fields keep the defaults. */
  readonly texts?: Texts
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

/** An open pull request whose only conflicts are in files marked `linguist-generated`. */
export interface RebuildTarget {
  readonly number: number
  readonly base: string
  readonly baseSha: string
  readonly branch: string
  readonly headSha: string
}

/** What happened to one open pull request. */
export interface PullOutcome {
  readonly number: number
  readonly branch: string
  readonly result:
    | "up-to-date"
    | "mergeable"
    | "merged"
    | "ours"
    | "rebuild"
    | "rebuilt"
    | "conflict"
    | "conflict-known"
    | "skipped"
    | "failed"
  readonly detail: string
  readonly rebuild?: RebuildTarget
}

/** The branches a release can come from: the stabilization branch, when there is one, comes first. */
export const releaseSources = ({ integration, stabilization }: Branches) =>
  stabilization === undefined ? [integration] : [stabilization, integration]

/**
 * Why a pull request is left alone, or undefined when it is a same-repository pull request into
 * `targetBranch` whose branch may be updated.
 */
export const ineligible = (
  ctx: Context,
  pull: Pull,
  targetBranch = ctx.branches.integration,
): string | undefined => {
  const { release, integration, stabilization } = ctx.branches
  const branch = pull.head.ref
  if (pull.state !== "open" || pull.base.ref !== targetBranch)
    return `not an open pull request into ${targetBranch}`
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
 * The files of `files` that a person wrote: all but those `.gitattributes` marks as
 * `linguist-generated`, the mark GitHub reads too. A build writes those again, so whose lines they
 * kept says nothing to a reader.
 */
export const writtenFiles = (repo: GitRepo, commit: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (files.length === 0) return files
    const result = yield* gitInput(
      repo,
      ["check-attr", `--source=${commit}`, "--stdin", "-z", "linguist-generated"],
      `${files.join("\0")}\0`,
    )
    if (result.code !== 0)
      return yield* new GitError({
        detail: `git check-attr failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
      })
    // Three fields for each file: its path, the attribute and the value.
    const fields = result.stdout.split("\0")
    return files.filter((_, index) => !/^(set|true)$/.test(fields[index * 3 + 2] ?? ""))
  })

/**
 * The files of `files` that a rebuild may not change: those a person wrote and, whatever their
 * mark, those under `.github/`. A workflow there runs with the secrets of the repository, so one
 * that a build made could give code of a pull request, or of a package it installs, more than the
 * build has.
 */
export const notRebuildable = (repo: GitRepo, commit: string, files: ReadonlyArray<string>) =>
  writtenFiles(repo, commit, files).pipe(
    Effect.map((written) => {
      const byPerson = new Set(written)
      return files.filter((path) => byPerson.has(path) || /^\.github(?:\/|$)/i.test(path))
    }),
  )

const project = "[squash-reconcile](https://github.com/davidbasilefilho/worker-app)"

/** The closing line of every comment posted by the action. */
export const footer = (ctx: Context) =>
  ctx.runUrl === undefined
    ? `Posted by ${project}.`
    : `Posted by ${project} in [this run](${ctx.runUrl}).`

/**
 * The hidden marker of the conflict comment: it covers the conflicting files and the branch tip, so
 * a rerun on the same branch does not post again, while a branch the author pushed to and that
 * conflicts again gets a new comment.
 */
export const conflictMarker = (tip: string, files: ReadonlyArray<string>) => {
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

/**
 * Makes a branch or file name safe to place inside a comment: replaces backticks, control
 * characters and DEL with `?`, and caps the length so comments stay readable and bounded.
 */
export const safeName = (name: string) => {
  const chars = Array.from(name, (char) =>
    char === "`" || char < " " || char === "\u007f" ? "?" : char,
  )
  return chars.length > maxShownName
    ? `${chars.slice(0, maxShownName).join("")}...`
    : chars.join("")
}

/** Formats the message of the merge commit that brings the release branch back into its source. */
export const releaseMergeMessage = (ctx: Context, from: string, into: string, number: number) =>
  fillTemplate(ctx.texts?.releaseMergeMessage ?? defaultReleaseMergeMessage, {
    from,
    into,
    number: String(number),
  })

/** Removes `{number}` together with optional `#`, wrapping parentheses and preceding spaces. */
export const withoutNumber = (template: string) =>
  template.replace(/[ \t]*(?:\(#?\{number\}\)|#?\{number\})/g, "")

/**
 * Formats the message of a merge commit that brings the stabilization branch into the integration
 * branch. When `number` is omitted (a merge commit without a pull request), `{number}` is removed
 * along with optional `#`, parentheses and preceding spaces.
 */
export const stabilizationMergeMessage = (
  ctx: Context,
  from: string,
  into: string,
  number?: number,
) => {
  const template = ctx.texts?.stabilizationMergeMessage ?? defaultStabilizationMergeMessage
  return fillTemplate(number === undefined ? withoutNumber(template) : template, {
    from,
    into,
    number: number === undefined ? "" : String(number),
  })
}

/** Formats the message of a merge commit that brings a base branch into an open pull request. */
export const pullMergeMessage = (
  template: string | undefined,
  from: string,
  into: string,
  number: number,
) =>
  fillTemplate(template ?? defaultPullMergeMessage, {
    from,
    into,
    number: String(number),
  })

/** Formats the line added to a conflict comment when the automatic build failed. */
export const buildFailedNote = (ctx: Context) => {
  const template = ctx.texts?.buildFailedNote
  if (template !== undefined) return fillTemplate(template, { run: ctx.runUrl ?? "" })
  return ctx.runUrl === undefined
    ? "The automatic build of the generated files failed."
    : `The automatic build of the generated files failed in [this run](${ctx.runUrl}).`
}

/** Formats a singular/plural count for comments. */
export const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

/**
 * The files as a Markdown list with one entry per folder, so a long path is written once. The
 * folders with the fewest files come first: a file someone wrote is not lost under a folder of
 * generated ones.
 */
export const listByFolder = (files: ReadonlyArray<string>) => {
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
  targetBranch = ctx.branches.integration,
  note?: string,
) => {
  const safeBase = safeName(targetBranch)
  const safeBranch = safeName(branch)
  const template = ctx.texts?.conflictComment
  if (template !== undefined) {
    const body = fillTemplate(template, {
      base: safeBase,
      branch: safeBranch,
      count: String(files.length),
      files: listByFolder(files).join("\n"),
      run: ctx.runUrl ?? "",
      note: note ?? "",
    })
    return `${body}\n${marker}`
  }
  return [
    `### This pull request conflicts with \`${safeBase}\``,
    "",
    `Both changed the same parts of **${countOf(files.length, "file")}**. Your branch is as you left it.`,
    ...(note === undefined ? [] : ["", note]),
    "",
    ...listByFolder(files),
    "",
    "**To fix it**, run this, resolve the conflicts, then commit and push:",
    "",
    "```sh",
    "git fetch origin",
    `git switch ${safeBranch}`,
    `git merge origin/${safeBase}`,
    "```",
    "",
    footer(ctx),
    marker,
  ].join("\n")
}
