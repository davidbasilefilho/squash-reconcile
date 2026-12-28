import { appendFile } from "node:fs/promises"
import { basename, isAbsolute, resolve } from "node:path"

import { Glob } from "bun"
import { Console, Data, Effect } from "effect"

import {
  isPlainBranch,
  readFlag,
  readRepository,
  readToken,
  reportErrors,
  Usage,
} from "../src/action.ts"
import { type GitHubClient, makeClient } from "../src/github.ts"
import { fillTemplate, readTemplate } from "../src/template.ts"
import {
  isPlainVersion,
  isVersion,
  readVersionFile,
  versionAt,
  type VersionFailure,
} from "../src/version.ts"
import {
  commitCount,
  makeReleases,
  type ReleaseFields,
  type Releases,
  type Tag,
} from "./releases.ts"

/** The release cannot be made without changing something that is published. */
export class ReleaseError extends Data.TaggedError("ReleaseError")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** Every way a release can fail. */
export type Failure = ReleaseError | Usage | VersionFailure

const fail = (detail: string) => Effect.fail(new ReleaseError({ detail }))

/** The checked inputs of a run. */
export interface Inputs {
  readonly repository: string
  readonly token: string
  /** The commit that is released. */
  readonly commit: string
  /** The folder the files are looked up from. */
  readonly workspace: string
  /** The version as given, or the file that holds it. */
  readonly version: { readonly given: string } | { readonly file: string }
  readonly prerelease: boolean
  readonly tagPrefix: string
  readonly name: string
  readonly title: string
  readonly prereleaseFormat: string
  readonly files: ReadonlyArray<string>
  readonly notes: string
}

/** What a run did. */
export interface Outcome {
  readonly version: string
  readonly tag: string
  readonly created: boolean
}

// --- inputs ---------------------------------------------------------------------------------

/** The longest text GitHub accepts in a release. */
const maxNotes = 125000

const defaultTitle = "{name} {version}"
const titleFields = ["name", "version", "tag"]
const defaultPrereleaseFormat = "dev.{date}.{time}.g{sha}"
const prereleaseFields = ["date", "time", "sha", "number"]

/**
 * Reads and checks the inputs from the environment the action sets: `RELEASE_TOKEN`,
 * `RELEASE_VERSION`, `RELEASE_VERSION_FILE`, `RELEASE_PRERELEASE`, `RELEASE_TAG_PREFIX`,
 * `RELEASE_NAME`, `RELEASE_TITLE`, `RELEASE_PRERELEASE_FORMAT`, `RELEASE_FILES` (one path or glob
 * per line) and `RELEASE_NOTES`, and from the run `GITHUB_SHA`, `GITHUB_REPOSITORY` and
 * `GITHUB_WORKSPACE`.
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const usage = (detail: string) => Effect.fail(new Usage({ detail }))
    const input = (name: string) => (env[name] ?? "").trim()

    const given = input("RELEASE_VERSION")
    if (given !== "" && !isVersion(given))
      return yield* usage(
        `version must be a version such as 1.2.3 or 1.2.3-beta.1, without the tag's prefix, not ${JSON.stringify(given)}`,
      )
    const version =
      given === "" ? { file: yield* readVersionFile(input("RELEASE_VERSION_FILE")) } : { given }

    const prerelease = yield* readFlag("prerelease", input("RELEASE_PRERELEASE"))
    const tagPrefix = input("RELEASE_TAG_PREFIX")
    if (!isPlainBranch(`${tagPrefix}1.2.3`) || tagPrefix.length > 50)
      return yield* usage(
        `tag-prefix may have only letters, digits, ".", "_", "-" and "/", and starts with a letter or a digit; it is ${JSON.stringify(tagPrefix)}`,
      )

    const token = yield* readToken(
      env["RELEASE_TOKEN"],
      "The token input is empty. Leave it out to use the workflow's own token",
    )
    const repository = yield* readRepository(env)
    const name = input("RELEASE_NAME") || (repository.split("/")[1] ?? "")
    if (/\p{Cc}/u.test(name) || name.length > 100)
      return yield* usage("name must be one line of at most 100 characters")
    const title = yield* readTemplate("title", input("RELEASE_TITLE") || defaultTitle, titleFields)
    if (/\p{Cc}/u.test(title) || title.length > 200)
      return yield* usage("title must be one line of at most 200 characters")
    const prereleaseFormat = yield* readTemplate(
      "prerelease-format",
      input("RELEASE_PRERELEASE_FORMAT") || defaultPrereleaseFormat,
      prereleaseFields,
    )
    if (!prereleaseFormat.includes("{sha}") && !prereleaseFormat.includes("{number}"))
      return yield* usage(
        "prerelease-format must include {sha} or {number}, so each commit gets a different version",
      )
    const sample = fillTemplate(prereleaseFormat, {
      date: "2026-01-01",
      time: "00-00-00",
      sha: "0000000",
      number: "1",
    })
    if (!isVersion(`1.2.3-${sample}`))
      return yield* usage(
        `prerelease-format must make a valid pre-release version after "-", such as ${defaultPrereleaseFormat} or dev.{number}, not ${JSON.stringify(prereleaseFormat)}`,
      )
    const notes = input("RELEASE_NOTES")
    if (notes.length > maxNotes)
      return yield* usage(`notes is longer than the ${maxNotes} characters GitHub accepts`)

    const commit = env["GITHUB_SHA"] ?? ""
    if (!/^[0-9a-f]{40}$/.test(commit)) return yield* usage("GITHUB_SHA is not a commit")
    const workspace = env["GITHUB_WORKSPACE"] ?? ""
    if (!isAbsolute(workspace)) return yield* usage("GITHUB_WORKSPACE is not an absolute path")
    const files = (env["RELEASE_FILES"] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    return {
      repository,
      token,
      commit,
      workspace,
      version,
      prerelease,
      tagPrefix,
      name,
      title,
      prereleaseFormat,
      files,
      notes,
    } satisfies Inputs
  })

/** The names GitHub keeps as they are. It changes others, and then a rerun would not find them. */
const fileName = /^[A-Za-z0-9](?:[A-Za-z0-9._+-]*[A-Za-z0-9_+-])?$/

/** The files that `patterns` name, by the name each gets in the release. */
const findFiles = (workspace: string, patterns: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const usage = (detail: string) => Effect.fail(new Usage({ detail }))
    const files = new Map<string, string>()
    for (const pattern of patterns) {
      const shown = JSON.stringify(pattern)
      const paths = yield* Effect.tryPromise({
        try: async () => {
          const path = resolve(workspace, pattern)
          if (await Bun.file(path).exists()) return [path]
          return Array.fromAsync(new Glob(pattern).scan({ cwd: workspace, absolute: true }))
        },
        catch: () => new Usage({ detail: `files has ${shown}, which cannot be looked up` }),
      })
      if (paths.length === 0)
        return yield* usage(
          `files has ${shown}, which matches no file. Build or download the files in a step before this one`,
        )
      for (const path of paths) {
        const name = basename(path)
        if (!fileName.test(name))
          return yield* usage(
            `The file ${JSON.stringify(name)} needs a name of letters, digits, ".", "_", "+" and "-" only, because GitHub changes others`,
          )
        if ((files.get(name) ?? path) !== path)
          return yield* usage(`Two of the files are named ${name}, and a release holds only one`)
        if (Bun.file(path).size === 0)
          return yield* usage(`The file ${name} is empty, and GitHub accepts no empty file`)
        files.set(name, path)
      }
    }
    return files
  })

// --- version --------------------------------------------------------------------------------

/**
 * The version of a pre-release of the plain `version`, formatted with `inputs.prereleaseFormat`.
 * Only asks GitHub for the fields the template uses.
 */
const developmentVersion = (releases: Releases, inputs: Inputs, version: string) =>
  Effect.gen(function* () {
    const { commit, prereleaseFormat, repository, token } = inputs
    let date = ""
    let time = ""
    if (prereleaseFormat.includes("{date}") || prereleaseFormat.includes("{time}")) {
      const committed = yield* releases.commitTime(commit)
      const [day = "", rest = ""] = committed.toISOString().split("T")
      date = day
      time = rest.slice(0, 8).replaceAll(":", "-")
    }
    const number = prereleaseFormat.includes("{number}")
      ? String(yield* commitCount(repository, token, commit))
      : ""
    const suffix = fillTemplate(prereleaseFormat, {
      date,
      time,
      sha: commit.slice(0, 7),
      number,
    })
    const result = `${version}-${suffix}`
    if (!isVersion(result))
      return yield* fail(
        `prerelease-format produced ${JSON.stringify(result)}, which is not a valid version. Shorten or change prerelease-format`,
      )
    return result
  })

const releaseVersion = (client: GitHubClient, releases: Releases, inputs: Inputs) =>
  Effect.gen(function* () {
    const { commit, prerelease, version } = inputs
    const stated =
      "given" in version ? version.given : yield* versionAt(client, version.file, commit)
    if (stated === undefined)
      return yield* fail(
        `${"file" in version ? version.file : "The version file"} is not in the commit ${commit}. Name the file that holds the version in version-file, or give the version`,
      )
    if (!isPlainVersion(stated)) {
      if (prerelease) return stated
      return yield* fail(
        `${stated} is the version of a pre-release. Set prerelease to true, or release a version such as 1.2.3`,
      )
    }
    if (!prerelease) return stated
    return yield* developmentVersion(releases, inputs, stated)
  })

// --- release --------------------------------------------------------------------------------

/**
 * The text of a draft while its files are added. It tells the action's own unfinished draft from
 * one that a person is writing, which the action never touches.
 */
const unfinished =
  "The release action of Worker App is adding the files. It publishes this release when all of them are here."

/** Fails unless `tag` is on `commit`. */
const requireOn = (releases: Releases, tag: Tag, commit: string) =>
  releases
    .commitOf(tag)
    .pipe(
      Effect.flatMap((found) =>
        found === commit
          ? Effect.void
          : fail(
              `The tag ${tag.name} is already on the commit ${found}, not on ${commit}. A released version is never replaced, so raise the version`,
            ),
      ),
    )

/**
 * Makes sure that the tag is on the commit, and creates it when there is none. GitHub creates it
 * only while there is no such tag, so another run that took the version meanwhile makes this one
 * fail.
 */
const claimTag = (releases: Releases, name: string, commit: string) =>
  releases.createTag(name, commit).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const taken = (yield* releases.tags(name)).find((tag) => tag.name === name)
        if (taken === undefined) return yield* error
        yield* requireOn(releases, taken, commit)
      }),
    ),
  )

/**
 * Says which drafts other runs left for the tag. It deletes none, because another run can publish
 * its draft at any moment, and a delete would then take a published release away.
 */
const reportLeftovers = (releases: Releases, tag: string, own: number) =>
  Effect.gen(function* () {
    const left = (yield* releases.drafts).filter(
      ({ id, tag_name: name, body }) => id !== own && name === tag && body === unfinished,
    )
    if (left.length > 0)
      yield* Console.log(
        `::notice::${left.length} unfinished draft(s) of ${tag} from other runs are among the releases. You can delete them there once no run is in progress`,
      )
  }).pipe(Effect.ignore)

/**
 * Tags the commit and publishes its release, or accepts the one that is there. What a person can
 * see comes last: the files go into a draft, then the tag is created, then the release is
 * published. So a run that fails leaves at most a draft or a tag on this commit, and the next run
 * goes on from there. It makes a draft of its own, because the files of another can be of another
 * build, and never deletes one.
 */
export const release = (client: GitHubClient, inputs: Inputs) =>
  Effect.gen(function* () {
    const { commit, prerelease, tagPrefix } = inputs
    const releases = makeReleases(client)
    const files = yield* findFiles(inputs.workspace, inputs.files)
    const version = yield* releaseVersion(client, releases, inputs)
    const tag = `${tagPrefix}${version}`

    const tags = yield* releases.tags(tagPrefix)
    const existing = tags.find(({ name }) => name === tag)
    if (existing !== undefined) yield* requireOn(releases, existing, commit)

    const published = yield* releases.published(tag)
    if (published !== undefined) {
      if (existing === undefined) {
        // Another run made both since the tags were listed.
        const made = (yield* releases.tags(tag)).find(({ name }) => name === tag)
        if (made === undefined)
          return yield* fail(
            `The release ${tag} is published, but its tag cannot be found. Run the job again`,
          )
        yield* requireOn(releases, made, commit)
      }
      const held = new Set(published.assets.map(({ name }) => name))
      const missing = [...files.keys()].filter((name) => !held.has(name))
      if (missing.length > 0)
        return yield* fail(
          `The release ${tag} is published without ${missing.join(", ")}. A published release is never changed, so raise the version`,
        )
      yield* Console.log(`The release ${tag} is already published, so nothing changed`)
      return { version, tag, created: false } satisfies Outcome
    }

    const stable = tags
      .map(({ name }) => name.slice(tagPrefix.length))
      .filter((other) => isPlainVersion(other) && other !== version)
      .sort((one, other) => Bun.semver.order(one, other))
    // Left alone, GitHub starts the notes at the newest tag, which can be a pre-release and would
    // cut the notes of a stable release short.
    const older = prerelease
      ? undefined
      : stable.findLast((other) => Bun.semver.order(other, version) < 0)
    const newest = stable.every((other) => Bun.semver.order(other, version) < 0)
    const body =
      inputs.notes ||
      (yield* releases.writeNotes(
        tag,
        commit,
        older === undefined ? undefined : `${tagPrefix}${older}`,
      ))
    const fields: ReleaseFields = {
      tag_name: tag,
      name: fillTemplate(inputs.title, { name: inputs.name, version, tag }),
      body,
      draft: false,
      prerelease,
      make_latest: !prerelease && newest ? "true" : "false",
    }

    if (files.size === 0) {
      yield* claimTag(releases, tag, commit)
      yield* releases.create(fields)
    } else {
      const draft = yield* releases.create({
        ...fields,
        body: unfinished,
        draft: true,
        make_latest: "false",
      })
      for (const [name, path] of files) {
        const asset = yield* releases.upload(draft.id, name, Bun.file(path))
        if (asset.name !== name || asset.state !== "uploaded")
          return yield* fail(
            `GitHub did not keep the file ${name} whole, so nothing was published. Run the job again`,
          )
      }
      yield* claimTag(releases, tag, commit)
      // The uploads take a while, and another run can have published the version meanwhile.
      if ((yield* releases.published(tag)) !== undefined)
        return yield* fail(
          `Another run published ${tag} while this one added its files, so this one published nothing. Run the job again`,
        )
      yield* releases.update(draft.id, fields)
      yield* reportLeftovers(releases, tag, draft.id)
    }
    yield* Console.log(`Published the release ${tag}`)
    return { version, tag, created: true } satisfies Outcome
  })

// --- entry point ----------------------------------------------------------------------------

/** Writes the outputs of the step to `file`, which GitHub reads when the step ends. */
const writeOutputs = (file: string, outcome: Outcome) =>
  Effect.tryPromise({
    try: () =>
      appendFile(
        file,
        `version=${outcome.version}\ntag=${outcome.tag}\ncreated=${outcome.created}\n`,
      ),
    catch: () =>
      new ReleaseError({
        detail: `The release ${outcome.tag} is published, but its outputs could not be written`,
      }),
  })

/**
 * Makes the release the environment asks for (see `readInputs`), writes the outputs to
 * `GITHUB_OUTPUT`, and reports a failure as a workflow error with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* Console.log(`::add-mask::${inputs.token}`)
    const outcome = yield* release(makeClient(inputs), inputs)
    const output = env["GITHUB_OUTPUT"] ?? ""
    if (output !== "") yield* writeOutputs(output, outcome)
  }).pipe(Effect.catch((error: Failure) => reportErrors([`${error._tag}: ${error.message}`])))
