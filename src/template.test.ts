import { describe, expect, test } from "bun:test"

import { Effect } from "effect"

import { fillTemplate, readTemplate } from "./template.ts"

describe("readTemplate", () => {
  test("accepts plain text and allowed fields", async () => {
    expect(await Effect.runPromise(readTemplate("title", "Release", ["name", "version"]))).toBe(
      "Release",
    )
    expect(
      await Effect.runPromise(readTemplate("title", "{name} {version}", ["name", "version"])),
    ).toBe("{name} {version}")
  })

  test("rejects an unknown or empty field and lists the allowed ones", async () => {
    for (const template of ["{name} {other}", "{}", "{toString}"]) {
      const error = await Effect.runPromise(
        Effect.flip(readTemplate("title", template, ["name", "version"])),
      )
      expect(error._tag).toBe("Usage")
      expect(error.message).toContain("Allowed fields: {name}, {version}")
    }
  })
})

describe("fillTemplate", () => {
  test("fills fields in one pass without expanding inserted values", () => {
    expect(
      fillTemplate("{name} {version} {tag}", {
        name: "{version} $&",
        version: "1.2.3",
        tag: "v1.2.3",
      }),
    ).toBe("{version} $& 1.2.3 v1.2.3")
  })

  test("ignores names not owned by values", () => {
    expect(fillTemplate("{toString} {name}", { name: "app" })).toBe("{toString} app")
  })
})
