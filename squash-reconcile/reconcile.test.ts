import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { $ } from "bun"
import { Effect } from "effect"

import {
  authHeaderSecret,
  fetchBranch,
  fetchBranches,
  git,
  gitEnv,
  merge,
  mergeOurs,
  push,
} from "../src/git.ts"
import { type GitHubApi, type Pull } from "../src/github.ts"
import { conflictComment, type Context, stabilizationMergeMessage } from "./context.ts"
import {
  gitAccess,
  main,
  readInputs,
  reconcileIn,
  reconcileIntegration,
  reconcileIntegrationIntoPulls,
  reconcileReleaseIntoIntegration,
  reconcileStabilizationIntoIntegration,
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

/** A commit on the checked-out branch of `dir` that writes the files; returns its id. */
const commit = async (dir: string, files: Record<string, string>, message: string) => {
  for (const [name, text] of Object.entries(files)) await Bun.write(join(dir, name), text)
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
}

/**
 * A bare remote, the maintainer's clone (`seed`, which builds the history) and the runner's clone,
 * made last so it sees the whole history.
 */
const sandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp(join(tmpdir(), "reconcile-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const seed = join(root, "seed")
  await g(root, "init", "-q", "--bare", "-b", "main", remote)
  await g(root, "init", "-q", "-b", "main", seed)
  await g(seed, "remote", "add", "origin", remote)
  return { root, remote, seed, runner: join(root, "runner") }
}

const publish = async (box: Sandbox) => {
  await g(box.seed, "push", "-q", "--all", "origin")
  await g(box.root, "clone", "-q", box.remote, box.runner)
}

const remoteSha = (box: Sandbox, branch: string) =>
  g(box.remote, "rev-parse", "--verify", `refs/heads/${branch}`)
const remoteTree = (box: Sandbox, branch: string) =>
  g(box.remote, "rev-parse", "--verify", `refs/heads/${branch}^{tree}`)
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

/** A pull request the stub may change, as GitHub's state does. */
type LivePull = { -readonly [Key in keyof Pull]: Pull[Key] }

interface FakeState {
  pulls: LivePull[]
  merged: Pull[]
  commitPulls: Map<string, Pull[]>
  comments: Map<number, string[]>
  /** The branches no rule guards. */
  open: string[]
  /** Called each time a pull request is read; may change the world. */
  onPull?: (read: number, number: number) => Promise<Partial<Pull> | undefined>
}

/**
 * An in-memory GitHub. It has no way to open or merge a pull request: the reconcile has no such
 * operation to call.
 */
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
    openPulls: () => Effect.succeed(state.pulls.filter((pull) => pull.state === "open")),
    mergedPulls: () => Effect.succeed(state.merged),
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

const contextFor = (box: Sandbox, api: GitHubApi, overrides: Partial<Context> = {}): Context => ({
  repository: "o/r",
  repo: { dir: box.runner, env },
  api,
  branches: { release: "main", integration: "dev" },
  skip: [],
  runUrl: "https://github.com/o/r/actions/runs/1",
  ...overrides,
})

const succeeds = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const failsWith = async <A, E extends { message: string }>(effect: Effect.Effect<A, E>) =>
  (await Effect.runPromise(Effect.flip(effect))).message

/**
 * Main holds one squash of dev (its tree is the tree of the released dev head); dev has moved on
 * since. Returns the squash commit, the released head and dev's head.
 */
const releasedHistory = async (box: Sandbox, mainExtra?: Record<string, string>) => {
  await commit(box.seed, { "a.txt": "1\n" }, "chore: base")
  await g(box.seed, "branch", "dev")
  await g(box.seed, "checkout", "-q", "dev")
  await commit(box.seed, { "a.txt": "2\n" }, "feat: one")
  const released = await commit(box.seed, { "b.txt": "b\n" }, "feat: two")
  await g(box.seed, "checkout", "-q", "main")
  await g(box.seed, "merge", "--squash", "-q", "dev")
  if (mainExtra !== undefined)
    for (const [name, text] of Object.entries(mainExtra))
      await Bun.write(join(box.seed, name), text)
  await g(box.seed, "add", "-A")
  await g(box.seed, "commit", "-q", "-m", "release (#10)")
  const squash = await g(box.seed, "rev-parse", "HEAD")
  await g(box.seed, "checkout", "-q", "dev")
  const dev = await commit(box.seed, { "c.txt": "c\n" }, "feat: three")
  return { squash, released, dev }
}

/** The merged pull request whose squash is on dev (see `squashOnDev`). */
const squashedPull = (work: { head: string; squash: string }) =>
  pullOf({
    number: 7,
    head: "squashed",
    headSha: work.head,
    state: "closed",
    mergeSha: work.squash,
  })

const releasePull = (squash: string, released: string) =>
  pullOf({ number: 10, head: "dev", headSha: released, base: "main", mergeSha: squash })

/** The environment of a clone whose remote runs its own hooks: the fixture's turns hooks off. */
const hooked = {
  ...env,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
}

describe("main into dev", () => {
  test("pushes one content-free merge of main onto dev as a fast-forward, and opens no pull request", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    const outcome = await succeeds(reconcileReleaseIntoIntegration(contextFor(box, api)))

    const after = await remoteSha(box, "dev")
    expect(outcome).toEqual({ _tag: "Reconciled", merge: after })
    // One commit with exactly two parents: the dev it was made from, then main. Nothing was forced.
    expect((await g(box.remote, "rev-list", "--parents", "-n", "1", after)).split(" ")).toEqual([
      after,
      dev,
      squash,
    ])
    expect(await g(box.remote, "log", "-1", "--format=%s", after)).toBe(
      "chore: reconcile main into dev after the release squash (#10)",
    )
    expect(await remoteIsAncestor(box, dev, "dev")).toBe(true)
    expect(await remoteIsAncestor(box, squash, "dev")).toBe(true)
    expect(await remoteIsAncestor(box, released, "dev")).toBe(true)
    // dev's content is exactly what it was before: no file changed by the reconcile.
    expect(await remoteTree(box, "dev")).toBe(await g(box.seed, "rev-parse", `${dev}^{tree}`))
    // No reconcile branch, so no pull request: only the two protected branches exist.
    expect(await g(box.remote, "for-each-ref", "--format=%(refname)")).toBe(
      "refs/heads/dev\nrefs/heads/main",
    )
    expect(await remoteSha(box, "main")).toBe(squash)
  })

  test("does nothing when main is already an ancestor of dev, and a rerun after success changes nothing", async () => {
    const box = await sandbox()
    const { squash, released } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])
    await succeeds(reconcileReleaseIntoIntegration(contextFor(box, api)))
    const before = await remoteSha(box, "dev")

    const again = await succeeds(reconcileReleaseIntoIntegration(contextFor(box, api)))

    expect(again._tag).toBe("AlreadyReconciled")
    expect(await remoteSha(box, "dev")).toBe(before)
  })

  test("a run with main already in dev does not even look for the release pull request", async () => {
    const box = await sandbox()
    await commit(box.seed, { "a.txt": "1\n" }, "chore: base")
    await g(box.seed, "branch", "dev")
    await publish(box)
    const { api } = fakeGitHub(box)

    const outcome = await succeeds(reconcileReleaseIntoIntegration(contextFor(box, api)))

    expect(outcome._tag).toBe("AlreadyReconciled")
  })

  test("refuses, before anything is pushed, when main's tree is not the released head's tree", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box, { "extra.txt": "only on main\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    const message = await failsWith(reconcileReleaseIntoIntegration(contextFor(box, api)))

    expect(message).toContain("differs from the tree")
    expect(await remoteSha(box, "dev")).toBe(dev)
    expect(await remoteIsAncestor(box, squash, "dev")).toBe(false)
  })

  test.each([
    ["no pull request merged into main", () => []],
    [
      "a pull request from another branch",
      (squash: string, released: string) => [
        pullOf({ number: 10, head: "feature", headSha: released, base: "main", mergeSha: squash }),
      ],
    ],
    [
      "a pull request from a fork",
      (squash: string, released: string) => [
        pullOf({
          number: 10,
          head: "dev",
          headSha: released,
          base: "main",
          mergeSha: squash,
          repoId: 2,
        }),
      ],
    ],
  ])("refuses main's head when GitHub shows %s", async (_name, pulls) => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, pulls(squash, released))

    const message = await failsWith(reconcileReleaseIntoIntegration(contextFor(box, api)))

    expect(message).toContain("exactly one pull request from dev")
    expect(await remoteSha(box, "dev")).toBe(dev)
  })

  test("refuses a released head that is not part of dev, even when its tree matches", async () => {
    const box = await sandbox()
    const { squash, dev } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    // The squash commit itself has the tree of the release but was never on dev.
    state.commitPulls.set(squash, [releasePull(squash, squash)])

    const message = await failsWith(reconcileReleaseIntoIntegration(contextFor(box, api)))

    expect(message).toContain("not part of dev's history")
    expect(await remoteSha(box, "dev")).toBe(dev)
  })

  test("never overwrites a dev rewritten after the merge was made, and refuses when the new dev lacks the release", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])
    let rewritten = ""
    // dev is replaced by a history the commit does not hold, after the commit was made.
    const beforePush = Effect.promise(async () => {
      await g(box.seed, "checkout", "-q", "-B", "dev", `${dev}~3`)
      rewritten = await commit(box.seed, { "e.txt": "e\n" }, "feat: elsewhere")
      await g(box.seed, "push", "-q", "-f", "origin", "dev")
    })

    const message = await failsWith(
      reconcileReleaseIntoIntegration(contextFor(box, api, { beforePush })),
    )

    expect(message).toContain("not part of dev's history")
    expect(rewritten).not.toBe("")
    expect(await remoteSha(box, "dev")).toBe(rewritten)
    expect(await remoteIsAncestor(box, squash, "dev")).toBe(false)
  })

  test("a dev moved back after the merge was made is not overwritten: the merge is built again on it", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])
    let calls = 0
    // dev goes back to the released head, an ancestor of the commit, so a plain push would be a
    // fast-forward that brings dev's dropped commit back.
    const beforePush = Effect.promise(async () => {
      if (++calls !== 1) return
      await g(box.seed, "push", "-q", "-f", "origin", `${released}:refs/heads/dev`)
    })

    const outcome = await succeeds(
      reconcileReleaseIntoIntegration(contextFor(box, api, { beforePush })),
    )

    expect(outcome._tag).toBe("Reconciled")
    expect(calls).toBe(2)
    const after = await remoteSha(box, "dev")
    expect((await g(box.remote, "rev-list", "--parents", "-n", "1", after)).split(" ")).toEqual([
      after,
      released,
      squash,
    ])
    expect(await remoteIsAncestor(box, dev, "dev")).toBe(false)
    expect(await remoteTree(box, "dev")).toBe(await g(box.seed, "rev-parse", `${released}^{tree}`))
  })

  test("builds the merge again on a dev that moved before the push, and keeps the commit that landed", async () => {
    const box = await sandbox()
    const { squash, released } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])
    let moved = ""
    let calls = 0
    const beforePush = Effect.promise(async () => {
      if (++calls !== 1) return
      await g(box.seed, "checkout", "-q", "dev")
      moved = await commit(box.seed, { "d.txt": "d\n" }, "feat: four")
      await g(box.seed, "push", "-q", "origin", "dev")
    })

    const outcome = await succeeds(
      reconcileReleaseIntoIntegration(contextFor(box, api, { beforePush })),
    )

    expect(outcome._tag).toBe("Reconciled")
    expect(calls).toBe(2)
    // The commit that landed meanwhile is in dev's history and its file is still there.
    expect(await remoteIsAncestor(box, moved, "dev")).toBe(true)
    expect(await remoteIsAncestor(box, squash, "dev")).toBe(true)
    expect(await g(box.remote, "show", "dev:d.txt")).toBe("d")
    expect(await remoteTree(box, "dev")).toBe(await g(box.seed, "rev-parse", `${moved}^{tree}`))
  })

  test("builds the merge again when dev moves after the push began and the server's own compare-and-swap of the ref is lost", async () => {
    const box = await sandbox()
    const { squash, released } = await releasedHistory(box)
    // A commit on top of dev that only a spare branch holds, so the remote has it when its hook
    // moves dev there, after the ref advertisement the push was built from. The hook leaves the
    // quarantine Git puts a push in, which forbids ref updates, as a second push to dev would.
    await g(box.seed, "checkout", "-q", "-b", "spare", "dev")
    const moved = await commit(box.seed, { "d.txt": "d\n" }, "feat: four")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    const hook = join(box.remote, "hooks", "pre-receive")
    const marker = join(box.root, "hook-ran")
    await writeFile(
      hook,
      `#!/bin/sh\n[ -e "${marker}" ] && exit 0\n: > "${marker}"\nenv -u GIT_QUARANTINE_PATH git update-ref refs/heads/dev ${moved}\n`,
    )
    await chmod(hook, 0o755)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    const outcome = await succeeds(
      reconcileReleaseIntoIntegration(
        contextFor(box, api, { repo: { dir: box.runner, env: hooked } }),
      ),
    )

    // The first push lost the race on the server ("cannot lock ref ... but expected") and was not
    // taken for a refusal: the merge was built again on the dev that landed meanwhile.
    expect(await Bun.file(marker).exists()).toBe(true)
    expect(outcome._tag).toBe("Reconciled")
    const after = await remoteSha(box, "dev")
    expect((await g(box.remote, "rev-list", "--parents", "-n", "1", after)).split(" ")).toEqual([
      after,
      moved,
      squash,
    ])
    expect(await remoteTree(box, "dev")).toBe(await g(box.seed, "rev-parse", `${moved}^{tree}`))
  })

  test("gives up, without forcing anything, when dev keeps moving", async () => {
    const box = await sandbox()
    const { squash, released } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])
    let last = ""
    let calls = 0
    const beforePush = Effect.promise(async () => {
      await g(box.seed, "checkout", "-q", "dev")
      last = await commit(box.seed, { [`m${++calls}.txt`]: "m\n" }, `feat: moving ${calls}`)
      await g(box.seed, "push", "-q", "origin", "dev")
    })

    const message = await failsWith(
      reconcileReleaseIntoIntegration(contextFor(box, api, { beforePush })),
    )

    expect(message).toContain("dev kept moving")
    expect(calls).toBe(3)
    expect(await remoteSha(box, "dev")).toBe(last)
    expect(await remoteIsAncestor(box, squash, "dev")).toBe(false)
  })

  test("names the missing bypass when the dev ruleset refuses the push", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const hook = join(box.remote, "hooks", "pre-receive")
    await writeFile(
      hook,
      "#!/bin/sh\necho 'remote: error: GH013: Repository rule violations found for refs/heads/dev.' >&2\nexit 1\n",
    )
    await chmod(hook, 0o755)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    const message = await failsWith(
      reconcileReleaseIntoIntegration(
        contextFor(box, api, { repo: { dir: box.runner, env: hooked } }),
      ),
    )

    expect(message).toContain("always bypass actor")
    expect(message).toContain("GH013")
    expect(await remoteSha(box, "dev")).toBe(dev)
  })
})

/** Dev holds a squash that edits a.txt; returns the squash and the branches' common base. */
const devHistory = async (box: Sandbox) => {
  await commit(box.seed, { "a.txt": "1\n2\n3\n", "b.txt": "b\n" }, "chore: base")
  await g(box.seed, "branch", "dev")
  return g(box.seed, "rev-parse", "HEAD")
}

const squashOnDev = async (box: Sandbox, from: string, files: Record<string, string>) => {
  await g(box.seed, "checkout", "-q", "-b", "squashed", from)
  const head = await commit(box.seed, files, "feat: squashed work")
  await g(box.seed, "checkout", "-q", "dev")
  await g(box.seed, "merge", "--squash", "-q", "squashed")
  await g(box.seed, "commit", "-q", "-m", "feat: squashed work (#7)")
  const squash = await g(box.seed, "rev-parse", "HEAD")
  return { head, squash }
}

const prBranch = async (
  box: Sandbox,
  name: string,
  from: string,
  files: Record<string, string>,
) => {
  await g(box.seed, "checkout", "-q", "-b", name, from)
  const tip = await commit(box.seed, files, `feat: ${name}`)
  await g(box.seed, "checkout", "-q", "dev")
  return tip
}

describe("a stabilization branch into dev", () => {
  const script = ".github/squash-reconcile/after-merge.sh"
  const branches = { release: "main", integration: "dev", stabilization: "next" }

  /** `next` and `dev` start from the same commit; then `next` gains squashes and `dev` a commit. */
  const split = async (
    next: ReadonlyArray<{ number: number; files: Record<string, string> }>,
    dev: Record<string, string>,
  ) => {
    const box = await sandbox()
    const marked = { ".gitattributes": "built.txt linguist-generated\n" }
    await commit(box.seed, { "a.txt": "1\n", "built.txt": "1\n", ...marked }, "chore: base")
    await g(box.seed, "branch", "dev")
    await g(box.seed, "checkout", "-q", "-b", "next")
    const { api, state } = fakeGitHub(box)
    for (const { number, files } of next) {
      const sha = await commit(box.seed, files, `fix: ${number}`)
      state.commitPulls.set(sha, [
        pullOf({ number, head: `fix-${number}`, headSha: sha, base: "next", mergeSha: sha }),
      ])
    }
    await g(box.seed, "checkout", "-q", "dev")
    await commit(box.seed, dev, "feat: next version")
    await publish(box)
    const context = (overrides: Partial<Context> = {}) =>
      contextFor(box, api, { branches, ...overrides })
    return { box, api, state, context }
  }
  const show = (box: Sandbox, file: string) => g(box.remote, "show", `dev:${file}`)

  test("brings each change, keeps dev's lines where both changed, finishes with dev's script and says what was kept", async () => {
    const text = [
      'echo "token=${RECONCILE_TOKEN:-none}" > built.txt',
      'git show "$RECONCILE_INTEGRATION_COMMIT:a.txt" >> built.txt',
      "git remote >> built.txt",
      'echo "files=${GITHUB_ENV:-none}" >> built.txt',
    ].join("\n")
    const { box, state, context } = await split(
      [
        { number: 5, files: { "b.txt": "b\n" } },
        { number: 6, files: { "a.txt": "next\n", "built.txt": "next\n" } },
      ],
      { "a.txt": "dev\n", "built.txt": "dev\n", "c.txt": "c\n", [script]: text },
    )
    const before = await remoteSha(box, "dev")
    process.env["RECONCILE_TOKEN"] = "secret-token"
    const runnerFile = process.env["GITHUB_ENV"]
    process.env["GITHUB_ENV"] = "/runner/env"
    const outcome = await succeeds(reconcileStabilizationIntoIntegration(context())).finally(() => {
      delete process.env["RECONCILE_TOKEN"]
      if (runnerFile === undefined) delete process.env["GITHUB_ENV"]
      else process.env["GITHUB_ENV"] = runnerFile
    })

    expect(outcome).toMatchObject({ kept: [{ number: 6, files: ["a.txt"] }] })
    expect(await show(box, "a.txt")).toBe("dev")
    expect(await show(box, "b.txt")).toBe("b")
    expect(await show(box, "c.txt")).toBe("c")
    // The script saw dev's commit, no token, no remote and no file that changes later steps.
    expect(await show(box, "built.txt")).toBe("token=none\ndev\nfiles=none")
    expect(await remoteIsAncestor(box, before, "dev")).toBe(true)
    expect(await remoteIsAncestor(box, await remoteSha(box, "next"), "dev")).toBe(true)
    expect(state.comments.get(5)).toBeUndefined()
    expect(state.comments.get(6)).toHaveLength(1)
    expect(state.comments.get(6)?.[0]).toContain("`a.txt`")
    expect(state.comments.get(6)?.[0]).not.toContain("built.txt")

    const after = await remoteSha(box, "dev")
    const again = await succeeds(reconcileStabilizationIntoIntegration(context()))
    expect(again._tag).toBe("AlreadyReconciled")
    expect(await remoteSha(box, "dev")).toBe(after)
    expect((await readdir(box.root)).sort()).toEqual(["remote.git", "runner", "seed"])
  })

  test("settles a file that one side deleted and the other changed as dev has it", async () => {
    const { box, context } = await split(
      [
        { number: 5, files: { "a.txt": "fixed\n" } },
        { number: 6, files: { "a.txt": "fixed again\n" } },
      ],
      { "built.txt": "2\n" },
    )
    await g(box.seed, "rm", "-q", "a.txt")
    await g(box.seed, "commit", "-q", "-m", "refactor: drop a")
    await g(box.seed, "push", "-q", "origin", "dev")

    await succeeds(reconcileStabilizationIntoIntegration(context()))

    expect(await g(box.remote, "ls-tree", "--name-only", "dev")).toBe(".gitattributes\nbuilt.txt")
  })

  /** Changes the checked-out files: a text writes a file, a list links to a path, null removes. */
  const change = async (dir: string, files: Record<string, string | [string] | null>) => {
    for (const [name, value] of Object.entries(files)) {
      if (value === null || Array.isArray(value)) await rm(join(dir, name), { recursive: true })
      if (typeof value === "string") await Bun.write(join(dir, name), value)
      if (Array.isArray(value)) await symlink(value[0], join(dir, name))
    }
    await g(dir, "add", "-A")
    await g(dir, "commit", "-q", "-m", "fix: change")
    return g(dir, "rev-parse", "HEAD")
  }

  test.each([
    {
      name: "a folder where dev changed the file",
      base: { x: "1\n" },
      next: { x: null, "x/base": "n\n" },
      dev: { x: "dev\n" },
      files: { x: "dev" },
      kept: "`x`",
    },
    {
      name: "a link where dev changed the file",
      base: { x: "1\n", y: "y\n" },
      next: { x: ["y"] as [string] },
      dev: { x: "dev\n" },
      files: { x: "dev", y: "y" },
      kept: "`x`",
    },
    {
      name: "a folder where dev added a file",
      base: { y: "y\n" },
      next: { "x/base": "n\n" },
      dev: { x: "dev\n" },
      files: { x: "dev", y: "y" },
      kept: "`x`",
    },
    {
      name: "a file where dev added a folder",
      base: { y: "y\n" },
      next: { x: "n\n" },
      dev: { "x/base": "dev\n" },
      files: { "x/base": "dev", y: "y" },
      kept: "`x`",
    },
    {
      name: "a file dev changed, renamed to one dev added",
      base: { a: "a\n1\n2\n3\n", y: "y\n" },
      next: { a: null, x: "a\n1\n2\n3\n" },
      dev: { a: "a\n1\n2\n3\ndev\n", x: "mine\n" },
      files: { a: "a\n1\n2\n3\ndev", x: "mine", y: "y" },
      kept: "`a`, `x`",
    },
    {
      name: "a file dev changed, renamed to a folder dev added",
      base: { a: "a\n1\n2\n3\n", y: "y\n" },
      next: { a: null, x: "a\n1\n2\n3\n" },
      dev: { a: "a\n1\n2\n3\ndev\n", "x/f": "mine\n" },
      files: { a: "a\n1\n2\n3\ndev", "x/f": "mine", y: "y" },
      kept: "`a`, `x`",
    },
    {
      name: "a file dev changed, split into one dev added and a new one",
      base: { a: "a\n1\n2\n3\n", y: "y\n" },
      next: { a: null, x: "a\n1\n2\n3\n", z: "a\n1\n2\n4\n" },
      dev: { a: "a\n1\n2\n3\ndev\n", x: "mine\n" },
      files: { a: "a\n1\n2\n3\ndev", x: "mine", y: "y", z: "a\n1\n2\n4" },
      kept: "`a`, `x`",
    },
    {
      name: "a file dev changed, renamed to a free name next to a conflict",
      base: { a: "a\n1\n2\n3\n", y: "y\n" },
      next: { a: null, x: "next\n1\n2\n3\n", y: "next\n" },
      dev: { a: "a\n1\n2\n3\ndev\n", y: "dev\n" },
      files: { x: "next\n1\n2\n3\ndev", y: "dev" },
      kept: "`y`",
    },
    {
      name: "a file dev copied and then changed, renamed to the copy's name",
      base: { a: "a\n1\n2\n3\n", y: "y\n" },
      next: { a: null, x: "a\n1\n2\n3\n" },
      dev: { a: "a\n1\n2\n3\ndev\n", x: "a\n1\n2\n3\n" },
      files: { a: "a\n1\n2\n3\ndev", x: "a\n1\n2\n3", y: "y" },
      kept: "`a`",
    },
    {
      name: "a file dev changed and a folder dev added to, both renamed onto each other",
      base: { a: "a\n1\n2\n3\n", "lib/m": "m\n1\n2\n" },
      next: { a: null, "lib/m": null, b: "a\n1\n2\n3\n", "a/m": "m\n1\n2\n" },
      dev: { a: "a\n1\n2\n3\ndev\n", b: "mine\n", "lib/n": "n\n" },
      files: { a: "a\n1\n2\n3\ndev", b: "mine", "lib/n": "n" },
      kept: "`a`, `b`",
    },
    {
      name: "a file dev left alone, renamed to one dev added",
      base: { utils: "a\n1\n2\n3\n", y: "y\n" },
      next: { utils: null, helpers: "a\n1\n2\n3\n" },
      dev: { helpers: "mine\n" },
      files: { helpers: "mine", y: "y" },
      kept: "`helpers`, `utils`",
    },
    {
      name: "a file dev deleted, renamed next to a rename that is not followed",
      base: { utils: "a\n1\n2\n3\n", old: "b\n4\n5\n6\n" },
      next: { utils: null, old: null, helpers: "a\n1\n2\n3\n", legacy: "b\n4\n5\n6\n" },
      dev: { utils: "a\n1\n2\n3\ndev\n", old: null, helpers: "mine\n" },
      files: { helpers: "mine", legacy: "b\n4\n5\n6", utils: "a\n1\n2\n3\ndev" },
      kept: "`helpers`, `legacy`, `utils`",
    },
    {
      name: "an empty file dev added to a folder that took the name of a file dev changed",
      base: { a: "a\n1\n2\n3\n", "lib/m": "m\n1\n2\n" },
      next: { a: null, "lib/m": null, "a/m": "m\n1\n2\n", "z/init": "" },
      dev: { a: "a\n1\n2\n3\ndev\n", "lib/init": "" },
      files: { a: "a\n1\n2\n3\ndev", "lib/init": "", "z/init": "" },
      kept: "- **`lib`** (1 file)<br>`m`",
    },
    {
      name: "a file both added, empty in dev,",
      base: { y: "y\n" },
      next: { init: "next\n" },
      dev: { init: "" },
      files: { init: "next", y: "y" },
      kept: undefined,
    },
    {
      name: "a file in a folder dev split",
      base: { "lib/a": "a\n1\n2\n", "lib/b": "b\n1\n2\n" },
      next: { "lib/fix": "fix\n" },
      dev: { "lib/a": null, "lib/b": null, "p/a": "a\n1\n2\n", "q/b": "b\n1\n2\n" },
      files: { "lib/fix": "fix", "p/a": "a\n1\n2", "q/b": "b\n1\n2" },
      kept: undefined,
    },
    {
      name: "a file in a folder dev renamed",
      base: { "lib/a": "a\n1\n2\n", "lib/b": "b\n1\n2\n" },
      next: { "lib/fix": "fix\n" },
      dev: { "lib/a": null, "lib/b": null, "src/a": "a\n1\n2\n", "src/b": "b\n1\n2\n" },
      files: { "src/a": "a\n1\n2", "src/b": "b\n1\n2", "src/fix": "fix" },
      kept: undefined,
    },
  ])(
    "$name ends with every file of dev at its own path",
    async ({ base, next, dev, files, kept }) => {
      const box = await sandbox()
      await commit(box.seed, base as unknown as Record<string, string>, "chore: base")
      await g(box.seed, "branch", "dev")
      await g(box.seed, "checkout", "-q", "-b", "next")
      const { api, state } = fakeGitHub(box)
      const sha = await change(box.seed, next)
      state.commitPulls.set(sha, [
        pullOf({ number: 5, head: "fix", headSha: sha, base: "next", mergeSha: sha }),
      ])
      await g(box.seed, "checkout", "-q", "dev")
      await change(box.seed, dev)
      await publish(box)

      await succeeds(reconcileStabilizationIntoIntegration(contextFor(box, api, { branches })))

      const names = (await g(box.remote, "ls-tree", "-r", "--name-only", "dev")).split("\n")
      expect(names).toEqual(Object.keys(files))
      for (const [name, text] of Object.entries(files)) expect(await show(box, name)).toBe(text)
      const comment = state.comments.get(5)?.[0]
      if (kept === undefined) expect(comment).toBeUndefined()
      else expect(comment).toContain(kept)
    },
  )

  test("runs no program that the script left in a submodule", async () => {
    const { box, context } = await split([{ number: 5, files: { "b.txt": "b\n" } }], {
      "c.txt": "c\n",
    })
    const recorded = await remoteSha(box, "dev")
    const ran = join(box.root, "ran")
    const program = join(box.root, "program.sh")
    await Bun.write(program, `#!/bin/sh\ntouch "${ran}"\n`)
    await chmod(program, 0o755)
    const text = [
      `git clone -q "${box.remote}" sub`,
      `git -C sub checkout -q ${recorded}`,
      `git -C sub config core.fsmonitor "${program}"`,
      "echo built > built.txt; rm c.txt; mkdir c.txt; echo new > c.txt/new",
    ].join("\n")

    await Bun.write(join(box.seed, script), text)
    await g(box.seed, "add", script)
    await g(box.seed, "update-index", "--add", "--cacheinfo", `160000,${recorded},sub`)
    await g(box.seed, "commit", "-q", "-m", "chore: submodule")
    await g(box.seed, "push", "-q", "origin", "dev")

    await succeeds(reconcileStabilizationIntoIntegration(context()))

    expect(await Bun.file(ran).exists()).toBe(false)
    expect(await g(box.remote, "ls-tree", "--name-only", "dev")).toBe(
      ".gitattributes\n.github\na.txt\nb.txt\nbuilt.txt\nc.txt\nsub",
    )
    expect(await show(box, "built.txt")).toBe("built")
    expect(await show(box, "c.txt/new")).toBe("new")
  })

  /** What makes a commit of `next` one that nobody reviewed, or a promotion that is not dev's. */
  test.each([
    ["a pull request into another branch", { base: "dev" }, "not the squash of a pull request"],
    [
      "a pull request with another squash",
      { mergeSha: "1".repeat(40) },
      "not the squash of a pull",
    ],
    ["a dev head that dev never had", { head: "dev" }, "is not part of dev's history"],
    ["dev itself, with more in it", { head: "dev", headSha: "base" }, "differs from the dev head"],
  ])("refuses a commit of next from %s", async (_, pull, expected) => {
    const { box, state, context } = await split([{ number: 5, files: { "b.txt": "b\n" } }], {
      "c.txt": "c\n",
    })
    const before = await remoteSha(box, "dev")
    const sha = await remoteSha(box, "next")
    const base = await g(box.seed, "rev-parse", "next^")
    const made = { number: 5, head: "fix", headSha: sha, base: "next", mergeSha: sha, ...pull }
    state.commitPulls.set(sha, [
      pullOf({ ...made, headSha: made.headSha === "base" ? base : made.headSha }),
    ])

    expect(await failsWith(reconcileStabilizationIntoIntegration(context()))).toContain(expected)
    expect(await remoteSha(box, "dev")).toBe(before)
  })

  test("a fork's branch named dev brings its change, as any other pull request", async () => {
    const { box, state, context } = await split([{ number: 5, files: { "b.txt": "b\n" } }], {
      "c.txt": "c\n",
    })
    const sha = await remoteSha(box, "next")
    state.commitPulls.set(sha, [
      pullOf({ number: 5, head: "dev", headSha: sha, base: "next", mergeSha: sha, repoId: 2 }),
    ])

    await succeeds(reconcileStabilizationIntoIntegration(context()))

    expect(await show(box, "b.txt")).toBe("b")
  })

  test("refuses a merge that changes files, and a next that no rule guards", async () => {
    const { box, state, context } = await split([], { "c.txt": "c\n" })
    const before = await remoteSha(box, "dev")
    await g(box.seed, "checkout", "-q", "-b", "side", "next")
    await commit(box.seed, { "b.txt": "b\n" }, "feat: side")
    await g(box.seed, "checkout", "-q", "next")
    await g(box.seed, "merge", "-q", "--no-ff", "-m", "merge side", "side")
    await g(box.seed, "push", "-q", "origin", "next")

    expect(await failsWith(reconcileStabilizationIntoIntegration(context()))).toContain(
      "a merge that changes files",
    )
    state.open = ["next"]
    expect(await failsWith(reconcileStabilizationIntoIntegration(context()))).toContain(
      "next is not a protected branch",
    )
    expect(await remoteSha(box, "dev")).toBe(before)
  })

  test("never updates next as the branch of a pull request into dev", async () => {
    const { box, state, context } = await split([{ number: 5, files: { "b.txt": "b\n" } }], {
      "c.txt": "c\n",
    })
    const headSha = await remoteSha(box, "next")
    state.pulls = [pullOf({ number: 8, head: "next", headSha })]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(context()))

    expect(outcomes.map(({ result }) => result)).toEqual(["skipped"])
  })

  test("pushes nothing when the script fails, or when no pull request made the commit", async () => {
    const { box, state, context } = await split([{ number: 5, files: { "b.txt": "b\n" } }], {
      [script]: "echo types are wrong\nfalse\necho not reached\n",
    })
    const before = await remoteSha(box, "dev")

    const message = await failsWith(reconcileStabilizationIntoIntegration(context()))
    expect(message).toContain("types are wrong")
    expect(message).not.toContain("not reached")

    state.commitPulls.clear()
    expect(await failsWith(reconcileStabilizationIntoIntegration(context()))).toContain(
      "not the squash of a pull request into it",
    )
    expect(await remoteSha(box, "dev")).toBe(before)
  })

  test("a script that only next has yet does not run", async () => {
    const { box, context } = await split([{ number: 5, files: { [script]: "false\n" } }], {
      "c.txt": "c\n",
    })

    await succeeds(reconcileStabilizationIntoIntegration(context()))

    expect(await show(box, script)).toBe("false")
  })

  test("merges again on a dev that moved before the push, and keeps the commit that landed", async () => {
    const { box, context } = await split([{ number: 5, files: { "b.txt": "b\n" } }], {
      "c.txt": "c\n",
    })
    let moved = ""
    const beforePush = Effect.promise(async () => {
      if (moved !== "") return
      moved = await commit(box.seed, { "d.txt": "d\n" }, "feat: landed meanwhile")
      await g(box.seed, "push", "-q", "origin", "dev")
    })

    await succeeds(reconcileStabilizationIntoIntegration(context({ beforePush })))

    expect(await remoteIsAncestor(box, moved, "dev")).toBe(true)
    expect(await show(box, "b.txt")).toBe("b")
    expect(await show(box, "d.txt")).toBe("d")
  })

  test("a whole cycle keeps the branches in step: dev into next, next into main, main back down", async () => {
    const { box, state, context } = await split([], {
      "a.txt": "2\n",
      [script]: "echo no > file-of-the-script\n",
    })
    const squash = async (from: string, into: string, number: number) => {
      const head = await remoteSha(box, from)
      await g(box.seed, "fetch", "-q", "origin")
      await g(box.seed, "checkout", "-q", "--detach", `origin/${into}`)
      await g(box.seed, "merge", "--squash", "-q", `origin/${from}`)
      await g(box.seed, "commit", "-q", "-m", `squash (#${number})`)
      const sha = await g(box.seed, "rev-parse", "HEAD")
      await g(box.seed, "push", "-q", "origin", `HEAD:refs/heads/${into}`)
      state.commitPulls.set(sha, [
        pullOf({ number, head: from, headSha: head, base: into, mergeSha: sha }),
      ])
    }
    await squash("dev", "next", 20)
    // dev moves on, on the lines the promotion holds, before the promotion comes back to it.
    await g(box.seed, "checkout", "-q", "dev")
    await commit(box.seed, { "a.txt": "3\n" }, "feat: later")
    await g(box.seed, "push", "-q", "origin", "dev")
    await squash("next", "main", 21)
    const devTree = await remoteTree(box, "dev")

    await succeeds(reconcileIntegration(context()))

    expect(await remoteIsAncestor(box, await remoteSha(box, "main"), "next")).toBe(true)
    expect(await remoteTree(box, "next")).toBe(await remoteTree(box, "main"))
    expect(await remoteIsAncestor(box, await remoteSha(box, "next"), "dev")).toBe(true)
    // Nothing new came from next, so no file of dev changed and the script did not run.
    expect(await remoteTree(box, "dev")).toBe(devTree)
  })
})

describe("dev into open pull requests", () => {
  test("merges dev into a branch that holds squashed commits and merges cleanly, and a rerun changes nothing", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => entry.result)).toEqual(["merged"])
    const updated = await remoteSha(box, "feature-b")
    expect(await g(box.remote, "rev-parse", `${updated}^1`)).toBe(tip)
    expect(await g(box.remote, "rev-parse", `${updated}^2`)).toBe(work.squash)
    expect(await g(box.remote, "show", "feature-b:a.txt")).toBe("1\n2 dev\n3")
    expect(await g(box.remote, "show", "feature-b:b.txt")).toBe("b changed")

    const again = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))
    expect(again.map((entry) => entry.result)).toEqual(["up-to-date"])
    expect(await remoteSha(box, "feature-b")).toBe(updated)
  })

  test("leaves a branch that merges cleanly alone, so its checks do not run again", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", base, { "b.txt": "b changed\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    state.merged = [squashedPull(work)]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => entry.result)).toEqual(["mergeable"])
    expect(await remoteSha(box, "feature-b")).toBe(tip)
    expect(state.comments.size).toBe(0)
  })

  test("leaves forks, other bases and protected branches alone", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [
      pullOf({ number: 1, head: "fork-branch", headSha: base, repoId: 2 }),
      pullOf({ number: 2, head: "feature", headSha: base, base: "main" }),
      pullOf({ number: 5, head: "--upload-pack=x", headSha: base }),
      pullOf({ number: 6, head: "dev", headSha: base }),
      pullOf({ number: 7, head: "HEAD", headSha: base }),
    ]
    const before = await remoteSha(box, "dev")

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => entry.result)).toEqual(Array(5).fill("skipped"))
    expect(await remoteSha(box, "dev")).toBe(before)
    expect(await g(box.remote, "for-each-ref", "--format=%(refname)")).not.toContain("fork-branch")
  })

  test("never updates a branch that matches skip-branches, even from an open pull request", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "tools/state", base, { "state.json": "{}\n" })
    const other = await prBranch(box, "feature-b", base, { "b.txt": "b changed\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [
      pullOf({ number: 3, head: "tools/state", headSha: tip }),
      pullOf({ number: 4, head: "feature-b", headSha: other }),
    ]

    const outcomes = await succeeds(
      reconcileIntegrationIntoPulls(contextFor(box, api, { skip: ["tools/**", "release/*/x"] })),
    )

    expect(outcomes.map((entry) => entry.result)).toEqual(["skipped", "mergeable"])
    expect(outcomes[0]?.detail).toContain("skip-branches")
    expect(await remoteSha(box, "tools/state")).toBe(tip)
  })

  test("the conflict comment writes each folder once, the smallest first, and says how to fix it", async () => {
    const { api } = fakeGitHub(await sandbox())
    const generated = Array.from({ length: 45 }, (_, index) => `dist/scripts/chunk-${index}.js`)

    const body = conflictComment(
      contextFor(await sandbox(), api),
      "feature-a",
      ["README.md", ...generated, "docs/guide/hooks.md", "docs/guide/a`b.md"],
      "<!-- marker -->",
    )

    expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- **Top folder** (1 file)<br>`README.md`",
      "- **`docs/guide`** (2 files)<br>`hooks.md`, `a?b.md`",
      "- **`dist/scripts`** (45 files)<br>`chunk-0.js`, `chunk-1.js`, `chunk-2.js`, `chunk-3.js`, `chunk-4.js`, and 40 more",
    ])
    expect(body).toContain("**48 files**")
    expect(body).toContain("git switch feature-a\ngit merge origin/dev\n")
    expect(body.endsWith("<!-- marker -->")).toBe(true)
  })

  test("caps the conflict comment well below GitHub's comment size limit", async () => {
    const box = await sandbox()
    const { api } = fakeGitHub(box)
    const names = Array.from(
      { length: 500 },
      (_, index) => `${"d/".repeat(1000)}${index % 50}/${"f".repeat(500)}-${index}.ts`,
    )

    const body = conflictComment(contextFor(box, api), "feature-a", names, "<!-- marker -->")

    expect(body.length).toBeLessThan(15_000)
    expect(body).toContain("and 420 files in 42 more folders")
  })

  test("a conflict the squash did not cause leaves the branch untouched and comments once", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head, squash } = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-a", base, { "a.txt": "1\n2 branch\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 3, head: "feature-a", headSha: tip })]
    state.merged = [squashedPull({ head, squash })]

    const first = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))
    const second = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(first[0]?.result).toBe("conflict")
    expect(second[0]?.result).toBe("conflict-known")
    expect(await remoteSha(box, "feature-a")).toBe(tip)
    const comments = state.comments.get(3) ?? []
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain("`a.txt`")
    expect(comments[0]).toContain("<!-- squash-reconcile-conflict:")
    expect(comments[0]).toContain("squash-reconcile")
  })

  test("keeps the branch's own tree with an ours merge when the conflict is only the squash of a head the branch holds", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head, squash } = await squashOnDev(box, base, { "a.txt": "1\n2 x\n3\n" })
    // The branch is stacked on the squashed pull request's branch and edits the same line again.
    const tip = await prBranch(box, "stacked", head, { "a.txt": "1\n2 x plus\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 3, head: "stacked", headSha: tip })]
    state.merged = [squashedPull({ head, squash })]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => entry.result)).toEqual(["ours"])
    const updated = await remoteSha(box, "stacked")
    expect(await g(box.remote, "rev-parse", `${updated}^{tree}`)).toBe(
      await g(box.remote, "rev-parse", `${tip}^{tree}`),
    )
    expect(await g(box.remote, "rev-parse", `${updated}^2`)).toBe(squash)
    expect(await g(box.remote, "show", "stacked:a.txt")).toBe("1\n2 x plus\n3")
    expect(state.comments.size).toBe(0)
  })

  test("does not keep the branch's tree when the squash commit holds more than the pull request's head", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head } = await squashOnDev(box, base, { "a.txt": "1\n2 x\n3\n" })
    // The squash commit also carries a change the pull request never had.
    await commit(box.seed, { "extra.txt": "slipped in\n" }, "fixup")
    await g(box.seed, "reset", "--soft", "HEAD~2")
    await g(box.seed, "commit", "-q", "-m", "feat: squashed work (#7)")
    const squash = await g(box.seed, "rev-parse", "HEAD")
    const tip = await prBranch(box, "stacked", head, { "a.txt": "1\n2 x plus\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 3, head: "stacked", headSha: tip })]
    state.merged = [squashedPull({ head, squash })]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes[0]?.result).toBe("conflict")
    expect(outcomes[0]?.detail).toContain("not the exact squash")
    expect(await remoteSha(box, "stacked")).toBe(tip)
  })

  test("does not keep the branch's tree when dev gained anything besides squashes the branch holds", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head, squash } = await squashOnDev(box, base, { "a.txt": "1\n2 x\n3\n" })
    await commit(box.seed, { "b.txt": "unrelated dev change\n" }, "feat: other (#8)")
    const tip = await prBranch(box, "stacked", head, { "a.txt": "1\n2 x plus\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 3, head: "stacked", headSha: tip })]
    state.merged = [squashedPull({ head, squash })]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes[0]?.result).toBe("conflict")
    expect(await remoteSha(box, "stacked")).toBe(tip)
  })

  test("never brings back a commit the author removed from the branch while the merge was prepared", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    state.onPull = async (read) => {
      // The author drops their commit: the branch goes back to where it started, an ancestor of the merge.
      if (read === 1)
        await g(box.seed, "push", "-q", "-f", "origin", `${work.head}:refs/heads/feature-b`)
      return undefined
    }

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => entry.result)).toEqual(["merged"])
    expect(await remoteIsAncestor(box, tip, "feature-b")).toBe(false)
    expect(await g(box.remote, "show", "feature-b:b.txt")).toBe("b")
    expect(await g(box.remote, "show", "feature-b:a.txt")).toBe("1\n2 dev\n3")
  })

  test("decides again when the branch moves between the fetch and the push", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    state.onPull = async (read) => {
      if (read === 1) {
        await g(box.seed, "checkout", "-q", "feature-b")
        await commit(box.seed, { "late.txt": "pushed meanwhile\n" }, "feat: late")
        await g(box.seed, "push", "-q", "origin", "feature-b")
        await g(box.seed, "checkout", "-q", "dev")
      }
      return undefined
    }

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => entry.result)).toEqual(["merged"])
    // The author's late commit is kept: nothing was forced.
    expect(await g(box.remote, "show", "feature-b:late.txt")).toBe("pushed meanwhile")
    expect(await g(box.remote, "show", "feature-b:a.txt")).toBe("1\n2 dev\n3")
  })

  test("decides again when the server's compare-and-swap of the branch is lost after the push began", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    // The author's next commit exists on the remote only on a spare branch until the hook moves
    // feature-b there, after the advertisement of the push.
    await g(box.seed, "checkout", "-q", "-b", "spare", "feature-b")
    const late = await commit(box.seed, { "late.txt": "pushed meanwhile\n" }, "feat: late")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    const hook = join(box.remote, "hooks", "pre-receive")
    const marker = join(box.root, "hook-ran")
    await writeFile(
      hook,
      `#!/bin/sh\n[ -e "${marker}" ] && exit 0\n: > "${marker}"\nenv -u GIT_QUARANTINE_PATH git update-ref refs/heads/feature-b ${late}\n`,
    )
    await chmod(hook, 0o755)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]

    const outcomes = await succeeds(
      reconcileIntegrationIntoPulls(
        contextFor(box, api, { repo: { dir: box.runner, env: hooked } }),
      ),
    )

    expect(await Bun.file(marker).exists()).toBe(true)
    expect(outcomes.map((entry) => entry.result)).toEqual(["merged"])
    // The author's commit is kept: the merge was rebuilt on it, and nothing was forced.
    expect(await g(box.remote, "show", "feature-b:late.txt")).toBe("pushed meanwhile")
    expect(await g(box.remote, "show", "feature-b:a.txt")).toBe("1\n2 dev\n3")
  })

  test("comments again when the author pushes to a branch that conflicts again, and not on a rerun of the same branch", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head, squash } = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-a", base, { "a.txt": "1\n2 branch\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 3, head: "feature-a", headSha: tip })]
    state.merged = [squashedPull({ head, squash })]

    const first = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))
    await g(box.seed, "checkout", "-q", "feature-a")
    await commit(box.seed, { "a.txt": "1\n2 branch again\n3\n" }, "feat: still conflicting")
    await g(box.seed, "push", "-q", "origin", "feature-a")
    await g(box.seed, "checkout", "-q", "dev")
    const second = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))
    const third = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    // The same files conflict each time, so only the branch tip tells the comments apart.
    expect([first[0]?.result, second[0]?.result, third[0]?.result]).toEqual([
      "conflict",
      "conflict",
      "conflict-known",
    ])
    expect(state.comments.get(3)).toHaveLength(2)
  })

  test("pushes nothing when the pull request closed while the merge was prepared", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    state.onPull = async () => ({ state: "closed" })

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes[0]?.result).toBe("skipped")
    expect(await remoteSha(box, "feature-b")).toBe(tip)
  })

  test("reports a protected branch as skipped and fails the run only for real failures", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    await g(box.seed, "checkout", "-q", "--orphan", "unrelated")
    await commit(box.seed, { "z.txt": "z\n" }, "feat: unrelated")
    await g(box.seed, "checkout", "-q", "dev")
    await publish(box)
    const hook = join(box.remote, "hooks", "pre-receive")
    await writeFile(
      hook,
      "#!/bin/sh\necho 'remote: error: GH006: Protected branch update failed' >&2\nexit 1\n",
    )
    await chmod(hook, 0o755)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    const ctx = contextFor(box, api, { repo: { dir: box.runner, env: hooked } })

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(ctx))
    expect(outcomes.map((entry) => entry.result)).toEqual(["skipped"])
    expect(await remoteSha(box, "feature-b")).toBe(tip)

    state.pulls = [pullOf({ number: 4, head: "unrelated", headSha: "0".repeat(40) })]
    const message = await failsWith(reconcileIntegrationIntoPulls(contextFor(box, api)))
    expect(message).toContain("#4")
  })
})

describe("a push to dev", () => {
  test("makes main an ancestor of dev when a run on main could not, then refreshes the pull requests", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    const work = await squashOnDev(box, dev, { "e.txt": "e\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "d.txt": "d\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.commitPulls.set(squash, [releasePull(squash, released)])
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]

    await succeeds(reconcileIntegration(contextFor(box, api)))

    const after = await remoteSha(box, "dev")
    expect((await g(box.remote, "rev-list", "--parents", "-n", "1", after)).split(" ")).toEqual([
      after,
      work.squash,
      squash,
    ])
    expect(await remoteTree(box, "dev")).toBe(
      await g(box.seed, "rev-parse", `${work.squash}^{tree}`),
    )
    // The pull request was brought up to date with the dev that now holds main.
    expect(await remoteIsAncestor(box, after, "feature-b")).toBe(true)
    expect(await g(box.remote, "show", "feature-b:d.txt")).toBe("d")
  })

  test("still refreshes the pull requests when main cannot be reconciled, and fails naming why", async () => {
    const box = await sandbox()
    const { dev } = await releasedHistory(box)
    const work = await squashOnDev(box, dev, { "e.txt": "e\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "d.txt": "d\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    // No merged pull request from dev is known for main, so the main guard refuses.
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    const devBefore = await remoteSha(box, "dev")

    const message = await failsWith(reconcileIntegration(contextFor(box, api)))

    expect(message).toContain("main is not an ancestor of dev")
    expect(message).toContain("exactly one pull request from dev")
    expect(await remoteSha(box, "dev")).toBe(devBefore)
    expect(await remoteIsAncestor(box, devBefore, "feature-b")).toBe(true)
  })

  test("leaves dev alone when main is already in it", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    await publish(box)
    const { api } = fakeGitHub(box)
    const before = await remoteSha(box, "dev")

    await succeeds(reconcileIntegration(contextFor(box, api)))

    expect(await remoteSha(box, "dev")).toBe(before)
  })
})

describe("where the merges run", () => {
  /** A folder that stands for RUNNER_TEMP, removed with the sandboxes. */
  const tempFolder = async () => {
    const folder = await mkdtemp(join(tmpdir(), "reconcile-temp-"))
    roots.push(folder)
    return folder
  }

  const runIn = (
    mode: "release" | "integration",
    box: Sandbox,
    api: GitHubApi,
    temp: string,
    overrides: Partial<Context> = {},
  ) => {
    const { repo: _repo, ...ctx } = contextFor(box, api, overrides)
    return reconcileIn(mode, ctx, { env }, temp, box.remote)
  }

  test("a pull request branch is merged in a new clone under the temporary folder, with nothing checked out, and the clone is removed", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    // The branch carries its own copies of files a Bun program would load from its folder.
    const tip = await prBranch(box, "feature-b", work.head, {
      "b.txt": "b changed\n",
      "bunfig.toml": 'preload = ["./poison.ts"]\n',
      "node_modules/effect/index.js": "poisoned module\n",
    })
    await publish(box)
    const temp = await tempFolder()
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 3, head: "feature-b", headSha: tip })]
    // The clone exists while the reconcile runs: the pull request is read again just before the
    // push, after the merge was prepared.
    let seenDuring: string[] = []
    let cloneFiles: string[] = []
    state.onPull = async () => {
      seenDuring = await readdir(temp)
      cloneFiles = seenDuring[0] === undefined ? [] : await readdir(join(temp, seenDuring[0]))
      return undefined
    }

    await succeeds(runIn("integration", box, api, temp))

    expect(await remoteSha(box, "feature-b")).not.toBe(tip)
    expect(await g(box.remote, "show", "feature-b:bunfig.toml")).toBe('preload = ["./poison.ts"]')
    expect(seenDuring).toHaveLength(1)
    expect(seenDuring[0]).toStartWith("squash-reconcile-")
    // The merge is computed from the objects alone: nothing of the branch is checked out.
    expect(cloneFiles).toEqual([".git"])
    expect(await readdir(temp)).toEqual([])
  })

  test("the release merge is built in a new clone too, and the clone is removed", async () => {
    const box = await sandbox()
    const { squash, released } = await releasedHistory(box)
    await publish(box)
    const temp = await tempFolder()
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    await succeeds(runIn("release", box, api, temp))

    expect(await remoteIsAncestor(box, squash, "dev")).toBe(true)
    expect(await readdir(temp)).toEqual([])
  })

  test("a run on the integration branch heals the release branch's ancestry, and removes the clone", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const temp = await tempFolder()
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    await succeeds(runIn("integration", box, api, temp))

    expect(await remoteIsAncestor(box, squash, "dev")).toBe(true)
    expect(await remoteTree(box, "dev")).toBe(await g(box.seed, "rev-parse", `${dev}^{tree}`))
    expect(await readdir(temp)).toEqual([])
  })

  test("removes the clone when the reconcile fails", async () => {
    const box = await sandbox()
    await releasedHistory(box)
    await publish(box)
    const temp = await tempFolder()
    const { api } = fakeGitHub(box)

    // No merged pull request from dev is known for main, so the run fails after the clone exists.
    const message = await failsWith(runIn("release", box, api, temp))

    expect(message).toContain("exactly one pull request from dev")
    expect(await readdir(temp)).toEqual([])
  })

  test("works with other branch names, and names them in the merge it pushes", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await g(box.seed, "branch", "-m", "main", "stable")
    await g(box.seed, "branch", "-m", "dev", "next")
    await publish(box)
    const temp = await tempFolder()
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [
      pullOf({ number: 10, head: "next", headSha: released, base: "stable", mergeSha: squash }),
    ])

    await succeeds(
      runIn("release", box, api, temp, { branches: { release: "stable", integration: "next" } }),
    )

    const after = await remoteSha(box, "next")
    expect(await remoteIsAncestor(box, squash, "next")).toBe(true)
    expect(await remoteTree(box, "next")).toBe(await g(box.seed, "rev-parse", `${dev}^{tree}`))
    expect(await g(box.remote, "log", "-1", "--format=%s", after)).toBe(
      "chore: reconcile stable into next after the release squash (#10)",
    )
    expect(await remoteHas(box, "dev")).toBe(false)
  })

  test("with other branch names, a pull request from the old default names is not a release", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await g(box.seed, "branch", "-m", "main", "stable")
    await g(box.seed, "branch", "-m", "dev", "next")
    await publish(box)
    const temp = await tempFolder()
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    const message = await failsWith(
      runIn("release", box, api, temp, { branches: { release: "stable", integration: "next" } }),
    )

    expect(message).toContain("exactly one pull request from next")
    expect(await remoteSha(box, "next")).toBe(dev)
  })
})

describe("other branch names", () => {
  test("updates the pull requests into the named integration branch, names it everywhere, and skips the rest", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head, squash } = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const clean = await prBranch(box, "feature-b", head, { "b.txt": "b changed\n" })
    const conflicting = await prBranch(box, "feature-a", base, { "a.txt": "1\n2 branch\n3\n" })
    const old = await prBranch(box, "feature-c", base, { "c.txt": "c\n" })
    await g(box.seed, "branch", "-m", "dev", "next")
    await g(box.seed, "branch", "-m", "main", "stable")
    await publish(box)
    const { api, state } = fakeGitHub(box)
    const listed: string[] = []
    const tracked: GitHubApi = {
      ...api,
      openPulls: (target) => {
        listed.push(target)
        return api.openPulls(target)
      },
    }
    state.pulls = [
      pullOf({ number: 1, head: "feature-b", headSha: clean, base: "next" }),
      pullOf({ number: 2, head: "feature-a", headSha: conflicting, base: "next" }),
      pullOf({ number: 3, head: "feature-c", headSha: old, base: "dev" }),
    ]
    state.merged = [
      pullOf({
        number: 7,
        head: "squashed",
        headSha: head,
        state: "closed",
        mergeSha: squash,
        base: "next",
      }),
    ]

    const outcomes = await succeeds(
      reconcileIntegrationIntoPulls(
        contextFor(box, tracked, { branches: { release: "stable", integration: "next" } }),
      ),
    )

    expect(listed).toEqual(["next"])
    expect(outcomes.map((entry) => entry.result)).toEqual(["merged", "conflict", "skipped"])
    expect(outcomes[2]?.detail).toContain("not an open pull request into next")
    const updated = await remoteSha(box, "feature-b")
    expect(await g(box.remote, "log", "-1", "--format=%s", updated)).toBe(
      "Merge branch 'next' into feature-b",
    )
    expect(await g(box.remote, "rev-parse", `${updated}^2`)).toBe(await remoteSha(box, "next"))
    const comment = state.comments.get(2)?.[0] ?? ""
    expect(comment).toContain("`next`")
    expect(comment).not.toContain("`dev`")
    expect(await remoteSha(box, "feature-c")).toBe(old)
  })
})

describe("the entry point", () => {
  const run = async (environment: Record<string, string | undefined>) => {
    const errors: string[] = []
    const original = console.error
    console.error = (...parts: unknown[]) => {
      errors.push(parts.join(" "))
    }
    try {
      await Effect.runPromise(main(environment))
      return { errors, text: errors.join("\n"), exitCode: process.exitCode }
    } finally {
      console.error = original
      process.exitCode = 0
    }
  }

  /** A complete environment for a run on dev, up to the clone. */
  const valid = {
    RECONCILE_TOKEN: "x".repeat(40),
    GITHUB_REPOSITORY: "o/r",
    GITHUB_REF: "refs/heads/dev",
  }

  test("fails loudly without the App installation token, and names the reason", async () => {
    const result = await run({ ...valid, RECONCILE_TOKEN: undefined })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("The token input is empty")
    expect(result.text).toContain("GitHub App installation token")
  })

  test("an empty token is reported as empty", async () => {
    const result = await run({ ...valid, RECONCILE_TOKEN: "" })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("The token input is empty")
  })

  /** An installation token as GitHub has minted them since 2026: `ghs_<app id>_<JWT>`. */
  const base64url = (length: number) =>
    Array.from({ length }, (_, index) =>
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".charAt((index * 7) % 64),
    ).join("")
  const statelessToken = `ghs_1234567_${base64url(36)}.${base64url(380)}.${base64url(86)}`

  test("accepts a stateless installation token of about 520 characters", async () => {
    expect(statelessToken.length).toBeGreaterThan(500)
    // The token passes its check, so the run stops at the next one, the repository name.
    const result = await run({ ...valid, RECONCILE_TOKEN: statelessToken, GITHUB_REPOSITORY: "o" })
    expect(result.exitCode).toBe(1)
    expect(result.text).not.toContain("token")
    expect(result.text).toContain("GITHUB_REPOSITORY")
  })

  test.each([
    ["of 20 characters", "x".repeat(20)],
    ["of 4096 characters", "x".repeat(4096)],
  ])("accepts a token %s", async (_, token) => {
    const result = await run({ ...valid, RECONCILE_TOKEN: token, GITHUB_REPOSITORY: "o" })
    expect(result.text).not.toContain("token")
    expect(result.text).toContain("GITHUB_REPOSITORY")
  })

  test.each([
    ["too short", "ghs_short"],
    ["of 19 characters", "y".repeat(19)],
    ["with a line break", `${statelessToken.slice(0, 40)}\n${statelessToken.slice(40)}`],
    ["with a space", `ghs_${"x".repeat(30)} ${"y".repeat(30)}`],
    ["longer than 4096 characters", "x".repeat(4097)],
  ])("reports a token %s as malformed, without printing it", async (_, token) => {
    const result = await run({ ...valid, RECONCILE_TOKEN: token })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("The token is malformed")
    expect(result.text).toContain(`got ${token.length} characters`)
    expect(result.text).not.toContain(token.slice(0, 20))
  })

  test.each([
    undefined,
    "",
    "refs/heads/feature",
    "refs/tags/dev",
    "refs/heads/dev2",
    "refs/heads/undefined",
  ])("rejects a run for the ref %j, which is neither branch", async (ref) => {
    const result = await run({ ...valid, GITHUB_REF: ref })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("not a push to main or dev")
  })

  test("picks the branches from the inputs, so a push to the default names is not a run", async () => {
    const result = await run({
      ...valid,
      RECONCILE_RELEASE_BRANCH: "stable",
      RECONCILE_INTEGRATION_BRANCH: "next",
    })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("not a push to stable or next")
  })

  test.each([
    ["release", { RECONCILE_RELEASE_BRANCH: "--upload-pack=x" }, "release-branch"],
    ["integration", { RECONCILE_INTEGRATION_BRANCH: "a..b" }, "integration-branch"],
    ["integration", { RECONCILE_INTEGRATION_BRANCH: "HEAD" }, "integration-branch"],
    ["both", { RECONCILE_RELEASE_BRANCH: "dev" }, "must differ"],
    ["stabilization", { RECONCILE_STABILIZATION_BRANCH: "-x" }, "stabilization-branch"],
    ["stabilization", { RECONCILE_STABILIZATION_BRANCH: "dev" }, "must differ"],
  ])("rejects an unusable %s branch input", async (_, inputs, expected) => {
    const result = await run({ ...valid, ...inputs })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain(expected)
  })

  test("a push to the stabilization branch runs the reconcile of the integration branch", async () => {
    const env = { ...valid, GITHUB_REF: "refs/heads/next", RECONCILE_STABILIZATION_BRANCH: "next" }
    expect((await succeeds(readInputs(env))).mode).toBe("integration")
  })

  test("rejects too many or too long skip-branches patterns", async () => {
    const many = await run({
      ...valid,
      RECONCILE_SKIP_BRANCHES: Array.from({ length: 51 }, (_, index) => `p${index}`).join("\n"),
    })
    expect(many.text).toContain("more than 50 patterns")
    const long = await run({ ...valid, RECONCILE_SKIP_BRANCHES: "x".repeat(201) })
    expect(long.text).toContain("longer than 200 characters")
  })

  test("reads skip-branches one pattern per line, ignoring blank lines and spaces", async () => {
    const inputs = await Effect.runPromise(
      readInputs({ ...valid, RECONCILE_SKIP_BRANCHES: "  tools/**\n\n release/*/x \n" }),
    )
    expect(inputs.skip).toEqual(["tools/**", "release/*/x"])
    expect(inputs.mode).toBe("integration")
    expect(inputs.branches).toEqual({ release: "main", integration: "dev" })
  })

  test("a push to the release branch runs the release reconcile", async () => {
    const inputs = await Effect.runPromise(readInputs({ ...valid, GITHUB_REF: "refs/heads/main" }))
    expect(inputs.mode).toBe("release")
  })

  test.each(["o", "o/r/x", "o/r;rm", "../r"])("rejects the repository %j", async (repository) => {
    const result = await run({ ...valid, GITHUB_REPOSITORY: repository })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("GITHUB_REPOSITORY")
  })

  test("rejects a RUNNER_TEMP that is not an absolute path, before any Git command", async () => {
    const result = await run({ ...valid, RUNNER_TEMP: "relative/folder" })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("RUNNER_TEMP is not an absolute path")
  })

  test("rejects a branch GitHub reports as unprotected, and accepts one it reports as protected", async () => {
    const open = await run({ ...valid, GITHUB_REF_PROTECTED: "false" })
    expect(open.exitCode).toBe(1)
    expect(open.text).toContain("dev is not a protected branch")
    const inputs = await Effect.runPromise(readInputs({ ...valid, GITHUB_REF_PROTECTED: "true" }))
    expect(inputs.mode).toBe("integration")
  })

  test("only fetch and push carry the credential; local Git commands get none", () => {
    const access = gitAccess("t".repeat(40))
    const header = authHeaderSecret("t".repeat(40))
    expect(JSON.stringify(access.env)).not.toContain(header)
    expect(JSON.stringify(access.env)).not.toContain("extraheader")
    expect(JSON.stringify(access.auth)).toContain(header)
  })

  test("rejects a server other than github.com", async () => {
    const result = await run({ ...valid, GITHUB_SERVER_URL: "https://evil.example" })
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain("Only github.com")
  })
})

describe("the push and merge guards", () => {
  test("never pushes a commit that is not a fast-forward of the expected head, even while the lease would hold", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const unrelated = await prBranch(box, "elsewhere", base, { "x.txt": "x\n" })
    await commit(box.seed, { "d.txt": "d\n" }, "feat: dev moves on")
    await publish(box)
    const devHead = await remoteSha(box, "dev")
    const repo = { dir: box.runner, env }
    await succeeds(fetchBranches(repo, ["dev", "elsewhere"]))

    const message = await failsWith(push(repo, unrelated, "dev", devHead))

    expect(message).toContain("not a fast-forward")
    expect(await remoteSha(box, "dev")).toBe(devHead)
  })

  test("leases on the head the commit was built on, not on whatever the clone fetched last", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    await publish(box)
    const repo = { dir: box.runner, env }
    const built = await succeeds(mergeOurs(repo, base, base, "chore: built on the old head"))
    // Dev moves after the commit was built, and the clone has seen the new head.
    await g(box.seed, "checkout", "-q", "dev")
    const moved = await commit(box.seed, { "d.txt": "d\n" }, "feat: dev moves on")
    await g(box.seed, "push", "-q", "origin", "dev")
    await succeeds(fetchBranches(repo, ["dev"]))

    const pushed = await succeeds(push(repo, built, "dev", base))

    expect(pushed._tag).toBe("Raced")
    expect(await remoteSha(box, "dev")).toBe(moved)
  })

  test("a merge-tree failure that names no file is an error, never a conflict", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    await publish(box)

    const message = await failsWith(
      merge({ dir: box.runner, env }, base, "0".repeat(39) + "1", "chore: missing commit"),
    )

    expect(message).toContain("git merge-tree failed (1)")
  })

  test("a pull request whose branch is gone is skipped, and the others are still merged in the same run", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    const goneTip = await prBranch(box, "feature-gone", base, { "g.txt": "g\n" })
    await publish(box)
    await g(box.remote, "update-ref", "-d", "refs/heads/feature-gone")
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [
      pullOf({ number: 3, head: "feature-gone", headSha: goneTip }),
      pullOf({ number: 4, head: "feature-b", headSha: tip }),
    ]

    const outcomes = await succeeds(reconcileIntegrationIntoPulls(contextFor(box, api)))

    expect(outcomes.map((entry) => [entry.branch, entry.result])).toEqual([
      ["feature-gone", "skipped"],
      ["feature-b", "merged"],
    ])
    expect(await remoteHas(box, "feature-gone")).toBe(false)
    expect(await remoteIsAncestor(box, await remoteSha(box, "dev"), "feature-b")).toBe(true)
  })

  test("a push to dev with no main still updates the pull requests, and fails naming main", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const work = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const tip = await prBranch(box, "feature-b", work.head, { "b.txt": "b changed\n" })
    await publish(box)
    await g(box.remote, "symbolic-ref", "HEAD", "refs/heads/dev")
    await g(box.remote, "update-ref", "-d", "refs/heads/main")
    const { api, state } = fakeGitHub(box)
    state.merged = [squashedPull(work)]
    state.pulls = [pullOf({ number: 4, head: "feature-b", headSha: tip })]

    const message = await failsWith(reconcileIntegration(contextFor(box, api)))

    expect(message).toContain("main")
    expect(await remoteIsAncestor(box, await remoteSha(box, "dev"), "feature-b")).toBe(true)
  })

  test("a pull request branch that is not a plain branch name is skipped before any Git command sees it", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [pullOf({ number: 5, head: "--upload-pack=touch pwned", headSha: base })]
    const trace = join(box.root, "trace.log")
    const traced = { ...env, GIT_TRACE: trace }

    const ctx = contextFor(box, api, { repo: { dir: box.runner, env: traced } })
    await succeeds(reconcileIntegration(ctx))
    const outcomes = await succeeds(reconcileIntegrationIntoPulls(ctx))

    expect(outcomes.map((entry) => [entry.result, entry.detail])).toEqual([
      ["skipped", "its branch name is not a plain branch name"],
    ])
    expect(await Bun.file(trace).text()).not.toContain("upload-pack=touch")
  })
})

describe("the Git environment", () => {
  test("a Git child never sees RECONCILE_TOKEN, which the scoped header carries instead", async () => {
    const box = await sandbox()
    const leak = {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "alias.leak",
      GIT_CONFIG_VALUE_0: '!printf %s "${RECONCILE_TOKEN-unset}"',
    }
    const before = process.env["RECONCILE_TOKEN"]
    process.env["RECONCILE_TOKEN"] = "ghp_not-a-real-token-0123456789"
    try {
      const result = await succeeds(git({ dir: box.seed, env: leak }, ["leak"]))
      expect(result.stdout).toBe("unset")
    } finally {
      if (before === undefined) delete process.env["RECONCILE_TOKEN"]
      else process.env["RECONCILE_TOKEN"] = before
    }
  })

  test("a local Git command never sees the credential header, which only fetch and push receive", async () => {
    const box = await sandbox()
    const token = "tok-123456789012345678901234567890"
    const repo = { dir: box.seed, env: gitEnv(identity), auth: gitEnv(identity, token) }
    const result = await succeeds(git(repo, ["-c", "alias.leak=!env", "leak"]))
    expect(result.stdout).not.toContain("extraheader")
    expect(result.stdout).not.toContain("AUTHORIZATION: ")
    expect(result.stdout).not.toContain(authHeaderSecret(token))
  })

  test("fetch reaches the remote with the credential-carrying environment", async () => {
    const box = await sandbox()
    await g(box.seed, "commit", "-q", "--allow-empty", "-m", "seed")
    await publish(box)
    const base = gitEnv(identity)
    const count = Number(base["GIT_CONFIG_COUNT"])
    // Only an environment that fetch really uses redirects the remote to a path that does not exist.
    const auth = {
      ...base,
      GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: "url./nonexistent/holyagent-remote.insteadOf",
      [`GIT_CONFIG_VALUE_${count}`]: box.remote,
    }
    expect(await succeeds(fetchBranch({ dir: box.runner, env: base }, "main"))).toMatch(
      /^[0-9a-f]{40}$/,
    )
    expect(await failsWith(fetchBranch({ dir: box.runner, env: base, auth }, "main"))).toContain(
      "git fetch main failed",
    )
  })

  test("push reaches the remote with the credential-carrying environment", async () => {
    const box = await sandbox()
    const { squash, released, dev } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])
    const base = gitEnv(identity)
    const count = Number(base["GIT_CONFIG_COUNT"])
    // Only an environment that push really uses sends this remote's pushes to a path that does not
    // exist; the fetches that precede the push still work.
    const auth = {
      ...base,
      GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: "url./nonexistent/holyagent-remote.pushInsteadOf",
      [`GIT_CONFIG_VALUE_${count}`]: box.remote,
    }

    const message = await failsWith(
      reconcileReleaseIntoIntegration(
        contextFor(box, api, { repo: { dir: box.runner, env: base, auth } }),
      ),
    )

    expect(message).toContain("Could not push to dev")
    expect(await remoteSha(box, "dev")).toBe(dev)
  })

  test("carries the token only as a header scoped to github.com and turns user config, hooks and translated messages off", () => {
    const withToken = gitEnv(identity, "tok-123456789012345678901234567890")
    const entries = Object.entries(withToken)
    const key = entries.find(([, value]) => value === "http.https://github.com/.extraheader")
    expect(key).toBeDefined()
    const index = key?.[0].replace("GIT_CONFIG_KEY_", "") ?? ""
    expect(withToken[`GIT_CONFIG_VALUE_${index}`]).toBe(
      `AUTHORIZATION: basic ${Buffer.from("x-access-token:tok-123456789012345678901234567890").toString("base64")}`,
    )
    expect(Object.values(withToken).join("\n")).not.toContain("tok-1234567890123456789012345678")
    expect(withToken["GIT_TERMINAL_PROMPT"]).toBe("0")
    // Git translates its messages, and a refused push is told from a lost race by their text.
    expect(withToken["LC_ALL"]).toBe("C")
    expect(entries.some(([, value]) => value === "core.hooksPath")).toBe(true)
    expect(Object.keys(gitEnv(identity)).some((name) => name === "GIT_CONFIG_KEY_2")).toBe(false)
  })
})

describe("customizable texts", () => {
  const baseEnv = {
    RECONCILE_TOKEN: "ghs_123456789012345678901234567890",
    GITHUB_REF: "refs/heads/dev",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_RUN_ID: "42",
  }

  test("refuses unknown fields, empty messages, disallowed control characters and oversized comments before running", async () => {
    const cases: ReadonlyArray<[Record<string, string>, string]> = [
      [
        { RECONCILE_RELEASE_MERGE_MESSAGE: "sync {from} {bogus}" },
        "Allowed fields: {from}, {into}, {number}",
      ],
      [
        { RECONCILE_STABILIZATION_MERGE_MESSAGE: "sync {bogus}" },
        "Allowed fields: {from}, {into}, {number}",
      ],
      [
        { RECONCILE_PULL_MERGE_MESSAGE: "merge {bogus}" },
        "Allowed fields: {from}, {into}, {number}",
      ],
      [
        { RECONCILE_CONFLICT_COMMENT: "Conflict {marker}" },
        "Allowed fields: {base}, {branch}, {count}, {files}, {run}, {note}",
      ],
      [
        { RECONCILE_KEPT_COMMENT: "Kept {note}" },
        "Allowed fields: {base}, {branch}, {count}, {files}, {run}",
      ],
      [{ RECONCILE_BUILD_FAILED_NOTE: "Failed {branch}" }, "Allowed fields: {run}"],
      [{ RECONCILE_RELEASE_MERGE_MESSAGE: "\nSecond line" }, "non-empty first line"],
      [{ RECONCILE_STABILIZATION_MERGE_MESSAGE: "(#{number})" }, "no pull request number"],
      [{ RECONCILE_PULL_MERGE_MESSAGE: "Merge\r\nbranch" }, "control characters"],
      [{ RECONCILE_CONFLICT_COMMENT: "Bad\x00comment" }, "control characters"],
      [{ RECONCILE_RELEASE_MERGE_MESSAGE: "{from}".repeat(11) }, "2000 characters"],
      [{ RECONCILE_BUILD_FAILED_NOTE: "x".repeat(2001) }, "2000 characters"],
      [{ RECONCILE_CONFLICT_COMMENT: "{files}".repeat(7) }, "65536-character"],
      [{ RECONCILE_KEPT_COMMENT: "{files}".repeat(7) }, "65536-character"],
    ]

    for (const [override, expected] of cases) {
      expect(await failsWith(readInputs({ ...baseEnv, ...override }))).toContain(expected)
    }

    const parsed = await succeeds(
      readInputs({
        ...baseEnv,
        RECONCILE_RELEASE_MERGE_MESSAGE: "sync {from} -> {into} (#{number})\n\nBody line",
        RECONCILE_CONFLICT_COMMENT: "",
        RECONCILE_KEPT_COMMENT: "   ",
        RECONCILE_BUILD_FAILED_NOTE: "",
      }),
    )
    expect(parsed.texts.releaseMergeMessage).toBe("sync {from} -> {into} (#{number})\n\nBody line")
    expect(parsed.texts.conflictComment).toBeUndefined()
    expect(parsed.texts.keptComment).toBeUndefined()
    expect(parsed.texts.buildFailedNote).toBeUndefined()
  })

  test("uses release-merge-message when reconciling a release back", async () => {
    const box = await sandbox()
    const { squash, released } = await releasedHistory(box)
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(squash, [releasePull(squash, released)])

    const outcome = await succeeds(
      reconcileReleaseIntoIntegration(
        contextFor(box, api, {
          texts: { releaseMergeMessage: "sync: backport {from} to {into} (PR {number})" },
        }),
      ),
    )

    expect(outcome._tag).toBe("Reconciled")
    expect(await g(box.remote, "log", "-1", "--format=%B", "dev")).toBe(
      "sync: backport main to dev (PR 10)",
    )
  })

  test("uses stabilization-merge-message with and without a pull request and kept-comment with escaped branch names", async () => {
    const box = await sandbox()
    await g(box.seed, "commit", "-q", "--allow-empty", "-m", "root")
    await g(box.seed, "checkout", "-q", "-b", "dev")
    await commit(box.seed, { "a.txt": "1\n2\n3\n" }, "init")
    await g(box.seed, "checkout", "-q", "-b", "next")
    const emptyBase = await g(box.seed, "rev-parse", "HEAD")
    const releaseHead = await prBranch(box, "release-side", emptyBase, { "r.txt": "r\n" })
    await g(box.seed, "checkout", "-q", "next")
    await g(box.seed, "merge", "-q", "-s", "ours", "--no-ff", releaseHead, "-m", "empty merge")
    const fixHead = await prBranch(box, "fix-in-next", emptyBase, { "a.txt": "1\n2 next\n3\n" })
    await g(box.seed, "checkout", "-q", "next")
    await g(box.seed, "merge", "-q", "--squash", fixHead)
    await g(box.seed, "commit", "-q", "-m", "fix (#6)")
    const fixSquash = await g(box.seed, "rev-parse", "HEAD")
    await g(box.seed, "checkout", "-q", "dev")
    await commit(box.seed, { "a.txt": "1\n2 dev\n3\n" }, "dev edits same line")
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.commitPulls.set(fixSquash, [
      pullOf({
        number: 6,
        head: "bad`branch\n# injected",
        headSha: fixHead,
        base: "next",
        mergeSha: fixSquash,
        repoId: 2,
      }),
    ])
    const ctx = contextFor(box, api, {
      branches: { release: "main", integration: "dev", stabilization: "next" },
      texts: {
        stabilizationMergeMessage: "sync: {from} -> {into} (#{number})",
        keptComment: "Kept {count} from `{branch}` in `{base}` ({run}):\n{files}",
      },
    })

    const outcome = await succeeds(reconcileStabilizationIntoIntegration(ctx))

    expect(outcome._tag).toBe("Reconciled")
    expect(await g(box.remote, "log", "-1", "--format=%s", "dev")).toBe("sync: next -> dev (#6)")
    expect(await g(box.remote, "log", "-1", "--format=%s", "dev^1")).toBe("sync: next -> dev")
    const comments = state.comments.get(6) ?? []
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain("Kept 1 from `bad?branch?# injected` in `dev`")
    expect(comments[0]).toContain("https://github.com/o/r/actions/runs/1")
    expect(comments[0]).toContain("`a.txt`")
    expect(comments[0]).not.toContain("squash-reconcile")
    // Also verify the merge-commit helper drops bare (#{number}) / {number} forms cleanly.
    expect(
      stabilizationMergeMessage(
        contextFor(box, api, {
          texts: { stabilizationMergeMessage: "merge {from} into {into} (#{number})" },
        }),
        "next",
        "dev",
      ),
    ).toBe("merge next into dev")
  })

  test("uses pull-merge-message and conflict-comment and posts the templated comment once per head", async () => {
    const box = await sandbox()
    const base = await devHistory(box)
    const { head, squash } = await squashOnDev(box, base, { "a.txt": "1\n2 dev\n3\n" })
    const cleanTip = await prBranch(box, "stacked", head, { "stacked.txt": "s\n" })
    const conflictTip = await prBranch(box, "conflict-pr", base, { "a.txt": "1\n2 branch\n3\n" })
    await publish(box)
    const { api, state } = fakeGitHub(box)
    state.pulls = [
      pullOf({ number: 3, head: "stacked", headSha: cleanTip }),
      pullOf({ number: 4, head: "conflict-pr", headSha: conflictTip }),
    ]
    state.merged = [squashedPull({ head, squash })]
    const ctx = contextFor(box, api, {
      texts: {
        pullMergeMessage: "chore: merge {from} into {into} (#{number})",
        conflictComment:
          "Conflict in {count} file(s) between `{branch}` and `{base}` ({run}) [{note}]\n{files}",
      },
    })

    const first = await succeeds(reconcileIntegrationIntoPulls(ctx))
    const second = await succeeds(reconcileIntegrationIntoPulls(ctx))

    expect(first.map((entry) => entry.result)).toEqual(["merged", "conflict"])
    expect(second.map((entry) => entry.result)).toEqual(["up-to-date", "conflict-known"])
    expect(await g(box.remote, "log", "-1", "--format=%s", "stacked")).toBe(
      "chore: merge dev into stacked (#3)",
    )
    const comments = state.comments.get(4) ?? []
    expect(comments).toHaveLength(1)
    expect(comments[0]).toContain(
      "Conflict in 1 file(s) between `conflict-pr` and `dev` (https://github.com/o/r/actions/runs/1) []",
    )
    expect(comments[0]).toContain("`a.txt`")
    expect(comments[0]).toContain("<!-- squash-reconcile-conflict:")
    expect(comments[0]).not.toContain("Posted by")
  })

  test("escapes hostile branch and file names in templated comments", async () => {
    const box = await sandbox()
    const { api } = fakeGitHub(box)
    const body = conflictComment(
      contextFor(box, api, {
        texts: { conflictComment: "Base `{base}` Branch `{branch}`\n{files}" },
      }),
      "feat`x\n# injected",
      ["dir`1/a`b\n.txt"],
      "<!-- squash-reconcile-conflict:0123456789abcdef -->",
      "dev`y\r# bad",
    )

    expect(body).toContain("Base `dev?y?# bad` Branch `feat?x?# injected`")
    expect(body).toContain("`dir?1`")
    expect(body).toContain("`a?b?.txt`")
    expect(body.endsWith("\n<!-- squash-reconcile-conflict:0123456789abcdef -->")).toBe(true)
  })
})
