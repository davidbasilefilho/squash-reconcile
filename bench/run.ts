// Measures one reconcile run on fixed local scenarios: wall time, Git subprocesses, network round
// trips (fetch and push against the remote) and GitHub API calls. Run with `bun bench/run.ts`.
// The remote is a local bare repository, so the round-trip counts stand in for network latency.
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { $ } from "bun"
import { Effect } from "effect"

import { reconcileIn } from "../squash-reconcile/reconcile.ts"
import { gitEnv } from "../src/git.ts"
import type { GitHubApi, Pull } from "../src/github.ts"

const env = gitEnv({ name: "Bench", email: "bench@example.com" })
const realGit = (await $`which git`.text()).trim()

const g = async (dir: string, ...args: string[]) =>
  (
    await $`${realGit} -C ${dir} ${args}`
      .env({ ...process.env, ...env })
      .quiet()
      .text()
  ).trim()

const commit = async (dir: string, files: Record<string, string>, message: string) => {
  for (const [name, text] of Object.entries(files)) await Bun.write(join(dir, name), text)
  await g(dir, "add", "-A")
  await g(dir, "commit", "-q", "-m", message)
  return g(dir, "rev-parse", "HEAD")
}

const pullOf = (number: number, head: string, sha: string, base = "dev", merge?: string): Pull => ({
  number,
  state: merge === undefined ? "open" : "closed",
  merged_at: merge === undefined ? null : "2026-12-01T00:00:00Z",
  merge_commit_sha: merge ?? null,
  html_url: `https://github.com/o/r/pull/${number}`,
  head: { ref: head, sha, repo: { id: 1, full_name: "o/r" } },
  base: { ref: base, sha: "0".repeat(40), repo: { id: 1, full_name: "o/r" } },
})

interface Scenario {
  readonly name: string
  readonly mode: "release" | "integration"
  readonly build: (seed: string) => Promise<{
    commitPulls: Map<string, Pull[]>
    open: (remote: string) => Promise<Pull[]>
  }>
}

/** A history of `depth` commits on main, one release squash, and dev moved on by one commit. */
const released = async (seed: string, depth: number) => {
  for (let index = 0; index < depth; index++)
    await commit(seed, { [`f${index % 20}.txt`]: `${index}\n` }, `chore: base ${index}`)
  await g(seed, "branch", "dev")
  await g(seed, "checkout", "-q", "dev")
  await commit(seed, { "a.txt": "2\n" }, "feat: one")
  const head = await commit(seed, { "b.txt": "b\n" }, "feat: two")
  await g(seed, "checkout", "-q", "main")
  await g(seed, "merge", "--squash", "-q", "dev")
  await g(seed, "commit", "-q", "-m", "release (#10)")
  const squash = await g(seed, "rev-parse", "HEAD")
  await g(seed, "checkout", "-q", "dev")
  await commit(seed, { "c.txt": "c\n" }, "feat: three")
  return { squash, head }
}

const scenarios: Scenario[] = [
  {
    name: "release reconcile",
    mode: "release",
    build: async (seed) => {
      const { squash, head } = await released(seed, 200)
      return {
        commitPulls: new Map([[squash, [pullOf(10, "dev", head, "main", squash)]]]),
        open: async () => [],
      }
    },
  },
  {
    name: "integration, 5 open pull requests",
    mode: "integration",
    build: async (seed) => {
      for (let index = 0; index < 200; index++)
        await commit(seed, { [`f${index % 20}.txt`]: `${index}\n` }, `chore: base ${index}`)
      await g(seed, "branch", "dev")
      const base = await g(seed, "rev-parse", "HEAD")
      const names = ["p1", "p2", "p3", "p4", "p5"]
      for (const name of names) {
        await g(seed, "checkout", "-q", "-b", name, base)
        await commit(seed, { [`${name}.txt`]: `${name}\n` }, `feat: ${name}`)
      }
      await g(seed, "checkout", "-q", "dev")
      await commit(seed, { "dev.txt": "dev\n" }, "feat: squashed (#7)")
      return {
        commitPulls: new Map(),
        open: async (remote) =>
          Promise.all(
            names.map(async (name, index) =>
              pullOf(index + 1, name, await g(remote, "rev-parse", `refs/heads/${name}`)),
            ),
          ),
      }
    },
  },
]

const runOnce = async (scenario: Scenario) => {
  const root = await mkdtemp(join(tmpdir(), "squash-bench-"))
  try {
    const remote = join(root, "remote.git")
    const seed = join(root, "seed")
    const bin = join(root, "bin")
    const log = join(root, "git.log")
    await g(root, "init", "-q", "--bare", "-b", "main", remote)
    await g(root, "init", "-q", "-b", "main", seed)
    await g(seed, "remote", "add", "origin", remote)
    const built = await scenario.build(seed)
    await g(seed, "push", "-q", "--all", "origin")
    // A shim that logs each Git command the reconcile starts, then runs the real Git.
    await $`mkdir -p ${bin}`
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\nfor a in "$@"; do case "$a" in -C) skip=1;; *) if [ -n "$skip" ]; then skip=; else echo "$a" >> "${log}"; break; fi;; esac; done\nexec "${realGit}" "$@"\n`,
    )
    await chmod(join(bin, "git"), 0o755)
    let api = 0
    const pulls = await built.open(remote)
    const github: GitHubApi = {
      commitPulls: (sha) => Effect.sync(() => (api++, built.commitPulls.get(sha) ?? [])),
      openPulls: () => Effect.sync(() => (api++, pulls)),
      mergedPulls: () => Effect.sync(() => (api++, [])),
      pull: (number) =>
        Effect.promise(async () => {
          api++
          const found = pulls.find((pull) => pull.number === number)
          if (found === undefined) throw new Error(`no pull ${number}`)
          return found
        }),
      isProtected: () => Effect.sync(() => (api++, true)),
      comments: () => Effect.sync(() => (api++, [])),
      comment: () =>
        Effect.sync(() => {
          api++
        }),
    }
    const path = process.env["PATH"]
    process.env["PATH"] = `${bin}:${path}`
    const started = performance.now()
    try {
      await Effect.runPromise(
        reconcileIn(
          scenario.mode,
          {
            repository: "o/r",
            api: github,
            branches: { release: "main", integration: "dev" },
            skip: [],
          },
          { env },
          root,
          remote,
        ),
      )
    } finally {
      process.env["PATH"] = path
    }
    const ms = performance.now() - started
    const commands = (await readFile(log, "utf8")).split("\n").filter((line) => line !== "")
    return {
      ms,
      git: commands.length,
      roundTrips: commands.filter((name) => name === "fetch" || name === "push").length,
      api,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const trials = Number(process.argv[2] ?? 5)
for (const scenario of scenarios) {
  const results = []
  for (let index = 0; index < trials; index++) results.push(await runOnce(scenario))
  const times = results.map((result) => result.ms).sort((a, b) => a - b)
  const median = times[Math.floor(times.length / 2)] ?? 0
  const last = results.at(-1)
  console.log(
    `${scenario.name}: median ${median.toFixed(0)} ms (min ${times[0]?.toFixed(0)}, max ${times.at(-1)?.toFixed(0)}), git ${last?.git}, round trips ${last?.roundTrips}, api ${last?.api}`,
  )
}
