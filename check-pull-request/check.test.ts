import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runAction } from "../tests/run-action.ts"
import { main } from "./check.ts"

const merged = "a".repeat(40)
const head = "b".repeat(40)

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface Pull {
  title?: string
  from?: string
  into?: string
  /** The newest commit of the pull request. */
  sha?: string
  /** The repository of the branch: another number is a fork, and null a deleted one. */
  repo?: number | null
  changedFiles?: number
}

/** The pull request as GitHub describes it, in an event and in an answer. */
const describePull = ({
  title = "fix: keep it",
  from = "work",
  into = "dev",
  sha = head,
  repo = 1,
  changedFiles = 1,
}: Pull) => ({
  number: 7,
  changed_files: changedFiles,
  title,
  head: { ref: from, sha, repo: repo === null ? null : { id: repo, full_name: "x/y" } },
  base: { ref: into, sha: "c".repeat(40), repo: { id: 1, full_name: "o/widget" } },
})

/** What GitHub has: the versions on the branches and in the merged result, and the branches. */
interface World {
  versions?: Record<string, string>
  branches?: Record<string, { protected: boolean; sha: string }>
  /** The files the pull request changes, each with its old name if it was renamed. */
  files?: Array<{ filename: string; previous_filename?: string }>
  /** What changed in the pull request since the event of the run. */
  since?: Pull
  /** Paths GitHub fails on. */
  broken?: RegExp
}

const fakeGitHub =
  (pull: Pull, { versions, branches, files = [], since, broken }: World) =>
  (request: Request): Response => {
    const { pathname, searchParams } = new URL(request.url)
    const path = decodeURIComponent(pathname.replace("/repos/o/widget", ""))
    // The action only reads.
    if (request.method !== "GET") throw new Error(`unexpected ${request.method} ${path}`)
    if (broken?.test(path) === true) return Response.json({ message: "Oops" }, { status: 502 })
    if (path === "/pulls/7") return Response.json(describePull({ ...pull, ...since }))
    if (path === "/pulls/7/files") return Response.json(files)
    if (path === "/contents/package.json") {
      const all = { [merged]: "0.3.0", main: "0.2.0", ...versions }
      const version = all[searchParams.get("ref") ?? ""]
      if (version !== undefined && version !== "")
        return Response.json({
          type: "file",
          encoding: "base64",
          content: Buffer.from(JSON.stringify({ version })).toString("base64"),
        })
    }
    const all = {
      main: { protected: true, sha: head },
      dev: { protected: true, sha: head },
      ...branches,
    }
    const branch = Object.entries(all).find(([name]) => path === `/branches/${name}`)?.[1]
    return branch === undefined
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({ protected: branch.protected, commit: { sha: branch.sha } })
  }

/** Checks a pull request that is right, except for what `pull`, `world` and `inputs` change. */
const check = async (pull: Pull = {}, world: World = {}, inputs: Record<string, string> = {}) => {
  const root = await mkdtemp(join(tmpdir(), "check-"))
  roots.push(root)
  const event = join(root, "event.json")
  await Bun.write(event, JSON.stringify({ action: "opened", pull_request: describePull(pull) }))
  return runAction(
    main,
    {
      CHECK_TOKEN: "t".repeat(40),
      CHECK_TITLE: "true",
      CHECK_RELEASE_BRANCH: "main",
      CHECK_SOURCE_BRANCH: "dev",
      CHECK_ALLOW_FORKS: "true",
      CHECK_VERSION_FILE: "package.json",
      GITHUB_REPOSITORY: "o/widget",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_SHA: merged,
      ...inputs,
    },
    fakeGitHub(pull, world),
  )
}

const release: Pull = { from: "dev", into: "main" }

/** The inputs of a repository whose documentation needs no new version, and a version not raised. */
const ignored = { CHECK_VERSION_IGNORE: "docs/**\nAGENTS.md" }
const unraised = { versions: { [merged]: "0.2.0" } }
const docs = { filename: "docs/a.md" }

describe("a pull request passes", () => {
  test.each<[string, Pull, World, Record<string, string>]>([
    ["from a work branch", {}, {}, {}],
    ["from a fork", { repo: 2 }, {}, {}],
    ["from the source branch into the release branch", release, {}, {}],
    ["with any scope when none is listed", { title: "feat(core/api)!: add it" }, {}, {}],
    ["before the first release", {}, { versions: { main: "" } }, {}],
    [
      "with a version compared by number",
      {},
      { versions: { main: "0.2.9", [merged]: "0.2.10" } },
      {},
    ],
    ["with any title when none is checked", { title: "Update" }, {}, { CHECK_TITLE: "false" }],
    ["with a type of the project", { title: "wip: x" }, {}, { CHECK_TYPES: "wip, done" }],
    [
      "with a title matching title-pattern",
      { title: "JIRA-42: fix login" },
      {},
      { CHECK_TITLE_PATTERN: "JIRA-[0-9]+: .+" },
    ],
    [
      "with a version matching version-pattern",
      {},
      { versions: { main: "0.2.0", [merged]: "0.3.0" } },
      { CHECK_VERSION_PATTERN: "0.*.*" },
    ],
    [
      "when the head branch matches branches for its base",
      { from: "feat/search", into: "dev" },
      {},
      { CHECK_BRANCHES: "dev: feat/** fix/**\nmain: dev" },
    ],
    [
      "with version-pattern set when version-file is empty",
      {},
      { versions: { [merged]: "2.0.0" } },
      { CHECK_VERSION_FILE: "", CHECK_VERSION_PATTERN: "0.*.*" },
    ],
    [
      "without a new version when it changes only ignored files",
      { changedFiles: 2 },
      { ...unraised, files: [docs, { filename: "AGENTS.md" }] },
      ignored,
    ],
    ["with no version to check", {}, { versions: { [merged]: "" } }, { CHECK_VERSION_FILE: "" }],
    [
      "when its title was mended since the event",
      { title: "Update" },
      { since: { title: "fix: x" } },
      {},
    ],
    ["from any branch when no source is set", { into: "main" }, {}, { CHECK_SOURCE_BRANCH: "" }],
  ])("%s", async (_, pull, world, inputs) => {
    const result = await check(pull, world, inputs)
    expect(result.errors).toEqual([])
    expect(result.exitCode).toBe(0)
  })
})

describe("a pull request is refused", () => {
  test.each<[string, Pull, World, Record<string, string>, string]>([
    ["with no type in the title", { title: "Update" }, {}, {}, 'The title "Update"'],
    ["with an unknown type", { title: "feature: add it" }, {}, {}, "The type is one of feat, fix"],
    [
      "with a scope that is not listed",
      { title: "fix(ui): x" },
      {},
      { CHECK_SCOPES: "cli, api" },
      "one of cli, api",
    ],
    [
      "with the emoji of another type",
      { title: ":tada: fix: x" },
      {},
      { CHECK_EMOJIS: ":tada: feat\n:wrench: fix" },
      "The emoji follows the type",
    ],
    ["with a type the project left out", { title: "feat: x" }, {}, { CHECK_TYPES: "wip" }, "wip"],
    [
      "when only part of the title matches title-pattern",
      { title: "prefix JIRA-42: fix" },
      {},
      { CHECK_TITLE_PATTERN: "JIRA-[0-9]+: .+", CHECK_TITLE_HELP: "Start with a ticket id." },
      "Start with a ticket id.",
    ],
    [
      "when a title-pattern breaks out of its group",
      { title: "foo extra" },
      {},
      { CHECK_TITLE_PATTERN: "foo)|(?:bar" },
      "Match the pattern",
    ],
    [
      "with a version outside version-pattern",
      {},
      { versions: { main: "0.2.0", [merged]: "1.0.0" } },
      { CHECK_VERSION_PATTERN: "0.*.*" },
      "does not match 0.*.*",
    ],
    [
      "into a base not listed in branches",
      { from: "feat/x", into: "next" },
      {},
      { CHECK_BRANCHES: "dev: feat/**" },
      "Pull requests into next are not allowed",
    ],
    [
      "when a branch of the repository does not match branches for its base",
      { from: "chore/x", into: "dev" },
      {},
      { CHECK_BRANCHES: "dev: feat/** fix/**" },
      "Only branches matching feat/**, fix/** of o/widget",
    ],
    [
      "when a fork uses a branch name allowed by branches",
      { from: "feat/x", into: "dev", repo: 2 },
      {},
      { CHECK_BRANCHES: "dev: feat/**", CHECK_ALLOW_FORKS: "true" },
      "Push the branch to o/widget",
    ],
    [
      "when a deleted fork uses a branch name allowed by branches",
      { from: "feat/x", into: "dev", repo: null },
      {},
      { CHECK_BRANCHES: "dev: feat/**", CHECK_ALLOW_FORKS: "true" },
      "Push the branch to o/widget",
    ],
    [
      "when branches allows main from dev but dev is not protected",
      release,
      { branches: { dev: { protected: false, sha: head } } },
      { CHECK_BRANCHES: "main: dev" },
      "is not protected",
    ],
    [
      "without a new version when a file moved out of the code",
      {},
      { ...unraised, files: [{ ...docs, previous_filename: "src/a.md" }] },
      ignored,
      "must be higher",
    ],
    [
      "without a new version when GitHub lists only some of its files",
      { changedFiles: 4000 },
      { ...unraised, files: [docs] },
      ignored,
      "must be higher",
    ],
    [
      "into main without a new version, whatever it changes",
      release,
      { ...unraised, files: [docs] },
      ignored,
      "must be higher",
    ],
    ["into main from a work branch", { into: "main" }, {}, {}, "Only dev of o/widget"],
    ["into main from the dev of a fork", { ...release, repo: 2 }, {}, {}, "Only dev of o/widget"],
    [
      "into main when dev has moved",
      release,
      { branches: { dev: { protected: true, sha: merged } } },
      {},
      "dev has moved",
    ],
    [
      "into main when dev is not protected",
      release,
      { branches: { dev: { protected: false, sha: head } } },
      {},
      "is not protected",
    ],
    ["with a title spoiled since the event", {}, { since: { title: "Update" } }, {}, "The title"],
    [
      "into main from a work branch, a base it got since the event",
      {},
      { since: { into: "main" } },
      { CHECK_VERSION_FILE: "" },
      "Only dev of o/widget",
    ],
    [
      "when the merge of the event is not the one into its base",
      {},
      { since: { into: "next" } },
      {},
      "The base changed from dev to next",
    ],
    [
      "with commits newer than the event",
      {},
      { since: { sha: merged, title: "Update" } },
      {},
      "has newer commits",
    ],
    [
      "when the branch rule names a release branch that does not exist",
      {},
      {},
      { CHECK_RELEASE_BRANCH: "stable", CHECK_VERSION_FILE: "" },
      "The branch stable does not exist",
    ],
    ["from a fork", { repo: 2 }, {}, { CHECK_ALLOW_FORKS: "false" }, "comes from a fork"],
    [
      "from a deleted fork",
      { repo: null },
      {},
      { CHECK_ALLOW_FORKS: "false" },
      "comes from a fork",
    ],
    [
      "with the version of main",
      {},
      { versions: { [merged]: "0.2.0" } },
      {},
      "must be higher than 0.2.0, the one on main. Raise it, for example to 0.2.1",
    ],
    [
      "with the version of a pre-release",
      {},
      { versions: { [merged]: "0.3.0-dev.1" } },
      {},
      "is not three numbers",
    ],
    ["with no version file", {}, { versions: { [merged]: "" } }, {}, "has no file package.json"],
    [
      "when the release branch does not exist",
      {},
      {},
      { CHECK_RELEASE_BRANCH: "stable" },
      "The branch stable does not exist",
    ],
  ])("%s", async (_, pull, world, inputs, message) => {
    const result = await check(pull, world, inputs)
    expect(result.exitCode).toBe(1)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain(message)
  })

  test("with every problem in one run, also when GitHub fails on one of the checks", async () => {
    const all = await check({ title: "Update", into: "main" }, { versions: { [merged]: "0.1.0" } })
    expect(all.errors).toHaveLength(3)
    expect(all.exitCode).toBe(1)

    const broken = await check({ ...release, title: "Update" }, { broken: /^\/branches/ })
    expect(broken.errors).toHaveLength(2)
    expect(broken.log).toContain("Oops")
  })
})

test("the text of a pull request starts no workflow command in the log", async () => {
  const title = "x\n::set-output name=a::b\r\n##[add-mask]c %0A::warning::d"
  const { errors, log } = await check({ title, from: "\n::warning::e", into: "main" })

  const lines = log.split(/[\r\n]/).filter((line) => !line.startsWith("::add-mask::t"))
  expect(lines).toHaveLength(errors.length)
  for (const line of lines) expect(line).toStartWith("::error::")
  // GitHub turns %0A into a line break, so the title has to arrive as it was written.
  expect(log).toContain("%250A")
})

test.each<[string, Record<string, string>, string]>([
  ["an emoji without a type", { CHECK_EMOJIS: ":tada:" }, "emojis has the line"],
  ["a type without an emoji", { CHECK_EMOJIS: "feat fix" }, "emojis has the line"],
  ["a type of other characters", { CHECK_TYPES: "Fix" }, 'types has "Fix"'],
  ["types and emojis", { CHECK_TYPES: "a", CHECK_EMOJIS: ":b: c" }, "not both"],
  [
    "title-pattern with types",
    { CHECK_TITLE_PATTERN: ".+", CHECK_TYPES: "feat" },
    "Set title-pattern alone",
  ],
  [
    "title-pattern with emojis",
    { CHECK_TITLE_PATTERN: ".+", CHECK_EMOJIS: ":wrench: fix" },
    "Set title-pattern alone",
  ],
  [
    "title-pattern with scopes",
    { CHECK_TITLE_PATTERN: ".+", CHECK_SCOPES: "api" },
    "Set title-pattern alone",
  ],
  ["an invalid title-pattern", { CHECK_TITLE_PATTERN: "[" }, "not a valid regular expression"],
  ["title-help without title-pattern", { CHECK_TITLE_HELP: "Help." }, "needs title-pattern"],
  ["a bad version-pattern", { CHECK_VERSION_PATTERN: "0.x.*" }, "version-pattern must be"],
  ["a branches line without a colon", { CHECK_BRANCHES: "dev feat/**" }, "branches has the line"],
  ["a branches line with no patterns", { CHECK_BRANCHES: "dev:" }, "no patterns for dev"],
  ["a branches line with a bad base", { CHECK_BRANCHES: "--x: dev" }, "not a plain branch name"],
  ["a duplicate base in branches", { CHECK_BRANCHES: "dev: a\ndev: b" }, "more than once"],
  ["ignored files without a version file", { ...ignored, CHECK_VERSION_FILE: "" }, "needs version"],
  ["a scope of other characters", { CHECK_SCOPES: "a (b)" }, 'scopes has "(b)"'],
  ["a release branch that is an option", { CHECK_RELEASE_BRANCH: "--x" }, "release-branch is not"],
  ["a source branch that is no name", { CHECK_SOURCE_BRANCH: "a..b" }, "source-branch is not"],
  ["one branch for both", { CHECK_SOURCE_BRANCH: "main" }, "must differ"],
  ["an unclear flag", { CHECK_ALLOW_FORKS: "no" }, "allow-forks must be true or false"],
  ["another kind of file", { CHECK_VERSION_FILE: "VERSION" }, "version-file must be"],
  ["no token", { CHECK_TOKEN: "" }, "The token input is empty"],
  ["another event", { GITHUB_EVENT_NAME: "push" }, "The run is for push"],
  ["an event that cannot be read", { GITHUB_EVENT_PATH: "/none" }, "does not describe"],
])("a run stops at once for %s", async (_, inputs, message) => {
  const result = await check({}, { broken: /./ }, inputs)
  expect(result.exitCode).toBe(1)
  expect(result.errors).toHaveLength(1)
  expect(result.errors[0]).toContain(message)
})
