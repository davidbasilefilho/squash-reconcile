import { devNull } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { $ } from "bun"
import { Data, Effect } from "effect"

/** A Git command failed, or printed something the caller cannot use. */
export class GitError extends Data.TaggedError("GitError")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/**
 * A local clone and the environment every Git command in it runs with. `auth` is the environment of
 * the commands that reach the remote (fetch and push): only they carry the credential, so a program
 * Git starts while it handles a branch's tree locally never sees it.
 */
export interface GitRepo {
  readonly dir: string
  readonly env: Readonly<Record<string, string>>
  readonly auth?: Readonly<Record<string, string>>
}

/** The exit code and output of one Git command. */
export interface GitResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** The identity that authors the merge commits. */
export interface GitIdentity {
  readonly name: string
  readonly email: string
}

/**
 * The identity that authors the merge commits: the one GitHub shows for the Actions bot. The push
 * itself is made by the GitHub App through its token, so the author of a merge is not the pusher.
 */
export const botIdentity: GitIdentity = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
}

/**
 * The environment of every command: the identity, no prompt, no user or system configuration, no
 * hooks (a branch under merge is data, never code), messages in English whatever the machine's
 * language, because failures are told apart by their text, and the token as an HTTP header scoped
 * to the GitHub host so it never reaches argv, a URL or the clone's configuration.
 */
export const gitEnv = (
  identity: GitIdentity,
  token?: string,
  host = "github.com",
): Record<string, string> => {
  const config: Array<[string, string]> = [
    ["core.hooksPath", devNull],
    ["commit.gpgsign", "false"],
  ]
  if (token !== undefined)
    config.push([
      `http.https://${host}/.extraheader`,
      `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    ])
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    LANGUAGE: "C",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
  }
}

/** The extra header value of `gitEnv`, so a caller can have the log mask it. */
export const authHeaderSecret = (token: string): string =>
  Buffer.from(`x-access-token:${token}`).toString("base64")

/**
 * The inherited variables a Git child never receives. Git authenticates with the scoped header of
 * `gitEnv`, so the raw token would only let a program Git starts while it handles a branch's tree
 * read more than it needs.
 */
const withheld: ReadonlySet<string> = new Set(["RECONCILE_TOKEN"])

const inherited = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !withheld.has(name)))

/**
 * Runs `git <args>` in the clone, with the process environment minus the withheld variables and
 * then the clone's own. A non-zero exit is a result, not an error.
 */
export const git = (repo: GitRepo, args: ReadonlyArray<string>) => run(repo.dir, repo.env, args)

/** Runs `git <args>` against the remote, with the credential-carrying environment when there is one. */
const remoteGit = (repo: GitRepo, args: ReadonlyArray<string>) =>
  run(repo.dir, repo.auth ?? repo.env, args)

const run = (dir: string, env: Readonly<Record<string, string>>, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async (): Promise<GitResult> => {
      const result = await $`git -C ${dir} ${args}`
        .env({ ...inherited(), ...env })
        .quiet()
        .nothrow()
      return {
        code: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      }
    },
    catch: () => new GitError({ detail: `Cannot run git ${args[0] ?? ""}` }),
  })

/** Runs `git <args>` and returns its trimmed output; a non-zero exit fails with the output's tail. */
export const gitOut = (repo: GitRepo, args: ReadonlyArray<string>) =>
  git(repo, args).pipe(
    Effect.flatMap((result) =>
      result.code === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.fail(
            new GitError({
              detail: `git ${args[0] ?? ""} failed (${result.code}): ${`${result.stderr}${result.stdout}`.trim().slice(-400)}`,
            }),
          ),
    ),
  )

const fullSha = /^[0-9a-f]{40}$/

/** Resolves a revision expression to one object id. */
export const resolve = (repo: GitRepo, expression: string) =>
  gitOut(repo, ["rev-parse", "--verify", "--end-of-options", expression]).pipe(
    Effect.flatMap((sha) =>
      fullSha.test(sha)
        ? Effect.succeed(sha)
        : Effect.fail(new GitError({ detail: `Unexpected object id for ${expression}` })),
    ),
  )

/** The tree id of a commit. */
export const treeOf = (repo: GitRepo, commit: string) => resolve(repo, `${commit}^{tree}`)

/** Whether `ancestor` is reachable from `descendant`; an unknown object counts as not reachable. */
export const isAncestor = (repo: GitRepo, ancestor: string, descendant: string) =>
  git(repo, ["merge-base", "--is-ancestor", ancestor, descendant]).pipe(
    Effect.map((result) => result.code === 0),
  )

/** The parents of a commit, first parent first. */
export const parentsOf = (repo: GitRepo, commit: string) =>
  gitOut(repo, ["rev-list", "--parents", "-n", "1", commit]).pipe(
    Effect.map((line) => line.split(" ").slice(1)),
  )

const refspec = (name: string) => `+refs/heads/${name}:refs/remotes/origin/${name}`

const tracking = (repo: GitRepo, name: string) =>
  git(repo, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `refs/remotes/origin/${name}`,
  ]).pipe(
    Effect.flatMap((result) =>
      result.code !== 0
        ? Effect.succeed(undefined)
        : fullSha.test(result.stdout.trim())
          ? Effect.succeed(result.stdout.trim())
          : Effect.fail(new GitError({ detail: `Unexpected object id for ${name}` })),
    ),
  )

/**
 * Fetches `refs/heads/<name>` into `refs/remotes/origin/<name>`. Returns the commit, or undefined
 * when the remote has no such branch.
 */
export const fetchBranch = (repo: GitRepo, name: string) =>
  Effect.gen(function* () {
    const result = yield* remoteGit(repo, [
      "fetch",
      "--no-tags",
      "--quiet",
      "origin",
      refspec(name),
    ])
    if (result.code !== 0) {
      if (/couldn't find remote ref/i.test(result.stderr)) return undefined
      return yield* new GitError({
        detail: `git fetch ${name} failed: ${result.stderr.trim().slice(-400)}`,
      })
    }
    return yield* resolve(repo, `refs/remotes/origin/${name}`)
  })

/**
 * Fetches several branches in one round trip and returns each one's commit, or undefined for a
 * branch the remote does not have. A single fetch fails as a whole when one ref is missing, so only
 * then does it fall back to one fetch per branch.
 */
export const fetchBranches = (repo: GitRepo, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const unique = [...new Set(names)]
    const heads = new Map<string, string | undefined>()
    if (unique.length === 0) return heads
    const result = yield* remoteGit(repo, [
      "fetch",
      "--no-tags",
      "--quiet",
      "origin",
      ...unique.map(refspec),
    ])
    if (result.code === 0) {
      for (const name of unique) heads.set(name, yield* tracking(repo, name))
      return heads
    }
    if (!/couldn't find remote ref/i.test(result.stderr))
      return yield* new GitError({
        detail: `git fetch failed: ${result.stderr.trim().slice(-400)}`,
      })
    for (const name of unique) heads.set(name, yield* fetchBranch(repo, name))
    return heads
  })

/** The outcome of a merge attempt, computed from the commits alone. */
export type MergeResult =
  | { readonly _tag: "Merged"; readonly commit: string }
  | { readonly _tag: "Conflict"; readonly files: ReadonlyArray<string> }

/**
 * The path a conflict is about. Where one side has a file and the other a folder or a link, Git
 * lists the file as `<path>~<commit>`, a name that neither side has.
 */
const ownPath = (path: string, ours: string, theirs: string) =>
  path.replace(new RegExp(`~(?:${ours}|${theirs})(?:_\\d+)?$`), "")

/**
 * Runs `git merge-tree`. With `followFolders`, a file that one side added to a folder the other
 * renamed moves to the new folder. When the other side split the folder there is no single new one,
 * and Git reports a conflict in no file: then the file stays where it was added.
 */
const mergeTree = (
  repo: GitRepo,
  followFolders: boolean,
  options: ReadonlyArray<string>,
  ours: string,
  theirs: string,
) =>
  Effect.gen(function* () {
    const attempt = (renames: string) =>
      git(repo, [
        "-c",
        `merge.directoryRenames=${renames}`,
        "merge-tree",
        "--write-tree",
        "--no-messages",
        "-z",
        ...options,
        ours,
        theirs,
      ])
    if (!followFolders) return yield* attempt("conflict")
    const result = yield* attempt("true")
    const named = result.stdout.split("\0").slice(1).join("")
    return result.code === 1 && named === "" ? yield* attempt("false") : result
  })

/**
 * Merges `theirs` into `ours` with a merge commit whose parents are `ours` then `theirs`, without a
 * work tree: `git merge-tree` computes the result with the same merge algorithm as `git merge`, and
 * `git commit-tree` records it. Nothing is checked out: the clone's work tree stays empty. A
 * conflict names the conflicting paths; any other failure is an error. A file that one side added
 * to a folder the other renamed is a conflict too, as in `git merge`, unless `followFolders` moves
 * it to the new folder.
 */
export const merge = (
  repo: GitRepo,
  ours: string,
  theirs: string,
  message: string,
  { followFolders = false } = {},
) =>
  Effect.gen(function* () {
    const result = yield* mergeTree(repo, followFolders, ["--name-only"], ours, theirs)
    const [tree, ...rest] = result.stdout.split("\0")
    if (result.code === 1) {
      const paths = rest.filter((file) => file !== "")
      const files = [...new Set(paths.map((path) => ownPath(path, ours, theirs)))]
      if (files.length > 0) return { _tag: "Conflict", files } as const
    }
    if (result.code !== 0 || tree === undefined || !fullSha.test(tree))
      return yield* new GitError({
        detail: `git merge-tree failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
      })
    return { _tag: "Merged", commit: yield* commitTree(repo, tree, ours, theirs, message) } as const
  })

/** The files of a commit or tree: each path with its mode and object. */
const filesOf = (repo: GitRepo, tree: string) =>
  gitOut(repo, [
    "ls-tree",
    "-r",
    "-z",
    "--format=%(objectmode),%(objectname)%x09%(path)",
    tree,
  ]).pipe(
    Effect.map((output) => {
      const entries = output.split("\0").filter((entry) => entry !== "")
      return new Map(
        entries.map((entry) => {
          const tab = entry.indexOf("\t")
          return [entry.slice(tab + 1), entry.slice(0, tab)] as const
        }),
      )
    }),
  )

/**
 * The files `ours` changed since the two parted whose change is not in `settled`, the merge of the
 * two. A change may have moved with its file, so it counts as there when the file is there whole
 * under a new name, or when `theirs` renamed it to a name that was free and the merge changed what
 * `theirs` has there. In doubt it counts as lost, because a file too many does less harm.
 */
const lostChanges = (repo: GitRepo, ours: string, theirs: string, settled: string) =>
  Effect.gen(function* () {
    const base = yield* gitOut(repo, ["merge-base", ours, theirs])
    const before = yield* filesOf(repo, base)
    const mine = yield* filesOf(repo, ours)
    const other = yield* filesOf(repo, theirs)
    const merged = yield* filesOf(repo, settled)
    const missing = [...mine].filter(
      ([path, entry]) => before.get(path) !== entry && !merged.has(path),
    )
    if (missing.length === 0) return []
    const arrived = new Set([...merged].flatMap(([path, entry]) => (mine.has(path) ? [] : [entry])))
    // Three fields for each file: the status, the old path and the new one.
    const renames = [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      "--diff-filter=R",
      base,
      theirs,
    ]
    const fields = (yield* gitOut(repo, renames)).split("\0")
    const movedTo = new Map(
      fields.flatMap((path, index) =>
        index % 3 === 1 ? [[path, fields[index + 1] ?? ""] as const] : [],
      ),
    )
    return missing.filter(([path, entry]) => {
      if (arrived.has(entry)) return false
      const moved = movedTo.get(path) ?? ""
      return mine.has(moved) || !merged.has(moved) || merged.get(moved) === other.get(moved)
    })
  })

/** The clone with an index of its own, so a tree can be built without the clone's. */
const withIndex = (repo: GitRepo, name: string): GitRepo => ({
  ...repo,
  env: { ...repo.env, GIT_INDEX_FILE: join(repo.dir, ".git", name) },
})

/**
 * Merges `theirs` into `ours` like `merge`, but never conflicts: `ours` stays wherever the two
 * changed the same lines, one deleted what the other changed, or one put a folder or a link where
 * the other has a file. A file that `ours` changed also stays when its change would be lost, as
 * when `theirs` renamed it to a name that `ours` uses. Everything else merges as usual, with
 * `followFolders`. Returns the merge and the files that stayed for that reason.
 */
export const mergePreferOurs = (repo: GitRepo, ours: string, theirs: string, message: string) =>
  Effect.gen(function* () {
    const result = yield* mergeTree(repo, true, ["-X", "ours"], ours, theirs)
    const [tree, ...entries] = result.stdout.split("\0")
    if ((result.code !== 0 && result.code !== 1) || tree === undefined || !fullSha.test(tree))
      return yield* new GitError({
        detail: `git merge-tree failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
      })

    // What the option cannot settle: a file that only one side still has, or that both renamed. Each
    // entry is "<mode> <object> <stage>\t<path>", and stage 2 is the file as `ours` has it.
    const listed = new Set<string>()
    const kept: string[] = []
    for (const entry of entries) {
      const [, mode, object, stage, path] =
        /^(\d+) ([0-9a-f]{40}) ([123])\t(.+)$/s.exec(entry) ?? []
      if (path === undefined) continue
      listed.add(path)
      if (stage !== "2") continue
      if (path !== ownPath(path, theirs, theirs))
        return yield* new GitError({
          detail: `${ownPath(path, theirs, theirs)} has a conflict that needs a person`,
        })
      kept.push(`${mode},${object},${ownPath(path, ours, ours)}`)
    }
    if (result.code === 1 && listed.size === 0)
      return yield* new GitError({ detail: "git merge-tree reported a conflict and named no file" })
    const index = withIndex(repo, "reconcile-prefer-index")
    yield* gitOut(index, ["read-tree", tree])
    // `--replace` also drops what `theirs` has under a path that is a file in `ours`.
    for (const path of listed) yield* gitOut(index, ["update-index", "--force-remove", "--", path])
    for (const entry of kept)
      yield* gitOut(index, ["update-index", "--add", "--replace", "--cacheinfo", entry])

    const settled = yield* gitOut(index, ["write-tree"])
    const restored = yield* lostChanges(repo, ours, theirs, settled)
    for (const [path, entry] of restored)
      yield* gitOut(index, [
        "update-index",
        "--add",
        "--replace",
        "--cacheinfo",
        `${entry},${path}`,
      ])
    const final = yield* gitOut(index, ["write-tree"])
    return {
      commit: yield* commitTree(repo, final, ours, theirs, message),
      restored: restored.map(([path]) => path),
    }
  })

/** The text of a file as `commit` has it, or undefined when `commit` has no such file. */
export const textOf = (repo: GitRepo, commit: string, path: string) =>
  Effect.gen(function* () {
    const listed = yield* gitOut(repo, ["ls-tree", "--name-only", commit, "--", path])
    return listed === ""
      ? undefined
      : yield* gitOut(repo, ["cat-file", "blob", `${commit}:${path}`])
  })

/**
 * Checks `commit` out in `dir`, an empty folder, as a repository of its own that also holds
 * `other`. It does not know the clone, so a program that runs there cannot reach the clone's
 * configuration, which `git push` reads together with the credential.
 */
export const checkOutIn = (repo: GitRepo, dir: string, commit: string, other: string) =>
  Effect.gen(function* () {
    const files: GitRepo = { dir, env: repo.env }
    const source = pathToFileURL(repo.dir).href
    yield* gitOut(files, ["init", "--quiet"])
    yield* gitOut(files, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--depth=1",
      source,
      commit,
      other,
    ])
    yield* gitOut(files, ["checkout", "--quiet", "--detach", commit])
  })

/**
 * The commit `commit` with the files of `dir`, which `checkOutIn` filled, in place of its own.
 * Submodules stay as they are in `commit`.
 */
export const commitFilesOf = (repo: GitRepo, dir: string, commit: string) =>
  Effect.gen(function* () {
    const index = withIndex(repo, "reconcile-files-index")
    yield* gitOut(index, ["read-tree", commit])
    const files: GitRepo = {
      dir,
      env: { ...index.env, GIT_DIR: join(repo.dir, ".git"), GIT_WORK_TREE: dir },
    }
    // Not in a submodule: there `git add` starts `git status`, which can run a program that the
    // submodule's own configuration names.
    const submodules = (yield* gitOut(index, ["ls-files", "--stage", "-z"]))
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => `:(exclude,literal)${entry.slice(entry.indexOf("\t") + 1)}`)
    yield* gitOut(files, ["add", "--all", "--", ".", ...submodules])
    const tree = yield* gitOut(index, ["write-tree"])
    const [first, second] = yield* parentsOf(repo, commit)
    if (first === undefined || second === undefined)
      return yield* new GitError({ detail: `${commit} is not a merge` })
    const message = yield* gitOut(repo, ["log", "-1", "--format=%B", commit])
    return yield* commitTree(repo, tree, first, second, message)
  })

/** A merge commit of `ours` and `theirs`, in that order, that keeps `ours`' tree: `-s ours`. */
export const mergeOurs = (repo: GitRepo, ours: string, theirs: string, message: string) =>
  Effect.gen(function* () {
    const tree = yield* treeOf(repo, ours)
    return yield* commitTree(repo, tree, ours, theirs, message)
  })

const commitTree = (repo: GitRepo, tree: string, first: string, second: string, message: string) =>
  gitOut(repo, ["commit-tree", tree, "-p", first, "-p", second, "-m", message]).pipe(
    Effect.flatMap((sha) =>
      fullSha.test(sha)
        ? Effect.succeed(sha)
        : Effect.fail(new GitError({ detail: "git commit-tree printed no commit id" })),
    ),
  )

/** The outcome of a push. */
export type PushResult =
  | { readonly _tag: "Pushed" }
  | { readonly _tag: "Raced"; readonly detail: string }
  | { readonly _tag: "Protected"; readonly detail: string }
  | { readonly _tag: "Refused"; readonly detail: string }

/**
 * Pushes `commit` to `refs/heads/<branch>` only while the branch is exactly `expected`, the commit
 * the merge was built on, and only as a fast-forward of it: the lease makes the server's update of
 * the ref conditional on `expected`, so a branch that moved in any direction since, forward or
 * back, is `Raced` and the caller decides again, and `commit` must descend from `expected`, so
 * nothing is ever overwritten. A protected branch or a refused workflow file is reported as such
 * rather than as a crash.
 */
export const push = (repo: GitRepo, commit: string, branch: string, expected: string) =>
  Effect.gen(function* () {
    if (!fullSha.test(expected) || !(yield* isAncestor(repo, expected, commit)))
      return yield* new GitError({
        detail: `${commit} is not a fast-forward of ${expected}; not pushing it to ${branch}`,
      })
    const result = yield* remoteGit(repo, [
      "push",
      "--quiet",
      "--porcelain",
      `--force-with-lease=refs/heads/${branch}:${expected}`,
      "origin",
      `${commit}:refs/heads/${branch}`,
    ])
    if (result.code === 0) return { _tag: "Pushed" } as const
    // Classify on the whole output: the reason is not always in its last lines.
    const output = `${result.stderr}\n${result.stdout}`.trim()
    // One line, so no output of the remote can start a workflow command in the log.
    const detail = output.slice(-400).replace(/\s+/g, " ")
    if (
      /non-fast-forward|fetch first|stale info|already exists|cannot lock ref|failed to update ref|but expected/i.test(
        output,
      )
    )
      return { _tag: "Raced", detail } as const
    if (/GH006|GH013|protected branch|repository rule violations/i.test(output))
      return { _tag: "Protected", detail } as const
    return { _tag: "Refused", detail } as const
  })
