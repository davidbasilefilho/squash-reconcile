import { Effect, Option, Schema } from "effect"

import { ApiError, makeClient, open } from "../src/github.ts"

const ReleaseSchema = open({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  published_at: Schema.NullOr(Schema.String),
})

const RepositorySchema = open({ default_branch: Schema.String })

const PullNodeSchema = open({
  number: Schema.Int,
  state: Schema.String,
  mergeCommit: Schema.NullOr(open({ oid: Schema.String })),
})

const CommitNodeSchema = open({
  associatedPullRequests: Schema.optionalKey(
    Schema.NullOr(
      open({
        nodes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.NullOr(PullNodeSchema)))),
      }),
    ),
  ),
})

const BatchResponseSchema = open({
  repository: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
})

/** A merged pull request's merge commit id and number. */
export interface MergedPullRef {
  readonly number: number
  readonly mergeCommit: string
}

/** Merged pull request lookups resolved for a set of patch commits and pull request numbers. */
export interface MergedInfo {
  readonly commits: ReadonlyMap<string, ReadonlyArray<MergedPullRef>>
  readonly pulls: ReadonlyMap<number, MergedPullRef>
}

/** What `update-fork` reads from the original repository on GitHub; tests replace it with a stub. */
export interface UpstreamApi {
  /** The tag of the newest published release matching `pattern`, or undefined when none fits. */
  readonly latestRelease: (pattern: string) => Effect.Effect<string | undefined, ApiError>
  /** The default branch name of the original repository. */
  readonly defaultBranch: () => Effect.Effect<string, ApiError>
  /**
   * Resolves merged pull requests for the given fork commit ids and pull request numbers in the
   * original repository, batched up to 20 lookups per GraphQL request to stay under GitHub's
   * gateway timeout.
   */
  readonly mergedInfo: (
    commits: ReadonlyArray<string>,
    pullNumbers: ReadonlyArray<number>,
  ) => Effect.Effect<MergedInfo, ApiError>
}

/** How the upstream client reaches GitHub's REST and GraphQL APIs. */
export interface UpstreamOptions {
  readonly repository: string
  readonly token: string
  readonly baseUrl?: string
  readonly fetch?: typeof fetch
}

const pageSize = 100
const maxReleasePages = 5
const batchSize = 20
const fullSha = /^[0-9a-f]{40}$/

const mergedRefOf = (node: typeof PullNodeSchema.Type | null): MergedPullRef | undefined => {
  if (node === null || node.state !== "MERGED" || node.mergeCommit === null) return undefined
  return fullSha.test(node.mergeCommit.oid)
    ? { number: node.number, mergeCommit: node.mergeCommit.oid }
    : undefined
}

const decodeCommitRefs = (value: unknown): ReadonlyArray<MergedPullRef> => {
  const decoded = Schema.decodeUnknownOption(CommitNodeSchema)(value)
  if (Option.isNone(decoded)) return []
  const nodes = decoded.value.associatedPullRequests?.nodes
  if (nodes === undefined || nodes === null) return []
  const refs: MergedPullRef[] = []
  for (const node of nodes) {
    const ref = mergedRefOf(node)
    if (ref !== undefined) refs.push(ref)
  }
  return refs
}

const decodePullRef = (value: unknown): MergedPullRef | undefined => {
  const decoded = Schema.decodeUnknownOption(PullNodeSchema)(value)
  return Option.isNone(decoded) ? undefined : mergedRefOf(decoded.value)
}

/**
 * Reads metadata from the original repository through GitHub's REST and GraphQL APIs with
 * `makeClient` and the run's token, avoiding the shared unauthenticated rate limit on hosted
 * runners. The Git fetch of the original still runs without a token.
 */
export const makeUpstream = (options: UpstreamOptions): UpstreamApi => {
  const { get, graphql } = makeClient(options)
  const [owner = "", name = ""] = options.repository.split("/")

  return {
    latestRelease: (pattern) =>
      Effect.gen(function* () {
        const glob = new Bun.Glob(pattern)
        for (let page = 1; page <= maxReleasePages; page++) {
          const releases = yield* get(
            Schema.Array(ReleaseSchema),
            `/releases?per_page=${pageSize}&page=${page}`,
          )
          const match = releases.find((release) => !release.draft && glob.match(release.tag_name))
          if (match !== undefined) return match.tag_name
          if (releases.length < pageSize) break
        }
        return undefined
      }),
    defaultBranch: () => get(RepositorySchema, "").pipe(Effect.map((repo) => repo.default_branch)),
    mergedInfo: (commits, pullNumbers) =>
      Effect.gen(function* () {
        const uniqueCommits = [...new Set(commits.filter((oid) => fullSha.test(oid)))]
        const uniquePulls = [
          ...new Set(pullNumbers.filter((num) => Number.isSafeInteger(num) && num > 0)),
        ]
        const commitMap = new Map<string, ReadonlyArray<MergedPullRef>>()
        const pullMap = new Map<number, MergedPullRef>()

        const items: Array<
          | { readonly kind: "commit"; readonly oid: string }
          | { readonly kind: "pull"; readonly number: number }
        > = [
          ...uniqueCommits.map((oid) => ({ kind: "commit" as const, oid })),
          ...uniquePulls.map((number) => ({ kind: "pull" as const, number })),
        ]

        for (let offset = 0; offset < items.length; offset += batchSize) {
          const batch = items.slice(offset, offset + batchSize)
          const fields = batch.map((item, index) =>
            item.kind === "commit"
              ? `c${index}: object(oid: "${item.oid}") { ... on Commit { associatedPullRequests(first: 5) { nodes { number state mergeCommit { oid } } } } }`
              : `p${index}: pullRequest(number: ${item.number}) { number state mergeCommit { oid } }`,
          )
          const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`
          const data = yield* graphql(BatchResponseSchema, query, { owner, name })
          const repository = data.repository
          if (repository === null)
            return yield* new ApiError({
              detail: `GitHub answered /graphql without repository ${options.repository}`,
            })
          batch.forEach((item, index) => {
            if (item.kind === "commit") {
              commitMap.set(item.oid, decodeCommitRefs(repository[`c${index}`]))
            } else {
              const ref = decodePullRef(repository[`p${index}`])
              if (ref !== undefined) pullMap.set(item.number, ref)
            }
          })
        }

        return { commits: commitMap, pulls: pullMap }
      }),
  }
}
