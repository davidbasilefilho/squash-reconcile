import { Effect } from "effect"

import { Usage } from "./action.ts"

const placeholder = /\{([^{}]*)\}/g

/**
 * Checks that `template` uses only fields from `allowed`, and fails with `Usage` naming the allowed
 * fields if it contains any other `{field}`.
 */
export const readTemplate = (
  input: string,
  template: string,
  allowed: ReadonlyArray<string>,
): Effect.Effect<string, Usage> => {
  const known = new Set(allowed)
  for (const [, field = ""] of template.matchAll(placeholder)) {
    if (!known.has(field)) {
      const list = allowed.map((name) => `{${name}}`).join(", ")
      return Effect.fail(
        new Usage({
          detail: `${input} has unknown field ${JSON.stringify(`{${field}}`)}. Allowed fields: ${list}`,
        }),
      )
    }
  }
  return Effect.succeed(template)
}

/**
 * Replaces each `{field}` in `template` with its value in `values` in a single pass, so a value
 * inserted into the template is never read as a template again.
 */
export const fillTemplate = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(placeholder, (whole, field: string) =>
    Object.hasOwn(values, field) ? (values[field] ?? whole) : whole,
  )
