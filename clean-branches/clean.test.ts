import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runAction } from "../tests/run-action.ts"
import { main } from "./clean.ts"

const zeroOid = "0".repeat(40)
const sha = (digit: string) => digit.repeat(40)

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface FakePull {
  number: number
  state: string
  headRefName: string
  headRefOid: string
  headRepository: { nameWithOwner: string } | null
  baseRefName: string
}

interface FakeRef {
  name: string
  oid?: string | null
  typename?: string
  committedDate?: string | null
  branchProtectionRule?: { pattern: string } | null
  refUpdateRule?: { pattern: string } | null
  rules?: {
    totalCount: number
    nodes: Array<{ repositoryRuleset: { enforcement: string } | null } | null> | null
  } | null
  pulls?: FakePull[]
  pullsTotalCount?: number
  pullsHasNextPage?: boolean
  pullsNodesNull?: boolean
}

interface FakeOpenPull {
  number: number
  headRefName: string
  headRepository: { nameWithOwner: string } | null
  baseRefName: string
}

interface UpdateRefsCall {
  repositoryId: string
  refUpdates: Array<{
    name: string
    beforeOid: string
    afterOid: string
    force?: boolean
  }>
}

interface FakeState {
  repositoryId: string
  repositoryName: string
  defaultBranch: string | null
  refs: FakeRef[]
  openPulls: FakeOpenPull[]
  pageSize: number
  openPullsPageSize: number
  queries: Array<{ query: string; variables: Record<string, unknown> }>
  mutations: UpdateRefsCall[]
  onBeforeOpenPullsRead?: (callNumber: number, state: FakeState) => void
  onMutation?: (input: UpdateRefsCall, state: FakeState) => Response | undefined
}

const ownRepo = { nameWithOwner: "o/r" }
const forkRepo = { nameWithOwner: "fork/r" }

const makeRef = (overrides: Partial<FakeRef> & { name: string }): FakeRef => ({
  oid: sha("a"),
  typename: "Commit",
  committedDate: "2026-12-01T10:00:00Z",
  branchProtectionRule: null,
  refUpdateRule: null,
  rules: { totalCount: 0, nodes: [] },
  pulls: [],
  ...overrides,
})

const mergedPull = (
  number: number,
  headRefName: string,
  headRefOid: string,
  baseRefName = "main",
  headRepository: { nameWithOwner: string } | null = ownRepo,
): FakePull => ({
  number,
  state: "MERGED",
  headRefName,
  headRefOid,
  headRepository,
  baseRefName,
})

const fakeGitHub = (overrides: Partial<FakeState> = {}) => {
  const state: FakeState = {
    repositoryId: "R_test",
    repositoryName: "o/r",
    defaultBranch: "main",
    refs: [],
    openPulls: [],
    pageSize: 100,
    openPullsPageSize: 100,
    queries: [],
    mutations: [],
    ...overrides,
  }
  let openPullsCalls = 0
  const json = (body: unknown, status = 200) => Response.json(body, { status })

  const toRefNode = (ref: FakeRef) => {
    const pulls = ref.pulls ?? []
    return {
      name: ref.name,
      branchProtectionRule: ref.branchProtectionRule ?? null,
      refUpdateRule: ref.refUpdateRule ?? null,
      rules: ref.rules ?? null,
      target:
        ref.oid === null
          ? null
          : {
              __typename: ref.typename ?? "Commit",
              ...(ref.typename !== undefined && ref.typename !== "Commit"
                ? {}
                : { oid: ref.oid ?? sha("a"), committedDate: ref.committedDate ?? null }),
            },
      associatedPullRequests: {
        totalCount: ref.pullsTotalCount ?? pulls.length,
        pageInfo: { hasNextPage: ref.pullsHasNextPage ?? false },
        nodes: ref.pullsNodesNull ? null : pulls,
      },
    }
  }

  const pageOf = <T>(items: ReadonlyArray<T>, after: unknown, size: number) => {
    const start = typeof after === "string" && /^\d+$/.test(after) ? Number(after) : 0
    const slice = items.slice(start, start + size)
    const end = start + slice.length
    const hasNextPage = end < items.length
    return {
      pageInfo: { hasNextPage, endCursor: hasNextPage ? String(end) : null },
      nodes: slice,
    }
  }

  const answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (request.method !== "POST" || url.pathname !== "/graphql")
      return json({ message: `Unexpected ${request.method} ${url.pathname}` }, 400)

    const payload = (await request.json()) as {
      query: string
      variables?: Record<string, unknown>
    }
    const variables = payload.variables ?? {}

    if (/\bmutation\b/.test(payload.query)) {
      const input = variables["input"] as UpdateRefsCall
      state.mutations.push(input)
      if (state.onMutation !== undefined) {
        const custom = state.onMutation(input, state)
        if (custom !== undefined) return custom
      }
      // Atomic check matching GitHub's updateRefs: every ref must exist and match beforeOid.
      for (const update of input.refUpdates) {
        if (!update.name.startsWith("refs/heads/"))
          return json({ errors: [{ message: `Invalid ref ${update.name}` }] })
        const name = update.name.slice("refs/heads/".length)
        const ref = state.refs.find((item) => item.name === name)
        if (ref === undefined || ref.oid !== update.beforeOid) {
          return json({
            errors: [{ message: `Ref ${update.name} cannot be updated: stale beforeOid` }],
          })
        }
        if (
          name === state.defaultBranch ||
          ref.branchProtectionRule !== null ||
          ref.refUpdateRule !== null ||
          (ref.rules !== null && ref.rules !== undefined && ref.rules.totalCount > 0)
        ) {
          return json({
            errors: [{ message: `Ref ${update.name} is protected` }],
          })
        }
      }
      for (const update of input.refUpdates) {
        const name = update.name.slice("refs/heads/".length)
        if (update.afterOid === zeroOid) {
          state.refs = state.refs.filter((item) => item.name !== name)
        }
      }
      return json({ data: { updateRefs: { clientMutationId: null } } })
    }

    state.queries.push({ query: payload.query, variables })
    const includeOpenPulls = variables["includeOpenPulls"] === true
    if (includeOpenPulls || !payload.query.includes("refs(")) {
      openPullsCalls += 1
      state.onBeforeOpenPullsRead?.(openPullsCalls, state)
    }

    if (!payload.query.includes("refs(")) {
      return json({
        data: {
          repository: {
            pullRequests: pageOf(state.openPulls, variables["after"], state.openPullsPageSize),
          },
        },
      })
    }

    const refsPage = pageOf(state.refs, variables["after"], state.pageSize)
    return json({
      data: {
        repository: {
          id: state.repositoryId,
          nameWithOwner: state.repositoryName,
          defaultBranchRef: state.defaultBranch === null ? null : { name: state.defaultBranch },
          refs: {
            pageInfo: refsPage.pageInfo,
            nodes: refsPage.nodes.map(toRefNode),
          },
          ...(includeOpenPulls
            ? {
                pullRequests: pageOf(state.openPulls, null, state.openPullsPageSize),
              }
            : {}),
        },
      },
    })
  }

  return { state, answer }
}

const run = async (github: ReturnType<typeof fakeGitHub>, inputs: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "clean-branches-"))
  roots.push(dir)
  const summaryFile = join(dir, "summary")
  const result = await runAction(
    main,
    {
      CLEAN_TOKEN: "t".repeat(40),
      CLEAN_KEEP: "",
      CLEAN_DELETE: "false",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_STEP_SUMMARY: summaryFile,
      ...inputs,
    },
    github.answer,
  )
  const file = Bun.file(summaryFile)
  return {
    ...result,
    summary: (await file.exists()) ? await file.text() : "",
  }
}

describe("listing", () => {
  test("lists deletable and review branches, leaves excluded branches out, and sends no mutation when delete is false", async () => {
    const github = fakeGitHub({
      refs: [
        makeRef({ name: "main", oid: sha("1") }),
        makeRef({
          name: "protected-rule",
          oid: sha("2"),
          branchProtectionRule: { pattern: "protected-rule" },
        }),
        makeRef({
          name: "protected-update-rule",
          oid: sha("3"),
          refUpdateRule: { pattern: "protected-update-rule" },
        }),
        makeRef({
          name: "dev",
          oid: sha("4"),
          rules: { totalCount: 1, nodes: [{ repositoryRuleset: { enforcement: "ACTIVE" } }] },
        }),
        makeRef({
          name: "kept/branch",
          oid: sha("5"),
          pulls: [mergedPull(1, "kept/branch", sha("5"))],
        }),
        makeRef({
          name: "open-head",
          oid: sha("6"),
          pulls: [mergedPull(2, "open-head", sha("6"))],
        }),
        makeRef({
          name: "open-base",
          oid: sha("7"),
          pulls: [mergedPull(3, "open-base", sha("7"))],
        }),
        makeRef({
          name: "done-main",
          oid: sha("8"),
          committedDate: "2026-12-10T12:00:00Z",
          pulls: [mergedPull(10, "done-main", sha("8"), "main")],
        }),
        makeRef({
          name: "done-dev",
          oid: sha("9"),
          committedDate: "2026-12-11T12:00:00Z",
          rules: { totalCount: 1, nodes: [{ repositoryRuleset: { enforcement: "EVALUATE" } }] },
          pulls: [mergedPull(11, "done-dev", sha("9"), "dev")],
        }),
        makeRef({
          name: "reused",
          oid: sha("b"),
          committedDate: "2026-12-12T12:00:00Z",
          pulls: [mergedPull(12, "reused", sha("a"), "main")],
        }),
        makeRef({
          name: "closed-only",
          oid: sha("c"),
          committedDate: "2026-12-13T12:00:00Z",
          pulls: [
            {
              number: 13,
              state: "CLOSED",
              headRefName: "closed-only",
              headRefOid: sha("c"),
              headRepository: ownRepo,
              baseRefName: "main",
            },
          ],
        }),
        makeRef({
          name: "into-unprotected",
          oid: sha("d"),
          committedDate: "2026-12-14T12:00:00Z",
          pulls: [mergedPull(14, "into-unprotected", sha("d"), "sandbox")],
        }),
        makeRef({ name: "sandbox", oid: sha("e"), committedDate: "2026-12-15T12:00:00Z" }),
        makeRef({
          name: "fork-same-name",
          oid: sha("f"),
          committedDate: "2026-12-16T12:00:00Z",
          pulls: [mergedPull(15, "fork-same-name", sha("f"), "main", forkRepo)],
        }),
        makeRef({
          name: "too-many-prs",
          oid: sha("1"),
          pulls: [mergedPull(16, "too-many-prs", sha("1"), "main")],
          pullsTotalCount: 25,
          pullsHasNextPage: true,
        }),
        makeRef({
          name: "unknown-target",
          oid: null,
          pulls: [mergedPull(17, "unknown-target", sha("1"), "main")],
        }),
        makeRef({
          name: "unknown-state",
          oid: sha("1"),
          pulls: [
            {
              number: 18,
              state: "DRAFT",
              headRefName: "unknown-state",
              headRefOid: sha("1"),
              headRepository: ownRepo,
              baseRefName: "main",
            },
          ],
        }),
      ],
      openPulls: [
        { number: 99, headRefName: "open-head", headRepository: ownRepo, baseRefName: "open-base" },
      ],
    })

    const result = await run(github, { CLEAN_KEEP: "kept/**\n\n" })

    expect(result.exitCode).toBe(0)
    expect(github.state.mutations).toEqual([])
    expect(github.state.queries).toHaveLength(1)

    const [readySection = "", reviewSection = ""] = result.summary.split(
      "## Branches for a person to judge",
    )
    expect(readySection).toContain("`done-main` | #10 | 2026-12-10")
    expect(readySection).toContain("`done-dev` | #11 | 2026-12-11")
    expect(readySection).toContain("delete: true")
    for (const omitted of [
      "`main`",
      "`protected-rule`",
      "`protected-update-rule`",
      "`dev`",
      "`kept/branch`",
      "`open-head`",
      "`open-base`",
    ]) {
      expect(result.summary).not.toContain(omitted)
    }

    expect(reviewSection).toContain("never deleted automatically")
    expect(reviewSection).toContain("`reused` | Commits after the merge | #12 | 2026-12-12")
    expect(reviewSection).toContain(
      "`closed-only` | Pull request closed without merging | #13 | 2026-12-13",
    )
    expect(reviewSection).toContain(
      "`into-unprotected` | Merged into `sandbox`, which is not protected | #14 | 2026-12-14",
    )
    expect(reviewSection).toContain("`sandbox` | No pull request | — | 2026-12-15")
    expect(reviewSection).toContain("`fork-same-name` | No pull request | — | 2026-12-16")
    expect(reviewSection).toContain("`too-many-prs` | More pull requests than were read | #16")
    expect(reviewSection).toContain("`unknown-target` | Branch tip commit is unknown | #17")
    expect(reviewSection).toContain("`unknown-state` | Pull request state is unknown | #18")
  })

  test("pages branches in batches of 100 and leaves open PR bases across pages alone", async () => {
    const refs: FakeRef[] = [makeRef({ name: "main", oid: sha("1") })]
    for (let i = 0; i < 120; i++) {
      refs.push(
        makeRef({
          name: `feat-${String(i).padStart(3, "0")}`,
          oid: sha("a"),
          pulls: [mergedPull(i + 1, `feat-${String(i).padStart(3, "0")}`, sha("a"), "main")],
        }),
      )
    }
    const github = fakeGitHub({ refs })

    const result = await run(github)

    expect(result.exitCode).toBe(0)
    expect(github.state.queries).toHaveLength(2)
    expect(github.state.queries[0]?.query).toContain("first: 100")
    expect(github.state.queries[0]?.variables["includeOpenPulls"]).toBe(true)
    expect(github.state.queries[1]?.variables["includeOpenPulls"]).toBe(false)
    expect(result.summary).toContain("`feat-000`")
    expect(result.summary).toContain("`feat-119`")
  })
})

describe("deletion guards", () => {
  test("never deletes protected, default, kept, open, reused, unprotected-base, fork, incomplete, or non-plain branches", async () => {
    const github = fakeGitHub({
      refs: [
        makeRef({ name: "main", oid: sha("1"), pulls: [mergedPull(1, "main", sha("1"))] }),
        makeRef({
          name: "prot-bpr",
          oid: sha("2"),
          branchProtectionRule: { pattern: "prot-bpr" },
          pulls: [mergedPull(2, "prot-bpr", sha("2"))],
        }),
        makeRef({
          name: "prot-ruleset-truncated",
          oid: sha("3"),
          rules: {
            totalCount: 11,
            nodes: [{ repositoryRuleset: { enforcement: "EVALUATE" } }],
          },
          pulls: [mergedPull(3, "prot-ruleset-truncated", sha("3"))],
        }),
        makeRef({
          name: "prot-org-null",
          oid: sha("4"),
          rules: { totalCount: 1, nodes: [{ repositoryRuleset: null }] },
          pulls: [mergedPull(4, "prot-org-null", sha("4"))],
        }),
        makeRef({
          name: "keep-me",
          oid: sha("5"),
          pulls: [mergedPull(5, "keep-me", sha("5"))],
        }),
        makeRef({
          name: "open-head",
          oid: sha("6"),
          pulls: [mergedPull(6, "open-head", sha("6"))],
        }),
        makeRef({
          name: "open-base",
          oid: sha("7"),
          pulls: [mergedPull(7, "open-base", sha("7"))],
        }),
        makeRef({
          name: "reused",
          oid: sha("9"),
          pulls: [mergedPull(8, "reused", sha("8"))],
        }),
        makeRef({
          name: "unprotected-target",
          oid: sha("a"),
          pulls: [mergedPull(9, "unprotected-target", sha("a"), "other")],
        }),
        makeRef({ name: "other", oid: sha("b") }),
        makeRef({
          name: "fork-branch",
          oid: sha("c"),
          pulls: [mergedPull(10, "fork-branch", sha("c"), "main", forkRepo)],
        }),
        makeRef({
          name: "many-prs",
          oid: sha("d"),
          pulls: [mergedPull(11, "many-prs", sha("d"))],
          pullsTotalCount: 21,
        }),
        makeRef({
          name: "bad..name",
          oid: sha("e"),
          pulls: [mergedPull(12, "bad..name", sha("e"))],
        }),
      ],
      openPulls: [
        { number: 50, headRefName: "open-head", headRepository: ownRepo, baseRefName: "open-base" },
      ],
    })

    const result = await run(github, { CLEAN_DELETE: "true", CLEAN_KEEP: "keep-*" })

    expect(result.exitCode).toBe(0)
    expect(github.state.mutations).toEqual([])
    expect(github.state.refs.map((r) => r.name)).toContain("main")
    expect(github.state.refs).toHaveLength(13)
    expect(result.summary).toContain("`bad..name` | Branch name is not a plain branch name")
  })

  test("deletes safe branches with beforeOid and all-zero afterOid, and skips a branch whose open PR appears right before deletion", async () => {
    const github = fakeGitHub({
      refs: [
        makeRef({ name: "main", oid: sha("1") }),
        makeRef({
          name: "safe-delete",
          oid: sha("2"),
          committedDate: "2026-12-02T00:00:00Z",
          pulls: [mergedPull(20, "safe-delete", sha("2"))],
        }),
        makeRef({
          name: "raced-open",
          oid: sha("3"),
          committedDate: "2026-12-03T00:00:00Z",
          pulls: [mergedPull(21, "raced-open", sha("3"))],
        }),
      ],
      onBeforeOpenPullsRead: (callNumber, state) => {
        if (callNumber === 2) {
          state.openPulls.push({
            number: 100,
            headRefName: "raced-open",
            headRepository: ownRepo,
            baseRefName: "main",
          })
        }
      },
    })

    const result = await run(github, { CLEAN_DELETE: "true" })

    expect(result.exitCode).toBe(0)
    expect(github.state.mutations).toEqual([
      {
        repositoryId: "R_test",
        refUpdates: [
          {
            name: "refs/heads/safe-delete",
            beforeOid: sha("2"),
            afterOid: zeroOid,
          },
        ],
      },
    ])
    expect(github.state.refs.map((r) => r.name)).toEqual(["main", "raced-open"])
    expect(result.summary).toContain(`\`safe-delete\` | #20 | 2026-12-02 | \`${sha("2")}\``)
    expect(result.summary).toContain("## Kept because an open pull request appeared")
    expect(result.summary).toContain("`raced-open`")
  })

  test("falls back to individual deletions when one branch moved, so the other branches are still deleted", async () => {
    const github = fakeGitHub({
      refs: [
        makeRef({ name: "main", oid: sha("1") }),
        makeRef({
          name: "alpha",
          oid: sha("2"),
          pulls: [mergedPull(30, "alpha", sha("2"))],
        }),
        makeRef({
          name: "moved",
          oid: sha("3"),
          pulls: [mergedPull(31, "moved", sha("3"))],
        }),
        makeRef({
          name: "gamma",
          oid: sha("4"),
          pulls: [mergedPull(32, "gamma", sha("4"))],
        }),
      ],
      onBeforeOpenPullsRead: (callNumber, state) => {
        if (callNumber === 2) {
          const moved = state.refs.find((ref) => ref.name === "moved")
          if (moved !== undefined) moved.oid = sha("9")
        }
      },
    })

    const result = await run(github, { CLEAN_DELETE: "true" })

    expect(result.exitCode).toBe(0)
    expect(github.state.mutations).toHaveLength(4)
    expect(github.state.refs.map((r) => r.name)).toEqual(["main", "moved"])
    expect(result.summary).toContain(`\`alpha\` | #30 | 2026-12-01 | \`${sha("2")}\``)
    expect(result.summary).toContain(`\`gamma\` | #32 | 2026-12-01 | \`${sha("4")}\``)
    expect(result.summary).toContain("## Not deleted")
    expect(result.summary).toContain(`\`moved\` | \`${sha("3")}\``)
  })

  test("fails cleanly without retrying every branch when GitHub denies permission to delete", async () => {
    const github = fakeGitHub({
      refs: [
        makeRef({ name: "main", oid: sha("1") }),
        makeRef({ name: "alpha", oid: sha("2"), pulls: [mergedPull(1, "alpha", sha("2"))] }),
        makeRef({ name: "beta", oid: sha("3"), pulls: [mergedPull(2, "beta", sha("3"))] }),
      ],
      onMutation: () =>
        Response.json({ errors: [{ message: "Resource not accessible by integration" }] }),
    })

    const result = await run(github, { CLEAN_DELETE: "true" })

    expect(result.exitCode).toBe(1)
    expect(github.state.mutations).toHaveLength(1)
    expect(result.errors[0]).toContain("Resource not accessible by integration")
    expect(result.summary).toContain("## Not deleted")
  })
})

describe("safety and validation", () => {
  test("keeps hostile branch and base names inside one inline code span and one error line", async () => {
    const hostileBranch = "bad`\n# Fake heading\n::error::boom"
    const hostileBase = "base`\n| injected |"
    const github = fakeGitHub({
      refs: [
        makeRef({ name: "main", oid: sha("1") }),
        makeRef({
          name: hostileBranch,
          oid: sha("2"),
          pulls: [mergedPull(1, hostileBranch, sha("2"))],
        }),
        makeRef({
          name: "merged-weird-base",
          oid: sha("3"),
          pulls: [mergedPull(2, "merged-weird-base", sha("3"), hostileBase)],
        }),
      ],
    })

    const result = await run(github)

    expect(result.exitCode).toBe(0)
    expect(result.summary).not.toContain("\n# Fake heading")
    expect(result.summary).not.toContain("\n::error::boom")
    expect(result.summary).toContain("``bad` # Fake heading ::error::boom``")
    expect(result.summary).toContain("``base` \\| injected \\|``")
    const weirdRow = result.summary.split("\n").find((line) => line.includes("merged-weird-base"))
    expect(weirdRow?.split(/(?<!\\)\|/)).toHaveLength(6)
  })

  test("rejects invalid delete flag and keep limits before sending any request", async () => {
    const github = fakeGitHub()
    const badDelete = await run(github, { CLEAN_DELETE: "yes" })
    expect(badDelete.exitCode).toBe(1)
    expect(badDelete.errors[0]).toContain("delete must be true or false")

    const tooManyKeep = await run(github, {
      CLEAN_KEEP: Array.from({ length: 51 }, (_, i) => `b-${i}`).join("\n"),
    })
    expect(tooManyKeep.exitCode).toBe(1)
    expect(tooManyKeep.errors[0]).toContain("more than 50 patterns")

    const tooLongKeep = await run(github, { CLEAN_KEEP: "x".repeat(201) })
    expect(tooLongKeep.exitCode).toBe(1)
    expect(tooLongKeep.errors[0]).toContain("longer than 200 characters")

    expect(github.state.queries).toEqual([])
  })
})
