import { Effect, Schema } from "effect"

import {
  hideInLog,
  isPlainBranch,
  readFlag,
  readRepository,
  readToken,
  reportErrors,
  showInLog,
  Usage,
} from "../src/action.ts"
import { type GitHubClient, makeClient, open, orAbsent } from "../src/github.ts"
import {
  isPlainVersion,
  matchesVersionPattern,
  readVersionFile,
  readVersionPattern,
  versionAt,
} from "../src/version.ts"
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

/** The patterns of branches that may enter one base branch. */
interface BranchRule {
  readonly patterns: ReadonlyArray<string>
  readonly globs: ReadonlyArray<Bun.Glob>
}

/** The rules a pull request has to follow. */
export interface Rules {
  /** The titles that are accepted, or undefined for any. */
  readonly grammar?: Grammar
  readonly releaseBranch: string
  /** The one branch that may enter the release branch, or undefined for any. */
  readonly sourceBranch?: string
  /** Which branches of the repository may enter which base, or undefined for no restriction. */
  readonly branches?: ReadonlyMap<string, BranchRule>
  readonly allowForks: boolean
  /** The file whose version is checked, or undefined for none. */
  readonly versionFile?: string
  /** Three dot-separated parts of a number or `*` that the version has to match. */
  readonly versionPattern: string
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

const readBranches = (text: string) =>
  Effect.gen(function* () {
    const lines = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    if (lines.length === 0) return undefined
    const rules = new Map<string, BranchRule>()
    for (const line of lines) {
      const colon = line.indexOf(":")
      if (colon === -1)
        return yield* new Usage({
          detail: `branches has the line ${JSON.stringify(line)}. Write the base, a colon, and the branch patterns, such as "dev: feat/** fix/**"`,
        })
      const base = line.slice(0, colon).trim()
      if (!isPlainBranch(base))
        return yield* new Usage({
          detail: `branches has the base ${JSON.stringify(base)}, which is not a plain branch name`,
        })
      if (rules.has(base))
        return yield* new Usage({
          detail: `branches lists ${base} more than once. Put all patterns for ${base} on one line`,
        })
      const patterns = line
        .slice(colon + 1)
        .split(/[\s,]+/)
        .filter((pattern) => pattern !== "")
      if (patterns.length === 0)
        return yield* new Usage({
          detail: `branches has no patterns for ${base}. Write at least one branch name or glob after the colon, such as "${base}: feat/**"`,
        })
      const globs: Bun.Glob[] = []
      for (const pattern of patterns) {
        const glob = yield* Effect.try({
          try: () => new Bun.Glob(pattern),
          catch: () =>
            new Usage({
              detail: `branches has the pattern ${JSON.stringify(pattern)} for ${base}, which is not a valid glob`,
            }),
        })
        globs.push(glob)
      }
      rules.set(base, { patterns, globs })
    }
    return rules as ReadonlyMap<string, BranchRule>
  })

/**
 * Reads and checks the inputs from the environment the action sets: `CHECK_TOKEN`, `CHECK_TITLE`,
 * `CHECK_TYPES`, `CHECK_EMOJIS`, `CHECK_SCOPES`, `CHECK_TITLE_PATTERN`, `CHECK_TITLE_HELP`,
 * `CHECK_RELEASE_BRANCH`, `CHECK_SOURCE_BRANCH`, `CHECK_BRANCHES`, `CHECK_ALLOW_FORKS`,
 * `CHECK_VERSION_FILE`, `CHECK_VERSION_PATTERN` and `CHECK_VERSION_IGNORE` (one glob per line), and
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
      pattern: input("CHECK_TITLE_PATTERN"),
      help: input("CHECK_TITLE_HELP"),
    })
    const releaseBranch = input("CHECK_RELEASE_BRANCH")
    const sourceBranch = input("CHECK_SOURCE_BRANCH")
    if (!isPlainBranch(releaseBranch))
      return yield* usage("release-branch is not a plain branch name")
    if (sourceBranch !== "" && !isPlainBranch(sourceBranch))
      return yield* usage("source-branch is not a plain branch name")
    if (sourceBranch === releaseBranch)
      return yield* usage("release-branch and source-branch must differ")
    const branches = yield* readBranches(env["CHECK_BRANCHES"] ?? "")
    const allowForks = yield* readFlag("allow-forks", input("CHECK_ALLOW_FORKS"))
    const file = input("CHECK_VERSION_FILE")
    const versionFile = file === "" ? undefined : yield* readVersionFile(file)
    const versionPattern = yield* readVersionPattern(input("CHECK_VERSION_PATTERN") || "*.*.*")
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
        versionPattern,
        versionIgnore,
        ...(titles ? { grammar } : {}),
        ...(sourceBranch === "" ? {} : { sourceBranch }),
        ...(branches === undefined ? {} : { branches }),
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

const checkTitle = ({ grammar }: Rules, { title }: PullRequest) => {
  if (grammar === undefined || isTitle(grammar, title)) return []
  const problem =
    "pattern" in grammar
      ? grammar.help || `Match the pattern ${grammar.source}`
      : `Edit it to ${describeTitle(grammar)}`
  return [`The title ${JSON.stringify(title)} does not have the right form. ${problem}`]
}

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
    const { releaseBranch, sourceBranch, branches } = rules
    const ours = head.repo?.id === base.repo.id
    const problems: string[] = []
    let forkReported = false

    if (sourceBranch !== undefined) {
      if (base.ref === releaseBranch) {
        if (!ours || head.ref !== sourceBranch) {
          problems.push(
            `Only ${sourceBranch} of ${base.repo.full_name} may open a pull request into ${releaseBranch}. Change the base of this one to ${sourceBranch}`,
          )
          if (!ours) forkReported = true
        } else {
          // The name alone proves nothing, so the head is compared with the branch as it is now.
          const live = yield* orAbsent(
            client.get(BranchSchema, `/branches/${encodeURIComponent(sourceBranch)}`),
          )
          if (live === undefined)
            problems.push(
              `The branch ${sourceBranch} does not exist. Restore it, or change source-branch`,
            )
          else if (!live.protected)
            problems.push(
              `The branch ${sourceBranch} is not protected. Add a ruleset that requires pull requests to it, and run the check again`,
            )
          else if (live.commit.sha !== head.sha)
            problems.push(
              `${sourceBranch} has moved since this run started. Wait for the run of its newest commit, or push to ${sourceBranch} again`,
            )
        }
      } else {
        problems.push(...(yield* checkReleaseBranch(client, rules)))
      }
    }

    if (branches !== undefined) {
      const allowed = branches.get(base.ref)
      if (allowed === undefined) {
        problems.push(
          `Pull requests into ${base.ref} are not allowed. Allowed base branches: ${[...branches.keys()].join(", ")}`,
        )
      } else if (!ours) {
        // A fork cannot pass as a branch of the repository through its name.
        if (!forkReported) {
          problems.push(
            `Only branches matching ${allowed.patterns.join(", ")} of ${base.repo.full_name} may open a pull request into ${base.ref}. Push the branch to ${base.repo.full_name} and open the pull request from there`,
          )
          forkReported = true
        }
      } else if (!allowed.globs.some((glob) => glob.match(head.ref))) {
        problems.push(
          `Only branches matching ${allowed.patterns.join(", ")} of ${base.repo.full_name} may open a pull request into ${base.ref}, not ${head.ref}. Rename the branch or change its base`,
        )
      }
    }

    if (!ours && !rules.allowForks && !forkReported)
      problems.push(
        `The pull request comes from a fork. Push the branch to ${base.repo.full_name} and open the pull request from there`,
      )

    return problems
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
    const problems: string[] = []
    if (!matchesVersionPattern(version, rules.versionPattern))
      problems.push(
        `The version ${version} in ${versionFile} does not match ${rules.versionPattern}. Write a version that matches ${rules.versionPattern}`,
      )
    const released = yield* versionAt(client, versionFile, releaseBranch)
    // Either nothing was released yet, or the branch is not there at all.
    if (released === undefined) return [...problems, ...(yield* checkReleaseBranch(client, rules))]
    if (Bun.semver.order(version, released) <= 0)
      problems.push(
        `The version ${version} in ${versionFile} must be higher than ${released}, the one on ${releaseBranch}. Raise it, for example to ${nextVersion(released)}`,
      )
    return problems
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
    yield* hideInLog(env, inputs.token)
    const event = yield* readEvent(inputs.eventPath)
    const problems = yield* findProblems(makeClient(inputs), inputs.rules, event, inputs.merged)
    if (problems.length > 0) return yield* reportErrors(problems)
    yield* showInLog("Found no problem in the pull request")
  }).pipe(Effect.catch((error: Usage) => reportErrors([`${error._tag}: ${error.message}`])))
