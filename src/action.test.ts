import { expect, spyOn, test } from "bun:test"

import { Effect } from "effect"

import { showInLog } from "./action.ts"

test("text from outside starts no workflow command in the log", async () => {
  const lines: string[] = []
  const log = spyOn(console, "log").mockImplementation((line: string) => void lines.push(line))
  await Effect.runPromise(
    showInLog("- `a##[add-mask]true%0A`\r  ::set-output name=a::b\n:::warning::c\u001b[0m"),
  ).finally(() => log.mockRestore())

  const written = lines.join("\n").split("\n")
  expect(written).toHaveLength(3)
  for (const line of written) {
    expect(line).not.toContain("##[")
    expect(line.trimStart()).not.toStartWith("::")
    expect(line).not.toMatch(/\p{Cc}/u)
  }
})

test("every action writes to the log only through the shared functions", async () => {
  const files = [...new Bun.Glob("*/*.ts").scanSync({ cwd: `${import.meta.dir}/..` })]
  const direct: string[] = []
  for (const file of files) {
    if (/^(?:bench|node_modules|scripts|tests)\/|\.test\.ts$|^src\/action\.ts$/.test(file)) continue
    const text = await Bun.file(`${import.meta.dir}/../${file}`).text()
    if (/\b[Cc]onsole\.|process\.std(?:out|err)/.test(text)) direct.push(file)
  }
  expect(files).toContain("update-fork/update-fork.ts")
  expect(direct).toEqual([])
})
