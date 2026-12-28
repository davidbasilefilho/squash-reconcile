import { constants } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve as resolvePath } from "node:path"

import { Effect, Schema } from "effect"

import { isPlainBranch, showInLog, Usage } from "../src/action.ts"
import {
  applyTreeFiles,
  blobBytes,
  checkOutIn,
  commitFilesOf,
  commitTree,
  diffTreeRaw,
  fetchBranch,
  fetchBranches,
  GitError,
  gitOut,
  type GitRepo,
  hashObject,
  isAncestor,
  merge,
  mergePreferOurs,
  push,
  resolve,
  type TreeEntry,
} from "../src/git.ts"
import {
  buildFailedNote,
  conflictComment,
  conflictMarker,
  type Context,
  type Failure,
  ineligible,
  type PullOutcome,
  pullMergeMessage,
  notRebuildable,
  type RebuildTarget,
  ReconcileError,
  releaseSources,
  setupDocs,
} from "./context.ts"

const fail = (detail: string) => Effect.fail(new ReconcileError({ detail }))

const fullSha = /^[0-9a-f]{40}$/
const sha256Hex = /^[0-9a-f]{64}$/
const maxManifestBytes = 20 * 1024 * 1024
const maxBlobBytes = 100 * 1024 * 1024
const maxManifestFiles = 10_000
const maxRebuildTargets = 256

/**
 * Environment variables withheld from `build-command`: all action inputs, GitHub step files and
 * tokens, Actions runtime variables, and anything whose name ends in `TOKEN`.
 */
export const withheldBuildEnv =
  /^(RECONCILE_.*|GITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY|TOKEN)|ACTIONS_.*|.*TOKEN)$/i

const validEnvName = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The artifact name used to hand one pull request's built files from `build` to `push`. */
export const artifactName = (number: number) => `squash-reconcile-pr-${number}`

/** The folder under `tempRoot` (`RUNNER_TEMP`) where `build` writes and `push` reads artifacts. */
export const buildDirFor = (tempRoot: string) => join(tempRoot, "squash-reconcile-built")

/** Schema for one pull request queued for a generated-file rebuild. */
export const RebuildTargetSchema = Schema.Struct({
  number: Schema.Int,
  base: Schema.String,
  baseSha: Schema.String,
  branch: Schema.String,
  headSha: Schema.String,
})

const ManifestFileSchema = Schema.Struct({
  path: Schema.String,
  mode: Schema.Literals(["100644", "100755"]),
  sha256: Schema.String,
})

const ManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  number: Schema.Int,
  base: Schema.String,
  baseSha: Schema.String,
  branch: Schema.String,
  headSha: Schema.String,
  files: Schema.Array(ManifestFileSchema),
  deleted: Schema.Array(Schema.String),
})

type Manifest = typeof ManifestSchema.Type

const validateTarget = (target: RebuildTarget) => {
  if (target.number <= 0)
    return Effect.fail(new Usage({ detail: "rebuilds number must be positive" }))
  if (!isPlainBranch(target.base))
    return Effect.fail(new Usage({ detail: "rebuilds base is not a plain branch name" }))
  if (!isPlainBranch(target.branch))
    return Effect.fail(new Usage({ detail: "rebuilds branch is not a plain branch name" }))
  if (!fullSha.test(target.baseSha) || !fullSha.test(target.headSha))
    return Effect.fail(new Usage({ detail: "rebuilds commits must be full 40-character hex SHAs" }))
  return Effect.succeed(target)
}

/** Decodes and validates a single `rebuilds` JSON object for the `build` phase. */
export const decodeRebuildTarget = (text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(RebuildTargetSchema), {
    onExcessProperty: "error",
  })(text).pipe(
    Effect.mapError(
      () => new Usage({ detail: "rebuilds must be a valid JSON object from outputs.rebuilds" }),
    ),
    Effect.flatMap(validateTarget),
  )

/** Decodes and validates the `rebuilds` JSON array for the `push` phase. */
export const decodeRebuildTargets = (text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(RebuildTargetSchema)), {
    onExcessProperty: "error",
  })(text).pipe(
    Effect.mapError(
      () => new Usage({ detail: "rebuilds must be a valid JSON array from outputs.rebuilds" }),
    ),
    Effect.flatMap((targets) =>
      targets.length > maxRebuildTargets
        ? Effect.fail(
            new Usage({ detail: `rebuilds has more than ${maxRebuildTargets} pull requests` }),
          )
        : Effect.forEach(targets, validateTarget),
    ),
  )

/** Whether `path` is a normalized relative Git path that never traverses or touches `.git`. */
export const isSafeGitPath = (path: string): boolean => {
  if (path.length === 0 || path.length > 1024) return false
  if (path.includes("\0") || path.includes("\\") || path.startsWith("/") || path.endsWith("/"))
    return false
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
}

const sha256Of = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

/**
 * Merges `target` for a rebuild, which `conflicts` allows only when a build writes every file that
 * the merge cannot settle by itself. `blocked` has the other files, those that a choice between two
 * renames took away or brought back included, and then a person has to merge.
 */
export const mergeForRebuild = (
  repo: GitRepo,
  target: Pick<RebuildTarget, "baseSha" | "headSha">,
  conflicts: ReadonlyArray<string>,
  message: string,
) =>
  Effect.gen(function* () {
    const blocked = yield* notRebuildable(repo, target.baseSha, conflicts)
    if (blocked.length > 0) return { blocked } as const
    // It fails when either choice would lose a change, which is a person's to settle too.
    const merged = yield* mergePreferOurs(repo, target.headSha, target.baseSha, message).pipe(
      Effect.catchTag("GitError", () => Effect.succeed(undefined)),
    )
    if (merged === undefined) return { blocked: conflicts } as const
    const chosen = yield* notRebuildable(repo, target.baseSha, merged.files)
    return chosen.length > 0 ? ({ blocked: chosen } as const) : { blocked: [], merged }
  })

/** Parameters passed to a `BuildRunner` that executes `build-command`. */
export interface BuildRun {
  readonly workDir: string
  readonly homeDir: string
  readonly sandboxDir: string
  readonly command: string
  readonly env: Readonly<Record<string, string>>
}

/** Runs `build-command` inside `workDir` and returns its exit code and combined output. */
export type BuildRunner = (
  run: BuildRun,
) => Effect.Effect<{ readonly exitCode: number; readonly output: string }, Failure>

/** Builds the sanitized environment passed to `build-command`, with `HOME` and `TMPDIR` isolated. */
export const buildCommandEnv = (
  source: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  target: RebuildTarget,
  user?: string,
): Record<string, string> => {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (!validEnvName.test(name) || withheldBuildEnv.test(name)) continue
    if (/[\0\r\n]/.test(value)) continue
    result[name] = value
  }
  result["HOME"] = homeDir
  result["TMPDIR"] = "/tmp"
  if (user !== undefined) {
    result["USER"] = user
    result["LOGNAME"] = user
  }
  result["RECONCILE_BASE_BRANCH"] = target.base
  result["RECONCILE_BASE_COMMIT"] = target.baseSha
  result["RECONCILE_HEAD_BRANCH"] = target.branch
  result["RECONCILE_HEAD_COMMIT"] = target.headSha
  return result
}

const spawnOutput = async (argv: ReadonlyArray<string>) => {
  const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { exitCode, stdout, stderr }
}

const isUnderPrivateTmp = (path: string) =>
  path === "/tmp" || path.startsWith("/tmp/") || path === "/var/tmp" || path.startsWith("/var/tmp/")

/**
 * Adds only the `o+x` traverse bit to ancestor directories owned by the current user that lack it
 * (such as a `0750` runner `$HOME`), so the unprivileged build user can execute tools and reach
 * `sandboxDir` without gaining read or write permission. Returns a callback that restores modes.
 */
const grantTraverse = async (sandboxDir: string, env: Readonly<Record<string, string>>) => {
  const uid = process.getuid?.()
  if (uid === undefined) return async () => {}
  const candidates = new Set<string>()
  const addAncestors = (target: string) => {
    let current = resolvePath(target)
    while (current !== "/" && current !== "") {
      candidates.add(current)
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  addAncestors(sandboxDir)
  const runnerHome = process.env["HOME"]
  if (runnerHome !== undefined && runnerHome !== "") {
    addAncestors(runnerHome)
    const homePrefix = runnerHome.endsWith("/") ? runnerHome : `${runnerHome}/`
    for (const entry of (env["PATH"] ?? "").split(":"))
      if (entry === runnerHome || entry.startsWith(homePrefix)) addAncestors(entry)
  }
  const changed: Array<{ path: string; mode: number }> = []
  for (const dir of candidates) {
    if (dir === sandboxDir) continue
    try {
      const info = await stat(dir)
      const mode = info.mode & 0o7777
      if (info.isDirectory() && info.uid === uid && (mode & 0o001) === 0) {
        await chmod(dir, mode | 0o001)
        changed.push({ path: dir, mode })
      }
    } catch {
      // Missing PATH directory: skip.
    }
  }
  return async () => {
    for (const entry of changed.reverse()) {
      try {
        await chmod(entry.path, entry.mode)
      } catch {
        // Best-effort restore.
      }
    }
  }
}

const sandboxRequirement =
  "phase: build requires a Linux runner hosted by GitHub (with systemd and passwordless sudo) so pull request code never runs as the runner's own user"

/** Verifies that Linux systemd and passwordless `sudo` are available, failing closed otherwise. */
const requireSystemdSandbox = Effect.tryPromise({
  try: async () => {
    if (process.platform !== "linux") throw new Error(sandboxRequirement)
    const systemdDir = await lstat("/run/systemd/system").catch(() => undefined)
    if (systemdDir === undefined || !systemdDir.isDirectory()) throw new Error(sandboxRequirement)
    const sudoCheck = await spawnOutput(["sudo", "-n", "true"])
    if (sudoCheck.exitCode !== 0) throw new Error(sandboxRequirement)
    const runCheck = await spawnOutput(["systemd-run", "--version"])
    if (runCheck.exitCode !== 0) throw new Error(sandboxRequirement)
  },
  catch: (cause) =>
    new ReconcileError({
      detail: cause instanceof Error ? cause.message : sandboxRequirement,
    }),
})

/**
 * Runs `build-command` as a fresh unprivileged system user via `sudo -n systemd-run` with
 * `NoNewPrivileges=yes`, `PrivateTmp=yes`, `ProtectProc=invisible`, `ProtectSystem=strict`, and
 * `KillMode=control-group`, so it can write only to `workDir`, `homeDir` and its own `/tmp`.
 * Verifies no processes of that user remain after exit, then reclaims `workDir` with `chown -hR`
 * (never following symlinks) and removes `workDir/.git` before the runner reads any file.
 */
const runSandboxedBuild: BuildRunner = ({ workDir, homeDir, sandboxDir, command, env }) =>
  Effect.gen(function* () {
    yield* requireSystemdSandbox
    const runnerUid = process.getuid?.()
    const runnerGid = process.getgid?.()
    if (runnerUid === undefined || runnerGid === undefined) return yield* fail(sandboxRequirement)

    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12)
    const user = `srb-${id}`
    const scriptPath = join(sandboxDir, "command.sh")

    const result = yield* Effect.tryPromise({
      try: async () => {
        const restoreTraverse = await grantTraverse(sandboxDir, env)
        let userCreated = false
        try {
          const add = await spawnOutput([
            "sudo",
            "-n",
            "useradd",
            "--system",
            "--user-group",
            "--no-create-home",
            "--home-dir",
            homeDir,
            "--shell",
            "/usr/sbin/nologin",
            user,
          ])
          if (add.exitCode !== 0)
            throw new Error(`Cannot create build user ${user}: ${add.stderr.trim().slice(-200)}`)
          userCreated = true

          await writeFile(scriptPath, command, { mode: 0o444 })
          await chmod(scriptPath, 0o444)

          const give = await spawnOutput([
            "sudo",
            "-n",
            "chown",
            "-hR",
            `${user}:${user}`,
            workDir,
            homeDir,
          ])
          if (give.exitCode !== 0)
            throw new Error(`Cannot assign checkout to ${user}: ${give.stderr.trim().slice(-200)}`)
          const lock = await spawnOutput(["sudo", "-n", "chmod", "0700", workDir, homeDir])
          if (lock.exitCode !== 0)
            throw new Error(`Cannot set mode on build folders: ${lock.stderr.trim().slice(-200)}`)

          const runEnv = { ...env, USER: user, LOGNAME: user }
          const runArgs = [
            "sudo",
            "-n",
            "systemd-run",
            "--quiet",
            "--wait",
            "--pipe",
            "--collect",
            `--unit=squash-reconcile-${id}`,
            `--uid=${user}`,
            `--gid=${user}`,
            `--working-directory=${workDir}`,
            "-p",
            "NoNewPrivileges=yes",
            "-p",
            "PrivateTmp=yes",
            "-p",
            "ProtectProc=invisible",
            // A hosted runner lets every user write to folders such as /opt and /usr/share, whose
            // programs later steps run, so all but the command's own folders is read-only.
            "-p",
            "ProtectSystem=strict",
            "-p",
            `ReadWritePaths=${workDir} ${homeDir}`,
            "-p",
            "PrivateDevices=yes",
            // The machine's own /dev/shm stays open to every user, so the command gets another.
            "-p",
            "TemporaryFileSystem=/dev/shm:mode=1777",
            "-p",
            "KillMode=control-group",
            ...Object.entries(runEnv).map(([key, value]) => `--setenv=${key}=${value}`),
            "--",
            "/bin/bash",
            "-eo",
            "pipefail",
            scriptPath,
          ]
          const ran = await spawnOutput(runArgs)

          // Verify KillMode=control-group left zero processes for the build user.
          const leftover = await spawnOutput(["sudo", "-n", "pgrep", "-u", user])
          if (leftover.exitCode === 0) {
            await spawnOutput(["sudo", "-n", "pkill", "-9", "-u", user])
            throw new Error(`Build processes for ${user} remained running after systemd-run exited`)
          }

          // Reclaim the checkout without following any symbolic link, and drop its .git first.
          const reclaim = await spawnOutput([
            "sudo",
            "-n",
            "chown",
            "-hR",
            `${runnerUid}:${runnerGid}`,
            workDir,
          ])
          if (reclaim.exitCode !== 0)
            throw new Error(
              `Cannot reclaim checkout from ${user}: ${reclaim.stderr.trim().slice(-200)}`,
            )
          await spawnOutput(["sudo", "-n", "rm", "-rf", join(workDir, ".git")])

          return { exitCode: ran.exitCode, output: `${ran.stdout}${ran.stderr}`.trim() }
        } finally {
          if (userCreated) {
            await spawnOutput(["sudo", "-n", "pkill", "-9", "-u", user])
            await spawnOutput(["sudo", "-n", "rm", "-rf", homeDir, scriptPath])
            await spawnOutput(["sudo", "-n", "userdel", user])
          }
          await restoreTraverse()
        }
      },
      catch: (cause) =>
        new ReconcileError({
          detail: cause instanceof Error ? cause.message : "Cannot run the sandboxed build command",
        }),
    })
    return result
  })

const ensureTargetCommits = (repo: GitRepo, target: RebuildTarget) =>
  Effect.gen(function* () {
    // Git resolves a full id without looking for its object, so ask for the commit itself.
    const haveBoth = () =>
      Effect.all([
        resolve(repo, `${target.baseSha}^{commit}`),
        resolve(repo, `${target.headSha}^{commit}`),
      ]).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      )
    if (yield* haveBoth()) return
    yield* fetchBranches(repo, [target.base, target.branch])
    if (yield* haveBoth()) return
    return yield* fail(
      `Commits ${target.baseSha} and ${target.headSha} for #${target.number} are not on origin`,
    )
  })

const sensitiveGitNames = new Set([".gitignore", ".gitattributes", ".gitmodules"])

/**
 * Walks `workDir` using `lstat` only (never following symlinks) before any runner Git command
 * touches it. Rejects FIFOs, sockets, devices, unreadable files or directories, symlinked Git
 * control files, and nested `.git` entries outside tracked submodules.
 */
const validateCheckout = (repo: GitRepo, workDir: string, mergedCommit: string) =>
  Effect.gen(function* () {
    const rawSubmodules = yield* gitOut(repo, ["ls-tree", "-r", "-z", mergedCommit])
    const submodules = new Set(
      rawSubmodules
        .split("\0")
        .filter((entry) => entry.startsWith("160000 "))
        .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
    )
    yield* Effect.tryPromise({
      try: async () => {
        const rootInfo = await lstat(workDir)
        if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())
          throw new Error("The build replaced the checkout folder")
        if ((rootInfo.mode & 0o500) !== 0o500)
          throw new Error("The build made the checkout folder unreadable")

        const walk = async (dir: string, prefix: string) => {
          const names = await readdir(dir)
          for (const name of names) {
            const rel = prefix === "" ? name : `${prefix}/${name}`
            const full = join(dir, name)
            const info = await lstat(full)
            if (
              info.isFIFO() ||
              info.isSocket() ||
              info.isBlockDevice() ||
              info.isCharacterDevice()
            )
              throw new Error(`The build created a special file: ${rel}`)
            if (info.isSymbolicLink()) {
              if (name.toLowerCase() === ".git" || sensitiveGitNames.has(name))
                throw new Error(`The build replaced ${rel} with a symbolic link`)
              continue
            }
            if (info.isDirectory()) {
              if ((info.mode & 0o500) !== 0o500)
                throw new Error(`The build created an unreadable directory: ${rel}`)
              if (name.toLowerCase() === ".git")
                throw new Error(`The build created a nested .git directory: ${rel}`)
              if (submodules.has(rel)) continue
              await walk(full, rel)
              continue
            }
            if (info.isFile()) {
              if ((info.mode & 0o400) !== 0o400)
                throw new Error(`The build created an unreadable file: ${rel}`)
              if (name.toLowerCase() === ".git")
                throw new Error(`The build created a nested .git file: ${rel}`)
              continue
            }
            throw new Error(`The build created a non-regular file: ${rel}`)
          }
        }
        await walk(workDir, "")
      },
      catch: (cause) =>
        new ReconcileError({
          detail: cause instanceof Error ? cause.message : "The checkout contains an unusable file",
        }),
    })
  })

/** Options for `buildGenerated`, used by tests to inject a command runner without sudo. */
export interface BuildOptions {
  /**
   * Executes `build-command`. Production always leaves this unset so the command runs inside the
   * unprivileged `systemd-run` sandbox; tests pass a local runner where `sudo` is unavailable.
   */
  readonly runCommand?: BuildRunner
  /** Optional `pull-merge-message` template used for the local merge commit during the build. */
  readonly pullMergeMessage?: string
}

/**
 * Checks out the merged files of `target` in a temporary folder, runs `command` as an unprivileged
 * system user via `systemd-run` (failing closed if unavailable), verifies the resulting files, and
 * writes the `linguist-generated` file changes into `buildDir` as `manifest.json` and plain blobs.
 */
export const buildGenerated = (
  repo: GitRepo,
  target: RebuildTarget,
  command: string,
  buildDir: string,
  options?: BuildOptions,
) =>
  Effect.gen(function* () {
    if (!isPlainBranch(target.base) || !isPlainBranch(target.branch))
      return yield* fail("Target branch names must be plain branch names")
    if (!fullSha.test(target.baseSha) || !fullSha.test(target.headSha))
      return yield* fail("Target commit SHAs are malformed")
    const sandboxed = options?.runCommand === undefined
    if (sandboxed) yield* requireSystemdSandbox
    yield* ensureTargetCommits(repo, target)

    const message = pullMergeMessage(
      options?.pullMergeMessage,
      target.base,
      target.branch,
      target.number,
    )
    const attempt = yield* merge(repo, target.headSha, target.baseSha, message)
    if (attempt._tag !== "Conflict")
      return yield* fail(
        `#${target.number} (${target.branch}) no longer conflicts with ${target.base}`,
      )
    const { blocked, merged } = yield* mergeForRebuild(repo, target, attempt.files, message)
    if (merged === undefined)
      return yield* fail(
        `#${target.number} (${target.branch}) has conflicts in files a build cannot settle: ${blocked.slice(0, 10).join(", ")}`,
      )

    // Remove any stale manifest before running so a failed build never leaves one behind.
    yield* Effect.promise(() => rm(join(buildDir, "manifest.json"), { force: true }))
    // Lock the clone to owner-only so the unprivileged build user can never read or write it.
    yield* Effect.promise(() => chmod(repo.dir, 0o700))

    const runner = options?.runCommand ?? runSandboxedBuild
    const built = yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          const parent = dirname(repo.dir)
          let sandboxDir: string
          if (sandboxed && isUnderPrivateTmp(parent)) {
            const runnerTemp = process.env["RUNNER_TEMP"]
            if (runnerTemp !== undefined && runnerTemp !== "" && !isUnderPrivateTmp(runnerTemp)) {
              sandboxDir = await mkdtemp(join(runnerTemp, "squash-reconcile-sandbox-"))
            } else {
              const made = await spawnOutput(["sudo", "-n", "mktemp", "-d", "/var/lib/srb-XXXXXX"])
              if (made.exitCode !== 0)
                throw new Error(`Cannot create sandbox folder: ${made.stderr.trim().slice(-200)}`)
              sandboxDir = made.stdout.trim()
              const uid = process.getuid?.() ?? 0
              const gid = process.getgid?.() ?? 0
              await spawnOutput(["sudo", "-n", "chown", `${uid}:${gid}`, sandboxDir])
            }
          } else {
            sandboxDir = await mkdtemp(join(parent, "squash-reconcile-sandbox-"))
          }
          await chmod(sandboxDir, 0o711)
          const workDir = join(sandboxDir, "work")
          const homeDir = join(sandboxDir, "home")
          await mkdir(workDir, { mode: 0o700 })
          await mkdir(homeDir, { mode: 0o700 })
          return { sandboxDir, workDir, homeDir }
        },
        catch: (cause) =>
          new GitError({
            detail:
              cause instanceof Error
                ? cause.message
                : "Cannot create a folder for the build command",
          }),
      }),
      ({ sandboxDir, workDir, homeDir }) =>
        Effect.gen(function* () {
          yield* checkOutIn(repo, workDir, merged.commit, target.baseSha, target.headSha)
          const env = buildCommandEnv(process.env, homeDir, target)
          const result = yield* runner({ workDir, homeDir, sandboxDir, command, env })
          // Always remove the checkout's own .git before any runner Git command inspects workDir.
          yield* Effect.promise(() => rm(join(workDir, ".git"), { recursive: true, force: true }))
          if (result.exitCode !== 0)
            return yield* fail(
              `The build command failed (${result.exitCode}) for #${target.number} (${target.branch}): ${result.output.slice(-600)}`,
            )
          yield* validateCheckout(repo, workDir, merged.commit)
          return yield* commitFilesOf(repo, workDir, merged.commit)
        }),
      ({ sandboxDir }) =>
        Effect.promise(async () => {
          if (sandboxed) await spawnOutput(["sudo", "-n", "rm", "-rf", sandboxDir])
          else await rm(sandboxDir, { recursive: true, force: true })
        }),
    )

    const changes = yield* diffTreeRaw(repo, merged.commit, built)
    if (changes.length > maxManifestFiles)
      return yield* fail(
        `The build changed ${changes.length} files, exceeding the ${maxManifestFiles} file limit`,
      )
    for (const change of changes) {
      if (!isSafeGitPath(change.path))
        return yield* fail(`The build produced an unusable path: ${change.path}`)
      if (change.status !== "D" && change.mode !== "100644" && change.mode !== "100755")
        return yield* fail(`The build created a non-regular file: ${change.path}`)
    }
    const nonGenerated = yield* notRebuildable(
      repo,
      target.baseSha,
      changes.map((change) => change.path),
    )
    if (nonGenerated.length > 0)
      return yield* fail(
        `The build changed files under .github or not marked linguist-generated in ${target.base}: ${nonGenerated.slice(0, 10).join(", ")}`,
      )

    const blobsDir = join(buildDir, "blobs")
    yield* Effect.tryPromise({
      try: () => mkdir(blobsDir, { recursive: true }),
      catch: () => new ReconcileError({ detail: `Cannot create build output folder ${buildDir}` }),
    })

    const files: Array<{
      readonly path: string
      readonly mode: "100644" | "100755"
      readonly sha256: string
    }> = []
    const deleted: string[] = []
    const written = new Map<string, string>()

    for (const change of changes) {
      if (change.status === "D") {
        deleted.push(change.path)
        continue
      }
      const mode = change.mode === "100755" ? "100755" : "100644"
      let digest = written.get(change.object)
      if (digest === undefined) {
        const bytes = yield* blobBytes(repo, change.object)
        if (bytes.byteLength > maxBlobBytes)
          return yield* fail(`The built file ${change.path} exceeds the ${maxBlobBytes} byte limit`)
        digest = sha256Of(bytes)
        yield* Effect.tryPromise({
          try: () => writeFile(join(blobsDir, digest!), bytes),
          catch: () => new ReconcileError({ detail: `Cannot write built blob for ${change.path}` }),
        })
        written.set(change.object, digest)
      }
      files.push({ path: change.path, mode, sha256: digest })
    }

    files.sort((one, other) => one.path.localeCompare(other.path))
    deleted.sort()
    const manifest: Manifest = {
      version: 1,
      number: target.number,
      base: target.base,
      baseSha: target.baseSha,
      branch: target.branch,
      headSha: target.headSha,
      files,
      deleted,
    }
    yield* Effect.tryPromise({
      try: () =>
        writeFile(join(buildDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`),
      catch: () => new ReconcileError({ detail: `Cannot write manifest in ${buildDir}` }),
    })
    yield* showInLog(
      `Built #${target.number} (${target.branch}): ${files.length} generated file(s) written, ${deleted.length} deleted`,
    )
  })

const requirePlainDirectory = (path: string, label: string) =>
  Effect.tryPromise({
    try: async () => {
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new Error(`${label} is not a plain directory`)
    },
    catch: (cause) => {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code
      return new ReconcileError({
        detail:
          code === "ENOENT"
            ? `${label} was not produced by the build job`
            : `${label} is not a plain directory`,
      })
    },
  })

const readRegularFile = (path: string, maxBytes: number, label: string) =>
  Effect.tryPromise({
    try: async () => {
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await handle.stat()
        if (!info.isFile()) throw new Error("not a regular file")
        if (info.size > maxBytes) throw new Error(`exceeds ${maxBytes} bytes`)
        const data = new Uint8Array(info.size)
        let offset = 0
        while (offset < info.size) {
          const { bytesRead } = await handle.read(data, offset, info.size - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return offset === info.size ? data : data.subarray(0, offset)
      } finally {
        await handle.close()
      }
    },
    catch: (cause) =>
      new ReconcileError({
        detail: `Cannot read ${label}: ${cause instanceof Error ? cause.message : "unusable file"}`,
      }),
  })

/**
 * The folder with the built files of `target`. `actions/download-artifact` gives each artifact a
 * folder of its own name, but puts the files of a single one straight into `buildDir`. The manifest
 * still has to name this pull request and its commits.
 */
const artifactDirOf = (buildDir: string, target: RebuildTarget) =>
  Effect.promise(async () => {
    const named = join(buildDir, artifactName(target.number))
    const exists = (path: string) =>
      lstat(path).then(
        () => true,
        () => false,
      )
    return !(await exists(named)) && (await exists(join(buildDir, "manifest.json")))
      ? buildDir
      : named
  })

const readManifest = (artifactDir: string, target: RebuildTarget) =>
  Effect.gen(function* () {
    yield* requirePlainDirectory(artifactDir, `built files for #${target.number}`)
    const bytes = yield* readRegularFile(
      join(artifactDir, "manifest.json"),
      maxManifestBytes,
      `manifest for #${target.number}`,
    )
    const text = new TextDecoder().decode(bytes)
    const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ManifestSchema), {
      onExcessProperty: "error",
    })(text).pipe(
      Effect.mapError(
        () => new ReconcileError({ detail: `Manifest for #${target.number} is malformed` }),
      ),
    )
    if (
      manifest.number !== target.number ||
      manifest.base !== target.base ||
      manifest.baseSha !== target.baseSha ||
      manifest.branch !== target.branch ||
      manifest.headSha !== target.headSha
    )
      return yield* fail(`Manifest for #${target.number} does not match the queued pull request`)
    if (manifest.files.length + manifest.deleted.length > maxManifestFiles)
      return yield* fail(`Manifest for #${target.number} exceeds ${maxManifestFiles} paths`)
    const seen = new Set<string>()
    for (const file of manifest.files) {
      if (!isSafeGitPath(file.path))
        return yield* fail(`Manifest for #${target.number} has an unsafe path: ${file.path}`)
      if (!sha256Hex.test(file.sha256))
        return yield* fail(`Manifest for #${target.number} has an invalid hash for ${file.path}`)
      if (seen.has(file.path))
        return yield* fail(`Manifest for #${target.number} lists ${file.path} more than once`)
      seen.add(file.path)
    }
    for (const path of manifest.deleted) {
      if (!isSafeGitPath(path))
        return yield* fail(`Manifest for #${target.number} has an unsafe deleted path: ${path}`)
      if (seen.has(path))
        return yield* fail(`Manifest for #${target.number} lists ${path} more than once`)
      seen.add(path)
    }
    return manifest
  })

/**
 * Posts the standard conflict comment once per branch head when the automatic build failed or its
 * artifact was refused. Never includes any text from the build log.
 */
const commentBuildFailed = (
  ctx: Context,
  target: RebuildTarget,
  conflictFiles: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const marker = conflictMarker(target.headSha, conflictFiles)
    const comments = yield* ctx.api.comments(target.number)
    if (comments.some((comment) => comment.body?.includes(marker) === true)) return
    yield* ctx.api.comment(
      target.number,
      conflictComment(ctx, target.branch, conflictFiles, marker, target.base, buildFailedNote(ctx)),
    )
  }).pipe(Effect.ignore)

const buildCommitFromArtifact = (
  repo: GitRepo,
  target: RebuildTarget,
  merged: { readonly commit: string },
  buildDir: string,
  message: string,
) =>
  Effect.gen(function* () {
    const artifactDir = yield* artifactDirOf(buildDir, target)
    const manifest = yield* readManifest(artifactDir, target)

    const manifestPaths = [...manifest.files.map((file) => file.path), ...manifest.deleted]
    const rejectedPaths = yield* notRebuildable(repo, target.baseSha, manifestPaths)
    if (rejectedPaths.length > 0)
      return yield* fail(
        `Refusing to change files under .github or not marked linguist-generated in ${target.base}: ${rejectedPaths.slice(0, 10).join(", ")}`,
      )

    const entries: TreeEntry[] = []
    if (manifest.files.length > 0) {
      const blobsDir = join(artifactDir, "blobs")
      yield* requirePlainDirectory(blobsDir, `blobs folder for #${target.number}`)
      const hashed = new Map<string, string>()
      for (const file of manifest.files) {
        let object = hashed.get(file.sha256)
        if (object === undefined) {
          const bytes = yield* readRegularFile(
            join(blobsDir, file.sha256),
            maxBlobBytes,
            `blob ${file.sha256} for ${file.path}`,
          )
          if (sha256Of(bytes) !== file.sha256)
            return yield* fail(`Hash mismatch for built file ${file.path}`)
          object = yield* hashObject(repo, bytes)
          hashed.set(file.sha256, object)
        }
        entries.push({ path: file.path, mode: file.mode, object })
      }
    }

    const finalTree = yield* applyTreeFiles(repo, merged.commit, entries, manifest.deleted)
    const finalDiff = yield* diffTreeRaw(repo, merged.commit, finalTree)
    for (const change of finalDiff)
      if (change.status !== "D" && change.mode !== "100644" && change.mode !== "100755")
        return yield* fail(`Resulting tree has a non-regular file: ${change.path}`)
    const finalRejected = yield* notRebuildable(
      repo,
      target.baseSha,
      finalDiff.map((change) => change.path),
    )
    if (finalRejected.length > 0)
      return yield* fail(
        `Resulting tree changes non-generated files: ${finalRejected.slice(0, 10).join(", ")}`,
      )

    return yield* commitTree(repo, finalTree, target.headSha, target.baseSha, message)
  })

const applyOne = (
  ctx: Context & { readonly heads: Map<string, string | undefined> },
  target: RebuildTarget,
  buildDir: string,
  protectedBases: Set<string>,
) =>
  Effect.gen(function* () {
    const repo = ctx.repo
    const outcome = (result: PullOutcome["result"], detail: string): PullOutcome => ({
      number: target.number,
      branch: target.branch,
      result,
      detail,
    })
    if (!releaseSources(ctx.branches).includes(target.base))
      return outcome("skipped", `${target.base} is not a configured target branch`)
    if (!isPlainBranch(target.branch))
      return outcome("skipped", "its branch name is not a plain branch name")

    const initial = yield* ctx.api.pull(target.number)
    const initialReason = ineligible(ctx, initial, target.base)
    if (initialReason !== undefined || initial.head.ref !== target.branch)
      return outcome("skipped", `changed while the build ran: ${initialReason ?? "other branch"}`)

    if (!protectedBases.has(target.base)) {
      if (!(yield* ctx.api.isProtected(target.base)))
        return yield* fail(
          `${target.base} is not a protected branch; protect every long-lived branch before running the reconcile (${setupDocs})`,
        )
      protectedBases.add(target.base)
    }

    const headOf = (name: string) =>
      ctx.heads.has(name)
        ? Effect.succeed(ctx.heads.get(name))
        : fetchBranch(repo, name).pipe(
            Effect.tap((sha) => Effect.sync(() => ctx.heads.set(name, sha))),
          )

    const baseHead = yield* headOf(target.base)
    if (baseHead === undefined)
      return yield* fail(`The branch ${target.base} does not exist on origin`)
    if (!(yield* isAncestor(repo, target.baseSha, baseHead)))
      return yield* fail(`${target.baseSha} is not part of ${target.base}'s history`)

    const tip = yield* headOf(target.branch)
    if (tip === undefined) return outcome("skipped", "its branch no longer exists")
    if (yield* isAncestor(repo, target.baseSha, tip))
      return outcome("up-to-date", `already holds ${target.base} ${target.baseSha}`)
    if (tip !== target.headSha) return outcome("skipped", "its branch moved while the build ran")

    const message = pullMergeMessage(
      ctx.texts?.pullMergeMessage,
      target.base,
      target.branch,
      target.number,
    )
    const attempt = yield* merge(repo, target.headSha, target.baseSha, message)
    if (attempt._tag !== "Conflict")
      return yield* fail(
        `#${target.number} no longer conflicts with ${target.base} ${target.baseSha}`,
      )
    const { blocked, merged } = yield* mergeForRebuild(repo, target, attempt.files, message)
    if (merged === undefined)
      return yield* fail(
        `#${target.number} has conflicts in files a build cannot settle: ${blocked.slice(0, 10).join(", ")}`,
      )

    const commit = yield* buildCommitFromArtifact(repo, target, merged, buildDir, message).pipe(
      Effect.tapError(() => commentBuildFailed(ctx, target, attempt.files)),
    )

    const fresh = yield* ctx.api.pull(target.number)
    const changed = ineligible(ctx, fresh, target.base)
    if (changed !== undefined || fresh.head.ref !== target.branch)
      return outcome("skipped", `changed while it was updated: ${changed ?? "other branch"}`)
    if (ctx.beforePush !== undefined) yield* ctx.beforePush

    const pushed = yield* push(repo, commit, target.branch, target.headSha)
    if (pushed._tag === "Pushed") {
      ctx.heads.set(target.branch, commit)
      return outcome("rebuilt", `pushed ${commit}`)
    }
    if (pushed._tag === "Protected")
      return outcome("skipped", `its branch is protected: ${pushed.detail}`)
    if (pushed._tag === "Raced") return outcome("skipped", "its branch moved while the build ran")
    return outcome("failed", `push refused: ${pushed.detail}`)
  })

/**
 * Verifies the plain files produced by the build job for each target in `targets` and pushes a
 * merge commit to each pull request's branch. Only regular files marked `linguist-generated` on the
 * protected base branch may differ from the merged tree; a failure on one pull request never stops
 * the others, and a missing or refused artifact posts the conflict comment once per head.
 */
export const applyRebuilds = (
  base: Context,
  targets: ReadonlyArray<RebuildTarget>,
  buildDir: string,
) =>
  Effect.gen(function* () {
    if (targets.length === 0) return [] as ReadonlyArray<PullOutcome>
    const heads = base.heads ?? new Map<string, string | undefined>()
    const toFetch = [
      ...new Set(
        targets.flatMap((target) => [
          ...(isPlainBranch(target.base) ? [target.base] : []),
          ...(isPlainBranch(target.branch) ? [target.branch] : []),
        ]),
      ),
    ].filter((name) => !heads.has(name))
    for (const [name, sha] of yield* fetchBranches(base.repo, toFetch)) heads.set(name, sha)
    const ctx = { ...base, heads }
    const protectedBases = new Set<string>()

    const outcomes: PullOutcome[] = []
    for (const target of targets) {
      outcomes.push(
        yield* applyOne(ctx, target, buildDir, protectedBases).pipe(
          Effect.catch((error: Failure) =>
            Effect.succeed<PullOutcome>({
              number: target.number,
              branch: target.branch,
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
