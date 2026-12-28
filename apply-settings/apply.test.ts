import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runAction } from "../tests/run-action.ts"
import { main } from "./apply.ts"

const sha1 = "a".repeat(40)
const sha2 = "b".repeat(40)
const remoteSha = "c".repeat(40)

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface FakeRuleset {
  id: number
  name: string
  target: string
  enforcement: string
  conditions?: Record<string, unknown>
  rules?: Array<{ type: string; parameters?: Record<string, unknown> }>
  bypass_actors?: Array<Record<string, unknown>>
}

interface FakeState {
  branchSha: string
  files: Record<string, string>
  remoteFiles: Record<string, string>
  repoSettings: Record<string, boolean | string>
  rulesets: FakeRuleset[]
  environment?:
    | {
        name: string
        protection_rules: Array<{ type: string; reviewers?: Array<{ type: string }> }>
        deployment_branch_policy: {
          protected_branches: boolean
          custom_branch_policies: boolean
        } | null
      }
    | undefined
  branchPoliciesCount: number
  requests: Array<{
    method: string
    path: string
    url: string
    authorization: string | null
    redirect: RequestRedirect
    body: string
  }>
  remoteStatus?: number | undefined
  remoteContentLength?: string | undefined
  failOn: (method: string, path: string) => boolean
  hideBypassToReader: boolean
}

const defaultRepoSettings = (): Record<string, boolean | string> => ({
  allow_merge_commit: true,
  allow_squash_merge: true,
  allow_rebase_merge: true,
  squash_merge_commit_title: "COMMIT_OR_PR_TITLE",
  squash_merge_commit_message: "COMMIT_MESSAGES",
  merge_commit_title: "MERGE_MESSAGE",
  merge_commit_message: "PR_TITLE",
  allow_auto_merge: false,
  allow_update_branch: false,
  delete_branch_on_merge: false,
  web_commit_signoff_required: false,
})

const restToGraphQl = {
  allow_merge_commit: "mergeCommitAllowed",
  allow_squash_merge: "squashMergeAllowed",
  allow_rebase_merge: "rebaseMergeAllowed",
  squash_merge_commit_title: "squashMergeCommitTitle",
  squash_merge_commit_message: "squashMergeCommitMessage",
  merge_commit_title: "mergeCommitTitle",
  merge_commit_message: "mergeCommitMessage",
  allow_auto_merge: "autoMergeAllowed",
  allow_update_branch: "allowUpdateBranch",
  delete_branch_on_merge: "deleteBranchOnMerge",
  web_commit_signoff_required: "webCommitSignoffRequired",
} as const

const fakeGitHub = (overrides: Partial<FakeState> = {}) => {
  const state: FakeState = {
    branchSha: sha1,
    files: {},
    remoteFiles: {},
    repoSettings: defaultRepoSettings(),
    rulesets: [],
    environment: {
      name: "settings",
      protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    },
    branchPoliciesCount: 1,
    requests: [],
    failOn: () => false,
    hideBypassToReader: true,
    ...overrides,
  }
  let nextRulesetId = Math.max(0, ...state.rulesets.map((r) => r.id)) + 1

  const json = (body: unknown, status = 200) => Response.json(body, { status })
  const notFound = () => json({ message: "Not Found" }, 404)

  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const bodyText = await request.text()
    const path = url.pathname
    state.requests.push({
      method: request.method,
      path: `${path}${url.search}`,
      url: request.url,
      authorization: request.headers.get("authorization"),
      redirect: request.redirect,
      body: bodyText,
    })

    if (request.method === "POST" && path === "/graphql") {
      const payload = JSON.parse(bodyText) as { query: string }
      if (/\bmutation\b/.test(payload.query)) return json({ message: "Unexpected mutation" }, 400)
      const repository: Record<string, boolean | string> = {}
      for (const [restKey, gqlKey] of Object.entries(restToGraphQl)) {
        repository[gqlKey] = state.repoSettings[restKey]!
      }
      return json({ data: { repository } })
    }

    if (request.method === "GET" && url.hostname === "raw.githubusercontent.com") {
      const key = decodeURIComponent(path.slice(1))
      const text = state.remoteFiles[key]
      if (state.remoteStatus !== undefined)
        return new Response("error", { status: state.remoteStatus })
      if (text === undefined) return notFound()
      const headers = new Headers({ "content-type": "text/plain; charset=utf-8" })
      if (state.remoteContentLength !== undefined)
        headers.set("content-length", state.remoteContentLength)
      return new Response(text, { status: 200, headers })
    }

    const repoPath = path.replace(/^\/repos\/o\/r/, "")

    if (request.method === "GET") {
      if (repoPath.startsWith("/environments/")) {
        if (state.environment === undefined) return notFound()
        if (repoPath.endsWith("/deployment-branch-policies")) {
          return json({
            total_count: state.branchPoliciesCount,
            branch_policies: Array.from({ length: state.branchPoliciesCount }, (_, i) => ({
              id: i + 1,
              name: "main",
            })),
          })
        }
        return json(state.environment)
      }
      if (repoPath.startsWith("/branches/")) {
        return json({ name: "main", commit: { sha: state.branchSha } })
      }
      if (repoPath.startsWith("/contents/")) {
        const ref = url.searchParams.get("ref") ?? ""
        const filePath = decodeURIComponent(repoPath.slice("/contents/".length))
        const text = state.files[`${filePath}@${ref}`] ?? state.files[filePath]
        if (text === undefined) return notFound()
        return json({
          type: "file",
          encoding: "base64",
          content: Buffer.from(text).toString("base64"),
        })
      }
      if (repoPath === "/rulesets") {
        return json(state.rulesets.map(({ id, name }) => ({ id, name })))
      }
      if (repoPath.startsWith("/rulesets/")) {
        const id = Number(repoPath.slice("/rulesets/".length))
        const found = state.rulesets.find((ruleset) => ruleset.id === id)
        if (found === undefined) return notFound()
        const isReader = request.headers.get("authorization") === `Bearer ${"r".repeat(40)}`
        if (isReader && state.hideBypassToReader) {
          const { bypass_actors: _hidden, ...visible } = found
          return json(visible)
        }
        return json(found)
      }
      return notFound()
    }

    if (state.failOn(request.method, repoPath)) return json({ message: "Boom" }, 502)

    if (request.method === "PATCH" && repoPath === "") {
      const body = JSON.parse(bodyText) as Record<string, boolean | string>
      Object.assign(state.repoSettings, body)
      return json(state.repoSettings)
    }
    if (request.method === "POST" && repoPath === "/rulesets") {
      const body = JSON.parse(bodyText) as Omit<FakeRuleset, "id">
      const created: FakeRuleset = { id: nextRulesetId++, ...body }
      state.rulesets.push(created)
      return json(created, 201)
    }
    if (request.method === "PUT" && repoPath.startsWith("/rulesets/")) {
      const id = Number(repoPath.slice("/rulesets/".length))
      const index = state.rulesets.findIndex((ruleset) => ruleset.id === id)
      if (index === -1) return notFound()
      const body = JSON.parse(bodyText) as Omit<FakeRuleset, "id">
      const updated: FakeRuleset = { ...state.rulesets[index]!, ...body, id }
      state.rulesets[index] = updated
      return json(updated)
    }
    return json({ message: `Unexpected ${request.method} ${repoPath}` }, 400)
  }

  return { state, answer }
}

const parseOutputs = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const index = line.indexOf("=")
        return [line.slice(0, index), line.slice(index + 1)]
      }),
  )

const run = async (github: ReturnType<typeof fakeGitHub>, inputs: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "apply-settings-"))
  roots.push(dir)
  const outputFile = join(dir, "output")
  const summaryFile = join(dir, "summary")
  const mode = inputs["SETTINGS_MODE"] ?? "plan"
  const result = await runAction(
    main,
    {
      SETTINGS_TOKEN: mode === "plan" ? "r".repeat(40) : "w".repeat(40),
      SETTINGS_MODE: mode,
      SETTINGS_FILES: ".github/settings.json",
      SETTINGS_ENVIRONMENT: "settings",
      SETTINGS_APPROVED: "",
      SETTINGS_ALWAYS_ASK: "false",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SHA: sha1,
      GITHUB_REF: "refs/heads/main",
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      ...inputs,
    },
    github.answer,
  )
  const out = Bun.file(outputFile)
  const sum = Bun.file(summaryFile)
  return {
    ...result,
    outputs: (await out.exists()) ? parseOutputs(await out.text()) : {},
    summary: (await sum.exists()) ? await sum.text() : "",
  }
}

const writeRequests = (github: ReturnType<typeof fakeGitHub>) =>
  github.state.requests.filter(
    (req) =>
      req.method === "DELETE" ||
      req.method === "PATCH" ||
      req.method === "PUT" ||
      (req.method === "POST" && !req.path.startsWith("/graphql")),
  )

describe("plan and apply", () => {
  test("plan compares via GraphQL and REST without writing, and apply writes then becomes a no-op", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          repository: {
            delete_branch_on_merge: true,
            allow_merge_commit: false,
          },
          rulesets: [
            {
              name: "main",
              target: "branch",
              enforcement: "active",
              conditions: { ref_name: { include: ["refs/heads/main"] } },
              rules: [
                { type: "deletion" },
                { type: "pull_request", parameters: { required_approving_review_count: 1 } },
              ],
              bypass_actors: [{ actor_id: 42, actor_type: "Integration", bypass_mode: "always" }],
            },
            {
              name: "release-tags",
              target: "tag",
              enforcement: "active",
              rules: [{ type: "deletion" }],
            },
          ],
        }),
      },
      rulesets: [
        {
          id: 10,
          name: "main",
          target: "branch",
          enforcement: "active",
          conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
          rules: [
            { type: "non_fast_forward" },
            {
              type: "pull_request",
              parameters: {
                required_approving_review_count: 1,
                dismiss_stale_reviews_on_push: false,
              },
            },
          ],
          bypass_actors: [{ actor_id: 99, actor_type: "Integration", bypass_mode: "always" }],
        },
        {
          id: 20,
          name: "legacy",
          target: "branch",
          enforcement: "active",
          rules: [{ type: "deletion" }],
        },
      ],
    })

    const planned = await run(github, { SETTINGS_MODE: "plan" })
    expect(planned.exitCode).toBe(0)
    expect(planned.outputs["changes"]).toBe("true")
    expect(planned.outputs["approved"]).toMatch(/^[0-9a-f]{64}$/)
    expect(writeRequests(github)).toEqual([])
    expect(planned.summary).toContain("`delete_branch_on_merge`: off → on")
    expect(planned.summary).toContain("`allow_merge_commit`: on → off")
    expect(planned.summary).toContain("Gains rule `deletion`")
    expect(planned.summary).toContain("Loses rule `non_fast_forward`")
    expect(planned.summary).toContain("cannot be seen before the approval")
    expect(planned.summary).toContain("`legacy`")
    expect(planned.summary).toContain("never be deleted")

    github.state.requests = []
    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })
    expect(applied.exitCode).toBe(0)
    expect(github.state.repoSettings["delete_branch_on_merge"]).toBe(true)
    expect(github.state.repoSettings["allow_merge_commit"]).toBe(false)
    expect(github.state.rulesets.find((r) => r.id === 10)?.rules).toHaveLength(2)
    expect(github.state.rulesets.some((r) => r.name === "release-tags")).toBe(true)
    expect(github.state.rulesets.some((r) => r.name === "legacy")).toBe(true)
    expect(writeRequests(github).map((r) => `${r.method} ${r.path}`)).toEqual([
      "PATCH /repos/o/r",
      "PUT /repos/o/r/rulesets/10",
      "POST /repos/o/r/rulesets",
    ])
    expect(github.state.requests.some((r) => r.method === "DELETE")).toBe(false)

    github.state.requests = []
    const secondPlan = await run(github, { SETTINGS_MODE: "plan" })
    expect(secondPlan.exitCode).toBe(0)
    expect(secondPlan.outputs["changes"]).toBe("false")
    expect(secondPlan.summary).toContain("No changes are needed")
    expect(writeRequests(github)).toEqual([])
  })

  test("ignores GitHub-added defaults and list order when nothing differs", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          rulesets: [
            {
              name: "main",
              target: "branch",
              enforcement: "active",
              conditions: { ref_name: { include: ["refs/heads/main", "refs/heads/dev"] } },
              rules: [
                {
                  type: "required_status_checks",
                  parameters: {
                    required_status_checks: [{ context: "test" }, { context: "build" }],
                  },
                },
                { type: "deletion" },
              ],
            },
          ],
        }),
      },
      rulesets: [
        {
          id: 1,
          name: "main",
          target: "branch",
          enforcement: "active",
          conditions: {
            ref_name: { include: ["refs/heads/dev", "refs/heads/main"], exclude: [] },
          },
          rules: [
            { type: "deletion" },
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: [
                  { context: "build", integration_id: 15368 },
                  { context: "test", integration_id: 15368 },
                ],
              },
            },
          ],
        },
      ],
    })

    const planned = await run(github)
    expect(planned.exitCode).toBe(0)
    expect(planned.outputs["changes"]).toBe("false")
  })

  test("prints exact before and after values for changed fields, conditions, gained and lost rules", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          rulesets: [
            {
              name: "main",
              target: "branch",
              enforcement: "disabled",
              conditions: { ref_name: { include: ["refs/heads/main"] } },
              rules: [
                {
                  type: "pull_request",
                  parameters: {
                    required_approving_review_count: 0,
                    require_code_owner_review: false,
                  },
                },
                {
                  type: "required_status_checks",
                  parameters: { strict_required_status_checks_policy: true },
                },
              ],
            },
          ],
        }),
      },
      rulesets: [
        {
          id: 1,
          name: "main",
          target: "branch",
          enforcement: "active",
          conditions: { ref_name: { include: ["refs/heads/dev"], exclude: [] } },
          rules: [
            {
              type: "pull_request",
              parameters: {
                required_approving_review_count: 1,
                require_code_owner_review: false,
                require_last_push_approval: true,
                required_reviewers: [],
              },
            },
            {
              type: "required_linear_history",
            },
            {
              type: "required_signatures",
              parameters: { extra: true },
            },
          ],
        },
      ],
    })

    const planned = await run(github)
    expect(planned.exitCode).toBe(0)
    expect(planned.outputs["changes"]).toBe("true")
    expect(planned.summary).toContain("`enforcement`: `active` → `disabled`")
    expect(planned.summary).toContain(
      '`conditions.ref_name.include`: `["refs/heads/dev"]` → `["refs/heads/main"]`',
    )
    expect(planned.summary).toContain("`pull_request.required_approving_review_count`: 1 → 0")
    expect(planned.summary).not.toContain("require_code_owner_review")
    expect(planned.summary).toContain(
      "Gains `required_status_checks.strict_required_status_checks_policy`: on",
    )
    expect(planned.summary).toContain("Loses rule `required_linear_history`")
    expect(planned.summary).toContain("Loses `required_signatures.extra`: on")
    expect(planned.summary).toContain(
      "`pull_request.require_last_push_approval`, now on, is not in the files",
    )
    expect(planned.summary).not.toContain("required_reviewers")
  })

  test("sends all named repository keys and the present commit title when only a message is named", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          repository: {
            allow_auto_merge: false,
            squash_merge_commit_message: "PR_BODY",
            merge_commit_message: "BLANK",
          },
        }),
      },
    })

    const planned = await run(github)
    expect(planned.exitCode).toBe(0)
    github.state.requests = []

    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })
    expect(applied.exitCode).toBe(0)
    const patch = writeRequests(github).find((r) => r.method === "PATCH")
    expect(JSON.parse(patch?.body ?? "{}")).toEqual({
      allow_auto_merge: false,
      squash_merge_commit_message: "PR_BODY",
      squash_merge_commit_title: "COMMIT_OR_PR_TITLE",
      merge_commit_message: "BLANK",
      merge_commit_title: "MERGE_MESSAGE",
    })
  })

  test("always-ask asks in plan without visible changes, and apply corrects bypass_actors without always-ask", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          rulesets: [
            {
              name: "main",
              target: "branch",
              enforcement: "active",
              rules: [{ type: "deletion" }],
              bypass_actors: [{ actor_id: 42, actor_type: "Integration", bypass_mode: "always" }],
            },
          ],
        }),
      },
      rulesets: [
        {
          id: 5,
          name: "main",
          target: "branch",
          enforcement: "active",
          rules: [{ type: "deletion" }],
          bypass_actors: [{ actor_id: 7, actor_type: "Integration", bypass_mode: "always" }],
        },
      ],
    })

    const planned = await run(github, { SETTINGS_ALWAYS_ASK: "true" })
    expect(planned.exitCode).toBe(0)
    expect(planned.outputs["changes"]).toBe("true")
    expect(planned.summary).toContain("No visible differences found")

    github.state.requests = []
    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_ALWAYS_ASK: "false",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })
    expect(applied.exitCode).toBe(0)
    expect(writeRequests(github).map((r) => `${r.method} ${r.path}`)).toEqual([
      "PUT /repos/o/r/rulesets/5",
    ])
    expect(github.state.rulesets[0]?.bypass_actors).toEqual([
      { actor_id: 42, actor_type: "Integration", bypass_mode: "always" },
    ])
  })

  test("reports which changes were made and which were not when an apply request fails", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          repository: { delete_branch_on_merge: true },
          rulesets: [
            {
              name: "alpha",
              target: "branch",
              enforcement: "active",
              rules: [{ type: "deletion" }],
            },
            {
              name: "beta",
              target: "branch",
              enforcement: "active",
              rules: [{ type: "deletion" }],
            },
          ],
        }),
      },
      failOn: (method, path) => method === "POST" && path === "/rulesets",
    })

    const planned = await run(github)
    let posts = 0
    github.state.failOn = (method, path) =>
      method === "POST" && path === "/rulesets" && ++posts === 2

    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })

    expect(applied.exitCode).toBe(1)
    expect(applied.errors[0]).toContain(
      "Made: repository settings (delete_branch_on_merge); create ruleset alpha",
    )
    expect(applied.errors[0]).toContain("Not made:")
    expect(applied.summary).toContain("Failed:")
    expect(applied.summary).toContain("Made:")
    expect(applied.summary).toContain("Not made:")
  })
})

describe("guards and merging", () => {
  test.each([
    ["environment does not exist", { environment: undefined }, "does not exist"],
    [
      "environment has no required reviewer",
      {
        environment: {
          name: "settings",
          protection_rules: [{ type: "required_reviewers", reviewers: [] }],
          deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
        },
      },
      "has no required reviewer",
    ],
    [
      "environment does not limit branches",
      {
        environment: {
          name: "settings",
          protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }],
          deployment_branch_policy: null,
        },
      },
      "does not limit its branches",
    ],
    [
      "environment has custom branch policies with none configured",
      { branchPoliciesCount: 0 },
      "no deployment branch policy",
    ],
  ])("plan fails before writing outputs when %s", async (_, stateOverrides, expected) => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({ repository: { delete_branch_on_merge: true } }),
      },
      ...stateOverrides,
    })

    const planned = await run(github)

    expect(planned.exitCode).toBe(1)
    expect(planned.errors[0]).toContain(expected)
    expect(planned.outputs).toEqual({})
    expect(writeRequests(github)).toEqual([])
  })

  test("apply changes nothing when the files moved on the branch head after plan", async () => {
    const github = fakeGitHub({
      files: {
        [`.github/settings.json@${sha1}`]: JSON.stringify({
          repository: { delete_branch_on_merge: true },
        }),
        [`.github/settings.json@${sha2}`]: JSON.stringify({
          repository: { delete_branch_on_merge: true, allow_auto_merge: true },
        }),
      },
    })

    const planned = await run(github)
    github.state.branchSha = sha2
    github.state.requests = []

    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })

    expect(applied.exitCode).toBe(1)
    expect(applied.errors[0]).toContain("changed since the plan")
    expect(writeRequests(github)).toEqual([])
  })

  test("apply changes nothing when visible GitHub settings changed after plan", async () => {
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          repository: { delete_branch_on_merge: true },
        }),
      },
    })

    const planned = await run(github)
    github.state.repoSettings["delete_branch_on_merge"] = true
    github.state.requests = []

    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })

    expect(applied.exitCode).toBe(1)
    expect(applied.errors[0]).toContain("changed since the plan")
    expect(writeRequests(github)).toEqual([])
  })

  test("plan shows what an update would drop inside a list or the conditions, and apply notices it changed", async () => {
    const check = (more: object) => ({
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "ci", ...more }] },
    })
    const ruleset = (exclude: ReadonlyArray<string>, more: object) => ({
      id: 1,
      name: "main",
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: ["refs/heads/main"], exclude: [...exclude] } },
      rules: [check(more)],
    })
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          rulesets: [
            {
              name: "main",
              target: "branch",
              enforcement: "disabled",
              conditions: { ref_name: { include: ["refs/heads/main"] } },
              rules: [check({})],
            },
          ],
        }),
      },
      rulesets: [ruleset(["refs/heads/ma\u200Bin"], { integration_id: 15368 })],
    })

    const planned = await run(github)
    expect(planned.summary).toContain(
      '`required_status_checks.required_status_checks[{"context":"ci"}].integration_id`, now 15368, is not in the files',
    )
    expect(planned.summary).toContain(
      '`conditions.ref_name.exclude`, now `["refs/heads/ma\\u{200b}in"]`, is not in the files',
    )

    for (const changed of [
      ruleset(["refs/heads/ma\u200Bin"], { integration_id: 1 }),
      ruleset([], { integration_id: 15368 }),
    ]) {
      github.state.rulesets = [changed]
      github.state.requests = []
      const applied = await run(github, {
        SETTINGS_MODE: "apply",
        SETTINGS_APPROVED: planned.outputs["approved"]!,
      })
      expect(applied.errors[0]).toContain("changed since the plan")
      expect(writeRequests(github)).toEqual([])
    }
  })

  test("rejects unknown keys by name and unpinned remote refs without writing", async () => {
    const unknown = fakeGitHub({
      files: { ".github/settings.json": JSON.stringify({ repository: { allow_magic: true } }) },
    })
    const unknownResult = await run(unknown)
    expect(unknownResult.exitCode).toBe(1)
    expect(unknownResult.errors[0]).toContain("allow_magic")
    expect(writeRequests(unknown)).toEqual([])

    const unpinned = fakeGitHub()
    const unpinnedResult = await run(unpinned, {
      SETTINGS_FILES: "acme/defaults/base.json@main",
    })
    expect(unpinnedResult.exitCode).toBe(1)
    expect(unpinnedResult.errors[0]).toContain("40-character commit SHA")
  })

  test("merges pinned remote and local files in order, reads remote from raw.githubusercontent.com without token or redirects, and bounds size", async () => {
    const github = fakeGitHub({
      remoteFiles: {
        [`acme/defaults/${remoteSha}/base.json`]: JSON.stringify({
          repository: { delete_branch_on_merge: true, allow_auto_merge: true },
          rulesets: [
            {
              id: 999,
              source_type: "Repository",
              name: "main",
              target: "branch",
              enforcement: "active",
              rules: [{ type: "deletion" }],
            },
          ],
        }),
      },
      files: {
        ".github/settings.json": JSON.stringify({
          repository: { allow_auto_merge: null, allow_merge_commit: false },
          rulesets: [
            {
              name: "main",
              target: "branch",
              enforcement: "disabled",
              rules: [{ type: "non_fast_forward" }],
            },
          ],
        }),
      },
    })

    const planned = await run(github, {
      SETTINGS_FILES: `acme/defaults/base.json@${remoteSha}\n.github/settings.json`,
    })

    expect(planned.exitCode).toBe(0)
    const remoteReq = github.state.requests.find((r) =>
      r.url.startsWith("https://raw.githubusercontent.com/acme/defaults/"),
    )
    expect(remoteReq?.authorization).toBeNull()
    expect(remoteReq?.redirect).toBe("error")
    expect(planned.summary).toContain("`delete_branch_on_merge`: off → on")
    expect(planned.summary).toContain("`allow_merge_commit`: on → off")
    expect(planned.summary).not.toContain("allow_auto_merge")
    expect(planned.summary).toContain("Gains rule `non_fast_forward`")
    expect(planned.summary).not.toContain("Gains rule `deletion`")

    const huge = fakeGitHub({
      remoteFiles: {
        [`acme/defaults/${remoteSha}/base.json`]: "x".repeat(1024 * 1024 + 1),
      },
    })
    const hugeResult = await run(huge, {
      SETTINGS_FILES: `acme/defaults/base.json@${remoteSha}`,
    })
    expect(hugeResult.exitCode).toBe(1)
    expect(hugeResult.errors[0]).toContain("larger than 1048576 bytes")
  })

  test("keeps hostile ruleset names inside a single inline code span and single error line", async () => {
    const hostile = "main`\n# Fake heading\n::error::injected"
    const github = fakeGitHub({
      files: {
        ".github/settings.json": JSON.stringify({
          rulesets: [{ name: hostile, target: "branch", enforcement: "active" }],
        }),
      },
      failOn: (method, path) => method === "POST" && path === "/rulesets",
    })

    const planned = await run(github)
    expect(planned.exitCode).toBe(0)
    expect(planned.summary).not.toContain("\n# Fake heading")
    expect(planned.summary).not.toContain("\n::error::injected")

    const applied = await run(github, {
      SETTINGS_MODE: "apply",
      SETTINGS_APPROVED: planned.outputs["approved"]!,
    })
    expect(applied.exitCode).toBe(1)
    expect(applied.errors).toHaveLength(1)
    expect(applied.errors[0]).not.toContain("\n")
  })
})
