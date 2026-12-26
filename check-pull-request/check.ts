import { Console, Effect, Schema } from "effect"

import {
  isPlainBranch,
  readFlag,
  readRepository,
  readToken,
  reportErrors,
  Usage,
} from "../src/action.ts"
import { type GitHubClient, makeClient, open, orAbsent } from "../src/github.ts"
import { isPlainVersion, readVersionFile, versionAt } from "../src/version.ts"
import { describeTitle, type Grammar, isTitle, readGrammar } from "./title.ts"

const Repo = open({ id: Schema.Number, full_name: Schema.String })

const PullRequestSchema = open({
  number: Schema.Int,
  changed_files: Schema.Int,
  title: Schema.String,
  // A pull request whose fork was deleted has no head repository.
  head: open({ ref: Schema.String, sha: Schema.String, repo: Schema.NullOr(Repo) }),
  base: open({ ref: Schema.String, repo: Repo }),
})

/** The fields of a pull request the checks read. */
export type PullRequest = typeof PullRequestSchema.Type

const EventSchema = Schema.fromJsonString(
  open({
    pull_request: open({
      number: Schema.Int,
      head: open({ sha: Schema.String }),
      base: open({ ref: Schema.String }),
    }),
  }),
)

/** What the event of the run says about the pull request, which can have changed since. */
export type EventPullRequest = (typeof EventSchema.Type)["pull_request"]

const BranchSchema = open({
  protected: Schema.Boolean,
  commit: open({ sha: Schema.String }),
})

const FileSchema = open({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
})

/** The rules a pull request has to follow. */
export interface Rules {
  /** The titles that are accepted, or undefined for any. */
  readonly grammar?: Grammar
  readonly releaseBranch: string
  /** The one branch that may enter the release branch, or undefined for any. */
  readonly sourceBranch?: string
  readonly allowForks: boolean
  /** The file whose version is checked, or undefined for none. */
  readonly versionFile?: string
  /** Patterns of the files that can change without a new version. */
  readonly versionIgnore: ReadonlyArray<string>
}

/** The checked inputs of a run. */
export interface Inputs {
  readonly repository: string
  readonly token: string
  /** The commit GitHub made of the pull request merged into its base. */
  readonly merged: string
  readonly eventPath: string
  readonly rules: Rules
}

/**
 * Reads and checks the inputs from the environment the action sets: `CHECK_TOKEN`, `CHECK_TITLE`,
 * `CHECK_TYPES`, `CHECK_EMOJIS`, `CHECK_SCOPES`, `CHECK_RELEASE_BRANCH`, `CHECK_SOURCE_BRANCH`,
 * `CHECK_ALLOW_FORKS`, `CHECK_VERSION_FILE` and `CHECK_VERSION_IGNORE` (one glob per line), and
 * from the run `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`, `GITHUB_SHA` and `GITHUB_REPOSITORY`.
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const usage = (detail: string) => Effect.fail(new Usage({ detail }))
    const input = (name: string) => (env[name] ?? "").trim()

    const titles = yield* readFlag("check-title", input("CHECK_TITLE"))
    const grammar = yield* readGrammar({
      types: input("CHECK_TYPES"),
      emojis: input("CHECK_EMOJIS"),
      scopes: input("CHECK_SCOPES"),
    })
    const releaseBranch = input("CHECK_RELEASE_BRANCH")
    const sourceBranch = input("CHECK_SOURCE_BRANCH")
    if (!isPlainBranch(releaseBranch))
      return yield* usage("release-branch is not a plain branch name")
    if (sourceBranch !== "" && !isPlainBranch(sourceBranch))
      return yield* usage("source-branch is not a plain branch name")
    if (sourceBranch === releaseBranch)
      return yield* usage("release-branch and source-branch must differ")
    const allowForks = yield* readFlag("allow-forks", input("CHECK_ALLOW_FORKS"))
    const file = input("CHECK_VERSION_FILE")
    const versionFile = file === "" ? undefined : yield* readVersionFile(file)
    const versionIgnore = input("CHECK_VERSION_IGNORE")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    if (versionIgnore.length > 0 && versionFile === undefined)
      return yield* usage("version-ignore needs version-file, which names the file to check")

    const token = yield* readToken(
      env["CHECK_TOKEN"],
      "The token input is empty. Leave it out to use the workflow's own token",
    )
    const repository = yield* readRepository(env)
    // Only this event has the merged result as its commit, and it gives a fork no secrets.
    const event = env["GITHUB_EVENT_NAME"] ?? ""
    if (event !== "pull_request")
      return yield* usage(
        `The run is for ${event || "no event"}, not for a pull request. Run the action in a workflow that starts on pull_request`,
      )
    const merged = env["GITHUB_SHA"] ?? ""
    if (!/^[0-9a-f]{40}$/.test(merged)) return yield* usage("GITHUB_SHA is not a commit")
    const eventPath = env["GITHUB_EVENT_PATH"] ?? ""
    return {
      repository,
      token,
      merged,
      eventPath,
      rules: {
        releaseBranch,
        allowForks,
        versionIgnore,
        ...(titles ? { grammar } : {}),
        ...(sourceBranch === "" ? {} : { sourceBranch }),
        ...(versionFile === undefined ? {} : { versionFile }),
      },
    } satisfies Inputs
  })

/** Reads which pull request the run is for from the file in which GitHub describes the event. */
const readEvent = (path: string) =>
  Effect.tryPromise(() => Bun.file(path).text()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(EventSchema)),
    Effect.map((event) => event.pull_request),
    Effect.mapError(
      () => new Usage({ detail: "The file in GITHUB_EVENT_PATH does not describe a pull request" }),
    ),
  )

// --- the checks: each gives the problems it finds -------------------------------------------

const checkTitle = ({ grammar }: Rules, { title }: PullRequest) =>
  grammar === undefined || isTitle(grammar, title)
    ? []
    : [
        `The title ${JSON.stringify(title)} does not have the right form. Edit it to ${describeTitle(grammar)}`,
      ]

/** The problem of a release branch that is not there, without which no rule about it can apply. */
const checkReleaseBranch = (client: GitHubClient, { releaseBranch }: Rules) =>
  orAbsent(client.get(BranchSchema, `/branches/${encodeURIComponent(releaseBranch)}`)).pipe(
    Effect.map((branch) =>
      branch === undefined
        ? [`The branch ${releaseBranch} does not exist. Set release-branch to the one that does`]
        : [],
    ),
  )

const checkBranches = (client: GitHubClient, rules: Rules, { head, base }: PullRequest) =>
  Effect.gen(function* () {
    const { releaseBranch, sourceBranch } = rules
    const ours = head.repo?.id === base.repo.id
    if (base.ref !== releaseBranch || sourceBranch === undefined) {
      const missing = sourceBranch === undefined ? [] : yield* checkReleaseBranch(client, rules)
      return ours || rules.allowForks
        ? missing
        : [
            ...missing,
            `The pull request comes from a fork. Push the branch to ${base.repo.full_name} and open the pull request from there`,
          ]
    }
    if (!ours || head.ref !== sourceBranch)
      return [
        `Only ${sourceBranch} of ${base.repo.full_name} may open a pull request into ${releaseBranch}. Change the base of this one to ${sourceBranch}`,
      ]
    // The name alone proves nothing, so the head is compared with the branch as it is now.
    const live = yield* orAbsent(
      client.get(BranchSchema, `/branches/${encodeURIComponent(sourceBranch)}`),
    )
    if (live === undefined)
      return [`The branch ${sourceBranch} does not exist. Restore it, or change source-branch`]
    if (!live.protected)
      return [
        `The branch ${sourceBranch} is not protected. Add a ruleset that requires pull requests to it, and run the check again`,
      ]
    return live.commit.sha === head.sha
      ? []
      : [
          `${sourceBranch} has moved since this run started. Wait for the run of its newest commit, or push to ${sourceBranch} again`,
        ]
  })

/**
 * Whether the pull request changes only files that need no new version. A list GitHub did not give
 * whole decides nothing, and a release always needs a new version.
 */
const needsNoVersion = (client: GitHubClient, rules: Rules, pull: PullRequest) =>
  Effect.gen(function* () {
    const { releaseBranch, sourceBranch, versionIgnore } = rules
    const isRelease = sourceBranch !== undefined && pull.base.ref === releaseBranch
    if (versionIgnore.length === 0 || isRelease) return false
    // GitHub lists at most 3000 files, which are 30 pages.
    const files = yield* client.paged(FileSchema, `/pulls/${pull.number}/files`, 30)
    if (files.length === 0 || files.length < pull.changed_files) return false
    const globs = versionIgnore.map((pattern) => new Bun.Glob(pattern))
    return files
      .flatMap(({ filename, previous_filename: before = filename }) => [filename, before])
      .every((path) => globs.some((glob) => glob.match(path)))
  })

/** The next version after `version`, for the example of a message. */
const nextVersion = (version: string) => {
  const [major, minor, patch = ""] = version.split(".")
  return `${major}.${minor}.${Number.parseInt(patch, 10) + 1}`
}

const checkVersion = (
  client: GitHubClient,
  rules: Rules,
  event: EventPullRequest,
  pull: PullRequest,
  merged: string,
) =>
  Effect.gen(function* () {
    const { releaseBranch, versionFile } = rules
    if (versionFile === undefined) return []
    if (event.base.ref !== pull.base.ref)
      return [
        `The base changed from ${event.base.ref} to ${pull.base.ref} since this run started, so it cannot tell the version. Look at the newest run of the pull request`,
      ]
    // The merged result has the version the base gets, also when the branch is behind it.
    const version = yield* versionAt(client, versionFile, merged)
    if (version === undefined)
      return [
        `The pull request has no file ${versionFile}. Name the file that holds the version in version-file, or leave version-file empty to check none`,
      ]
    if (!isPlainVersion(version))
      return [
        `The version ${version} in ${versionFile} is not three numbers. Write the version to release next, such as ${nextVersion(version)}`,
      ]
    const released = yield* versionAt(client, versionFile, releaseBranch)
    // Either nothing was released yet, or the branch is not there at all.
    if (released === undefined) return yield* checkReleaseBranch(client, rules)
    return Bun.semver.order(version, released) > 0
      ? []
      : [
          `The version ${version} in ${versionFile} must be higher than ${released}, the one on ${releaseBranch}. Raise it, for example to ${nextVersion(released)}`,
        ]
  })

/**
 * Every problem of a pull request, each in a sentence that also says how to fix it. It asks GitHub
 * for the pull request as it is now, because a run that is repeated gets the event of the first
 * one, and nothing of it is checked out or run. A check that cannot be made counts as a problem and
 * does not hide what the others find.
 */
export const findProblems = (
  client: GitHubClient,
  rules: Rules,
  event: EventPullRequest,
  merged: string,
) =>
  Effect.gen(function* () {
    const pull = yield* client.get(PullRequestSchema, `/pulls/${event.number}`)
    if (pull.head.sha !== event.head.sha)
      return [
        "The pull request has newer commits than this run. Look at its newest run, because repeating this one checks the old commit",
      ]
    const problems = yield* Effect.all([
      Effect.succeed(checkTitle(rules, pull)),
      checkBranches(client, rules, pull).pipe(
        Effect.catch((error) => Effect.succeed([error.message])),
      ),
      checkVersion(client, rules, event, pull, merged).pipe(
        // The files are read only when they can make a difference.
        Effect.flatMap((problems) =>
          problems.length === 0
            ? Effect.succeed(problems)
            : needsNoVersion(client, rules, pull).pipe(
                Effect.map((exempt) => (exempt ? [] : problems)),
              ),
        ),
        Effect.catch((error) => Effect.succeed([error.message])),
      ),
    ])
    return [...new Set(problems.flat())]
  }).pipe(Effect.catch((error) => Effect.succeed([error.message])))

/**
 * Checks the pull request of the run by the rules in the environment (see `readInputs`), and
 * reports each problem as a workflow error with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* Console.log(`::add-mask::${inputs.token}`)
    const event = yield* readEvent(inputs.eventPath)
    const problems = yield* findProblems(makeClient(inputs), inputs.rules, event, inputs.merged)
    if (problems.length > 0) return yield* reportErrors(problems)
    yield* Console.log("Found no problem in the pull request")
  }).pipe(Effect.catch((error: Usage) => reportErrors([`${error._tag}: ${error.message}`])))
