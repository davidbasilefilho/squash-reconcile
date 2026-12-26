import { expect, test } from "bun:test"
import { join } from "node:path"

import { Glob } from "bun"

const root = join(import.meta.dir, "..")
const manifest = (await Bun.file(join(root, "package.json")).json()) as {
  version: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

// ^M.0.0, ^0.m.0 or ^0.0.p.
const range = /^\^(?:[1-9]\d*\.0\.0|0\.[1-9]\d*\.0|0\.0\.\d+)$/

test("every declared dependency range is a zeroed caret", () => {
  const bad = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter(([, spec]) => !range.test(spec))
    .map(([name, spec]) => `${name}@${spec}`)
  expect(bad).toEqual([])
})

test("the version is ZeroVer", () => {
  expect(manifest.version).toMatch(/^0\.\d+\.\d+$/)
})

test("every external action is pinned to a full commit SHA with a version comment", async () => {
  const files = [
    ...new Glob("*/action.yml").scanSync({ cwd: root }),
    ...new Glob(".github/workflows/*.yml").scanSync({ cwd: root, dot: true }),
  ]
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
