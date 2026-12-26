import { expect, test } from "bun:test"

import { Effect } from "effect"

import { checkMessage, repositoryGrammar } from "../scripts/commit-title.ts"

const grammar = await Effect.runPromise(repositoryGrammar)

const accepts = <E>(effect: Effect.Effect<unknown, E>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    ),
  )

test("a title is an emoji shortcode, its own type, a known scope and a summary", async () => {
  const cases: ReadonlyArray<[string, boolean]> = [
    [":tada: feat(action): skip branches by name", true],
    [":wrench: fix: keep the author's commit", true],
    [":broom: chore(deps)!: move to Bun 2", true],
    [":tada: release: Worker App 0.1.0", true],
    ["feat: no emoji", false],
    [":wrench: feat: the emoji of another type", false],
    [":wrench: fix(unknown): a scope not in the list", false],
    [":wrench: fix:no space", false],
  ]
  for (const [title, valid] of cases)
    expect(await accepts(checkMessage(grammar, title)), title).toBe(valid)
})

test("a commit message is judged by its first real line, and Git's own subjects pass", async () => {
  expect(await accepts(checkMessage(grammar, "\n# comment\n:wrench: fix: x\n\nbody\n"))).toBe(true)
  expect(await accepts(checkMessage(grammar, "Merge branch 'dev' into feature\n"))).toBe(true)
  expect(await accepts(checkMessage(grammar, "update things\n\n:wrench: fix: x\n"))).toBe(false)
  expect(await accepts(checkMessage(grammar, "\n"))).toBe(false)
})
