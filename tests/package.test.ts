import { expect, test } from "bun:test"
import { join } from "node:path"

import { $, Glob } from "bun"

const root = join(import.meta.dir, "..")
const manifest = (await Bun.file(join(root, "package.json")).json()) as {
  version: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

// ^M.0.0, ^0.m.0 or ^0.0.p. A package that publishes only prereleases (tsrs) keeps its release line
// and suffix, ^M.m.0-pre, because a caret on a prerelease matches prereleases of that line only.
const range = /^\^(?:[1-9]\d*\.0\.0|0\.[1-9]\d*\.0|0\.0\.\d+|\d+\.\d+\.0-[0-9A-Za-z.-]+)$/

test("every declared dependency range is a zeroed caret", () => {
  const bad = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter(([, spec]) => !range.test(spec))
    .map(([name, spec]) => `${name}@${spec}`)
  expect(bad).toEqual([])
})

test("the version is ZeroVer", () => {
  expect(manifest.version).toMatch(/^0\.\d+\.\d+$/)
})

const parse = (version: string) => version.split(".").map(Number)
const isGreater = (a: string, b: string) => {
  const [x, y] = [parse(a), parse(b)]
  for (let index = 0; index < 3; index++)
    if (x[index] !== y[index]) return (x[index] ?? 0) > (y[index] ?? 0)
  return false
}

const git = (...args: string[]) => $`git -C ${root} ${args}`.quiet().nothrow()

test("the version is strictly greater than main's", async () => {
  // On main itself the versions are equal by definition.
  if (process.env["GITHUB_REF_NAME"] === "main" && process.env["GITHUB_EVENT_NAME"] === "push")
    return
  if ((await git("rev-parse", "--verify", "--quiet", "origin/main")).exitCode !== 0) return
  // The reconcile merge of main into dev has origin/main as its second parent and main's version.
  const second = await git("rev-parse", "--verify", "--quiet", "HEAD^2^{commit}")
  const main = (await git("rev-parse", "origin/main")).text().trim()
  if (second.exitCode === 0 && second.text().trim() === main) return
  const shown = await git("show", "origin/main:package.json")
  // Before the first release main has no package.json.
  if (shown.exitCode !== 0) return
  const released = (JSON.parse(shown.text()) as { version: string }).version
  expect(isGreater(manifest.version, released), `${manifest.version} > ${released}`).toBe(true)
})

test("every external action is pinned to a full commit SHA with a version comment", async () => {
  const files = ["action.yml", ...new Glob(".github/workflows/*.yml").scanSync({ cwd: root })]
  const bad: string[] = []
  for (const file of files) {
    const text = await Bun.file(join(root, file)).text()
    for (const line of text.split("\n")) {
      const use = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line)
      if (use === null || use[1]?.startsWith("./")) continue
      if (
        !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(use[1] ?? "") ||
        !/#\s*v\d+\.\d+\.\d+/.test(use[2] ?? "")
      )
        bad.push(`${file}: ${line.trim()}`)
    }
  }
  expect(bad).toEqual([])
})
