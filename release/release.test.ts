import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runAction } from "../tests/run-action.ts"
import { main } from "./release.ts"

const commit = "a".repeat(40)
const otherCommit = "b".repeat(40)

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface FakeRelease {
  id: number
  tag_name: string
  name: string
  body: string
  draft: boolean
  prerelease: boolean
  make_latest: string
  assets: Array<{ name: string; state: string; text: string }>
}

/**
 * An in-memory GitHub that keeps the rules the action relies on: a tag is created only once and has
 * one published release at most, and publishing makes a missing tag on the default branch.
 */
const fakeGitHub = () => {
  const state = {
    tags: new Map<string, { type: string; sha: string }>(),
    /** What an annotated tag points at, by the id of its tag object. */
    tagObjects: new Map<string, string>(),
    releases: [] as FakeRelease[],
    /** The files of the released commit. */
    files: { "package.json": '{ "version": "0.3.0" }' } as Record<string, string>,
    /** Where the notes GitHub wrote last start. */
    notesFrom: undefined as string | undefined,
    /** The requests that change something. */
    changes: [] as string[],
    /** The commit count GitHub returns for GraphQL history queries. */
    commitCount: 42,
    /** Whether GraphQL was asked for the commit count. */
    askedCount: false,
    /** Whether GitHub was asked for the commit time. */
    askedTime: false,
    /** Answers a request with a failure while it returns true. */
    broken: (_change: string) => false as boolean,
    /** Called before each request is answered; may change the world. */
    before: (_request: string) => {},
  }
  let id = 0
  const json = (body: unknown, status = 200) => Response.json(body, { status })
  const absent = () => json({ message: "Not Found" }, 404)
  const answer = async (request: Request): Promise<Response> => {
    const { hostname, pathname, searchParams } = new URL(request.url)
    const path = decodeURIComponent(pathname.replace("/repos/o/widget", ""))
    const change = `${request.method} ${path}`
    state.before(change)
    if (request.method === "GET") {
      if (path.startsWith("/git/matching-refs/tags/"))
        return json(
          [...state.tags]
            .filter(([name]) => name.startsWith(path.slice("/git/matching-refs/tags/".length)))
            .map(([name, object]) => ({ ref: `refs/tags/${name}`, object })),
        )
      if (path.startsWith("/git/tags/"))
        return json({ object: { type: "commit", sha: state.tagObjects.get(path.slice(10)) } })
      if (path === `/git/commits/${commit}`) {
        state.askedTime = true
        return json({ committer: { date: "2026-12-26T19:34:34Z" } })
      }
      if (path.startsWith("/contents/") && searchParams.get("ref") === commit) {
        const text = state.files[path.slice("/contents/".length)]
        const content = Buffer.from(text ?? "").toString("base64")
        return text === undefined ? absent() : json({ type: "file", encoding: "base64", content })
      }
      if (path.startsWith("/releases/tags/")) {
        const tag = path.slice("/releases/tags/".length)
        const found = state.releases.find((release) => !release.draft && release.tag_name === tag)
        return found === undefined ? absent() : json(found)
      }
      if (path === "/releases") return json(state.releases)
      return absent()
    }

    if (request.method === "POST" && hostname === "api.github.com" && pathname === "/graphql") {
      state.askedCount = true
      if (state.broken("POST /graphql")) return json({ message: "Something went wrong" }, 502)
      return json({
        data: { repository: { object: { history: { totalCount: state.commitCount } } } },
      })
    }
    if (state.broken(change)) return json({ message: "Something went wrong" }, 502)
    state.changes.push(change)
    if (path.endsWith("/assets") && hostname === "uploads.github.com") {
      const release = state.releases.find((entry) => path === `/releases/${entry.id}/assets`)
      const name = searchParams.get("name") ?? ""
      const asset = { name, state: "uploaded", text: await request.text() }
      release?.assets.push(asset)
      return json(asset, 201)
    }
    const body = (await request.json()) as Record<string, string>
    if (path === "/git/refs") {
      const name = String(body["ref"]).replace("refs/tags/", "")
      if (state.tags.has(name)) return json({ message: "Reference already exists" }, 422)
      state.tags.set(name, { type: "commit", sha: String(body["sha"]) })
      return json({}, 201)
    }
    if (path === "/releases/generate-notes") {
      state.notesFrom = body["previous_tag_name"]
      return json({ body: "Written by GitHub" })
    }
    const target = state.releases.find((entry) => path === `/releases/${entry.id}`)
    const tagName = body["tag_name"] ?? target?.tag_name
    if (
      !body["draft"] &&
      state.releases.some((entry) => entry !== target && !entry.draft && entry.tag_name === tagName)
    )
      return json({ message: "Validation Failed" }, 422)
    if (request.method === "POST")
      state.releases.push({ id: ++id, assets: [], ...body } as unknown as FakeRelease)
    const release = request.method === "POST" ? state.releases.at(-1) : target
    if (release === undefined) return absent()
    Object.assign(release, body)
    if (!release.draft && !state.tags.has(release.tag_name))
      state.tags.set(release.tag_name, { type: "commit", sha: "d".repeat(40) })
    return json(release)
  }
  return { state, answer }
}

/** Runs the action as its `action.yml` does, with the defaults in place of what `inputs` leaves. */
const run = async (
  github: ReturnType<typeof fakeGitHub>,
  inputs: Record<string, string> = {},
  files: Record<string, string> = {},
) => {
  const workspace = await mkdtemp(join(tmpdir(), "release-"))
  roots.push(workspace)
  for (const [name, text] of Object.entries(files)) await Bun.write(join(workspace, name), text)
  const output = join(workspace, "output")
  const result = await runAction(
    main,
    {
      RELEASE_TOKEN: "t".repeat(40),
      RELEASE_VERSION: "",
      RELEASE_VERSION_FILE: "package.json",
      RELEASE_PRERELEASE: "false",
      RELEASE_TAG_PREFIX: "v",
      RELEASE_TITLE: "{name} {version}",
      RELEASE_PRERELEASE_FORMAT: "dev.{date}.{time}.g{sha}",
      GITHUB_REPOSITORY: "o/widget",
      GITHUB_SHA: commit,
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: output,
      ...inputs,
    },
    github.answer,
  )
  const written = Bun.file(output)
  return { ...result, output: (await written.exists()) ? await written.text() : "" }
}

const archives = { "dist/widget.tgz": "archive", "dist/widget.tgz.sha256": "sum" }

describe("a release", () => {
  test("tags the commit, takes the name and the version from the repository, and starts the notes at the newest older stable tag", async () => {
    const github = fakeGitHub()
    for (const name of ["v0.2.0", "v0.10.0", "v0.9.0", "v0.10.1-dev.2026-12-01.00-00-00.gabcdef0"])
      github.state.tags.set(name, { type: "commit", sha: otherCommit })
    github.state.files["package.json"] = '{ "version": "0.11.0" }'

    const result = await run(github)

    expect(result.errors).toEqual([])
    expect(result.output).toBe("version=0.11.0\ntag=v0.11.0\ncreated=true\n")
    expect(github.state.tags.get("v0.11.0")?.sha).toBe(commit)
    expect(github.state.notesFrom).toBe("v0.10.0")
    expect(github.state.releases).toMatchObject([
      {
        tag_name: "v0.11.0",
        name: "widget 0.11.0",
        body: "Written by GitHub",
        draft: false,
        prerelease: false,
        make_latest: "true",
      },
    ])
  })

  test("a fix of an older version does not become the latest release", async () => {
    const github = fakeGitHub()
    github.state.tags.set("v0.4.0", { type: "commit", sha: otherCommit })

    expect((await run(github)).exitCode).toBe(0)

    expect(github.state.releases[0]?.make_latest).toBe("false")
    expect(github.state.notesFrom).toBeUndefined()
  })

  test("a pre-release of a plain version gets the time and the hash of the commit, and is never the latest", async () => {
    const github = fakeGitHub()

    const result = await run(github, { RELEASE_PRERELEASE: "true", RELEASE_NAME: "Widget App" })

    expect(result.output).toContain("tag=v0.3.0-dev.2026-12-26.19-34-34.gaaaaaaa\n")
    expect(github.state.askedTime).toBe(true)
    expect(github.state.askedCount).toBe(false)
    expect(github.state.releases).toMatchObject([
      {
        name: "Widget App 0.3.0-dev.2026-12-26.19-34-34.gaaaaaaa",
        prerelease: true,
        make_latest: "false",
      },
    ])
  })

  test("formats the title with name, version and tag without expanding inserted values", async () => {
    const github = fakeGitHub()

    const result = await run(github, {
      RELEASE_NAME: "{tag}",
      RELEASE_TITLE: "{name} {version} ({tag})",
    })

    expect(result.exitCode).toBe(0)
    expect(github.state.releases[0]?.name).toBe("{tag} 0.3.0 (v0.3.0)")
  })

  test("reads the commit count only when prerelease-format uses number", async () => {
    const github = fakeGitHub()

    const result = await run(github, {
      RELEASE_PRERELEASE: "true",
      RELEASE_PRERELEASE_FORMAT: "dev.{number}",
    })

    expect(result.exitCode).toBe(0)
    expect(github.state.askedCount).toBe(true)
    expect(github.state.askedTime).toBe(false)
    expect(result.output).toContain("tag=v0.3.0-dev.42\n")
    expect(github.state.releases[0]?.name).toBe("widget 0.3.0-dev.42")
  })

  test("a version with a pre-release part is kept as given, with the prefix and the notes of the inputs", async () => {
    const github = fakeGitHub()

    const result = await run(github, {
      RELEASE_VERSION: "0.3.0-dev.7",
      RELEASE_PRERELEASE: "true",
      RELEASE_TAG_PREFIX: "widget-",
      RELEASE_NOTES: "By hand",
    })

    expect(result.output).toContain("tag=widget-0.3.0-dev.7\n")
    expect(github.state.releases[0]?.body).toBe("By hand")
  })

  test.each([
    ["the package", '[package]\nname = "widget"\nversion = "0.5.0"\n'],
    [
      "the workspace",
      '[package]\nversion = { workspace = true }\n[workspace.package]\nversion = "0.5.0"\n',
    ],
  ])("reads the version of %s from a Cargo.toml", async (_, text) => {
    const github = fakeGitHub()
    github.state.files["core/Cargo.toml"] = text

    const result = await run(github, { RELEASE_VERSION_FILE: "core/Cargo.toml" })

    expect(result.output).toContain("version=0.5.0\n")
  })
})

describe("a rerun", () => {
  test("on the same commit changes nothing that is published", async () => {
    const github = fakeGitHub()
    await run(github, { RELEASE_FILES: "dist/*" }, archives)
    const before = structuredClone(github.state.releases)
    github.state.changes = []

    // Another build of the same commit can give other bytes. The published ones stay.
    const again = await run(
      github,
      { RELEASE_FILES: "dist/*" },
      { ...archives, "dist/widget.tgz": "new" },
    )

    expect(again.exitCode).toBe(0)
    expect(again.output).toBe("version=0.3.0\ntag=v0.3.0\ncreated=false\n")
    expect(github.state.changes).toEqual([])
    expect(github.state.releases).toEqual(before)
  })

  test.each([
    ["the second file", (change: string) => change === "POST /releases/1/assets"],
    ["the tag", (change: string) => change === "POST /git/refs"],
    ["the publication", (change: string) => change === "PATCH /releases/1"],
  ])("completes a run that failed at %s, whose release nobody saw", async (_, broken) => {
    const github = fakeGitHub()
    let uploads = 0
    github.state.broken = (change) =>
      broken(change) && !(change.endsWith("/assets") && ++uploads === 1)
    const failed = await run(github, { RELEASE_FILES: "dist/*" }, archives)
    expect(failed.exitCode).toBe(1)
    expect(failed.output).toBe("")
    expect(github.state.releases.map(({ draft }) => draft)).toEqual([true])
    github.state.broken = () => false

    const result = await run(github, { RELEASE_FILES: "dist/*" }, archives)

    expect(result.output).toContain("created=true\n")
    expect(github.state.tags.get("v0.3.0")?.sha).toBe(commit)
    // The first draft stays: another run could publish it while this one deletes it.
    expect(github.state.changes.filter((change) => change.startsWith("DELETE"))).toEqual([])
    const published = github.state.releases.filter(({ draft }) => !draft)
    expect(published).toMatchObject([{ body: "Written by GitHub" }])
    expect(published[0]?.assets.map(({ name, text }) => [name, text]).sort()).toEqual([
      ["widget.tgz", "archive"],
      ["widget.tgz.sha256", "sum"],
    ])
  })

  test("publishes nothing when an overlapping run published the version during the uploads", async () => {
    const github = fakeGitHub()
    github.state.before = (request) => {
      const [first] = github.state.releases
      if (request !== "POST /git/refs" || first === undefined) return
      github.state.tags.set("v0.3.0", { type: "commit", sha: commit })
      github.state.releases.push({ ...first, id: 50, draft: false })
    }

    const result = await run(github, { RELEASE_FILES: "dist/*" }, archives)

    expect(result.exitCode).toBe(1)
    expect(result.log).toContain("Another run published v0.3.0")
    expect(github.state.releases.filter(({ draft }) => !draft).map(({ id }) => id)).toEqual([50])
  })

  test("without files completes a run that only made the tag", async () => {
    const github = fakeGitHub()
    github.state.broken = (change) => change === "POST /releases"
    expect((await run(github)).exitCode).toBe(1)
    expect(github.state.tags.has("v0.3.0")).toBe(true)
    github.state.broken = () => false

    expect((await run(github)).output).toContain("created=true\n")
  })
})

describe("a refusal publishes nothing", () => {
  test.each([
    ["a tag", { type: "commit", sha: otherCommit }],
    ["an annotated tag", { type: "tag", sha: "c".repeat(40) }],
  ])("when the version has %s on another commit", async (_, tag) => {
    const github = fakeGitHub()
    github.state.tags.set("v0.3.0", tag)
    github.state.tagObjects.set("c".repeat(40), otherCommit)

    const result = await run(github)

    expect(result.exitCode).toBe(1)
    expect(result.log).toContain(`already on the commit ${otherCommit}`)
    expect(github.state.changes).toEqual([])
  })

  test("when another run takes the version while the files are added", async () => {
    const github = fakeGitHub()
    github.state.before = (change) => {
      if (change === "POST /git/refs")
        github.state.tags.set("v0.3.0", { type: "commit", sha: otherCommit })
    }

    const result = await run(github, { RELEASE_FILES: "dist/*" }, archives)

    expect(result.log).toContain(`already on the commit ${otherCommit}`)
    expect(github.state.tags.get("v0.3.0")?.sha).toBe(otherCommit)
    expect(github.state.releases.every(({ draft }) => draft)).toBe(true)
  })

  test("when a run on another commit publishes the version after the tags were read", async () => {
    const github = fakeGitHub()
    github.state.before = (request) => {
      if (request !== "GET /releases/tags/v0.3.0") return
      github.state.tags.set("v0.3.0", { type: "commit", sha: otherCommit })
      github.state.releases.push({
        id: 99,
        tag_name: "v0.3.0",
        name: "widget 0.3.0",
        body: "",
        draft: false,
        prerelease: false,
        make_latest: "true",
        assets: [],
      })
    }

    const result = await run(github)

    expect(result.exitCode).toBe(1)
    expect(result.log).toContain(`already on the commit ${otherCommit}`)
    expect(result.output).toBe("")
  })

  test("when the published release lacks a file", async () => {
    const github = fakeGitHub()
    await run(github)
    github.state.changes = []

    const result = await run(github, { RELEASE_FILES: "dist/*.tgz" }, archives)

    expect(result.log).toContain("is published without widget.tgz")
    expect(github.state.changes).toEqual([])
  })

  test.each<[string, Record<string, string>, string]>([
    ["a version with the tag's prefix", { RELEASE_VERSION: "v1.2.3" }, "version must be"],
    ["a version with a second line", { RELEASE_VERSION: "1.2.3\ntag=x" }, "version must be"],
    ["a pre-release as stable", { RELEASE_VERSION: "1.2.3-beta.1" }, "Set prerelease to true"],
    ["a version file outside", { RELEASE_VERSION_FILE: "../package.json" }, "version-file must be"],
    ["a missing version file", { RELEASE_VERSION_FILE: "x/package.json" }, "is not in the commit"],
    ["a version file without a version", { RELEASE_VERSION_FILE: "empty.json" }, "has no version"],
    ["an unclear flag", { RELEASE_PRERELEASE: "yes" }, "prerelease must be true or false"],
    ["a prefix that is an option", { RELEASE_TAG_PREFIX: "--delete" }, "tag-prefix may have"],
    ["a name of two lines", { RELEASE_NAME: "a\n::error::b" }, "name must be one line"],
    [
      "a title with an unknown field",
      { RELEASE_TITLE: "{name} {commit}" },
      "Allowed fields: {name}, {version}, {tag}",
    ],
    ["a title of two lines", { RELEASE_TITLE: "{name}\n{version}" }, "title must be one line"],
    [
      "a prerelease format with an unknown field",
      { RELEASE_PRERELEASE_FORMAT: "dev.{commit}" },
      "Allowed fields: {date}, {time}, {sha}, {number}",
    ],
    [
      "a prerelease format with neither sha nor number",
      { RELEASE_PRERELEASE_FORMAT: "dev.{date}.{time}" },
      "must include {sha} or {number}",
    ],
    [
      "a prerelease format with invalid version characters",
      { RELEASE_PRERELEASE_FORMAT: "dev {number}" },
      "must make a valid pre-release version",
    ],
    ["notes that are too long", { RELEASE_NOTES: "x".repeat(125001) }, "notes is longer"],
    ["no token", { RELEASE_TOKEN: "" }, "The token input is empty"],
    ["a pattern without files", { RELEASE_FILES: "dist/*\nnone/*.zip" }, '"none/*.zip"'],
    ["two files of one name", { RELEASE_FILES: "dist/*.tgz\nother/*.tgz" }, "Two of the files"],
    ["a file GitHub would rename", { RELEASE_FILES: "a b.txt" }, "needs a name of letters"],
    ["an empty file", { RELEASE_FILES: "empty.txt" }, "is empty"],
  ])("for %s", async (_, inputs, message) => {
    const github = fakeGitHub()
    github.state.files["empty.json"] = "{}"

    const result = await run(github, inputs, {
      ...archives,
      "other/widget.tgz": "archive",
      "a b.txt": "x",
      "empty.txt": "",
    })

    expect(result.exitCode).toBe(1)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toStartWith("::error::")
    expect(result.errors[0]).not.toContain("\n")
    expect(result.errors[0]).toContain(message)
    expect(github.state.changes).toEqual([])
  })
})
