import { appendFile } from "node:fs/promises"

import { Console, Data, Effect, Schema } from "effect"

import {
  isPlainBranch,
  readFlag,
  readRepository,
  readToken,
  reportErrors,
  Usage,
} from "../src/action.ts"
import { type ApiError, type GitHubClient, makeClient, open } from "../src/github.ts"
import { inlineCode } from "../src/markdown.ts"

/** Cleaning branches failed or could not safely complete. */
export class CleanError extends Data.TaggedError("CleanError")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** Every way `clean-branches` can fail. */
export type Failure = CleanError | ApiError | Usage

const failClean = (detail: string) => Effect.fail(new CleanError({ detail }))

/** The checked inputs of a run. */
export interface Inputs {
  readonly repository: string
  readonly token: string
  readonly keep: ReadonlyArray<string>
  readonly shouldDelete: boolean
}

/** A branch whose tip matches a merged pull request into the default or a protected branch. */
export interface DeletableBranch {
  readonly name: string
  readonly tipOid: string
  readonly committedDate: string | undefined
  readonly pullRequest: number
  readonly base: string
}

/** Why a branch is only listed for a person to judge. */
export type ReviewReason =
  | { readonly kind: "commits-after-merge" }
  | { readonly kind: "closed-unmerged" }
  | { readonly kind: "merged-unprotected"; readonly base: string }
  | { readonly kind: "no-pull-request" }
  | { readonly kind: "too-many-pull-requests" }
  | { readonly kind: "unknown-tip" }
  | { readonly kind: "unknown-pull-request-state" }
  | { readonly kind: "non-plain-name" }

/** A branch that is only reported, for a person to judge. */
export interface ReviewBranch {
  readonly name: string
  readonly tipOid: string | undefined
  readonly committedDate: string | undefined
  readonly pullRequest: number | undefined
  readonly reason: ReviewReason
}

/** A branch that was eligible to delete, with its failure reason. */
export interface NotDeletedBranch {
  readonly branch: DeletableBranch
  readonly reason: string
}

/** The branches classified from GitHub before any deletion. */
export interface BranchPlan {
  readonly repositoryId: string
  readonly repositoryName: string
  readonly deletable: ReadonlyArray<DeletableBranch>
  readonly forReview: ReadonlyArray<ReviewBranch>
}

/** The outcome of a run. */
export interface Outcome {
  readonly deletable: ReadonlyArray<DeletableBranch>
  readonly forReview: ReadonlyArray<ReviewBranch>
  readonly deleted: ReadonlyArray<DeletableBranch>
  readonly skippedOpen: ReadonlyArray<DeletableBranch>
  readonly notDeleted: ReadonlyArray<NotDeletedBranch>
}

const maxKeepPatterns = 50
const maxKeepPattern = 200
const maxPages = 100
const maxDeleteBatch = 50
const fullSha = /^[0-9a-f]{40}$/
const zeroOid = "0".repeat(40)

/**
 * Reads and checks the inputs from the environment set by `action.yml`: `CLEAN_TOKEN`, `CLEAN_KEEP`
 * and `CLEAN_DELETE`, plus `GITHUB_REPOSITORY` and `GITHUB_SERVER_URL`.
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const usage = (detail: string) => Effect.fail(new Usage({ detail }))
    const shouldDelete = yield* readFlag("delete", (env["CLEAN_DELETE"] ?? "").trim())
    const token = yield* readToken(
      env["CLEAN_TOKEN"],
      "The token input is empty. Pass the workflow's token",
    )
    const repository = yield* readRepository(env)
    const keep = (env["CLEAN_KEEP"] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    if (keep.length > maxKeepPatterns)
      return yield* usage(`keep has more than ${maxKeepPatterns} patterns`)
    if (keep.some((pattern) => pattern.length > maxKeepPattern))
      return yield* usage(`a keep pattern is longer than ${maxKeepPattern} characters`)

    return {
      repository,
      token,
      keep,
      shouldDelete,
    } satisfies Inputs
  })

const PageInfoSchema = open({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
})

const RepoNameSchema = open({ nameWithOwner: Schema.String })

const PullNodeSchema = open({
  number: Schema.Int,
  state: Schema.String,
  headRefName: Schema.String,
  headRefOid: Schema.String,
  headRepository: Schema.NullOr(RepoNameSchema),
  baseRefName: Schema.String,
})

const OpenPullNodeSchema = open({
  number: Schema.Int,
  headRefName: Schema.String,
  headRepository: Schema.NullOr(RepoNameSchema),
  baseRefName: Schema.String,
})

const OpenPullConnectionSchema = open({
  pageInfo: PageInfoSchema,
  nodes: Schema.NullOr(Schema.Array(Schema.NullOr(OpenPullNodeSchema))),
})

const RuleNodeSchema = open({
  repositoryRuleset: Schema.NullOr(
    open({
      enforcement: Schema.String,
    }),
  ),
})

const RefNodeSchema = open({
  name: Schema.String,
  branchProtectionRule: Schema.NullOr(open({})),
  refUpdateRule: Schema.NullOr(open({})),
  rules: Schema.NullOr(
    open({
      totalCount: Schema.Int,
      nodes: Schema.NullOr(Schema.Array(Schema.NullOr(RuleNodeSchema))),
    }),
  ),
  target: Schema.NullOr(
    open({
      __typename: Schema.String,
      oid: Schema.optionalKey(Schema.String),
      committedDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  associatedPullRequests: open({
    totalCount: Schema.Int,
    pageInfo: open({ hasNextPage: Schema.Boolean }),
    nodes: Schema.NullOr(Schema.Array(Schema.NullOr(PullNodeSchema))),
  }),
})

const BranchesPageSchema = open({
  repository: Schema.NullOr(
    open({
      id: Schema.String,
      nameWithOwner: Schema.String,
      defaultBranchRef: Schema.NullOr(open({ name: Schema.String })),
      refs: Schema.NullOr(
        open({
          pageInfo: PageInfoSchema,
          nodes: Schema.NullOr(Schema.Array(Schema.NullOr(RefNodeSchema))),
        }),
      ),
      pullRequests: Schema.optionalKey(OpenPullConnectionSchema),
    }),
  ),
})

const OpenPullsPageSchema = open({
  repository: Schema.NullOr(
    open({
      pullRequests: OpenPullConnectionSchema,
    }),
  ),
})

const UpdateRefsResponseSchema = open({
  updateRefs: Schema.NullOr(
    open({
      clientMutationId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
})

const branchesPageQuery = `query($owner: String!, $name: String!, $after: String, $includeOpenPulls: Boolean!) {
  repository(owner: $owner, name: $name) {
    id
    nameWithOwner
    defaultBranchRef {
      name
    }
    refs(refPrefix: "refs/heads/", first: 100, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        name
        branchProtectionRule {
          pattern
        }
        refUpdateRule {
          pattern
        }
        rules(first: 10) {
          totalCount
          nodes {
            repositoryRuleset {
              enforcement
            }
          }
        }
        target {
          __typename
          ... on Commit {
            oid
            committedDate
          }
        }
        associatedPullRequests(first: 20, states: [OPEN, CLOSED, MERGED]) {
          totalCount
          pageInfo {
            hasNextPage
          }
          nodes {
            number
            state
            headRefName
            headRefOid
            headRepository {
              nameWithOwner
            }
            baseRefName
          }
        }
      }
    }
    pullRequests(states: [OPEN], first: 100) @include(if: $includeOpenPulls) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        headRefName
        headRepository {
          nameWithOwner
        }
        baseRefName
      }
    }
  }
}`

const openPullsPageQuery = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 100, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        number
        headRefName
        headRepository {
          nameWithOwner
        }
        baseRefName
      }
    }
  }
}`

const updateRefsMutation = `mutation($input: UpdateRefsInput!) {
  updateRefs(input: $input) {
    clientMutationId
  }
}`

type RefNode = typeof RefNodeSchema.Type
type PullNode = typeof PullNodeSchema.Type
type OpenPullNode = typeof OpenPullNodeSchema.Type

const isSameRepo = (headRepository: { readonly nameWithOwner: string } | null, repoLower: string) =>
  headRepository !== null && headRepository.nameWithOwner.toLowerCase() === repoLower

const collectOpenBranches = (
  target: Set<string>,
  nodes: ReadonlyArray<OpenPullNode>,
  repoLower: string,
) => {
  for (const pr of nodes) {
    target.add(pr.baseRefName)
    if (isSameRepo(pr.headRepository, repoLower)) target.add(pr.headRefName)
  }
}

const isRefProtected = (ref: RefNode): boolean => {
  if (ref.branchProtectionRule !== null || ref.refUpdateRule !== null) return true
  if (ref.rules === null) return false
  if (ref.rules.nodes === null) return true
  if (ref.rules.totalCount > ref.rules.nodes.length) return true
  return ref.rules.nodes.some(
    (rule) =>
      rule === null ||
      rule.repositoryRuleset === null ||
      rule.repositoryRuleset.enforcement === "ACTIVE",
  )
}

const newest = (pulls: ReadonlyArray<PullNode>): PullNode | undefined =>
  pulls.reduce<PullNode | undefined>(
    (best, current) => (best === undefined || current.number > best.number ? current : best),
    undefined,
  )

const readOpenBranchesFrom = (
  client: GitHubClient,
  owner: string,
  name: string,
  repoLower: string,
  initialAfter: string | null,
  seed: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const open = new Set(seed)
    let after = initialAfter
    for (let page = 0; page < maxPages; page++) {
      const answer = yield* client.graphql(OpenPullsPageSchema, openPullsPageQuery, {
        owner,
        name,
        after,
      })
      if (answer.repository === null)
        return yield* failClean(`Repository ${owner}/${name} not found`)
      const connection = answer.repository.pullRequests
      if (connection.nodes === null || connection.nodes.some((node) => node === null))
        return yield* failClean("GitHub returned incomplete open pull request data")
      collectOpenBranches(open, connection.nodes as ReadonlyArray<OpenPullNode>, repoLower)
      if (!connection.pageInfo.hasNextPage) return open
      if (connection.pageInfo.endCursor === null)
        return yield* failClean("GitHub returned no cursor for open pull requests")
      after = connection.pageInfo.endCursor
    }
    return yield* failClean("Repository has more open pull requests than this action reads")
  })

const readRepositoryData = (client: GitHubClient, repository: string) =>
  Effect.gen(function* () {
    const [owner = "", name = ""] = repository.split("/")
    const refs: RefNode[] = []
    let openBranches = new Set<string>()
    let openHasNext = false
    let openCursor: string | null = null
    let repositoryId: string | undefined
    let repositoryName: string | undefined
    let defaultBranch: string | undefined
    let after: string | null = null
    let complete = false

    for (let page = 0; page < maxPages; page++) {
      const includeOpenPulls = page === 0
      const answer: typeof BranchesPageSchema.Type = yield* client.graphql(
        BranchesPageSchema,
        branchesPageQuery,
        {
          owner,
          name,
          after,
          includeOpenPulls,
        },
      )
      if (answer.repository === null) return yield* failClean(`Repository ${repository} not found`)
      const repo = answer.repository
      if (repositoryId === undefined) {
        repositoryId = repo.id
        repositoryName = repo.nameWithOwner
        defaultBranch = repo.defaultBranchRef?.name
      }
      if (includeOpenPulls) {
        if (repo.pullRequests === undefined)
          return yield* failClean("GitHub did not return open pull requests")
        if (
          repo.pullRequests.nodes === null ||
          repo.pullRequests.nodes.some((node) => node === null)
        )
          return yield* failClean("GitHub returned incomplete open pull request data")
        collectOpenBranches(
          openBranches,
          repo.pullRequests.nodes as ReadonlyArray<OpenPullNode>,
          repo.nameWithOwner.toLowerCase(),
        )
        openHasNext = repo.pullRequests.pageInfo.hasNextPage
        openCursor = repo.pullRequests.pageInfo.endCursor
      }
      if (
        repo.refs === null ||
        repo.refs.nodes === null ||
        repo.refs.nodes.some((node) => node === null)
      )
        return yield* failClean("GitHub returned incomplete branch data")
      refs.push(...(repo.refs.nodes as ReadonlyArray<RefNode>))
      if (!repo.refs.pageInfo.hasNextPage) {
        complete = true
        break
      }
      if (repo.refs.pageInfo.endCursor === null)
        return yield* failClean("GitHub returned no cursor for branches")
      after = repo.refs.pageInfo.endCursor
    }

    if (!complete) return yield* failClean("Repository has more branches than this action reads")
    if (repositoryId === undefined || repositoryName === undefined)
      return yield* failClean(`Repository ${repository} not found`)
    if (refs.length > 0 && defaultBranch === undefined)
      return yield* failClean(`Repository ${repository} has branches but no default branch`)

    if (openHasNext) {
      if (openCursor === null)
        return yield* failClean("GitHub returned no cursor for open pull requests")
      openBranches = yield* readOpenBranchesFrom(
        client,
        owner,
        name,
        repositoryName.toLowerCase(),
        openCursor,
        openBranches,
      )
    }

    return {
      repositoryId,
      repositoryName,
      defaultBranch,
      refs,
      openBranches,
    }
  })

const knownPullStates = new Set(["OPEN", "CLOSED", "MERGED"])

const classifyBranches = (
  repositoryId: string,
  repositoryName: string,
  defaultBranch: string | undefined,
  refs: ReadonlyArray<RefNode>,
  openBranches: ReadonlySet<string>,
  keep: ReadonlyArray<string>,
): BranchPlan => {
  const repoLower = repositoryName.toLowerCase()
  const globs = keep.map((pattern) => new Bun.Glob(pattern))
  const protectedOrDefault = new Set<string>()
  if (defaultBranch !== undefined) protectedOrDefault.add(defaultBranch)
  const protectedFlags = new Map<string, boolean>()
  for (const ref of refs) {
    const isProtected = isRefProtected(ref)
    protectedFlags.set(ref.name, isProtected)
    if (isProtected) protectedOrDefault.add(ref.name)
  }

  const deletable: DeletableBranch[] = []
  const forReview: ReviewBranch[] = []

  for (const ref of refs) {
    if (ref.name === defaultBranch) continue
    if (protectedFlags.get(ref.name) === true) continue
    if (globs.some((glob) => glob.match(ref.name))) continue
    if (openBranches.has(ref.name)) continue

    const associated = ref.associatedPullRequests
    const nodes = associated.nodes
    const incomplete =
      associated.pageInfo.hasNextPage ||
      nodes === null ||
      associated.totalCount > nodes.length ||
      nodes.some((node) => node === null)

    const validNodes = (nodes ?? []).filter((node): node is PullNode => node !== null)
    const ownPulls = validNodes.filter(
      (pr) => isSameRepo(pr.headRepository, repoLower) && pr.headRefName === ref.name,
    )
    if (ownPulls.some((pr) => pr.state === "OPEN")) continue

    const isCommit = ref.target !== null && ref.target.__typename === "Commit"
    const tipOid = isCommit && ref.target?.oid !== undefined ? ref.target.oid : undefined
    const committedDate =
      isCommit && ref.target?.committedDate !== undefined && ref.target.committedDate !== null
        ? ref.target.committedDate
        : undefined

    if (!isPlainBranch(ref.name)) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: newest(ownPulls)?.number,
        reason: { kind: "non-plain-name" },
      })
      continue
    }

    if (tipOid === undefined || !fullSha.test(tipOid) || tipOid === zeroOid) {
      forReview.push({
        name: ref.name,
        tipOid: undefined,
        committedDate,
        pullRequest: newest(ownPulls)?.number,
        reason: { kind: "unknown-tip" },
      })
      continue
    }

    if (incomplete) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: newest(ownPulls)?.number,
        reason: { kind: "too-many-pull-requests" },
      })
      continue
    }

    if (ownPulls.some((pr) => !knownPullStates.has(pr.state))) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: newest(ownPulls)?.number,
        reason: { kind: "unknown-pull-request-state" },
      })
      continue
    }

    const mergedAtTipIntoProtected = newest(
      ownPulls.filter(
        (pr) =>
          pr.state === "MERGED" &&
          pr.headRefOid === tipOid &&
          protectedOrDefault.has(pr.baseRefName),
      ),
    )
    if (mergedAtTipIntoProtected !== undefined) {
      deletable.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: mergedAtTipIntoProtected.number,
        base: mergedAtTipIntoProtected.baseRefName,
      })
      continue
    }

    const mergedIntoProtected = newest(
      ownPulls.filter((pr) => pr.state === "MERGED" && protectedOrDefault.has(pr.baseRefName)),
    )
    if (mergedIntoProtected !== undefined) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: mergedIntoProtected.number,
        reason: { kind: "commits-after-merge" },
      })
      continue
    }

    const mergedAtTipUnprotected = newest(
      ownPulls.filter((pr) => pr.state === "MERGED" && pr.headRefOid === tipOid),
    )
    if (mergedAtTipUnprotected !== undefined) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: mergedAtTipUnprotected.number,
        reason: { kind: "merged-unprotected", base: mergedAtTipUnprotected.baseRefName },
      })
      continue
    }

    const mergedOther = newest(ownPulls.filter((pr) => pr.state === "MERGED"))
    if (mergedOther !== undefined) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: mergedOther.number,
        reason: { kind: "commits-after-merge" },
      })
      continue
    }

    const closed = newest(ownPulls.filter((pr) => pr.state === "CLOSED"))
    if (closed !== undefined) {
      forReview.push({
        name: ref.name,
        tipOid,
        committedDate,
        pullRequest: closed.number,
        reason: { kind: "closed-unmerged" },
      })
      continue
    }

    forReview.push({
      name: ref.name,
      tipOid,
      committedDate,
      pullRequest: undefined,
      reason: { kind: "no-pull-request" },
    })
  }

  deletable.sort((a, b) => a.name.localeCompare(b.name))
  forReview.sort((a, b) => a.name.localeCompare(b.name))
  return { repositoryId, repositoryName, deletable, forReview }
}

const isFatalDeleteError = (error: ApiError): boolean =>
  error.status === 401 ||
  error.status === 403 ||
  /resource not accessible|bad credentials|could not reach github/i.test(error.message)

const sendDeleteUpdates = (
  client: GitHubClient,
  repositoryId: string,
  branches: ReadonlyArray<DeletableBranch>,
) =>
  client.graphql(UpdateRefsResponseSchema, updateRefsMutation, {
    input: {
      repositoryId,
      refUpdates: branches.map((branch) => ({
        name: `refs/heads/${branch.name}`,
        beforeOid: branch.tipOid,
        afterOid: zeroOid,
      })),
    },
  })

const formatDate = (value: string | undefined): string => {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}/.test(value)) return "unknown"
  return value.slice(0, 10)
}

const formatPull = (number: number | undefined): string =>
  number === undefined ? "—" : `#${number}`

const tableCode = (value: string): string => inlineCode(value).replaceAll("|", "\\|")

const formatReason = (reason: ReviewReason): string => {
  switch (reason.kind) {
    case "commits-after-merge":
      return "Commits after the merge"
    case "closed-unmerged":
      return "Pull request closed without merging"
    case "merged-unprotected":
      return `Merged into ${tableCode(reason.base)}, which is not protected`
    case "no-pull-request":
      return "No pull request"
    case "too-many-pull-requests":
      return "More pull requests than were read"
    case "unknown-tip":
      return "Branch tip commit is unknown"
    case "unknown-pull-request-state":
      return "Pull request state is unknown"
    case "non-plain-name":
      return "Branch name is not a plain branch name"
  }
}

const formatSummary = (outcome: Outcome, shouldDelete: boolean): string => {
  const lines: string[] = []
  if (shouldDelete) {
    lines.push("## Deleted branches", "")
    if (outcome.deleted.length === 0) {
      lines.push("None.", "")
    } else {
      lines.push(
        "To bring a branch back, push its commit id back to its name (for example, `git push origin <commit>:refs/heads/<branch>`).",
        "",
        "| Branch | Pull request | Last commit | Commit id |",
        "| --- | --- | --- | --- |",
      )
      for (const branch of outcome.deleted) {
        lines.push(
          `| ${tableCode(branch.name)} | ${formatPull(branch.pullRequest)} | ${formatDate(branch.committedDate)} | ${tableCode(branch.tipOid)} |`,
        )
      }
      lines.push("")
    }

    if (outcome.skippedOpen.length > 0) {
      lines.push(
        "## Kept because an open pull request appeared",
        "",
        "| Branch | Pull request | Last commit |",
        "| --- | --- | --- |",
      )
      for (const branch of outcome.skippedOpen) {
        lines.push(
          `| ${tableCode(branch.name)} | ${formatPull(branch.pullRequest)} | ${formatDate(branch.committedDate)} |`,
        )
      }
      lines.push("")
    }

    if (outcome.notDeleted.length > 0) {
      lines.push("## Not deleted", "", "| Branch | Commit id | Reason |", "| --- | --- | --- |")
      for (const item of outcome.notDeleted) {
        lines.push(
          `| ${tableCode(item.branch.name)} | ${tableCode(item.branch.tipOid)} | ${tableCode(item.reason)} |`,
        )
      }
      lines.push("")
    }
  } else {
    lines.push("## Branches ready to delete", "")
    if (outcome.deletable.length === 0) {
      lines.push("None.", "")
    } else {
      lines.push(
        "Each branch below has its tip at the exact head commit of a merged pull request into the default branch or a protected branch.",
        "",
        "| Branch | Pull request | Last commit |",
        "| --- | --- | --- |",
      )
      for (const branch of outcome.deletable) {
        lines.push(
          `| ${tableCode(branch.name)} | ${formatPull(branch.pullRequest)} | ${formatDate(branch.committedDate)} |`,
        )
      }
      lines.push("")
    }
    lines.push(
      "Deletion is off. To delete the branches above, set `delete: true` and give the job `contents: write`.",
      "",
    )
  }

  lines.push(
    "## Branches for a person to judge",
    "",
    "These branches are only listed and are never deleted automatically.",
    "",
  )
  if (outcome.forReview.length === 0) {
    lines.push("None.", "")
  } else {
    lines.push("| Branch | Reason | Pull request | Last commit |", "| --- | --- | --- | --- |")
    for (const branch of outcome.forReview) {
      lines.push(
        `| ${tableCode(branch.name)} | ${formatReason(branch.reason)} | ${formatPull(branch.pullRequest)} | ${formatDate(branch.committedDate)} |`,
      )
    }
    lines.push("")
  }
  return `${lines.join("\n")}\n`
}

const cleanLogLine = (value: string) => value.replace(/[\r\n\t\p{Cc}]+/gu, " ")

const writeFile = (file: string, content: string) =>
  Effect.tryPromise({
    try: () => appendFile(file, content),
    catch: () => new CleanError({ detail: "Could not write the run summary" }),
  })

/** Runs the branch check (and deletion when `inputs.shouldDelete` is true) against GitHub. */
export const cleanBranches = (client: GitHubClient, inputs: Inputs, summaryFile?: string) =>
  Effect.gen(function* () {
    const data = yield* readRepositoryData(client, inputs.repository)
    const plan = classifyBranches(
      data.repositoryId,
      data.repositoryName,
      data.defaultBranch,
      data.refs,
      data.openBranches,
      inputs.keep,
    )

    const deleted: DeletableBranch[] = []
    const skippedOpen: DeletableBranch[] = []
    const notDeleted: NotDeletedBranch[] = []

    const finishSummary = (outcome: Outcome) =>
      Effect.gen(function* () {
        if (summaryFile !== undefined && summaryFile !== "") {
          yield* writeFile(summaryFile, formatSummary(outcome, inputs.shouldDelete))
        }
      })

    if (inputs.shouldDelete && plan.deletable.length > 0) {
      const [owner = "", name = ""] = inputs.repository.split("/")
      const freshOpen = yield* readOpenBranchesFrom(
        client,
        owner,
        name,
        plan.repositoryName.toLowerCase(),
        null,
        new Set(),
      )
      const toDelete: DeletableBranch[] = []
      for (const branch of plan.deletable) {
        if (freshOpen.has(branch.name)) skippedOpen.push(branch)
        else toDelete.push(branch)
      }

      for (let start = 0; start < toDelete.length; start += maxDeleteBatch) {
        const batch = toDelete.slice(start, start + maxDeleteBatch)
        const batchError = yield* sendDeleteUpdates(client, plan.repositoryId, batch).pipe(
          Effect.as<ApiError | undefined>(undefined),
          Effect.catch((error) => Effect.succeed(error)),
        )
        if (batchError === undefined) {
          deleted.push(...batch)
          continue
        }
        if (isFatalDeleteError(batchError)) {
          for (const branch of toDelete.slice(start)) {
            notDeleted.push({ branch, reason: batchError.message })
          }
          yield* finishSummary({
            deletable: plan.deletable,
            forReview: plan.forReview,
            deleted,
            skippedOpen,
            notDeleted,
          })
          return yield* failClean(`Could not delete branches: ${batchError.message}`)
        }
        if (batch.length === 1) {
          notDeleted.push({ branch: batch[0]!, reason: batchError.message })
          continue
        }
        for (let index = 0; index < batch.length; index++) {
          const branch = batch[index]!
          const singleError = yield* sendDeleteUpdates(client, plan.repositoryId, [branch]).pipe(
            Effect.as<ApiError | undefined>(undefined),
            Effect.catch((error) => Effect.succeed(error)),
          )
          if (singleError === undefined) {
            deleted.push(branch)
            continue
          }
          if (isFatalDeleteError(singleError)) {
            for (const remaining of batch.slice(index)) {
              notDeleted.push({ branch: remaining, reason: singleError.message })
            }
            for (const remaining of toDelete.slice(start + maxDeleteBatch)) {
              notDeleted.push({ branch: remaining, reason: singleError.message })
            }
            yield* finishSummary({
              deletable: plan.deletable,
              forReview: plan.forReview,
              deleted,
              skippedOpen,
              notDeleted,
            })
            return yield* failClean(`Could not delete branches: ${singleError.message}`)
          }
          notDeleted.push({ branch, reason: singleError.message })
        }
      }
    }

    const outcome: Outcome = {
      deletable: plan.deletable,
      forReview: plan.forReview,
      deleted,
      skippedOpen,
      notDeleted,
    }
    yield* finishSummary(outcome)

    if (inputs.shouldDelete) {
      for (const branch of deleted) {
        yield* Console.log(`Deleted ${cleanLogLine(branch.name)} (${branch.tipOid}).`)
      }
      yield* Console.log(
        `Deleted ${deleted.length} branch(es), kept ${skippedOpen.length} for open pull requests, could not delete ${notDeleted.length}, listed ${plan.forReview.length} for a person to judge.`,
      )
    } else {
      yield* Console.log(
        `Found ${plan.deletable.length} branch(es) ready to delete and ${plan.forReview.length} for a person to judge.`,
      )
    }

    return outcome
  })

/**
 * Checks and optionally deletes finished branches from the environment (see `readInputs`), writes
 * the summary to `GITHUB_STEP_SUMMARY`, and reports a failure with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* Console.log(`::add-mask::${inputs.token}`)
    yield* cleanBranches(makeClient(inputs), inputs, env["GITHUB_STEP_SUMMARY"])
  }).pipe(Effect.catch((error: Failure) => reportErrors([`${error._tag}: ${error.message}`])))
