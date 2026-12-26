import { join } from "node:path"

import { Console, Data, Effect, Schema } from "effect"

import { describeTitle, type Grammar, isTitle, readGrammar } from "../check-pull-request/title.ts"
import { open } from "../src/github.ts"

const workflow = ".github/workflows/validation.yml"

const WorkflowSchema = open({
  jobs: open({
    "branch-model": open({
      steps: Schema.Array(
        open({
          uses: Schema.optionalKey(Schema.String),
          with: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
    }),
  }),
})
const TitleInputs = open({
  types: Schema.optionalKey(Schema.String),
  emojis: Schema.String,
  scopes: Schema.String,
})

/** The titles of this repository could not be read from its workflow. */
export class GrammarUnreadable extends Data.TaggedError("GrammarUnreadable")<{
  readonly file: string
}> {
  /** The description shown to the user. */
  override get message() {
    return `The branch-model job in ${this.file} gives check-pull-request no usable emojis and scopes`
  }
}

/**
 * The titles this repository accepts: those that the `branch-model` job has check-pull-request
 * accept, so a commit and a pull request follow one grammar.
 */
export const repositoryGrammar: Effect.Effect<Grammar, GrammarUnreadable> = Effect.gen(
  function* () {
    const text = yield* Effect.tryPromise(() =>
      Bun.file(join(import.meta.dir, "..", workflow)).text(),
    )
    const parsed = yield* Effect.try({ try: () => Bun.YAML.parse(text), catch: () => undefined })
    const { jobs } = yield* Schema.decodeUnknownEffect(WorkflowSchema)(parsed)
    const step = jobs["branch-model"].steps.find(({ uses }) => uses === "./check-pull-request")
    const {
      types = "",
      emojis,
      scopes,
    } = yield* Schema.decodeUnknownEffect(TitleInputs)(step?.with)
    return yield* readGrammar({ types, emojis, scopes })
  },
).pipe(Effect.mapError(() => new GrammarUnreadable({ file: workflow })))

/** A title that does not follow the grammar. */
export class CommitTitleRefused extends Data.TaggedError("CommitTitleRefused")<{
  readonly title: string
  readonly grammar: Grammar
}> {
  /** The description shown to the user. */
  override get message() {
    return `${JSON.stringify(this.title)} is not ${describeTitle(this.grammar)}`
  }
}

/** The command line arguments are not one of the commands. */
export class Usage extends Data.TaggedError("Usage")<{ readonly args: ReadonlyArray<string> }> {
  /** The description shown to the user. */
  override get message() {
    return `Expected "message <message-file>"; got ${this.args.join(" ") || "nothing"}`
  }
}

/** The commit message file could not be read. */
export class MessageUnreadable extends Data.TaggedError("MessageUnreadable")<{
  readonly file: string
}> {
  /** The description shown to the user. */
  override get message() {
    return `Cannot read the commit message in ${this.file}`
  }
}

// Git and rebase write these subjects themselves, so a person did not choose them.
const generated = /^(Merge |Revert "|(?:fixup|squash|amend)! )/

/**
 * Checks the subject of a commit message: its first line that is neither blank nor a `#` comment.
 * Subjects Git writes itself (merge, revert, fixup, squash and amend) pass unchecked.
 *
 * @example
 *   checkMessage(grammar, "\n# Please enter the message\n:wrench: fix: x\n") // succeeds
 */
export const checkMessage = (
  grammar: Grammar,
  message: string,
): Effect.Effect<void, CommitTitleRefused> => {
  const title =
    message.split(/\r?\n/).find((line) => line.trim() !== "" && !line.startsWith("#")) ?? ""
  return generated.test(title) || isTitle(grammar, title)
    ? Effect.void
    : Effect.fail(new CommitTitleRefused({ title, grammar }))
}

const main = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const [command, value, ...rest] = args
    if (command !== "message" || value === undefined || rest.length > 0)
      return yield* new Usage({ args })
    const message = yield* Effect.tryPromise({
      try: () => Bun.file(value).text(),
      catch: () => new MessageUnreadable({ file: value }),
    })
    yield* checkMessage(yield* repositoryGrammar, message)
  }).pipe(
    Effect.catch((error) =>
      Console.error(`error: ${error._tag}: ${error.message}`).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = error._tag === "Usage" ? 2 : 1
          }),
        ),
      ),
    ),
  )

if (import.meta.main) await Effect.runPromise(main(Bun.argv.slice(2)))
