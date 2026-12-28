import { Data, Effect, Schema } from "effect"

import { Usage } from "./action.ts"
import { type ApiError, type GitHubClient, open, orAbsent } from "./github.ts"

/** The file that holds the version cannot be read, or holds no version. */
export class VersionError extends Data.TaggedError("VersionError")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

const number = "(?:0|[1-9][0-9]{0,8})"
const plain = new RegExp(`^${number}\\.${number}\\.${number}$`)
const patternPart = `(?:\\*|${number})`
const versionPattern = new RegExp(`^${patternPart}\\.${patternPart}\\.${patternPart}$`)
const version = new RegExp(
  `^${number}\\.${number}\\.${number}(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
)

/** Whether `text` is a version such as `1.2.3` or `1.2.3-beta.1`, safe to put in a tag name. */
export const isVersion = (text: string): boolean => text.length <= 100 && version.test(text)

/** Whether `text` is a version of three numbers and nothing else, such as `1.2.3`. */
export const isPlainVersion = (text: string): boolean => plain.test(text)

/**
 * Checks the `version-pattern` input: three dot-separated parts, each a number or `*`, such as
 * `0.*.*`.
 */
export const readVersionPattern = (value: string) =>
  versionPattern.test(value)
    ? Effect.succeed(value)
    : Effect.fail(
        new Usage({
          detail: `version-pattern must be three parts of a number or *, such as 0.*.*, not ${JSON.stringify(value)}`,
        }),
      )

/** Whether the plain version `text` matches a checked `pattern` such as `0.*.*`. */
export const matchesVersionPattern = (text: string, pattern: string): boolean => {
  if (!isPlainVersion(text)) return false
  const parts = text.split(".")
  const expected = pattern.split(".")
  return expected.every((part, index) => part === "*" || part === parts[index])
}

const JsonManifest = Schema.fromJsonString(open({ version: Schema.String }))

const CargoPackage = open({ version: Schema.optionalKey(Schema.Unknown) })
const CargoManifest = open({
  package: Schema.optionalKey(CargoPackage),
  workspace: Schema.optionalKey(open({ package: Schema.optionalKey(CargoPackage) })),
})

const FileContent = open({
  type: Schema.Literal("file"),
  encoding: Schema.Literal("base64"),
  content: Schema.String,
})

/**
 * Checks the `version-file` input: the path of a JSON file with a `version`, such as
 * `package.json`, or of a `Cargo.toml`, from the root of the repository.
 */
export const readVersionFile = (path: string) =>
  path.length <= 500 &&
  /(?:\.json|(?:^|\/)Cargo\.toml)$/.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
    ? Effect.succeed(path)
    : Effect.fail(
        new Usage({
          detail: `version-file must be the path of a .json file or a Cargo.toml from the root of the repository, such as package.json, not ${JSON.stringify(path)}`,
        }),
      )

/** The version a file states. A `Cargo.toml` states it for its package or for its workspace. */
const statedVersion = (path: string, text: string) =>
  Effect.gen(function* () {
    if (path.endsWith(".json"))
      return (yield* Schema.decodeUnknownEffect(JsonManifest)(text)).version
    const parsed = yield* Effect.try({ try: () => Bun.TOML.parse(text), catch: () => undefined })
    const cargo = yield* Schema.decodeUnknownEffect(CargoManifest)(parsed)
    return [cargo.package?.version, cargo.workspace?.package?.version].find(
      (found) => typeof found === "string",
    )
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * The version that the file `path` states at `ref`, a commit or a branch, or undefined when it has
 * no such file. It reads the file through GitHub, so nothing is checked out.
 */
export const versionAt = (client: GitHubClient, path: string, ref: string) =>
  Effect.gen(function* () {
    const address = path.split("/").map(encodeURIComponent).join("/")
    const file = yield* orAbsent(
      client.get(FileContent, `/contents/${address}?ref=${encodeURIComponent(ref)}`),
    )
    if (file === undefined) return undefined
    const found = yield* statedVersion(path, Buffer.from(file.content, "base64").toString())
    if (found === undefined || !isVersion(found))
      return yield* new VersionError({
        detail: `${path} at ${ref} has no version such as 1.2.3${found === undefined ? "" : `, only ${JSON.stringify(found.slice(0, 100))}`}. Set the version there, or name another file in version-file`,
      })
    return found
  })

/** Every way reading a version can fail. */
export type VersionFailure = VersionError | ApiError
