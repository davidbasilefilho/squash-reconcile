import { Console, Data, Effect, Schema } from "effect"

/**
 * The emoji shortcode each Conventional Commits type takes in this repository's titles. A shortcode
 * is ASCII text (`:wrench:`), never the Unicode character, and only its own types may follow it.
 */
export const TITLE_PAIRS = {
  ":tada:": ["feat", "perf", "release"],
  ":wrench:": ["fix"],
  ":blue_book:": ["docs"],
  ":broom:": ["chore", "refactor", "test", "ci", "build", "style", "revert"],
} as const

/**
 * The scopes a title may name, each with what it covers. A change that spans parts, or fits none,
 * leaves the scope out.
 */
export const SCOPES = {
  action: "the actions, their inputs and what a run does",
  ci: "this repository's workflows and checks",
  deps: "the dependencies and the tools",
  release: "the version and its publication",
} as const

const pairs = Object.entries(TITLE_PAIRS)
const scopes = Object.keys(SCOPES)

/** A title in this repository's grammar, shared by commit subjects and pull request titles. */
export const CommitTitle = Schema.String.check(
  Schema.isPattern(
    new RegExp(
      `^(${pairs.map(([emoji, types]) => `${emoji} (${types.join("|")})`).join("|")})(\\((${scopes.join("|")})\\))?!?: [^ ]`,
    ),
  ),
)
/** A title in this repository's grammar. */
export type CommitTitle = typeof CommitTitle.Type

/** A title that does not follow the grammar. */
export class CommitTitleRefused extends Data.TaggedError("CommitTitleRefused")<{
  readonly title: string
}> {
  /** The description shown to the user. */
  override get message() {
    const types = pairs.map(([emoji, names]) => `${emoji} ${names.join(", ")}`).join("; ")
    return `${JSON.stringify(this.title)} is not "<emoji> <type>(<scope>): <summary>". The emoji follows the type (${types}) and the scope is optional (${scopes.join(", ")}), for example ":wrench: fix(action): keep the author's commit"`
  }
}

/** The command line arguments are not one of the commands. */
export class Usage extends Data.TaggedError("Usage")<{ readonly args: ReadonlyArray<string> }> {
  /** The description shown to the user. */
  override get message() {
    return `Expected "title <title>" or "message <message-file>"; got ${this.args.join(" ") || "nothing"}`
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

/** Fails with `CommitTitleRefused` unless `title` is in the grammar. */
export const checkTitle = (title: string): Effect.Effect<CommitTitle, CommitTitleRefused> =>
  Schema.decodeUnknownEffect(CommitTitle)(title).pipe(
    Effect.mapError(() => new CommitTitleRefused({ title })),
  )

// Git and rebase write these subjects themselves, so a person did not choose them.
const generated = /^(Merge |Revert "|(?:fixup|squash|amend)! )/

/**
 * Checks the subject of a commit message: its first line that is neither blank nor a `#` comment.
 * Subjects Git writes itself (merge, revert, fixup, squash and amend) pass unchecked.
 *
 * @example
 *   checkMessage("\n# Please enter the message\n:wrench: fix: x\n") // succeeds
 */
export const checkMessage = (message: string): Effect.Effect<void, CommitTitleRefused> => {
  const title =
    message.split(/\r?\n/).find((line) => line.trim() !== "" && !line.startsWith("#")) ?? ""
  return generated.test(title) ? Effect.void : Effect.asVoid(checkTitle(title))
}

const main = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const [command, value, ...rest] = args
    if (value === undefined || rest.length > 0) return yield* new Usage({ args })
    if (command === "title") return yield* Effect.asVoid(checkTitle(value))
    if (command !== "message") return yield* new Usage({ args })
    const message = yield* Effect.tryPromise({
      try: () => Bun.file(value).text(),
      catch: () => new MessageUnreadable({ file: value }),
    })
    yield* checkMessage(message)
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
