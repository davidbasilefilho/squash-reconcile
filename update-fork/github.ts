import { Effect, Schema } from "effect"

import { type ApiError, makeClient, open } from "../src/github.ts"

const ReleaseSchema = open({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  published_at: Schema.NullOr(Schema.String),
})

const RepositorySchema = open({ default_branch: Schema.String })

const MergedPullSchema = open({
  number: Schema.Int,
  merged_at: Schema.NullOr(Schema.String),
  merge_commit_sha: Schema.NullOr(Schema.String),
  head: open({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.NullOr(open({ full_name: Schema.String })),
  }),
})

/** A merged pull request of the original that came from one of the fork's patch branches. */
export type UpstreamPull = typeof MergedPullSchema.Type

/** What `update-fork` reads from the original repository on GitHub; tests replace it with a stub. */
export interface UpstreamApi {
  /** The tag of the newest published release matching `pattern`, or undefined when none fits. */
  readonly latestRelease: (pattern: string) => Effect.Effect<string | undefined, ApiError>
  /** The default branch name of the original repository. */
  readonly defaultBranch: () => Effect.Effect<string, ApiError>
  /** Merged pull requests in the original opened from `forkOwner`/`forkRepo`'s `branch`. */
  readonly mergedPulls: (
    forkOwner: string,
    forkRepo: string,
    branch: string,
  ) => Effect.Effect<ReadonlyArray<UpstreamPull>, ApiError>
}

/** How the upstream client reaches GitHub's REST API. */
export interface UpstreamOptions {
  readonly repository: string
  readonly token: string
  readonly baseUrl?: string
  readonly fetch?: typeof fetch
}

const pageSize = 100
const maxReleasePages = 5
const maxPullPages = 2

/**
 * Reads metadata from the original repository through GitHub's REST API with `makeClient` and the
 * run's token, avoiding the shared unauthenticated rate limit on hosted runners. The Git fetch of
 * the original still runs without a token.
 */
export const makeUpstream = (options: UpstreamOptions): UpstreamApi => {
  const { get, paged } = makeClient(options)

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
    mergedPulls: (forkOwner, forkRepo, branch) => {
      const fullName = `${forkOwner}/${forkRepo}`.toLowerCase()
      const query = new URLSearchParams({
        state: "closed",
        sort: "updated",
        direction: "desc",
        head: `${forkOwner}:${branch}`,
      }).toString()
      return paged(MergedPullSchema, `/pulls?${query}`, maxPullPages).pipe(
        Effect.map((pulls) =>
          pulls.filter(
            (pull) =>
              pull.merged_at !== null &&
              pull.merge_commit_sha !== null &&
              pull.head.ref === branch &&
              pull.head.repo?.full_name.toLowerCase() === fullName,
          ),
        ),
      )
    },
  }
}
