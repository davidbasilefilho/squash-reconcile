import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { $ } from "bun"
import { Effect } from "effect"

import { git, gitEnv, type GitRepo } from "../src/git.ts"
import { inlineCode } from "../src/markdown.ts"
import { makeUpstream, type MergedInfo, type UpstreamApi } from "./github.ts"
import { type Context, gitAccess, readInputs, runIn } from "./update-fork.ts"

const authorA = { name: "Alice", email: "alice@example.com" }
const authorB = { name: "Bob", email: "bob@example.com" }
const baseEnv = gitEnv(authorA)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const g = async (dir: string, args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) =>
  (
    await $`git -C ${dir} ${args}`
      .env({ ...process.env, ...baseEnv, ...extraEnv })
      .quiet()
      .text()
  ).trim()

const commit = async (
  dir: string,
  files: Record<string, string>,
  message: string,
  meta: {
    name?: string
    email?: string
    date?: string
  } = {},
) => {
  for (const [path, text] of Object.entries(files)) await Bun.write(join(dir, path), text)
  await g(dir, ["add", "-A"])
  const env: Record<string, string> = {}
  if (meta.name !== undefined) env["GIT_AUTHOR_NAME"] = meta.name
  if (meta.email !== undefined) env["GIT_AUTHOR_EMAIL"] = meta.email
  if (meta.date !== undefined) {
    env["GIT_AUTHOR_DATE"] = meta.date
    env["GIT_COMMITTER_DATE"] = meta.date
  }
  await g(dir, ["commit", "-q", "-m", message], env)
  return g(dir, ["rev-parse", "HEAD"])
}

interface Sandbox {
  readonly root: string
  readonly upstream: string
  readonly upstreamWork: string
  readonly origin: string
  readonly forkWork: string
}

const sandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp(join(tmpdir(), "update-fork-test-"))
  roots.push(root)
  const upstream = join(root, "upstream.git")
  const upstreamWork = join(root, "upstream-work")
  const origin = join(root, "origin.git")
  const forkWork = join(root, "fork-work")
  await g(root, ["init", "-q", "--bare", "-b", "main", upstream])
  await g(upstream, ["config", "uploadpack.allowFilter", "true"])
  await g(upstream, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  await g(root, ["init", "-q", "--bare", "-b", "main", origin])
  await g(root, ["init", "-q", "-b", "main", upstreamWork])
  await g(upstreamWork, ["remote", "add", "origin", upstream])
  await g(root, ["init", "-q", "-b", "main", forkWork])
  await g(forkWork, ["remote", "add", "origin", origin])
  return { root, upstream, upstreamWork, origin, forkWork }
}

const refSha = (bare: string, ref: string) => g(bare, ["rev-parse", "--verify", ref])

const hasRef = async (bare: string, ref: string) =>
  (
    await $`git -C ${bare} rev-parse --verify --quiet ${ref}`
      .env({ ...process.env, ...baseEnv })
      .quiet()
      .nothrow()
  ).exitCode === 0

const showFile = (bare: string, ref: string, path: string) => g(bare, ["show", `${ref}:${path}`])

const emptyMerged: MergedInfo = { commits: new Map(), pulls: new Map() }

const fakeUpstream = (
  options: {
    latestRelease?: (pattern: string) => string | undefined
    defaultBranch?: string
    mergedInfo?: (commits: ReadonlyArray<string>, pullNumbers: ReadonlyArray<number>) => MergedInfo
  } = {},
): UpstreamApi => ({
  latestRelease: (pattern) => Effect.succeed(options.latestRelease?.(pattern)),
  defaultBranch: () => Effect.succeed(options.defaultBranch ?? "main"),
  mergedInfo: (commits, pullNumbers) =>
    Effect.succeed(options.mergedInfo?.(commits, pullNumbers) ?? emptyMerged),
})

const runCompose = (
  box: Sandbox,
  overrides: Partial<Omit<Context, "repo">> = {},
  base: Omit<GitRepo, "dir"> = { env: baseEnv },
) =>
  Effect.runPromise(
    runIn(
      "compose",
      {
        repository: "me/fork",
        upstream: "orig/repo",
        follow: { _tag: "Branch", name: "main" },
        api: fakeUpstream(),
        patches: "patches/**",
        candidate: "patched/candidate",
        target: "patched/main",
        leaveOut: [],
        allowLeftOut: false,
        ...overrides,
      },
      base,
      box.root,
      box.origin,
      box.upstream,
    ),
  )

const runPublish = (
  box: Sandbox,
  commitSha: string,
  overrides: Partial<Omit<Context, "repo">> = {},
  base: Omit<GitRepo, "dir"> = { env: baseEnv },
) =>
  Effect.runPromise(
    runIn(
      "publish",
      {
        repository: "me/fork",
        patches: "patches/**",
        candidate: "patched/candidate",
        target: "patched/main",
        leaveOut: [],
        allowLeftOut: false,
        commit: commitSha,
        ...overrides,
      },
      base,
      box.root,
      box.origin,
    ),
  )

describe("update-fork", () => {
  test("composes patches in name order with each patch's first own commit metadata and leaves out configured paths", async () => {
    const box = await sandbox()
    const base = await commit(
      box.upstreamWork,
      {
        "app.txt": "base\n",
        ".github/workflows/ci.yml": "name: CI\n",
        ".github/keep.md": "keep me\n",
      },
      "initial",
    )
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-one"])
    const patchOneFirst = await commit(box.forkWork, { "one.txt": "one\n" }, "feat: add one", {
      name: authorA.name,
      email: authorA.email,
      date: "2026-01-02T03:04:05Z",
    })
    const patchOneTip = await commit(
      box.forkWork,
      { "one-extra.txt": "extra\n" },
      "chore: second commit on patch one",
      { name: authorB.name, email: authorB.email, date: "2026-01-03T03:04:05Z" },
    )

    await g(box.forkWork, ["checkout", "-q", "-b", "patches/02-two", base])
    const patchTwoTip = await commit(box.forkWork, { "two.txt": "two\n" }, "feat: add two", {
      name: authorB.name,
      email: authorB.email,
      date: "2026-01-04T03:04:05Z",
    })
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-one", "patches/02-two"])

    const outcome = await runCompose(box, {
      leaveOut: [".github/**", "!.github/keep.md"],
    })

    expect(outcome.changed).toBe(true)
    expect(outcome.applied).toEqual(["patches/01-one", "patches/02-two"])
    expect(outcome.leftOut).toEqual([])
    expect(outcome.taken).toEqual([])
    expect(outcome.review).toEqual([])
    expect(await refSha(box.origin, "refs/heads/patched/candidate")).toBe(outcome.commit)
    expect(await showFile(box.origin, outcome.commit, "one.txt")).toBe("one")
    expect(await showFile(box.origin, outcome.commit, "one-extra.txt")).toBe("extra")
    expect(await showFile(box.origin, outcome.commit, "two.txt")).toBe("two")
    expect(await showFile(box.origin, outcome.commit, ".github/keep.md")).toBe("keep me")
    const treeFiles = await g(box.origin, ["ls-tree", "-r", "--name-only", outcome.commit])
    expect(treeFiles).not.toContain(".github/workflows/ci.yml")

    // Each patch becomes one commit with the title, author and date of its first own commit.
    const log = await g(box.origin, [
      "log",
      "--reverse",
      "--format=%s|%an|%ae|%aI",
      `${base}..${outcome.commit}`,
    ])
    expect(log.split("\n").slice(0, 2)).toEqual([
      "feat: add one|Alice|alice@example.com|2026-01-02T03:04:05Z",
      "feat: add two|Bob|bob@example.com|2026-01-04T03:04:05Z",
    ])
    expect(patchOneFirst).not.toBe(patchOneTip)
    // Patch branches are never moved or deleted.
    expect(await refSha(box.origin, "refs/heads/patches/01-one")).toBe(patchOneTip)
    expect(await refSha(box.origin, "refs/heads/patches/02-two")).toBe(patchTwoTip)
    expect(await hasRef(box.origin, "refs/heads/patched/main")).toBe(false)
  })

  test("handles conflicts by pushing nothing by default and leaving the patch out when allow-left-out is true", async () => {
    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "app.txt": "line\n" }, "initial")
    await commit(box.upstreamWork, { "app.txt": "upstream\n" }, "upstream edit")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-conflict"])
    await commit(box.forkWork, { "app.txt": "patch\n" }, "patch edit")
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/02-clean", base])
    await commit(box.forkWork, { "clean.txt": "ok\n" }, "clean patch")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-conflict", "patches/02-clean"])

    const stopped = await runCompose(box, { allowLeftOut: false })
    expect(stopped.changed).toBe(false)
    expect(stopped.commit).toBe("")
    expect(stopped.leftOut).toEqual([{ branch: "patches/01-conflict", files: ["app.txt"] }])
    expect(await hasRef(box.origin, "refs/heads/patched/candidate")).toBe(false)

    const allowed = await runCompose(box, { allowLeftOut: true })
    expect(allowed.changed).toBe(true)
    expect(allowed.applied).toEqual(["patches/02-clean"])
    expect(allowed.leftOut).toEqual([{ branch: "patches/01-conflict", files: ["app.txt"] }])
    expect(await showFile(box.origin, allowed.commit, "app.txt")).toBe("upstream")
    expect(await showFile(box.origin, allowed.commit, "clean.txt")).toBe("ok")
    expect(allowed.summary).toContain("patches/01-conflict")
    expect(allowed.summary).toContain("app.txt")
  })

  test("drops a patch when applying it changes nothing, when upstream merged its commits from another branch or its pull-suffix PR, and keeps only unmerged tail commits", async () => {
    const box = await sandbox()
    const base = await commit(
      box.upstreamWork,
      { "a.txt": "0\n", "b.txt": "0\n", "c.txt": "0\n", "d1.txt": "0\n", "d2.txt": "0\n" },
      "initial",
    )
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-same"])
    await commit(box.forkWork, { "a.txt": "same\n" }, "same change")
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/02-renamed", base])
    const renamedCommit = await commit(box.forkWork, { "b.txt": "pr\n" }, "feat: opened as fix/b")
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/03-pr99", base])
    await commit(box.forkWork, { "c.txt": "third-party\n" }, "feat: third-party pr")
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/04-half", base])
    const halfFirst = await commit(box.forkWork, { "d1.txt": "first\n" }, "feat: first half", {
      name: authorA.name,
      email: authorA.email,
      date: "2026-02-01T00:00:00Z",
    })
    await commit(box.forkWork, { "d2.txt": "second\n" }, "feat: second half", {
      name: authorB.name,
      email: authorB.email,
      date: "2026-02-02T00:00:00Z",
    })
    await g(box.forkWork, [
      "push",
      "-q",
      "origin",
      "patches/01-same",
      "patches/02-renamed",
      "patches/03-pr99",
      "patches/04-half",
    ])

    const releaseOne = await commit(box.upstreamWork, { "a.txt": "same\n" }, "upstream took a")
    await g(box.upstreamWork, ["tag", "v1.0.0", releaseOne])
    const mergeB = await commit(box.upstreamWork, { "b.txt": "pr-tweaked\n" }, "merge fix/b (#42)")
    const mergeC = await commit(box.upstreamWork, { "c.txt": "third-tweaked\n" }, "merge pr (#99)")
    const mergeD1 = await commit(box.upstreamWork, { "d1.txt": "first-up\n" }, "merge d1 (#100)")
    await g(box.upstreamWork, ["tag", "v1.1.0", mergeD1])
    await g(box.upstreamWork, ["push", "-q", "origin", "main", "v1.0.0", "v1.1.0"])

    const mergedInfo: MergedInfo = {
      commits: new Map([
        [renamedCommit, [{ number: 42, mergeCommit: mergeB }]],
        [halfFirst, [{ number: 100, mergeCommit: mergeD1 }]],
      ]),
      pulls: new Map([[99, { number: 99, mergeCommit: mergeC }]]),
    }

    const apiFor = (tag: string) =>
      fakeUpstream({
        latestRelease: () => tag,
        mergedInfo: () => mergedInfo,
      })

    // On v1.0.0, only patches/01-same is taken; the merges are not in v1.0.0 yet.
    const before = await runCompose(box, {
      follow: { _tag: "Release", glob: "v*" },
      pullSuffix: "-pr",
      api: apiFor("v1.0.0"),
    })
    expect(before.taken).toEqual(["patches/01-same"])
    expect(before.applied).toEqual(["patches/02-renamed", "patches/03-pr99", "patches/04-half"])

    // On v1.1.0, patches/02-renamed (commit match), patches/03-pr99 (pull-suffix), and the first
    // commit of patches/04-half are all taken; only the second commit of patches/04-half applies.
    const after = await runCompose(box, {
      follow: { _tag: "Release", glob: "v*" },
      pullSuffix: "-pr",
      api: apiFor("v1.1.0"),
    })
    expect(after.taken).toEqual(["patches/01-same", "patches/02-renamed", "patches/03-pr99"])
    expect(after.applied).toEqual(["patches/04-half"])
    expect(await showFile(box.origin, after.commit, "d1.txt")).toBe("first-up")
    expect(await showFile(box.origin, after.commit, "d2.txt")).toBe("second")
    const halfLog = await g(box.origin, [
      "log",
      "--format=%s|%an",
      "-n",
      "1",
      `${mergeD1}..${after.commit}^1`,
    ])
    expect(halfLog).toBe("feat: second half|Bob")
  })

  test("applies a patch built on top of another using only its own part and flags a third-or-more overlap for review", async () => {
    const box = await sandbox()
    const base = await commit(
      box.upstreamWork,
      { "p1.txt": "0\n", "p2.txt": "0\n", "one.txt": "0\n", "two.txt": "0\n" },
      "initial",
    )
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-base"])
    await commit(box.forkWork, { "one.txt": "one\n" }, "feat: first patch")

    await g(box.forkWork, ["checkout", "-q", "-b", "patches/02-stacked"])
    await commit(box.forkWork, { "two.txt": "two\n" }, "feat: second patch on top")

    await g(box.forkWork, ["checkout", "-q", "-b", "patches/03-partial", base])
    await commit(
      box.forkWork,
      { "p1.txt": "line1\n", "p2.txt": "line2\nline3\n" },
      "feat: three lines",
    )
    await g(box.forkWork, [
      "push",
      "-q",
      "origin",
      "patches/01-base",
      "patches/02-stacked",
      "patches/03-partial",
    ])

    // Upstream already has one of the three lines added by patches/03-partial (1/3).
    await commit(box.upstreamWork, { "p1.txt": "line1\n" }, "upstream adds line1")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    const outcome = await runCompose(box)
    expect(outcome.applied).toEqual(["patches/01-base", "patches/02-stacked", "patches/03-partial"])
    expect(outcome.review).toEqual(["patches/03-partial"])
    expect(await showFile(box.origin, outcome.commit, "one.txt")).toBe("one")
    expect(await showFile(box.origin, outcome.commit, "two.txt")).toBe("two")

    // The commit for patches/02-stacked touches only two.txt, not one.txt.
    const commits = (
      await g(box.origin, [
        "rev-list",
        "--reverse",
        `${await refSha(box.upstream, "refs/heads/main")}..${outcome.commit}`,
      ])
    ).split("\n")
    const stackedDiff = await g(box.origin, ["show", "--name-only", "--format=", commits[1]!])
    expect(stackedDiff).toBe("two.txt")
  })

  test("applies a stacked patch that merged a newer upstream commit than the patch beneath it", async () => {
    const box = await sandbox()
    const base1 = await commit(box.upstreamWork, { "a.txt": "0\n", "u.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base1])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-base"])
    await commit(box.forkWork, { "a.txt": "patch1\n" }, "feat: base patch")

    // Upstream advances after patches/01-base branched.
    const base2 = await commit(box.upstreamWork, { "u.txt": "upstream\n" }, "upstream move")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    // patches/02-stacked starts on patches/01-base, merges base2, and edits a.txt again.
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/02-stacked"])
    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["merge", "-q", "--no-edit", base2])
    await commit(box.forkWork, { "a.txt": "patch1\npatch2\n" }, "feat: stacked patch")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-base", "patches/02-stacked"])

    const outcome = await runCompose(box)
    expect(outcome.leftOut).toEqual([])
    expect(outcome.applied).toEqual(["patches/01-base", "patches/02-stacked"])
    expect(await showFile(box.origin, outcome.commit, "a.txt")).toBe("patch1\npatch2")
    expect(await showFile(box.origin, outcome.commit, "u.txt")).toBe("upstream")
  })

  test("does nothing when nothing changed and keeps candidate and target moving only forward", async () => {
    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "a.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-a"])
    await commit(box.forkWork, { "p.txt": "1\n" }, "feat: p")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-a"])

    const first = await runCompose(box)
    expect(first.changed).toBe(true)

    // Without publish, target still lags behind candidate, so changed stays true with the same commit.
    const repeated = await runCompose(box)
    expect(repeated.changed).toBe(true)
    expect(repeated.commit).toBe(first.commit)

    const pub1 = await runPublish(box, first.commit)
    expect(pub1.changed).toBe(true)
    expect(await refSha(box.origin, "refs/heads/patched/main")).toBe(first.commit)

    // Once published, compose sees target already matches candidate and sets changed to false.
    const afterPublish = await runCompose(box)
    expect(afterPublish.changed).toBe(false)
    expect(afterPublish.commit).toBe(first.commit)

    const pubRepeat = await runPublish(box, first.commit)
    expect(pubRepeat.changed).toBe(false)

    // Advance upstream, compose a second candidate, and verify first candidate is a parent.
    await commit(box.upstreamWork, { "a.txt": "1\n" }, "upstream update")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])
    const second = await runCompose(box)
    expect(second.changed).toBe(true)
    expect(second.commit).not.toBe(first.commit)
    const parents = (await g(box.origin, ["rev-list", "--parents", "-n", "1", second.commit]))
      .split(" ")
      .slice(1)
    expect(parents).toContain(first.commit)

    // Refuses to publish an old commit when candidate moved forward.
    await expect(runPublish(box, first.commit)).rejects.toThrow("is at")
    expect(await refSha(box.origin, "refs/heads/patched/main")).toBe(first.commit)

    // Refuses to publish when target diverged / is not an ancestor of candidate.
    await g(box.forkWork, ["fetch", "-q", "origin", "patched/main"])
    await g(box.forkWork, ["checkout", "-q", "--detach", first.commit])
    const movedTarget = await commit(
      box.forkWork,
      { "manual.txt": "x\n" },
      "manual commit on target",
    )
    await g(box.forkWork, ["push", "-q", "origin", `${movedTarget}:refs/heads/patched/main`])
    await expect(runPublish(box, second.commit)).rejects.toThrow("not a fast-forward")
    expect(await refSha(box.origin, "refs/heads/patched/main")).toBe(movedTarget)
  })

  test("refuses to publish when target moves during a push race", async () => {
    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "a.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])

    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-a"])
    await commit(box.forkWork, { "p.txt": "1\n" }, "feat: p")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-a"])

    const first = await runCompose(box)
    await runPublish(box, first.commit)

    await commit(box.upstreamWork, { "a.txt": "1\n" }, "upstream 2")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])
    const second = await runCompose(box)

    let racer = ""
    await g(box.forkWork, ["fetch", "-q", "origin", "patched/main"])
    await expect(
      runPublish(box, second.commit, {
        beforePush: Effect.promise(async () => {
          await g(box.forkWork, ["checkout", "-q", "--detach", first.commit])
          racer = await commit(box.forkWork, { "race.txt": "win\n" }, "race")
          await g(box.forkWork, ["push", "-q", "origin", `${racer}:refs/heads/patched/main`])
        }),
      }),
    ).rejects.toThrow("Could not push")
    expect(await refSha(box.origin, "refs/heads/patched/main")).toBe(racer)
  })

  test("refuses to push the first candidate over a branch that appeared meanwhile", async () => {
    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "a.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])
    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["checkout", "-q", "-B", "patches/01-a", base])
    await commit(box.forkWork, { "p.txt": "1\n" }, "feat: p")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-a"])

    await expect(
      runCompose(box, {
        // An ancestor of the candidate, so a push without the lease would move it.
        beforePush: Effect.promise(async () => {
          await g(box.forkWork, ["push", "-q", "origin", `${base}:refs/heads/patched/candidate`])
        }),
      }),
    ).rejects.toThrow("Could not push")
    expect(await refSha(box.origin, "refs/heads/patched/candidate")).toBe(base)
  })

  test("programs that Git starts do not see the token", async () => {
    process.env["UPDATE_FORK_TOKEN"] = "secret-token"
    const alias = "alias.show-token=!echo ${UPDATE_FORK_TOKEN:-none}"
    const result = await Effect.runPromise(
      git({ dir: tmpdir(), env: baseEnv }, ["-c", alias, "show-token"]),
    ).finally(() => delete process.env["UPDATE_FORK_TOKEN"])
    expect(result.stdout.trim()).toBe("none")
  })

  test("refuses unsafe branch inputs and unsafe remote patch branch names", async () => {
    const env = (overrides: Record<string, string>) => ({
      UPDATE_FORK_MODE: "compose",
      UPDATE_FORK_TOKEN: "x".repeat(40),
      UPDATE_FORK_UPSTREAM: "orig/repo",
      UPDATE_FORK_FOLLOW: "main",
      UPDATE_FORK_PATCHES: "patches/**",
      UPDATE_FORK_CANDIDATE: "patched/candidate",
      UPDATE_FORK_TARGET: "patched/main",
      UPDATE_FORK_ALLOW_LEFT_OUT: "false",
      GITHUB_REPOSITORY: "me/fork",
      ...overrides,
    })
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_CANDIDATE: "patches/candidate" }))),
    ).rejects.toThrow("cannot match patches")
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_TARGET: "patches/main" }))),
    ).rejects.toThrow("cannot match patches")
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_TARGET: "main" }))),
    ).rejects.toThrow("cannot be the followed branch")
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_CANDIDATE: "main" }))),
    ).rejects.toThrow("cannot be the followed branch")
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_CANDIDATE: "bad..branch" }))),
    ).rejects.toThrow("not a plain branch name")
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_COMPOSE_MESSAGE: "chore: {unknown}" }))),
    ).rejects.toThrow("unknown field")
    await expect(
      Effect.runPromise(readInputs(env({ UPDATE_FORK_LEAVE_OUT_MESSAGE: "one\ntwo" }))),
    ).rejects.toThrow("one line")

    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "a.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])
    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["push", "-q", "origin", `${base}:refs/heads/patches/foo+bar`])
    await expect(runCompose(box)).rejects.toThrow("not a plain branch name")

    // publish mode needs neither upstream nor follow.
    const publishInputs = await Effect.runPromise(
      readInputs({
        UPDATE_FORK_MODE: "publish",
        UPDATE_FORK_TOKEN: "x".repeat(40),
        UPDATE_FORK_COMMIT: base,
        GITHUB_REPOSITORY: "me/fork",
      }),
    )
    expect(publishInputs.upstream).toBeUndefined()
    expect(publishInputs.follow).toBeUndefined()
  })

  test("sends the Git token only to the fork fetch and push, and never to the original", async () => {
    const token = "secret-test-token-1234567890"
    const access = gitAccess(token)
    expect(JSON.stringify(access.env)).not.toContain(token)
    expect(JSON.stringify(access.env)).not.toContain("extraheader")
    expect(access.auth?.["GIT_CONFIG_KEY_2"]).toBe("http.https://github.com/.extraheader")

    // Verify with a real Git smart HTTP server serving both /upstream.git and /origin.git.
    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "a.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])
    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-http"])
    await commit(box.forkWork, { "http.txt": "ok\n" }, "feat: http")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-http"])
    await g(box.origin, ["config", "http.receivepack", "true"])
    await g(box.upstream, ["config", "http.uploadpack", "true"])

    const seen: Array<{ path: string; hasAuth: boolean }> = []
    const httpBackend = join(await g(box.root, ["--exec-path"]), "git-http-backend")
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url)
        seen.push({ path: url.pathname, hasAuth: request.headers.has("authorization") })
        const body = request.body ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array()
        const proc = Bun.spawn([httpBackend], {
          env: {
            GIT_PROJECT_ROOT: box.root,
            GIT_HTTP_EXPORT_ALL: "1",
            PATH_INFO: url.pathname,
            QUERY_STRING: url.search.slice(1),
            REQUEST_METHOD: request.method,
            CONTENT_TYPE: request.headers.get("content-type") ?? "",
            CONTENT_LENGTH: String(body.byteLength),
          },
          stdin: body,
          stdout: "pipe",
          stderr: "pipe",
        })
        const raw = new Uint8Array(await new Response(proc.stdout).arrayBuffer())
        await proc.exited
        const marker = new TextEncoder().encode("\r\n\r\n")
        let split = -1
        for (let i = 0; i <= raw.length - 4; i++) {
          if (
            raw[i] === marker[0] &&
            raw[i + 1] === marker[1] &&
            raw[i + 2] === marker[2] &&
            raw[i + 3] === marker[3]
          ) {
            split = i
            break
          }
        }
        const headerText = new TextDecoder().decode(raw.slice(0, split))
        const headers = new Headers()
        let status = 200
        for (const line of headerText.split("\r\n")) {
          if (line.startsWith("Status: ")) status = Number.parseInt(line.slice(8), 10)
          else {
            const colon = line.indexOf(":")
            if (colon > 0) headers.set(line.slice(0, colon), line.slice(colon + 1).trim())
          }
        }
        return new Response(raw.slice(split + 4), { status, headers })
      },
    })

    try {
      const originUrl = `http://127.0.0.1:${server.port}/origin.git`
      const upstreamUrl = `http://127.0.0.1:${server.port}/upstream.git`
      const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
      const localAuth = {
        ...baseEnv,
        GIT_CONFIG_COUNT: "3",
        GIT_CONFIG_KEY_2: `http.http://127.0.0.1:${server.port}/.extraheader`,
        GIT_CONFIG_VALUE_2: header,
      }
      const outcome = await Effect.runPromise(
        runIn(
          "compose",
          {
            repository: "me/fork",
            upstream: "orig/repo",
            follow: { _tag: "Branch", name: "main" },
            api: fakeUpstream(),
            patches: "patches/**",
            candidate: "patched/candidate",
            target: "patched/main",
            leaveOut: [],
            allowLeftOut: false,
          },
          { env: baseEnv, auth: localAuth },
          box.root,
          originUrl,
          upstreamUrl,
        ),
      )
      expect(outcome.changed).toBe(true)
      const upstreamRequests = seen.filter((entry) => entry.path.startsWith("/upstream.git"))
      const originRequests = seen.filter((entry) => entry.path.startsWith("/origin.git"))
      expect(upstreamRequests.length).toBeGreaterThan(0)
      expect(upstreamRequests.every((entry) => !entry.hasAuth)).toBe(true)
      expect(originRequests.length).toBeGreaterThan(0)
      expect(originRequests.every((entry) => entry.hasAuth)).toBe(true)
    } finally {
      await server.stop(true)
    }
  })

  test("makeUpstream sends the token through makeClient, batches GraphQL commit and PR lookups, treats missing items as not taken, and fails on errors", async () => {
    const authSeen: Array<string | null> = []
    const gqlCalls: string[] = []
    const token = "api-token-1234567890"
    const oidA = "a".repeat(40)
    const oidB = "b".repeat(40)
    const mergeA = "1".repeat(40)
    const mergePr = "2".repeat(40)
    const api = makeUpstream({
      repository: "orig/repo",
      token,
      baseUrl: "https://example.test",
      fetch: (async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        authSeen.push(headers.get("authorization"))
        if (url.endsWith("/graphql")) {
          const body = JSON.parse(typeof init?.body === "string" ? init.body : "") as {
            query: string
          }
          gqlCalls.push(body.query)
          if (gqlCalls.length === 1) {
            return new Response(
              JSON.stringify({
                data: {
                  repository: {
                    c0: {
                      associatedPullRequests: {
                        nodes: [
                          { number: 12, state: "MERGED", mergeCommit: { oid: mergeA } },
                          { number: 13, state: "OPEN", mergeCommit: null },
                        ],
                      },
                    },
                    c1: {},
                    c2: null,
                  },
                },
              }),
              { status: 200 },
            )
          }
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  p0: { number: 99, state: "MERGED", mergeCommit: { oid: mergePr } },
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify([
            { tag_name: "v2.0.0-nightly.2", draft: true, prerelease: true, published_at: null },
            {
              tag_name: "v2.0.0-nightly.1",
              draft: false,
              prerelease: true,
              published_at: "2026-12-01T00:00:00Z",
            },
          ]),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })
    expect(await Effect.runPromise(api.latestRelease("v*-nightly.*"))).toBe("v2.0.0-nightly.1")

    const extraOids = Array.from({ length: 18 }, (_, i) => i.toString(16).padStart(40, "c"))
    const info = await Effect.runPromise(api.mergedInfo([oidA, oidB, ...extraOids], [99]))
    expect(gqlCalls.length).toBe(2)
    expect(info.commits.get(oidA)).toEqual([{ number: 12, mergeCommit: mergeA }])
    expect(info.commits.get(oidB)).toEqual([])
    expect(info.pulls.get(99)).toEqual({ number: 99, mergeCommit: mergePr })
    expect(authSeen).toEqual([`Bearer ${token}`, `Bearer ${token}`, `Bearer ${token}`])

    const box = await sandbox()
    const base = await commit(box.upstreamWork, { "a.txt": "0\n" }, "initial")
    await g(box.upstreamWork, ["push", "-q", "origin", "main"])
    await g(box.forkWork, ["fetch", "-q", box.upstream, "main"])
    await g(box.forkWork, ["reset", "-q", "--hard", base])
    await g(box.forkWork, ["checkout", "-q", "-b", "patches/01-a"])
    await commit(box.forkWork, { "a.txt": "1\n" }, "feat: a")
    await g(box.forkWork, ["push", "-q", "origin", "patches/01-a"])
    const badApi = makeUpstream({
      repository: "orig/repo",
      token,
      baseUrl: "https://example.test",
      fetch: (async () =>
        new Response('{"errors":[{"message":"boom"}]}', {
          status: 200,
        })) as unknown as typeof fetch,
    })
    await expect(runCompose(box, { api: badApi })).rejects.toThrow("boom")
    expect(await hasRef(box.origin, "refs/heads/patched/candidate")).toBe(false)
  })

  test("inlineCode keeps untrusted text inside a single Markdown inline code span", () => {
    expect(inlineCode("a`b\n::error::boom")).toBe("``a`b ::error::boom``")
    expect(inlineCode("`edge`")).toBe("`` `edge` ``")
  })
})
