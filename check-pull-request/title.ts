import { Effect } from "effect"

import { Usage } from "../src/action.ts"

/** The titles a repository accepts, in the form of Conventional Commits. */
export interface Grammar {
  /** The types of a title without an emoji. */
  readonly types: ReadonlyArray<string>
  /** The types each emoji may lead. Empty means that titles have no emoji. */
  readonly emojis: ReadonlyMap<string, ReadonlyArray<string>>
  /** The scopes a title may name. Empty means any. */
  readonly scopes: ReadonlyArray<string>
}

/** The usual types of Conventional Commits. */
const usualTypes = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
]

const emoji = /^(?::[a-z0-9_+-]+:|[^\p{ASCII}\s]+)$/u
const type = /^[a-z][a-z0-9-]*$/
const scope = /^[a-z0-9._/-]+$/

const words = (text: string) => text.split(/[\s,]+/).filter((word) => word !== "")

/** The inputs that say which titles are accepted. Each may be empty. */
export interface TitleInputs {
  /** Names separated by spaces, commas or lines. */
  readonly types: string
  /** One emoji per line, followed by its types. */
  readonly emojis: string
  /** Names separated by spaces, commas or lines. */
  readonly scopes: string
}

/** Reads the grammar from the inputs `types`, `emojis` and `scopes`. */
export const readGrammar = (inputs: TitleInputs) =>
  Effect.gen(function* () {
    const listed = words(inputs.types)
    const odd = listed.find((name) => !type.test(name))
    if (odd !== undefined)
      return yield* new Usage({
        detail: `types has ${JSON.stringify(odd)}. A type has only lowercase letters, digits and "-", and starts with a letter`,
      })
    const emojis = new Map<string, ReadonlyArray<string>>()
    for (const line of inputs.emojis.split("\n").filter((text) => text.trim() !== "")) {
      const [first = "", ...types] = words(line)
      if (!emoji.test(first) || types.length === 0 || !types.every((name) => type.test(name)))
        return yield* new Usage({
          detail: `emojis has the line ${JSON.stringify(line.trim())}. Write an emoji and then its types, such as ":wrench: fix"`,
        })
      emojis.set(first, types)
    }
    if (listed.length > 0 && emojis.size > 0)
      return yield* new Usage({
        detail: "Set types or emojis, not both. The lines of emojis already name the types",
      })
    const scopes = words(inputs.scopes)
    const bad = scopes.find((name) => !scope.test(name))
    if (bad !== undefined)
      return yield* new Usage({
        detail: `scopes has ${JSON.stringify(bad)}. A scope has only lowercase letters, digits, ".", "_", "/" and "-"`,
      })
    return { types: listed.length > 0 ? listed : usualTypes, emojis, scopes } satisfies Grammar
  })

/** Whether `title` follows the grammar: `<type>(<scope>): <summary>`, after its emoji if any. */
export const isTitle = ({ types, emojis, scopes }: Grammar, title: string): boolean => {
  const [, lead, named = "", about] =
    /^(?:([^\sA-Za-z]\S*) )?([a-z][a-z0-9-]*)(?:\(([^()\s]+)\))?!?: \S/.exec(title) ?? []
  const allowed = lead === undefined && emojis.size === 0 ? types : emojis.get(lead ?? "")
  if (allowed?.includes(named) !== true) return false
  return about === undefined || (scopes.length === 0 ? scope.test(about) : scopes.includes(about))
}

/** The form of a title in the grammar, in words, with an example. */
export const describeTitle = ({ types, emojis, scopes }: Grammar): string => {
  const [first] = emojis
  const lead = first === undefined ? "" : "<emoji> "
  const form =
    first === undefined
      ? `The type is one of ${types.join(", ")}`
      : `The emoji follows the type (${[...emojis].map(([name, of]) => `${name} ${of.join(", ")}`).join("; ")})`
  const about = scopes.length === 0 ? "lowercase" : `one of ${scopes.join(", ")}`
  const example =
    first === undefined ? (types.includes("fix") ? "fix" : types[0]) : `${first[0]} ${first[1][0]}`
  return `"${lead}<type>(<scope>): <summary>". ${form}. The scope is optional, and ${about}. For example "${example}: keep the author's commit"`
}
