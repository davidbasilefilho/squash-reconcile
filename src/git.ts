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
const withheld: ReadonlySet<string> = new Set(["RECONCILE_TOKEN", "UPDATE_FORK_TOKEN"])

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

/** Runs `git <args>` in the clone with `stdin` passed on standard input. */
export const gitInput = (repo: GitRepo, args: ReadonlyArray<string>, stdin: string | Uint8Array) =>
  Effect.tryPromise({
    try: async (): Promise<GitResult> => {
      const input = typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin
      const child = Bun.spawn(["git", "-C", repo.dir, ...args], {
        env: { ...inherited(), ...repo.env },
        stdin: input,
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { code, stdout, stderr }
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

/** A branch advertised by a remote, with its commit id. */
export interface RemoteHead {
  readonly name: string
  readonly sha: string
}

/**
 * Lists every branch head advertised by `origin` without downloading objects, using the
 * credential-carrying environment when there is one.
 */
export const listRemoteHeads = (repo: GitRepo) =>
  remoteGit(repo, ["ls-remote", "--heads", "origin"]).pipe(
    Effect.flatMap((result) => {
      if (result.code !== 0)
        return Effect.fail(
          new GitError({
            detail: `git ls-remote failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
          }),
        )
      const heads: RemoteHead[] = []
      for (const line of result.stdout.split("\n")) {
        const [, sha, name] = /^([0-9a-f]{40})\trefs\/heads\/(.+)$/.exec(line) ?? []
        if (sha !== undefined && name !== undefined) heads.push({ name, sha })
      }
      return Effect.succeed(heads)
    }),
  )

/**
 * Fetches `refspecs` from `remote` without credentials, even when the clone carries `auth` for
 * `origin`. With `partial`, asks the remote for a blobless fetch so large repositories stay small.
 */
export const fetchRemoteRefs = (
  repo: GitRepo,
  remote: string,
  refspecs: ReadonlyArray<string>,
  options?: { readonly partial?: boolean },
) =>
  gitOut(repo, [
    "fetch",
    ...(options?.partial === true ? ["--filter=blob:none"] : []),
    "--no-tags",
    "--quiet",
    remote,
    ...refspecs,
  ]).pipe(Effect.asVoid)

/** The outcome of a merge attempt, computed from the commits alone. */
export type MergeResult =
  | { readonly _tag: "Merged"; readonly commit: string }
  | { readonly _tag: "Conflict"; readonly files: ReadonlyArray<string> }

/** The outcome of computing a merged tree without creating a commit. */
export type MergeTreeResult =
  | { readonly _tag: "Merged"; readonly tree: string }
  | { readonly _tag: "Conflict"; readonly files: ReadonlyArray<string> }

/**
 * The path a conflict is about. Where one side has a file and the other a folder or a link, Git
 * lists the file as `<path>~<commit>`, a name that neither side has.
 */
const ownPath = (path: string, ours: string, theirs: string) =>
  path.replace(new RegExp(`~(?:${ours}|${theirs})(?:_\\d+)?$`), "")

/**
 * Computes the three-way merge tree of `theirs` onto `ours` relative to an explicit `base` tree or
 * commit, without a work tree or a commit. A conflict names the conflicting paths.
 */
export const mergeWithBase = (repo: GitRepo, base: string, ours: string, theirs: string) =>
  Effect.gen(function* () {
    const result = yield* git(repo, [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      `--merge-base=${base}`,
      ours,
      theirs,
    ])
    const [tree, ...rest] = result.stdout.split("\0")
    if (result.code === 1) {
      const paths = rest.filter((file) => file !== "")
      const files = [...new Set(paths.map((path) => ownPath(path, ours, theirs)))]
      if (files.length > 0) return { _tag: "Conflict", files } as const satisfies MergeTreeResult
    }
    if (result.code !== 0 || tree === undefined || !fullSha.test(tree))
      return yield* new GitError({
        detail: `git merge-tree failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
      })
    return { _tag: "Merged", tree } as const satisfies MergeTreeResult
  })

/**
 * Merges `theirs` into `ours` with a merge commit whose parents are `ours` then `theirs`, without a
 * work tree: `git merge-tree` computes the result with the same merge algorithm as `git merge`, and
 * `git commit-tree` records it. Nothing is checked out: the clone's work tree stays empty. A
 * conflict names the conflicting paths; any other failure is an error.
 */
export const merge = (repo: GitRepo, ours: string, theirs: string, message: string) =>
  Effect.gen(function* () {
    const result = yield* git(repo, [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      ours,
      theirs,
    ])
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

/** A file of a tree. */
interface TreeFile {
  readonly mode: string
  readonly object: string
}

/** The files of a commit or tree, by path. */
const filesOf = (repo: GitRepo, tree: string) =>
  gitOut(repo, ["ls-tree", "-r", "-z", tree]).pipe(
    Effect.map((output) => {
      const files = new Map<string, TreeFile>()
      for (const entry of output.split("\0")) {
        // "<mode> <type> <object>\t<path>"
        const [, mode, object, path] = /^(\d+) \w+ ([0-9a-f]{40})\t(.+)$/s.exec(entry) ?? []
        if (mode !== undefined && object !== undefined && path !== undefined)
          files.set(path, { mode, object })
      }
      return files
    }),
  )

const sameFile = (one: TreeFile | undefined, other: TreeFile | undefined) =>
  one?.mode === other?.mode && one?.object === other?.object

/** What two commits have, what they had when they parted, and the files `theirs` renamed since. */
const sidesOf = (repo: GitRepo, ours: string, theirs: string) =>
  Effect.gen(function* () {
    const base = yield* gitOut(repo, ["merge-base", ours, theirs])
    // Three fields for each file: the status, the old path and the new one.
    const list = ["--name-status", "-z", "--find-renames", "--diff-filter=R", base, theirs]
    const fields = (yield* gitOut(repo, ["diff", ...list])).split("\0")
    const moves = new Map<string, string>()
    for (let index = 1; index + 1 < fields.length; index += 3)
      moves.set(fields[index] ?? "", fields[index + 1] ?? "")
    return {
      before: yield* filesOf(repo, base),
      mine: yield* filesOf(repo, ours),
      other: yield* filesOf(repo, theirs),
      moves,
    }
  })

type Sides = Effect.Success<ReturnType<typeof sidesOf>>

/** The empty file, which Git knows in every repository. */
const emptyObject = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"

/**
 * The files whose change by `ours` is not in `merged`, a merge of the two. Git guesses which files
 * were renamed, and a wrong guess drops a change without a conflict. A changed file may have moved:
 * then it is there whole under a new name, or merged into the name `theirs` gave it. Any doubt
 * counts as a change that is missing.
 */
const lostChanges = (repo: GitRepo, sides: Sides, merged: ReadonlyMap<string, TreeFile>) =>
  Effect.gen(function* () {
    const { before, mine, other, moves } = sides
    const isThere = (path: string, file: TreeFile) =>
      Effect.gen(function* () {
        const stays = merged.has(path)
        // A file that `theirs` has as it is says nothing about the one of `ours`.
        const movedWhole = [...merged].some(
          ([name, found]) =>
            !mine.has(name) && sameFile(found, file) && !sameFile(found, other.get(name)),
        )
        if (movedWhole) return true
        // A file that both added has no older version, so both started from nothing.
        const old = before.get(path) ?? (stays ? { ...file, object: emptyObject } : undefined)
        const name = stays ? path : (moves.get(path) ?? "")
        const found = merged.get(name)
        if (old === undefined || found === undefined || (!stays && mine.has(name))) return false
        if (file.mode !== old.mode && file.mode !== found.mode) return false
        // Merging the change into the file once more alters nothing only when it is already there.
        const again = yield* git(repo, [
          "merge-file",
          "--object-id",
          "--quiet",
          file.object,
          old.object,
          found.object,
        ])
        return again.code === 0 && again.stdout.trim() === found.object
      })
    const lost: string[] = []
    for (const [path, file] of mine) {
      if (sameFile(file, before.get(path)) || sameFile(file, merged.get(path))) continue
      const mergedHere = merged.has(path) && !sameFile(merged.get(path), other.get(path))
      if (!mergedHere && !(yield* isThere(path, file))) lost.push(path)
    }
    return lost
  })

/**
 * The files that a rename by `theirs` took from `ours` or gave back to it with no conflict of their
 * own: one whose new name `ours` uses for another file, and one that `ours` had deleted.
 */
const splitRenames = (
  { mine, other, moves }: Sides,
  merged: ReadonlyMap<string, TreeFile>,
): ReadonlyArray<string> =>
  [...moves].flatMap(([from, to]) => {
    const arrived = merged.has(to) && !mine.has(to)
    if (!mine.has(from)) return arrived ? [to] : []
    // It may have arrived elsewhere, in a folder that `ours` renamed.
    const elsewhere = [...merged].some(
      ([name, found]) => !mine.has(name) && found.object === other.get(to)?.object,
    )
    return merged.has(from) || arrived || elsewhere ? [] : [from]
  })

/** The clone with an index of its own, so a tree can be built without the clone's. */
const withIndex = (repo: GitRepo, name: string): GitRepo => ({
  ...repo,
  env: { ...repo.env, GIT_INDEX_FILE: join(repo.dir, ".git", name) },
})

/**
 * The tree of `theirs` merged into `ours` where `ours` stays on a conflict, and the files in
 * conflict. With `renames`, a change follows a file or a folder to the name the other side gave it.
 * Without, each path is merged by itself, so a file `ours` changed is always still there.
 */
const settle = (repo: GitRepo, ours: string, theirs: string, renames: boolean) =>
  Effect.gen(function* () {
    const mergeTree = (folders: boolean, options: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const result = yield* git(repo, [
          "-c",
          `merge.directoryRenames=${folders}`,
          "merge-tree",
          "--write-tree",
          "--no-messages",
          "-z",
          ...(renames ? [] : ["-X", "no-renames"]),
          ...options,
          ours,
          theirs,
        ])
        const [tree, ...entries] = result.stdout.split("\0")
        if (![0, 1].includes(result.code) || tree === undefined || !fullSha.test(tree))
          return yield* new GitError({
            detail: `git merge-tree failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
          })
        return { clean: result.code === 0, tree, entries: entries.filter((entry) => entry !== "") }
      })
    const names = ["--name-only"]
    let folders = renames
    let plain = yield* mergeTree(folders, names)
    // A folder that `ours` split has no single new name for what `theirs` added to it. Git then
    // reports a conflict in no file, and the added file stays where it is.
    if (!plain.clean && plain.entries.length === 0 && folders) {
      folders = false
      plain = yield* mergeTree(folders, names)
    }
    if (plain.clean) return { tree: plain.tree, files: [] }
    const files = [...new Set(plain.entries.map((path) => ownPath(path, ours, theirs)))]
    if (files.length === 0)
      return yield* new GitError({ detail: "git merge-tree reported a conflict and named no file" })

    // What `-X ours` cannot settle: a file that only one side still has, or that both renamed. Each
    // entry is "<mode> <object> <stage>\t<path>", and stage 2 is the file as `ours` has it.
    const settled = yield* mergeTree(folders, ["-X", "ours"])
    const listed = new Set<string>()
    const kept: string[] = []
    for (const entry of settled.entries) {
      const [, mode, object, stage, path] =
        /^(\d+) ([0-9a-f]{40}) ([123])\t(.+)$/s.exec(entry) ?? []
      if (path === undefined) continue
      listed.add(path)
      if (stage === "2") kept.push(`${mode},${object},${ownPath(path, ours, theirs)}`)
    }
    const index = withIndex(repo, "reconcile-prefer-index")
    yield* gitOut(index, ["read-tree", settled.tree])
    // `--replace` also drops what `theirs` has under a path that is a file in `ours`.
    for (const path of listed) yield* gitOut(index, ["update-index", "--force-remove", "--", path])
    for (const entry of kept)
      yield* gitOut(index, ["update-index", "--add", "--replace", "--cacheinfo", entry])
    return { tree: yield* gitOut(index, ["write-tree"]), files }
  })

/**
 * Merges `theirs` into `ours` like `merge`, but never conflicts: where both changed the same lines,
 * or the same file in ways that exclude each other, `ours` stays. Returns the merge and the files
 * where that happened, with those that such a choice took away or brought back. No change of `ours`
 * is lost: when following renames would drop one, the merge is made without them.
 */
export const mergePreferOurs = (repo: GitRepo, ours: string, theirs: string, message: string) =>
  Effect.gen(function* () {
    const sides = yield* sidesOf(repo, ours, theirs)
    let settled = yield* settle(repo, ours, theirs, true)
    let merged = yield* filesOf(repo, settled.tree)
    if ((yield* lostChanges(repo, sides, merged)).length > 0) {
      settled = yield* settle(repo, ours, theirs, false)
      merged = yield* filesOf(repo, settled.tree)
      const lost = yield* lostChanges(repo, sides, merged)
      if (lost.length > 0)
        return yield* new GitError({
          detail: `Merging ${theirs} would lose what changed in ${lost.slice(0, 10).join(", ")}`,
        })
    }
    const commit = yield* commitTree(repo, settled.tree, ours, theirs, message)
    const files = [...new Set([...settled.files, ...splitRenames(sides, merged)])].sort()
    return { commit, files }
  })

/** The text of a file as `commit` has it, or undefined when it has no regular file there. */
export const textOf = (repo: GitRepo, commit: string, path: string) =>
  Effect.gen(function* () {
    const file = (yield* filesOf(repo, commit)).get(path)
    if (file === undefined || !file.mode.startsWith("100")) return undefined
    return yield* gitOut(repo, ["cat-file", "blob", file.object])
  })

/** The raw bytes of a blob object, preserved without text decoding. */
export const blobBytes = (repo: GitRepo, object: string) =>
  Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn(["git", "-C", repo.dir, "cat-file", "blob", object], {
        env: { ...inherited(), ...repo.env },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [bytes, stderr, code] = await Promise.all([
        new Response(child.stdout).bytes(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      if (code !== 0) throw new Error(stderr.trim().slice(-400) || `exit ${code}`)
      return bytes
    },
    catch: (cause) =>
      new GitError({
        detail: `git cat-file failed for ${object}: ${cause instanceof Error ? cause.message : "unreadable blob"}`,
      }),
  })

/** Stores `bytes` in the clone's object database as a blob and returns its object id. */
export const hashObject = (repo: GitRepo, bytes: Uint8Array) =>
  gitInput(repo, ["hash-object", "-w", "--stdin"], bytes).pipe(
    Effect.flatMap((result) => {
      const sha = result.stdout.trim()
      if (result.code === 0 && fullSha.test(sha)) return Effect.succeed(sha)
      return Effect.fail(
        new GitError({
          detail: `git hash-object failed (${result.code}): ${result.stderr.trim().slice(-400)}`,
        }),
      )
    }),
  )

/** One path that changed between two trees or commits. */
export interface TreeChange {
  readonly status: string
  readonly mode: string
  readonly object: string
  readonly path: string
}

/** The raw path changes between `from` and `to`, without rename detection. */
export const diffTreeRaw = (repo: GitRepo, from: string, to: string) =>
  git(repo, ["diff-tree", "-r", "--no-renames", "--raw", "-z", from, to]).pipe(
    Effect.flatMap((result) => {
      if (result.code !== 0)
        return Effect.fail(
          new GitError({
            detail: `git diff-tree failed (${result.code}): ${`${result.stderr}${result.stdout}`.trim().slice(-400)}`,
          }),
        )
      if (result.stdout === "") return Effect.succeed<ReadonlyArray<TreeChange>>([])
      const parts = result.stdout.split("\0")
      const changes: TreeChange[] = []
      for (let index = 0; index + 1 < parts.length; index += 2) {
        const header = parts[index] ?? ""
        const path = parts[index + 1] ?? ""
        const match = /^:\d{6} (\d{6}) [0-9a-f]{40} ([0-9a-f]{40}) ([A-Z])$/.exec(header)
        if (match !== null && path !== "")
          changes.push({
            mode: match[1] ?? "",
            object: match[2] ?? "",
            status: match[3] ?? "",
            path,
          })
      }
      return Effect.succeed<ReadonlyArray<TreeChange>>(changes)
    }),
  )

/** A regular file entry to write into a tree. */
export interface TreeEntry {
  readonly path: string
  readonly mode: "100644" | "100755"
  readonly object: string
}

/**
 * Builds a tree from `baseCommit` with `deleted` paths removed and `files` added or replaced, using
 * a private index and no work tree.
 */
export const applyTreeFiles = (
  repo: GitRepo,
  baseCommit: string,
  files: ReadonlyArray<TreeEntry>,
  deleted: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const index = withIndex(repo, "reconcile-apply-index")
    yield* gitOut(index, ["read-tree", baseCommit])
    if (deleted.length > 0) {
      const removed = yield* gitInput(
        index,
        ["update-index", "--force-remove", "-z", "--stdin"],
        `${deleted.join("\0")}\0`,
      )
      if (removed.code !== 0)
        return yield* new GitError({
          detail: `git update-index --force-remove failed (${removed.code}): ${removed.stderr.trim().slice(-400)}`,
        })
    }
    if (files.length > 0) {
      const lines = files.map((file) => `${file.mode} ${file.object}\t${file.path}\0`).join("")
      const updated = yield* gitInput(
        index,
        ["update-index", "--replace", "-z", "--index-info"],
        lines,
      )
      if (updated.code !== 0)
        return yield* new GitError({
          detail: `git update-index --index-info failed (${updated.code}): ${updated.stderr.trim().slice(-400)}`,
        })
    }
    return yield* gitOut(index, ["write-tree"])
  })

/**
 * Checks `commit` out in `dir`, an empty folder, as a repository of its own that also holds
 * `others`. It does not know the clone, so a program that runs there cannot reach the clone's
 * configuration, which `git push` reads together with the credential.
 */
export const checkOutIn = (
  repo: GitRepo,
  dir: string,
  commit: string,
  ...others: ReadonlyArray<string>
) =>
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
      ...others,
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

/**
 * The tree of `commit` without the files matching `patterns`, evaluated in order in the syntax of
 * `Bun.Glob` where a leading `!` keeps matching files again. Runs in a temporary index so no work
 * tree is checked out.
 */
export const treeWithout = (repo: GitRepo, commit: string, patterns: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (patterns.length === 0) return yield* treeOf(repo, commit)
    const rules = patterns.map((pattern) => {
      const negate = pattern.startsWith("!")
      return { negate, glob: new Bun.Glob(negate ? pattern.slice(1) : pattern) }
    })
    const output = yield* gitOut(repo, ["ls-tree", "-r", "-z", "--name-only", commit])
    const excluded = output.split("\0").filter((path) => {
      if (path === "") return false
      let drop = false
      for (const rule of rules) if (rule.glob.match(path)) drop = !rule.negate
      return drop
    })
    if (excluded.length === 0) return yield* treeOf(repo, commit)
    const index = withIndex(repo, "update-fork-prune-index")
    yield* gitOut(index, ["read-tree", commit])
    const removed = yield* Effect.tryPromise({
      try: async (): Promise<GitResult> => {
        const stdin = Buffer.from(excluded.map((path) => `${path}\0`).join(""))
        const result =
          await $`git -C ${index.dir} update-index -z --force-remove --stdin < ${stdin}`
            .env({ ...inherited(), ...index.env })
            .quiet()
            .nothrow()
        return {
          code: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        }
      },
      catch: () => new GitError({ detail: "Cannot run git update-index" }),
    })
    if (removed.code !== 0)
      return yield* new GitError({
        detail: `git update-index failed (${removed.code}): ${removed.stderr.trim().slice(-400)}`,
      })
    return yield* gitOut(index, ["write-tree"])
  })

/** Optional author and committer fields overriding the clone's identity for one commit. */
export interface CommitMeta {
  readonly authorName?: string
  readonly authorEmail?: string
  readonly authorDate?: string
  readonly committerDate?: string
}

/**
 * Records a commit object for `tree` with the given `parents`, `message` and optional author and
 * committer metadata, without moving any branch or touching a work tree.
 */
export const commitTreeWith = (
  repo: GitRepo,
  tree: string,
  parents: ReadonlyArray<string>,
  message: string,
  meta?: CommitMeta,
) => {
  const override: Record<string, string> = {}
  if (meta?.authorName !== undefined) override["GIT_AUTHOR_NAME"] = meta.authorName
  if (meta?.authorEmail !== undefined) override["GIT_AUTHOR_EMAIL"] = meta.authorEmail
  if (meta?.authorDate !== undefined) override["GIT_AUTHOR_DATE"] = meta.authorDate
  if (meta?.committerDate !== undefined) override["GIT_COMMITTER_DATE"] = meta.committerDate
  const args = ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message]
  return run(repo.dir, { ...repo.env, ...override }, args).pipe(
    Effect.flatMap((result) => {
      if (result.code !== 0)
        return Effect.fail(
          new GitError({
            detail: `git commit-tree failed (${result.code}): ${`${result.stderr}${result.stdout}`.trim().slice(-400)}`,
          }),
        )
      const sha = result.stdout.trim()
      return fullSha.test(sha)
        ? Effect.succeed(sha)
        : Effect.fail(new GitError({ detail: "git commit-tree printed no commit id" }))
    }),
  )
}

/** Creates a merge commit with tree `tree`, parents `first` then `second`, and message `message`. */
export const commitTree = (
  repo: GitRepo,
  tree: string,
  first: string,
  second: string,
  message: string,
) =>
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

const classifyPush = (result: GitResult): PushResult => {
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
}

/**
 * Creates `refs/heads/<branch>` at `commit` only while no such branch exists on `origin`: the empty
 * lease makes the server refuse if another run created the branch first, so nothing is ever
 * overwritten.
 */
export const createBranch = (repo: GitRepo, commit: string, branch: string) =>
  remoteGit(repo, [
    "push",
    "--quiet",
    "--porcelain",
    `--force-with-lease=refs/heads/${branch}:`,
    "origin",
    `${commit}:refs/heads/${branch}`,
  ]).pipe(Effect.map(classifyPush))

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
    return classifyPush(result)
  })
