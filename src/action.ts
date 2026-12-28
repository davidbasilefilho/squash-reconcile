import { Console, Data, Effect } from "effect"

/** The inputs of an action, or the run it is in, are not usable. */
export class Usage extends Data.TaggedError("Usage")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

const usage = (detail: string) => Effect.fail(new Usage({ detail }))

const safeBranch = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

/**
 * Whether `name` is a plain branch name: letters, digits, `.`, `_`, `-` and `/`, starting with a
 * letter or digit, with no `..`, `//`, trailing `/` or `.`, or `.lock` ending. Anything else never
 * reaches Git, whether it comes from an input or from a pull request.
 */
export const isPlainBranch = (name: string): boolean =>
  safeBranch.test(name) &&
  !name.includes("..") &&
  !name.includes("//") &&
  !/[/.]$|\.lock$/.test(name) &&
  name !== "HEAD"

/**
 * What a usable token looks like: 20 to 4096 visible ASCII characters, so it cannot break the
 * header it travels in. GitHub documents tokens as opaque and their length changes (installation
 * tokens grew from 40 characters to about 520, `ghs_<app id>_<JWT>`, in 2026), so no length or
 * format beyond that is assumed.
 */
const tokenShape = /^[\x21-\x7e]{20,4096}$/

/** Checks the `token` input, and fails with `whenEmpty` when there is none. */
export const readToken = (value: string | undefined, whenEmpty: string) => {
  const token = value ?? ""
  if (token === "") return usage(whenEmpty)
  return tokenShape.test(token)
    ? Effect.succeed(token)
    : usage(
        `The token is malformed: expected 20 to 4096 visible ASCII characters with no spaces or line breaks, got ${token.length} characters`,
      )
}

/** A line break or a `%` escape would end the command that `message` is part of. */
const onOneLine = (message: string) => message.replace(/[\s\p{Cc}]+/gu, " ").replaceAll("%", "%25")

/**
 * Asks GitHub to hide each of `secrets` in the log of the run. Outside GitHub Actions nothing reads
 * that request, and printing it would only show the secret, so a local run prints nothing.
 */
export const hideInLog = (
  env: Readonly<Record<string, string | undefined>>,
  ...secrets: ReadonlyArray<string>
) =>
  env["GITHUB_ACTIONS"] === "true"
    ? Effect.forEach(secrets, (secret) => Console.log(`::add-mask::${secret}`), { discard: true })
    : Effect.void

/**
 * Writes `text` to the log of the run. The runner reads a command from a line that starts with `::`
 * and from `##[` anywhere in one, so both are broken up: a branch, file or ruleset name in `text`
 * can start none.
 */
export const showInLog = (text: string) =>
  Console.log(
    text
      .split(/\r\n|\r|\n/)
      .map((line) =>
        line
          .replace(/\p{Cc}+/gu, " ")
          .replaceAll("##[", "## [")
          .replace(/^(\s*):(?=:)/u, "$1: "),
      )
      .join("\n"),
  )

/** Shows `message` as a notice of the run, on the line of its own command. */
export const reportNotice = (message: string) => Console.log(`::notice::${onOneLine(message)}`)

const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** The repository of the run, `owner/name`, which has to be on github.com. */
export const readRepository = (env: Readonly<Record<string, string | undefined>>) => {
  const repository = env["GITHUB_REPOSITORY"] ?? ""
  if (!repositoryName.test(repository) || repository.split("/").some((part) => /^\.+$/.test(part)))
    return usage("GITHUB_REPOSITORY is not owner/name")
  if (env["GITHUB_SERVER_URL"] !== undefined && env["GITHUB_SERVER_URL"] !== "https://github.com")
    return usage("Only github.com is supported")
  return Effect.succeed(repository)
}

/** Reads the input `name`, which is `true` or `false`. */
export const readFlag = (name: string, value: string | undefined) =>
  value === "true" || value === "false"
    ? Effect.succeed(value === "true")
    : usage(`${name} must be true or false, not ${JSON.stringify(value ?? "")}`)

/**
 * Shows each of `messages` as an error of the run and makes the run fail. A message stays on the
 * line of its own error, so no text in it can start a workflow command.
 */
export const reportErrors = (messages: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const message of messages) yield* Console.error(`::error::${onOneLine(message)}`)
    yield* Effect.sync(() => {
      process.exitCode = 1
    })
  })
