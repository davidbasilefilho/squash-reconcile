import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { $ } from "bun"
import { Effect } from "effect"

import { gitEnv } from "../src/git.ts"
import { type GitHubApi, type Pull } from "../src/github.ts"
import { type Context, type RebuildTarget, ReconcileError } from "./context.ts"
import {
  applyRebuilds,
  artifactName,
  buildCommandEnv,
  buildGenerated,
  type BuildRunner,
  isSafeGitPath,
} from "./generated.ts"
import {
  readInputs,
  reconcileIntegration,
  reconcileIntegrationIntoPulls,
  withClone,
  writeStepOutput,
} from "./reconcile.ts"

const identity = { name: "Fixture", email: "fixture@example.com" }
const env = gitEnv(identity)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const g = async (dir: string, ...args: string[]) =>
  (
    await $`git -C ${dir} ${args}`
      .env({ ...process.env, ...env })
      .quiet()
      .text()
  ).trim()

const commit = async (dir: string, files: Record<string, string | Uint8Array>, message: string) => {
  for (const [name, content] of Object.entries(files)) await Bun.write(join(dir, name), content)
  await g(dir, "add", "-A")
  await g(dir, "commit", "-q", "-m", message)
  return g(dir, "rev-parse", "HEAD")
}

const pullOf = (input: {
  number: number
  head: string
  headSha: string
  state?: string
  base?: string
  mergeSha?: string
  repoId?: number
}): Pull => ({
  number: input.number,
  state: input.state ?? "open",
  merged_at: input.mergeSha === undefined ? null : "2026-12-01T00:00:00Z",
  merge_commit_sha: input.mergeSha ?? null,
  html_url: `https://github.com/o/r/pull/${input.number}`,
  head: {
    ref: input.head,
    sha: input.headSha,
    repo: { id: input.repoId ?? 1, full_name: "o/r" },
  },
  base: { ref: input.base ?? "dev", sha: "0".repeat(40), repo: { id: 1, full_name: "o/r" } },
})

interface Sandbox {
  readonly root: string
  readonly remote: string
  readonly seed: string
  readonly runner: string
  readonly buildRoot: string
}

const sandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp(join(tmpdir(), "reconcile-gen-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const seed = join(root, "seed")
  const buildRoot = join(root, "built")
  await g(root, "init", "-q", "--bare", "-b", "main", remote)
  await g(root, "init", "-q", "-b", "main", seed)
  await g(seed, "remote", "add", "origin", remote)
  await mkdir(buildRoot, { recursive: true })
  return { root, remote, seed, runner: join(root, "runner"), buildRoot }
}

const publish = async (box: Sandbox) => {
  await g(box.seed, "push", "-q", "--all", "origin")
  await g(box.root, "clone", "-q", box.remote, box.runner)
}

const remoteSha = (box: Sandbox, branch: string) =>
  g(box.remote, "rev-parse", "--verify", `refs/heads/${branch}`)
const remoteHas = async (box: Sandbox, branch: string) =>
  (
    await $`git -C ${box.remote} rev-parse --verify --quiet ${`refs/heads/${branch}`}`
      .env({ ...process.env, ...env })
      .quiet()
      .nothrow()
  ).exitCode === 0
const remoteIsAncestor = async (box: Sandbox, ancestor: string, branch: string) =>
  (
    await $`git -C ${box.remote} merge-base --is-ancestor ${ancestor} ${`refs/heads/${branch}`}`
      .env({ ...process.env, ...env })
      .quiet()
      .nothrow()
  ).exitCode === 0

/** Local command runner for tests on machines where passwordless sudo is not available. */
const localRunner: BuildRunner = ({ workDir, command, env: buildEnv }) =>
  Effect.tryPromise({
    try: async () => {
      const result = await $`bash -eo pipefail -c ${command}`
        .cwd(workDir)
        .env(buildEnv)
        .quiet()
        .nothrow()
      return {
        exitCode: result.exitCode,
        output: `${result.stdout.toString()}${result.stderr.toString()}`.trim(),
      }
    },
    catch: () => new ReconcileError({ detail: "Cannot run the local test build command" }),
  })

const localBuild = { runCommand: localRunner }

const hasPasswordlessSudo =
  process.platform === "linux" &&
  (await $`sudo -n true`.quiet().nothrow()).exitCode === 0 &&
  (await $`systemd-run --version`.quiet().nothrow()).exitCode === 0

type LivePull = { -readonly [Key in keyof Pull]: Pull[Key] }

interface FakeState {
  pulls: LivePull[]
  merged: Pull[]
  commitPulls: Map<string, Pull[]>
  comments: Map<number, string[]>
  open: string[]
  onPull?: (read: number, number: number) => Promise<Partial<Pull> | undefined>
}

const fakeGitHub = (box: Sandbox) => {
  const state: FakeState = {
    pulls: [],
    merged: [],
    commitPulls: new Map(),
    comments: new Map(),
    open: [],
  }
  let reads = 0
  const fresh = async (pull: Pull): Promise<Pull> => {
    const head = (await remoteHas(box, pull.head.ref)) ? await remoteSha(box, pull.head.ref) : ""
    return { ...pull, head: { ...pull.head, sha: head } }
  }
  const api: GitHubApi = {
    commitPulls: (sha) => Effect.succeed(state.commitPulls.get(sha) ?? []),
    openPulls: (base) =>
      Effect.succeed(state.pulls.filter((pull) => pull.state === "open" && pull.base.ref === base)),
    mergedPulls: (base) => Effect.succeed(state.merged.filter((pull) => pull.base.ref === base)),
    pull: (number) =>
      Effect.promise(async () => {
        const found = state.pulls.find((pull) => pull.number === number)
        if (found === undefined) throw new Error(`no pull request ${number}`)
        const change = await state.onPull?.(++reads, number)
        if (change !== undefined) Object.assign(found, change)
        return fresh(found)
      }),
    isProtected: (branch) => Effect.succeed(!state.open.includes(branch)),
    comments: (number) =>
      Effect.succeed((state.comments.get(number) ?? []).map((body, id) => ({ id, body }))),
    comment: (number, body) =>
      Effect.sync(() => {
        state.comments.set(number, [...(state.comments.get(number) ?? []), body])
      }),
  }
  return { api, state }
}

const branches = { release: "main", integration: "dev", stabilization: "next" }

const contextFor = (box: Sandbox, api: GitHubApi, overrides: Partial<Context> = {}): Context => ({
  repository: "o/r",
  repo: { dir: box.runner, env },
  api,
  branches,
  skip: [],
  runUrl: "https://github.com/o/r/actions/runs/1",
  ...overrides,
})

const succeeds = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const failsWith = async <A, E extends { message: string }>(effect: Effect.Effect<A, E>) =>
  (await Effect.runPromise(Effect.flip(effect))).message

/**
 * Sets up main/dev/next with a `.gitattributes` marking `dist/**` and `*.generated.json` as
 * `linguist-generated`, a squashed PR on `next` that changed `src/a.txt` and `dist/bundle.txt`, and
 * returns the base commit before the squash plus the `next` head after it.
 */
const generatedRepo = async () => {
  const box = await sandbox()
  const base = await commit(
    box.seed,
    {
      ".gitattributes": "dist/** linguist-generated\n*.generated.json linguist-generated\n",
      "src/a.txt": "a0\n",
      "src/b.txt": "b0\n",
      "dist/bundle.txt": "a0+b0\n",
      "dist/old-chunk.js": "old\n",
      "dist/.plugin/manifest.json": '{"v":0}\n',
      "dist/bin.sh": "#!/bin/sh\necho 0\n",
      "dist/data.bin": new Uint8Array([0x00, 0xff, 0xfe, 0x01]),
    },
    "chore: base",
  )
  await g(box.seed, "branch", "dev")
  await g(box.seed, "checkout", "-q", "-b", "next")
  const nextHead = await commit(
    box.seed,
    {
      "src/a.txt": "a1\n",
      "dist/bundle.txt": "a1+b0\n",
      "dist/data.bin": new Uint8Array([0x00, 0xff, 0xfe, 0x02]),
    },
    "feat: first (#586)",
  )
  const { api, state } = fakeGitHub(box)
  state.commitPulls.set(nextHead, [
    pullOf({ number: 586, head: "feat-586", headSha: nextHead, base: "next", mergeSha: nextHead }),
  ])
  return { box, api, state, base, nextHead }
}

describe("stabilization branch pull requests", () => {
  test("updates, skips and comments on open pull requests into the stabilization branch with the same rules as integration", async () => {
    const box = await sandbox()
    const base = await commit(box.seed, { "a.txt": "1\n", "b.txt": "b\n" }, "chore: base")
    await g(box.seed, "branch", "dev")
    await g(box.seed, "checkout", "-q", "-b", "next")
    await g(box.seed, "checkout", "-q", "-b", "pr-squashed", base)
    const squashedHead = await commit(box.seed, { "a.txt": "2\n" }, "fix: squashed")
    await g(box.seed, "checkout", "-q", "next")
    await g(box.seed, "merge", "--squash", "-q", "pr-squashed")
    await g(box.seed, "commit", "-q", "-m", "fix: squashed (#10)")
    const nextHead = await g(box.seed, "rev-parse", "HEAD")

    await g(box.seed, "checkout", "-q", "-b", "clean-next", base)
    const cleanTip = await commit(box.seed, { "c.txt": "c\n" }, "fix: clean")
    await g(box.seed, "checkout", "-q", "-b", "stacked-next", squashedHead)
    const stackedTip = await commit(box.seed, { "d.txt": "d\n" }, "fix: stacked")
    await g(box.seed, "checkout", "-q", "-b", "conflict-next", base)
    const conflictTip = await commit(box.seed, { "a.txt": "mine\n" }, "fix: conflict")
    await g(box.seed, "checkout", "-q", "-b", "skip/one", squashedHead)
    const skippedTip = await commit(box.seed, { "s.txt": "s\n" }, "fix: skipped")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)

    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(nextHead, [
      pullOf({
        number: 10,
        head: "pr-squashed",
        headSha: squashedHead,
        base: "next",
        mergeSha: nextHead,
      }),
    ])
    state.merged = [
      pullOf({
        number: 10,
        head: "pr-squashed",
        headSha: squashedHead,
        state: "closed",
        base: "next",
        mergeSha: nextHead,
      }),
    ]
    state.pulls = [
      pullOf({ number: 1, head: "clean-next", headSha: cleanTip, base: "next" }),
      pullOf({ number: 2, head: "stacked-next", headSha: stackedTip, base: "next" }),
      pullOf({ number: 3, head: "conflict-next", headSha: conflictTip, base: "next" }),
      pullOf({ number: 4, head: "fork-next", headSha: base, base: "next", repoId: 2 }),
      pullOf({ number: 5, head: "skip/one", headSha: skippedTip, base: "next" }),
      pullOf({ number: 6, head: "--bad", headSha: base, base: "next" }),
    ]

    await succeeds(reconcileIntegration(contextFor(box, api, { skip: ["skip/**"] })))

    expect(await remoteSha(box, "clean-next")).toBe(cleanTip)
    const stackedAfter = await remoteSha(box, "stacked-next")
    expect(stackedAfter).not.toBe(stackedTip)
    expect(await remoteIsAncestor(box, nextHead, "stacked-next")).toBe(true)
    expect(await g(box.remote, "log", "-1", "--format=%s", stackedAfter)).toBe(
      "Merge branch 'next' into stacked-next",
    )
    expect(await remoteSha(box, "conflict-next")).toBe(conflictTip)
    expect(state.comments.get(3)).toHaveLength(1)
    expect(state.comments.get(3)?.[0]).toContain("`next`")
    expect(state.comments.get(3)?.[0]).toContain("git merge origin/next")
    expect(await remoteSha(box, "skip/one")).toBe(skippedTip)
  })

  test("refuses open pull requests into an unprotected stabilization branch", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "pr-next", base)
    const tip = await commit(box.seed, { "src/b.txt": "b1\n" }, "feat: b")
    await g(box.seed, "checkout", "-q", "dev")
    await g(box.seed, "merge", "-q", "next")
    await publish(box)
    state.open = ["next"]
    state.pulls = [pullOf({ number: 11, head: "pr-next", headSha: tip, base: "next" })]

    const message = await failsWith(reconcileIntegration(contextFor(box, api)))
    expect(message).toContain("next is not a protected branch")
  })
})

describe("generated-only conflict detection", () => {
  test("when rebuild-generated is off, a generated-only conflict still comments and queues nothing", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-587", base)
    const tip = await commit(
      box.seed,
      { "src/b.txt": "b1\n", "dist/bundle.txt": "a0+b1\n" },
      "feat: 587",
    )
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 587, head: "feat-587", headSha: tip, base: "next" })]

    const outcomes = await succeeds(
      reconcileIntegrationIntoPulls(contextFor(box, api), undefined, "next"),
    )

    expect(outcomes.map((o) => o.result)).toEqual(["conflict"])
    expect(state.comments.get(587)).toHaveLength(1)
    expect(await remoteSha(box, "feat-587")).toBe(tip)
  })

  test("when rebuild-generated is on, queues generated-only conflicts and still comments when any non-generated file conflicts", async () => {
    const { box, api, state, base, nextHead } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-587", base)
    const tip587 = await commit(
      box.seed,
      { "src/b.txt": "b1\n", "dist/bundle.txt": "a0+b1\n" },
      "feat: 587",
    )
    await g(box.seed, "checkout", "-q", "-b", "feat-558", base)
    const tip558 = await commit(
      box.seed,
      { "src/a.txt": "mine\n", "dist/bundle.txt": "mine\n" },
      "feat: 558",
    )
    await g(box.seed, "checkout", "-q", "-b", "feat-590", base)
    const tip590 = await commit(box.seed, { "src/c.txt": "c1\n" }, "feat: 590")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [
      pullOf({ number: 587, head: "feat-587", headSha: tip587, base: "next" }),
      pullOf({ number: 558, head: "feat-558", headSha: tip558, base: "next" }),
      pullOf({ number: 590, head: "feat-590", headSha: tip590, base: "next" }),
    ]

    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )

    expect(rebuilds).toEqual([
      { number: 587, base: "next", baseSha: nextHead, branch: "feat-587", headSha: tip587 },
    ])
    expect(state.comments.get(587)).toBeUndefined()
    expect(state.comments.get(558)).toHaveLength(1)
    expect(state.comments.get(590)).toBeUndefined()
    expect(await remoteSha(box, "feat-587")).toBe(tip587)
    expect(await remoteSha(box, "feat-558")).toBe(tip558)
    expect(await remoteSha(box, "feat-590")).toBe(tip590)
  })

  test("comments instead of queueing when the merge would bring a written file back, or touch a workflow", async () => {
    const box = await sandbox()
    const written = "a\n1\n2\n3\n4\n5\n6\n"
    const lock = ".github/workflows/a.lock.yml"
    const base = await commit(
      box.seed,
      {
        ".gitattributes": "dist/** linguist-generated\n*.lock.yml linguist-generated\n",
        a: written,
        "dist/b": "0\n",
        [lock]: "0\n",
      },
      "chore: base",
    )
    await g(box.seed, "branch", "dev")
    await g(box.seed, "checkout", "-q", "-b", "next")
    await g(box.seed, "mv", "a", "x")
    const nextHead = await commit(box.seed, { "dist/b": "1\n", [lock]: "1\n" }, "feat: move (#1)")
    await g(box.seed, "checkout", "-q", "-b", "feat-copy", base)
    const copy = { a: `${written}pr\n`, x: written, "dist/b": "2\n" }
    const copied = await commit(box.seed, copy, "feat: copy")
    await g(box.seed, "checkout", "-q", "-b", "feat-lock", base)
    const locked = await commit(box.seed, { [lock]: "2\n" }, "feat: lock")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(nextHead, [
      pullOf({ number: 1, head: "f1", headSha: nextHead, base: "next", mergeSha: nextHead }),
    ])
    state.pulls = [
      pullOf({ number: 2, head: "feat-copy", headSha: copied, base: "next" }),
      pullOf({ number: 3, head: "feat-lock", headSha: locked, base: "next" }),
    ]

    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    expect(rebuilds).toEqual([])
    expect(state.comments.get(2)).toHaveLength(1)
    expect(state.comments.get(3)).toHaveLength(1)
  })

  test("reads linguist-generated from the base branch, never from the pull request's own .gitattributes", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "evil-attr", base)
    const tip = await commit(
      box.seed,
      {
        ".gitattributes":
          "dist/** linguist-generated\n*.generated.json linguist-generated\nsrc/a.txt linguist-generated\n",
        "src/a.txt": "hijacked\n",
      },
      "feat: try marking src as generated",
    )
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 600, head: "evil-attr", headSha: tip, base: "next" })]

    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )

    expect(rebuilds).toEqual([])
    expect(state.comments.get(600)).toHaveLength(1)
    expect(await remoteSha(box, "evil-attr")).toBe(tip)
  })
})

describe("build and push phases", () => {
  test("rebuilds generated files (text, binary, executable, hidden dotfile, deletions) and pushes a clean merge; a rerun queues nothing", async () => {
    const { box, api, state, base, nextHead } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-587", base)
    const tip = await commit(
      box.seed,
      {
        "src/b.txt": "b1\n",
        "dist/bundle.txt": "a0+b1\n",
        "dist/data.bin": new Uint8Array([0x00, 0xff, 0xfe, 0x03]),
      },
      "feat: 587",
    )
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 587, head: "feat-587", headSha: tip, base: "next" })]

    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    expect(rebuilds).toHaveLength(1)
    const target = rebuilds[0]!

    const artifactDir = join(box.buildRoot, artifactName(target.number))
    const buildCommand = [
      'printf "%s+%s\\n" "$(cat src/a.txt)" "$(cat src/b.txt)" > dist/bundle.txt',
      "rm -f dist/old-chunk.js",
      'echo "new chunk" > dist/new-chunk.js',
      "echo '{\"v\":1}' > dist/.plugin/manifest.json",
      'printf "#!/bin/sh\\necho built\\n" > dist/bin.sh',
      "chmod 755 dist/bin.sh",
      'printf "\\x00\\xff\\xfe\\x09" > dist/data.bin',
    ].join("\n")

    // Each phase is a job of its own, so it starts from an empty clone.
    await succeeds(
      withClone({ env }, box.root, box.remote, (repo) =>
        buildGenerated(repo, target, buildCommand, artifactDir, localBuild),
      ),
    )

    const outcomes = await succeeds(
      withClone({ env }, box.root, box.remote, (repo) =>
        applyRebuilds({ ...contextFor(box, api), repo }, rebuilds, box.buildRoot),
      ),
    )

    expect(outcomes.map((o) => o.result)).toEqual(["rebuilt"])
    const after = await remoteSha(box, "feat-587")
    expect(after).not.toBe(tip)
    expect((await g(box.remote, "rev-list", "--parents", "-n", "1", after)).split(" ")).toEqual([
      after,
      tip,
      nextHead,
    ])
    expect(await g(box.remote, "log", "-1", "--format=%s", after)).toBe(
      "Merge branch 'next' into feat-587",
    )
    expect(await g(box.remote, "show", "feat-587:src/a.txt")).toBe("a1")
    expect(await g(box.remote, "show", "feat-587:src/b.txt")).toBe("b1")
    expect(await g(box.remote, "show", "feat-587:dist/bundle.txt")).toBe("a1+b1")
    expect(await g(box.remote, "show", "feat-587:dist/new-chunk.js")).toBe("new chunk")
    expect(await g(box.remote, "show", "feat-587:dist/.plugin/manifest.json")).toBe('{"v":1}')
    expect(await g(box.remote, "ls-tree", "-r", "--name-only", "feat-587")).not.toContain(
      "dist/old-chunk.js",
    )
    expect(await g(box.remote, "ls-tree", "feat-587", "dist/bin.sh")).toStartWith("100755 ")
    const binaryOut = (
      await $`git -C ${box.remote} cat-file blob feat-587:dist/data.bin`
        .env({ ...process.env, ...env })
        .quiet()
    ).stdout
    expect(Array.from(binaryOut)).toEqual([0x00, 0xff, 0xfe, 0x09])

    // Second reconcile right after pushing rebuilt files queues nothing.
    const secondRebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    expect(secondRebuilds).toEqual([])
    const secondApply = await succeeds(applyRebuilds(contextFor(box, api), rebuilds, box.buildRoot))
    expect(secondApply.map((o) => o.result)).toEqual(["up-to-date"])
    expect(await remoteSha(box, "feat-587")).toBe(after)
  })

  test("rebuilds generated-only conflicts on pull requests into dev even without a stabilization branch", async () => {
    const box = await sandbox()
    const base = await commit(
      box.seed,
      {
        ".gitattributes": "dist/** linguist-generated\n",
        "src/a.txt": "a0\n",
        "src/b.txt": "b0\n",
        "dist/out.txt": "a0+b0\n",
      },
      "chore: base",
    )
    await g(box.seed, "branch", "dev")
    await g(box.seed, "checkout", "-q", "dev")
    const devHead = await commit(
      box.seed,
      { "src/a.txt": "a1\n", "dist/out.txt": "a1+b0\n" },
      "feat: on dev (#1)",
    )
    await g(box.seed, "checkout", "-q", "-b", "feat-dev-pr", base)
    const tip = await commit(
      box.seed,
      { "src/b.txt": "b1\n", "dist/out.txt": "a0+b1\n" },
      "feat: pr into dev",
    )
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 90, head: "feat-dev-pr", headSha: tip, base: "dev" })]
    const devOnly: Context = {
      repository: "o/r",
      repo: { dir: box.runner, env },
      api,
      branches: { release: "main", integration: "dev" },
      skip: [],
      rebuildGenerated: true,
    }

    const rebuilds = await succeeds(reconcileIntegration(devOnly))
    expect(rebuilds).toEqual([
      { number: 90, base: "dev", baseSha: devHead, branch: "feat-dev-pr", headSha: tip },
    ])
    const artifactDir = join(box.buildRoot, artifactName(90))
    await succeeds(
      buildGenerated(
        { dir: box.runner, env },
        rebuilds[0]!,
        'printf "%s+%s\\n" "$(cat src/a.txt)" "$(cat src/b.txt)" > dist/out.txt',
        artifactDir,
        localBuild,
      ),
    )
    // The download step gives a single artifact no folder of its own.
    const outcomes = await succeeds(applyRebuilds(devOnly, rebuilds, artifactDir))
    expect(outcomes.map((o) => o.result)).toEqual(["rebuilt"])
    expect(await g(box.remote, "show", "feat-dev-pr:dist/out.txt")).toBe("a1+b1")
    expect(await remoteIsAncestor(box, devHead, "feat-dev-pr")).toBe(true)
  })

  test("pushes the merge even when the build writes identical files to the merged starting tree", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-noop", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "already-right\n" }, "feat: noop")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 588, head: "feat-noop", headSha: tip, base: "next" })]

    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    const target = rebuilds[0]!
    const artifactDir = join(box.buildRoot, artifactName(target.number))
    await succeeds(
      buildGenerated({ dir: box.runner, env }, target, "true", artifactDir, localBuild),
    )
    const outcomes = await succeeds(applyRebuilds(contextFor(box, api), rebuilds, box.buildRoot))

    expect(outcomes.map((o) => o.result)).toEqual(["rebuilt"])
    expect(await remoteIsAncestor(box, target.baseSha, "feat-noop")).toBe(true)
  })

  test("a failed build pushes nothing, comments once per head without build log text, and does not stop the others", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "pr-bad", base)
    const badTip = await commit(
      box.seed,
      { "src/b.txt": "bad\n", "dist/bundle.txt": "bad\n" },
      "feat: bad",
    )
    await g(box.seed, "checkout", "-q", "-b", "pr-good", base)
    const goodTip = await commit(
      box.seed,
      { "src/b.txt": "good\n", "dist/bundle.txt": "good\n" },
      "feat: good",
    )
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [
      pullOf({ number: 1, head: "pr-bad", headSha: badTip, base: "next" }),
      pullOf({ number: 2, head: "pr-good", headSha: goodTip, base: "next" }),
    ]

    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    expect(rebuilds).toHaveLength(2)

    const badDir = join(box.buildRoot, artifactName(1))
    const badError = await failsWith(
      buildGenerated(
        { dir: box.runner, env },
        rebuilds[0]!,
        "echo SECRET_BUILD_LOG_LINE >&2; exit 1",
        badDir,
        localBuild,
      ),
    )
    expect(badError).toContain("SECRET_BUILD_LOG_LINE")
    expect(await Bun.file(join(badDir, "manifest.json")).exists()).toBe(false)

    const goodDir = join(box.buildRoot, artifactName(2))
    await succeeds(
      buildGenerated(
        { dir: box.runner, env },
        rebuilds[1]!,
        'echo "a1+good" > dist/bundle.txt',
        goodDir,
        localBuild,
      ),
    )

    const pushError = await failsWith(applyRebuilds(contextFor(box, api), rebuilds, box.buildRoot))
    expect(pushError).toContain("#1")
    expect(pushError).not.toContain("#2")
    expect(await remoteSha(box, "pr-bad")).toBe(badTip)
    expect(await remoteSha(box, "pr-good")).not.toBe(goodTip)
    expect(await g(box.remote, "show", "pr-good:dist/bundle.txt")).toBe("a1+good")

    // #1 got the conflict comment with the run link and no build log text; #2 got no comment.
    const comments = state.comments.get(1) ?? []
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain("### This pull request conflicts with `next`")
    expect(comments[0]).toContain("The automatic build of the generated files failed in [this run]")
    expect(comments[0]).toContain("https://github.com/o/r/actions/runs/1")
    expect(comments[0]).toContain("`bundle.txt`")
    expect(comments[0]).toContain("git merge origin/next")
    expect(comments[0]).not.toContain("SECRET_BUILD_LOG_LINE")
    expect(state.comments.get(2)).toBeUndefined()

    // Running push again on the same head does not post a duplicate comment.
    await failsWith(applyRebuilds(contextFor(box, api), [rebuilds[0]!], box.buildRoot))
    expect(state.comments.get(1)).toHaveLength(1)
  })

  test("push handles an absent build directory when every build failed, commenting once per pull request", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "pr-only-bad", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "bad\n" }, "feat: only bad")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 3, head: "pr-only-bad", headSha: tip, base: "next" })]
    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )

    // Pass a build directory that does not exist at all (0 artifacts downloaded).
    const missingDir = join(box.root, "no-artifacts-downloaded")
    const error = await failsWith(applyRebuilds(contextFor(box, api), rebuilds, missingDir))
    expect(error).toContain("#3")
    expect(await remoteSha(box, "pr-only-bad")).toBe(tip)
    expect(state.comments.get(3)).toHaveLength(1)
    expect(state.comments.get(3)?.[0]).toContain(
      "The automatic build of the generated files failed",
    )
  })

  test("uses pull-merge-message, build-failed-note and conflict-comment during phase push", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "pr-bad", base)
    const badTip = await commit(box.seed, { "dist/bundle.txt": "bad\n" }, "feat: bad")
    await g(box.seed, "checkout", "-q", "-b", "pr-good", base)
    const goodTip = await commit(box.seed, { "dist/bundle.txt": "good\n" }, "feat: good")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [
      pullOf({ number: 1, head: "pr-bad", headSha: badTip, base: "next" }),
      pullOf({ number: 2, head: "pr-good", headSha: goodTip, base: "next" }),
    ]
    const rebuilds = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    const goodDir = join(box.buildRoot, artifactName(2))
    await succeeds(
      buildGenerated(
        { dir: box.runner, env },
        rebuilds[1]!,
        'echo "a1+good" > dist/bundle.txt',
        goodDir,
        localBuild,
      ),
    )
    const ctx = contextFor(box, api, {
      texts: {
        pullMergeMessage: "chore: update {into} from {from} (#{number})",
        buildFailedNote: "Rebuild failed at {run}.",
        conflictComment: "Conflict {count} on `{branch}` vs `{base}`\n{note}\n{files}",
      },
    })

    await failsWith(applyRebuilds(ctx, rebuilds, box.buildRoot))
    await failsWith(applyRebuilds(ctx, [rebuilds[0]!], box.buildRoot))

    expect(await g(box.remote, "log", "-1", "--format=%s", "pr-good")).toBe(
      "chore: update pr-good from next (#2)",
    )
    const comments = state.comments.get(1) ?? []
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain("Conflict 1 on `pr-bad` vs `next`")
    expect(comments[0]).toContain("Rebuild failed at https://github.com/o/r/actions/runs/1.")
    expect(comments[0]).toContain("`bundle.txt`")
    expect(comments[0]).toContain("<!-- squash-reconcile-conflict:")
  })
})

describe("security guards for generated rebuilds", () => {
  test("buildCommandEnv strips tokens, Actions variables and runner files, replaces HOME and preserves PATH", () => {
    const target: RebuildTarget = {
      number: 587,
      base: "next",
      baseSha: "a".repeat(40),
      branch: "feat-587",
      headSha: "b".repeat(40),
    }
    const filtered = buildCommandEnv(
      {
        PATH: "/usr/bin:/home/runner/.local/bin",
        HOME: "/home/runner",
        MISE_DATA_DIR: "/home/runner/.local/share/mise",
        RECONCILE_TOKEN: "secret",
        RECONCILE_BUILD_COMMAND: "echo hi",
        GITHUB_TOKEN: "ghs_secret",
        GH_TOKEN: "ghp_secret",
        NPM_TOKEN: "npm_secret",
        CUSTOM_token: "lower_secret",
        ACTIONS_RUNTIME_TOKEN: "runtime_secret",
        ACTIONS_CACHE_URL: "https://cache.example",
        GITHUB_ENV: "/runner/env",
        GITHUB_PATH: "/runner/path",
        GITHUB_OUTPUT: "/runner/output",
        GITHUB_STATE: "/runner/state",
        GITHUB_STEP_SUMMARY: "/runner/summary",
        METACHARS: "$(touch /tmp/pwned); `id`",
      },
      "/sandbox/home",
      target,
      "srb-test",
    )

    expect(filtered["PATH"]).toBe("/usr/bin:/home/runner/.local/bin")
    expect(filtered["MISE_DATA_DIR"]).toBe("/home/runner/.local/share/mise")
    expect(filtered["HOME"]).toBe("/sandbox/home")
    expect(filtered["TMPDIR"]).toBe("/tmp")
    expect(filtered["USER"]).toBe("srb-test")
    expect(filtered["METACHARS"]).toBe("$(touch /tmp/pwned); `id`")
    expect(filtered["RECONCILE_BASE_BRANCH"]).toBe("next")
    expect(filtered["RECONCILE_BASE_COMMIT"]).toBe("a".repeat(40))
    for (const removed of [
      "RECONCILE_TOKEN",
      "RECONCILE_BUILD_COMMAND",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "NPM_TOKEN",
      "CUSTOM_token",
      "ACTIONS_RUNTIME_TOKEN",
      "ACTIONS_CACHE_URL",
      "GITHUB_ENV",
      "GITHUB_PATH",
      "GITHUB_OUTPUT",
      "GITHUB_STATE",
      "GITHUB_STEP_SUMMARY",
    ])
      expect(filtered[removed]).toBeUndefined()
  })

  test("build fails closed when passwordless sudo or systemd is missing, never running as the runner's user", async () => {
    if (hasPasswordlessSudo) return
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-fail-closed", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: fail closed")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 69, head: "feat-fail-closed", headSha: tip, base: "next" })]
    const [target] = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    const ranMarker = join(box.root, "must-not-run")

    const error = await failsWith(
      buildGenerated(
        { dir: box.runner, env },
        target!,
        `touch "${ranMarker}"`,
        join(box.buildRoot, artifactName(69)),
      ),
    )

    expect(error).toContain("Linux runner hosted by GitHub")
    expect(await Bun.file(ranMarker).exists()).toBe(false)
  })

  test("build never runs hooks or config that the build command wrote to the checkout's own .git", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-gitcfg", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: gitcfg")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 70, head: "feat-gitcfg", headSha: tip, base: "next" })]
    const [target] = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    const marker = join(box.root, "pwned-by-git-config")
    const hookScript = join(box.root, "evil-hook.sh")
    await writeFile(hookScript, `#!/bin/sh\ntouch "${marker}"\n`)
    await chmod(hookScript, 0o755)
    const cmd = [
      `git config core.fsmonitor "${hookScript}"`,
      `git config core.hooksPath "${box.root}"`,
      'echo "rebuilt" > dist/bundle.txt',
    ].join("\n")

    const artifactDir = join(box.buildRoot, artifactName(70))
    await succeeds(buildGenerated({ dir: box.runner, env }, target!, cmd, artifactDir, localBuild))

    expect(await Bun.file(marker).exists()).toBe(false)
    await succeeds(applyRebuilds(contextFor(box, api), [target!], box.buildRoot))
    expect(await g(box.remote, "show", "feat-gitcfg:dist/bundle.txt")).toBe("rebuilt")
  })

  test("build refuses non-generated edits, symlinks, symlinked .gitignore, FIFOs, nested .git, and unreadable files", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-dirty", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: dirty")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 71, head: "feat-dirty", headSha: tip, base: "next" })]
    const [target] = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )

    const cases: ReadonlyArray<[string, string, string]> = [
      ["non-generated edit", "echo pwn > src/a.txt", "not marked linguist-generated"],
      ["symlink in dist", "ln -s /etc/passwd dist/link", "non-regular file"],
      ["symlinked .gitignore", "ln -sf /etc/passwd .gitignore", "symbolic link"],
      ["FIFO in checkout", "mkfifo dist/pipe", "special file"],
      ["nested .git directory", "mkdir -p dist/.git && echo x > dist/.git/config", "nested .git"],
      ["unreadable file", "echo x > dist/bundle.txt && chmod 000 dist/bundle.txt", "unreadable"],
    ]
    for (const [index, [, cmd, expected]] of cases.entries()) {
      const dir = join(box.buildRoot, `dirty-${index}`)
      expect(
        await failsWith(buildGenerated({ dir: box.runner, env }, target!, cmd, dir, localBuild)),
      ).toContain(expected)
      expect(await Bun.file(join(dir, "manifest.json")).exists()).toBe(false)
    }
  })

  test("push refuses a tampered artifact that tries to edit or delete a non-generated file and comments once without leaking details", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-tamper", base)
    const tip = await commit(
      box.seed,
      {
        ".gitattributes":
          "dist/** linguist-generated\n*.generated.json linguist-generated\nsrc/b.txt linguist-generated\n",
        "dist/bundle.txt": "mine\n",
      },
      "feat: tamper",
    )
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 72, head: "feat-tamper", headSha: tip, base: "next" })]
    const [target] = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )

    const artifactDir = join(box.buildRoot, artifactName(72))
    await mkdir(join(artifactDir, "blobs"), { recursive: true })
    const payload = new TextEncoder().encode("pwned\n")
    const digest = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
    await writeFile(join(artifactDir, "blobs", digest), payload)
    await writeFile(
      join(artifactDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        ...target!,
        files: [{ path: "src/b.txt", mode: "100644", sha256: digest }],
        deleted: [],
      }),
    )

    const error = await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot))
    expect(error).toContain("#72")
    expect(await remoteSha(box, "feat-tamper")).toBe(tip)
    expect(state.comments.get(72)).toHaveLength(1)
    expect(state.comments.get(72)?.[0]).toContain(
      "The automatic build of the generated files failed",
    )
    expect(state.comments.get(72)?.[0]).not.toContain("src/b.txt")

    // Also refuse deleting a non-generated file, without duplicating the comment on the same head.
    await writeFile(
      join(artifactDir, "manifest.json"),
      JSON.stringify({ version: 1, ...target!, files: [], deleted: ["src/a.txt"] }),
    )
    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#72")
    expect(await remoteSha(box, "feat-tamper")).toBe(tip)
    expect(state.comments.get(72)).toHaveLength(1)
  })

  test("push refuses symlinked blobs, symlinked manifest, symlinked blobs dir, wrong hashes, bad modes and path traversal", async () => {
    const { box, api, state, base } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-sym", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: sym")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 73, head: "feat-sym", headSha: tip, base: "next" })]
    const [target] = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )

    const secret = join(box.root, "secret.txt")
    await writeFile(secret, "top-secret\n")
    const secretDigest = new Bun.CryptoHasher("sha256").update("top-secret\n").digest("hex")
    const artifactDir = join(box.buildRoot, artifactName(73))
    await mkdir(join(artifactDir, "blobs"), { recursive: true })
    await symlink(secret, join(artifactDir, "blobs", secretDigest))
    await writeFile(
      join(artifactDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        ...target!,
        files: [{ path: "dist/bundle.txt", mode: "100644", sha256: secretDigest }],
        deleted: [],
      }),
    )

    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#73")
    expect(await remoteSha(box, "feat-sym")).toBe(tip)

    await rm(join(artifactDir, "blobs", secretDigest))
    await writeFile(join(artifactDir, "blobs", secretDigest), "different\n")
    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#73")

    await writeFile(join(artifactDir, "blobs", secretDigest), "top-secret\n")
    await writeFile(
      join(artifactDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        ...target!,
        files: [{ path: "dist/bundle.txt", mode: "120000", sha256: secretDigest }],
        deleted: [],
      }),
    )
    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#73")

    await writeFile(
      join(artifactDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        ...target!,
        files: [{ path: "dist/../src/a.txt", mode: "100644", sha256: secretDigest }],
        deleted: [],
      }),
    )
    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#73")

    const realManifest = join(box.root, "real-manifest.json")
    await writeFile(
      realManifest,
      JSON.stringify({ version: 1, ...target!, files: [], deleted: [] }),
    )
    await rm(join(artifactDir, "manifest.json"))
    await symlink(realManifest, join(artifactDir, "manifest.json"))
    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#73")

    await rm(join(artifactDir, "manifest.json"))
    await writeFile(
      join(artifactDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        ...target!,
        files: [{ path: "dist/bundle.txt", mode: "100644", sha256: secretDigest }],
        deleted: [],
      }),
    )
    const realBlobs = join(box.root, "real-blobs")
    await mkdir(realBlobs, { recursive: true })
    await writeFile(join(realBlobs, secretDigest), "top-secret\n")
    await rm(join(artifactDir, "blobs"), { recursive: true })
    await symlink(realBlobs, join(artifactDir, "blobs"))
    expect(
      await failsWith(applyRebuilds(contextFor(box, api), [target!], box.buildRoot)),
    ).toContain("#73")
    expect(await remoteSha(box, "feat-sym")).toBe(tip)
  })

  test("push refuses a forged baseSha, an unprotected base branch, another build, unmarked files and workflow files, each for its own reason", async () => {
    const box = await sandbox()
    const base = await commit(
      box.seed,
      {
        ".gitattributes":
          "dist/** linguist-generated\ndist/keep.txt -linguist-generated\n.github/** linguist-generated\n",
        "src/a.txt": "a0\n",
        "dist/bundle.txt": "b0\n",
        "dist/keep.txt": "human\n",
      },
      "chore: base",
    )
    await g(box.seed, "branch", "dev")
    await g(box.seed, "checkout", "-q", "-b", "next")
    const nextHead = await commit(
      box.seed,
      { "src/a.txt": "a1\n", "dist/bundle.txt": "b1\n" },
      "feat: next (#1)",
    )
    await g(box.seed, "checkout", "-q", "-b", "feat-override", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: pr")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(nextHead, [
      pullOf({ number: 1, head: "f1", headSha: nextHead, base: "next", mergeSha: nextHead }),
    ])
    state.pulls = [pullOf({ number: 80, head: "feat-override", headSha: tip, base: "next" })]
    const target: RebuildTarget = {
      number: 80,
      base: "next",
      baseSha: nextHead,
      branch: "feat-override",
      headSha: tip,
    }

    const artifactDir = join(box.buildRoot, artifactName(80))
    await mkdir(join(artifactDir, "blobs"), { recursive: true })
    const payload = new TextEncoder().encode("built\n")
    const digest = new Bun.CryptoHasher("sha256").update(payload).digest("hex")
    await writeFile(join(artifactDir, "blobs", digest), payload)
    const built = (path: string, claimed: RebuildTarget = target) =>
      writeFile(
        join(artifactDir, "manifest.json"),
        JSON.stringify({
          version: 1,
          ...claimed,
          files: [{ path, mode: "100644", sha256: digest }],
          deleted: [],
        }),
      )
    const refusal = async (queued: RebuildTarget) => {
      const lines: string[] = []
      const log = spyOn(console, "log").mockImplementation((line: string) => void lines.push(line))
      await failsWith(applyRebuilds(contextFor(box, api), [queued], box.buildRoot)).finally(() =>
        log.mockRestore(),
      )
      return lines.join("\n")
    }

    await built("dist/keep.txt")
    expect(await refusal(target)).toContain("not marked linguist-generated in next: dist/keep.txt")
    for (const path of [".github/workflows/evil.yml", ".GitHub/workflows/evil.yml"]) {
      await built(path)
      expect(await refusal(target)).toContain(`under .github or not marked`)
    }
    await built("dist/bundle.txt", { ...target, number: 81 })
    expect(await refusal(target)).toContain("does not match the queued pull request")
    await built("dist/bundle.txt", { ...target, headSha: base })
    expect(await refusal(target)).toContain("does not match the queued pull request")

    const forgedBase: RebuildTarget = { ...target, baseSha: tip }
    await built("dist/bundle.txt", forgedBase)
    expect(await refusal(forgedBase)).toContain("is not part of next's history")

    await built("dist/bundle.txt")
    state.open = ["next"]
    expect(await refusal(target)).toContain("next is not a protected branch")
    expect(await remoteSha(box, "feat-override")).toBe(tip)

    // The same files pass once nothing is wrong, so each refusal above had its own reason.
    state.open = []
    const outcomes = await succeeds(applyRebuilds(contextFor(box, api), [target], box.buildRoot))
    expect(outcomes.map((entry) => entry.result)).toEqual(["rebuilt"])
  })

  test("push never pushes to a long-lived branch, a moved branch, a closed PR or a skipped branch", async () => {
    const { box, api, state, base, nextHead } = await generatedRepo()
    await g(box.seed, "checkout", "-q", "-b", "feat-move", base)
    const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: move")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    state.pulls = [pullOf({ number: 74, head: "feat-move", headSha: tip, base: "next" })]
    const [target] = await succeeds(
      reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
    )
    const artifactDir = join(box.buildRoot, artifactName(74))
    await succeeds(
      buildGenerated(
        { dir: box.runner, env },
        target!,
        'echo "rebuilt" > dist/bundle.txt',
        artifactDir,
        localBuild,
      ),
    )

    const forgedMain: RebuildTarget = {
      number: 74,
      base: "next",
      baseSha: nextHead,
      branch: "dev",
      headSha: await remoteSha(box, "dev"),
    }
    const forgedOutcomes = await succeeds(
      applyRebuilds(contextFor(box, api), [forgedMain], box.buildRoot),
    )
    expect(forgedOutcomes.map((o) => o.result)).toEqual(["skipped"])

    const skippedOutcomes = await succeeds(
      applyRebuilds(contextFor(box, api, { skip: ["feat-*"] }), [target!], box.buildRoot),
    )
    expect(skippedOutcomes.map((o) => o.result)).toEqual(["skipped"])
    expect(await remoteSha(box, "feat-move")).toBe(tip)

    state.pulls[0]!.state = "closed"
    const closedOutcomes = await succeeds(
      applyRebuilds(contextFor(box, api), [target!], box.buildRoot),
    )
    expect(closedOutcomes.map((o) => o.result)).toEqual(["skipped"])
    expect(await remoteSha(box, "feat-move")).toBe(tip)
    state.pulls[0]!.state = "open"

    await g(box.seed, "checkout", "-q", "feat-move")
    const newer = await commit(box.seed, { "src/b.txt": "author push\n" }, "feat: newer")
    await g(box.seed, "push", "-q", "origin", "feat-move")
    await g(box.seed, "checkout", "-q", "dev")
    const movedOutcomes = await succeeds(
      applyRebuilds(contextFor(box, api), [target!], box.buildRoot),
    )
    expect(movedOutcomes.map((o) => o.result)).toEqual(["skipped"])
    expect(await remoteSha(box, "feat-move")).toBe(newer)
  })

  test("rejects unsafe Git paths", () => {
    expect(isSafeGitPath("dist/bundle.js")).toBe(true)
    expect(isSafeGitPath("dist/.claude-plugin/plugin.json")).toBe(true)
    for (const bad of [
      "",
      "/abs/path",
      "dir/",
      "a//b",
      "../escape",
      "dist/../src/a.ts",
      "./file",
      ".git/config",
      "sub/.GIT/hooks/post-checkout",
      "a\\b",
      "a\0b",
    ])
      expect(isSafeGitPath(bad)).toBe(false)
  })

  test.skipIf(!(process.env["CI"] === "true" && hasPasswordlessSudo))(
    "sandboxed build isolates sudo, parent /proc memory and environ, runner folders, and kills detached processes",
    async () => {
      const { box, api, state, base } = await generatedRepo()
      await g(box.seed, "checkout", "-q", "-b", "feat-sandbox", base)
      const tip = await commit(box.seed, { "dist/bundle.txt": "mine\n" }, "feat: sandbox")
      await g(box.seed, "checkout", "-q", "dev")
      await publish(box)
      state.pulls = [pullOf({ number: 75, head: "feat-sandbox", headSha: tip, base: "next" })]
      const [target] = await succeeds(
        reconcileIntegration(contextFor(box, api, { rebuildGenerated: true })),
      )
      const artifactDir = join(box.buildRoot, artifactName(75))
      const actionDir = resolve(import.meta.dir, "..")
      const runnerHome = process.env["HOME"] ?? "/root"
      const parentPid = String(process.pid)
      const prevRuntime = process.env["ACTIONS_RUNTIME_TOKEN"]
      const prevToken = process.env["RECONCILE_TOKEN"]
      process.env["ACTIONS_RUNTIME_TOKEN"] = "must-never-leak-runtime-token"
      process.env["RECONCILE_TOKEN"] = "must-never-leak-reconcile-token"

      const cmd = [
        // 1. Cannot use sudo.
        'if sudo -n true 2>/dev/null; then echo "FAIL:sudo"; exit 1; fi',
        // 2. Cannot read parent process environ or memory.
        `if [ -r "/proc/${parentPid}/environ" ]; then echo "FAIL:environ"; exit 1; fi`,
        `if [ -r "/proc/${parentPid}/mem" ]; then echo "FAIL:mem"; exit 1; fi`,
        // 3. Cannot write runner HOME, action folder, temp folder, or clone; can execute tools on PATH.
        `if touch "${runnerHome}/.srb-escape" 2>/dev/null; then echo "FAIL:home"; exit 1; fi`,
        `if touch "${actionDir}/.srb-escape" 2>/dev/null; then echo "FAIL:action"; exit 1; fi`,
        `if touch "${box.root}/.srb-escape" 2>/dev/null; then echo "FAIL:temp"; exit 1; fi`,
        `if touch "${box.runner}/.srb-escape" 2>/dev/null; then echo "FAIL:clone"; exit 1; fi`,
        ...(process.env["RUNNER_TEMP"] !== undefined && process.env["RUNNER_TEMP"] !== ""
          ? [
              `if touch "${process.env["RUNNER_TEMP"]}/.srb-escape" 2>/dev/null; then echo "FAIL:runner-temp"; exit 1; fi`,
            ]
          : []),
        // Folders that a hosted runner opens to every user.
        'for dir in /opt /usr/share /usr/local/bin /var/tmp/..; do if touch "$dir/.srb-escape" 2>/dev/null; then echo "FAIL:$dir"; exit 1; fi; done',
        'touch /tmp/own && touch "$HOME/own"',
        // Its shared memory is its own: writable, and without what the runner put there.
        `touch /dev/shm/own; if [ -e "/dev/shm/srb-runner-${parentPid}" ]; then echo "FAIL:shm"; exit 1; fi`,
        "bun --version >/dev/null",
        // 4. Tokens stripped and HOME isolated.
        'if [ -n "${ACTIONS_RUNTIME_TOKEN:-}" ] || [ -n "${RECONCILE_TOKEN:-}" ]; then echo "FAIL:env"; exit 1; fi',
        `if [ "$HOME" = "${runnerHome}" ]; then echo "FAIL:same-home"; exit 1; fi`,
        // 5. Detached process must be killed when the service ends.
        "setsid sleep 60 </dev/null >/dev/null 2>&1 &",
        "echo $! > dist/bundle.txt",
      ].join("\n")

      const shared = `/dev/shm/srb-runner-${parentPid}`
      await writeFile(shared, "")
      try {
        await succeeds(buildGenerated({ dir: box.runner, env }, target!, cmd, artifactDir))
      } finally {
        await rm(shared, { force: true })
        if (prevRuntime === undefined) delete process.env["ACTIONS_RUNTIME_TOKEN"]
        else process.env["ACTIONS_RUNTIME_TOKEN"] = prevRuntime
        if (prevToken === undefined) delete process.env["RECONCILE_TOKEN"]
        else process.env["RECONCILE_TOKEN"] = prevToken
      }

      await succeeds(applyRebuilds(contextFor(box, api), [target!], box.buildRoot))
      const detachedPid = Number(
        (await g(box.remote, "show", "feat-sandbox:dist/bundle.txt")).trim(),
      )
      expect(detachedPid).toBeGreaterThan(0)
      // Verify the detached process is completely gone.
      expect((await $`kill -0 ${String(detachedPid)}`.quiet().nothrow()).exitCode).not.toBe(0)
    },
  )
})

describe("entry point inputs for build and push phases", () => {
  const valid = {
    RECONCILE_TOKEN: "x".repeat(40),
    GITHUB_REPOSITORY: "o/r",
    GITHUB_REF: "refs/heads/dev",
  }

  test("defaults phase to reconcile and rebuild-generated to false", async () => {
    const inputs = await succeeds(readInputs(valid))
    expect(inputs.phase).toBe("reconcile")
    expect(inputs.rebuildGenerated).toBe(false)
  })

  test("accepts build phase with a single JSON entry in rebuilds and rejects missing or malformed ones", async () => {
    const entry = JSON.stringify({
      number: 587,
      base: "next",
      baseSha: "a".repeat(40),
      branch: "feat-587",
      headSha: "b".repeat(40),
    })
    const inputs = await succeeds(
      readInputs({
        ...valid,
        RECONCILE_PHASE: "build",
        RECONCILE_BUILD_COMMAND: "bun run build",
        RECONCILE_REBUILDS: entry,
      }),
    )
    expect(inputs.phase).toBe("build")
    expect(inputs.buildCommand).toBe("bun run build")
    expect(inputs.buildTarget?.number).toBe(587)

    expect(
      await failsWith(
        readInputs({
          ...valid,
          RECONCILE_PHASE: "build",
          RECONCILE_REBUILDS: entry,
        }),
      ),
    ).toContain("build-command")
    expect(
      await failsWith(
        readInputs({
          ...valid,
          RECONCILE_PHASE: "build",
          RECONCILE_BUILD_COMMAND: "bun run build",
          RECONCILE_REBUILDS: `[${entry}]`,
        }),
      ),
    ).toContain("rebuilds")
  })

  test("accepts push phase with a JSON array in rebuilds and rejects malformed input", async () => {
    const rebuilds = JSON.stringify([
      {
        number: 587,
        base: "next",
        baseSha: "a".repeat(40),
        branch: "feat-587",
        headSha: "b".repeat(40),
      },
    ])
    const inputs = await succeeds(
      readInputs({
        ...valid,
        RECONCILE_PHASE: "push",
        RECONCILE_STABILIZATION_BRANCH: "next",
        RECONCILE_REBUILDS: rebuilds,
      }),
    )
    expect(inputs.phase).toBe("push")
    expect(inputs.rebuilds).toHaveLength(1)

    expect(
      await failsWith(
        readInputs({
          ...valid,
          RECONCILE_PHASE: "push",
          RECONCILE_REBUILDS: "not json",
        }),
      ),
    ).toContain("rebuilds")
  })

  test("writes rebuilds and artifact step outputs to GITHUB_OUTPUT as single lines", async () => {
    const root = await mkdtemp(join(tmpdir(), "reconcile-out-"))
    roots.push(root)
    const outFile = join(root, "github-output")
    await writeFile(outFile, "")
    const target: RebuildTarget = {
      number: 587,
      base: "next",
      baseSha: "a".repeat(40),
      branch: "feat-587",
      headSha: "b".repeat(40),
    }
    await succeeds(writeStepOutput(outFile, "rebuilds", JSON.stringify([target])))
    await succeeds(writeStepOutput(outFile, "artifact", artifactName(target.number)))
    const contents = await readFile(outFile, "utf8")
    expect(contents).toBe(
      `rebuilds=${JSON.stringify([target])}\nartifact=squash-reconcile-pr-587\n`,
    )
  })
})
