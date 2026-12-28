import { Effect, Schema } from "effect"

import { ApiError, type GitHubClient, open, orAbsent } from "../src/github.ts"

const Target = open({ type: Schema.String, sha: Schema.String })
const TagRef = open({ ref: Schema.String, object: Target })
const TagObject = open({ object: Target })
const Commit = open({ committer: open({ date: Schema.String }) })
const Notes = open({ body: Schema.String })
const Asset = open({ name: Schema.String, state: Schema.String })
const CommitCountResponse = open({
  data: Schema.optionalKey(
    Schema.NullOr(
      open({
        repository: Schema.NullOr(
          open({
            object: Schema.NullOr(
              open({
                history: Schema.optionalKey(open({ totalCount: Schema.Int })),
              }),
            ),
          }),
        ),
      }),
    ),
  ),
  errors: Schema.optionalKey(Schema.Array(open({ message: Schema.String }))),
})

const ReleaseSchema = open({
  id: Schema.Int,
  tag_name: Schema.String,
  draft: Schema.Boolean,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  assets: Schema.Array(Asset),
})

/** The fields of a release the action reads. */
export type Release = typeof ReleaseSchema.Type

/** A tag and what it points at, which for an annotated tag is a tag object and not the commit. */
export interface Tag {
  readonly name: string
  readonly type: string
  readonly sha: string
}

/**
 * What the action asks GitHub to put in a release. It names no commit, because the release takes
 * the one its tag is on, and GitHub refuses the workflow's own token when it names a commit that
 * changes workflow files.
 */
export interface ReleaseFields {
  readonly tag_name: string
  readonly name: string
  readonly body: string
  readonly draft: boolean
  readonly prerelease: boolean
  readonly make_latest: "true" | "false"
}

const tagPath = "refs/tags/"

/** The requests about tags and releases, over the REST API. */
export const makeReleases = (client: GitHubClient) => ({
  /** Every tag that starts with `prefix`. GitHub answers with all of them at once. */
  tags: (prefix: string) =>
    client
      .get(
        Schema.Array(TagRef),
        `/git/matching-refs/tags/${prefix.split("/").map(encodeURIComponent).join("/")}`,
      )
      .pipe(
        Effect.map((refs) =>
          refs.map(({ ref, object }): Tag => ({ name: ref.slice(tagPath.length), ...object })),
        ),
      ),
  /** The commit a tag is on. */
  commitOf: (tag: Tag) =>
    tag.type === "tag"
      ? client.get(TagObject, `/git/tags/${tag.sha}`).pipe(Effect.map(({ object }) => object.sha))
      : Effect.succeed(tag.sha),
  /** Creates a tag on a commit. GitHub refuses when the tag exists. */
  createTag: (name: string, sha: string) =>
    client.send("POST", "/git/refs", { ref: `${tagPath}${name}`, sha }),
  /** When a commit was made. */
  commitTime: (sha: string) =>
    client.get(Commit, `/git/commits/${sha}`).pipe(
      Effect.map(({ committer }) => new Date(committer.date)),
      Effect.filterOrFail(
        (date) => !Number.isNaN(date.getTime()),
        () => new ApiError({ detail: `GitHub gave no time for the commit ${sha}` }),
      ),
    ),
  /** The published release of a tag, or undefined when there is none. */
  published: (tag: string) =>
    orAbsent(client.get(ReleaseSchema, `/releases/tags/${encodeURIComponent(tag)}`)),
  /** The drafts among the newest releases. */
  drafts: client
    .paged(ReleaseSchema, "/releases")
    .pipe(Effect.map((releases) => releases.filter(({ draft }) => draft))),
  /** The notes GitHub writes for a release, from what was merged since the tag `previous`. */
  writeNotes: (tag: string, commit: string, previous: string | undefined) =>
    client
      .write(Notes, "POST", "/releases/generate-notes", {
        tag_name: tag,
        target_commitish: commit,
        ...(previous === undefined ? {} : { previous_tag_name: previous }),
      })
      .pipe(Effect.map(({ body }) => body)),
  /** Creates a release. */
  create: (fields: ReleaseFields) => client.write(ReleaseSchema, "POST", "/releases", fields),
  /** Replaces the fields of a release. */
  update: (id: number, fields: ReleaseFields) =>
    client.write(ReleaseSchema, "PATCH", `/releases/${id}`, fields),
  /** Adds a file to a release. */
  upload: (id: number, name: string, file: Blob) =>
    client.upload(Asset, `/releases/${id}/assets?name=${encodeURIComponent(name)}`, file),
})

/** The requests about tags and releases. */
export type Releases = ReturnType<typeof makeReleases>

const commitCountQuery =
  "query($owner: String!, $name: String!, $oid: GitObjectID!) { repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit { history(first: 0) { totalCount } } } } }"

/**
 * The count of commits reachable from `sha` via GitHub's GraphQL API, without walking history page
 * by page. GitHub offers no first-parent count without walking every commit.
 */
export const commitCount = (repository: string, token: string, sha: string) =>
  Effect.gen(function* () {
    const [owner = "", name = ""] = repository.split("/")
    const answer = yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch("https://api.github.com/graphql", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ query: commitCountQuery, variables: { owner, name, oid: sha } }),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        })
        return { status: response.status, text: await response.text() }
      },
      catch: () => new ApiError({ detail: "POST /graphql could not reach GitHub" }),
    })
    if (answer.status < 200 || answer.status >= 300)
      return yield* new ApiError({
        detail: `POST /graphql failed: ${answer.text.slice(0, 300)}`,
        status: answer.status,
      })
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CommitCountResponse), {
      onExcessProperty: "error",
    })(answer.text).pipe(
      Effect.mapError(
        () => new ApiError({ detail: "GitHub answered POST /graphql with unexpected data" }),
      ),
    )
    const firstError = decoded.errors?.[0]?.message
    if (firstError !== undefined)
      return yield* new ApiError({ detail: `POST /graphql failed: ${firstError.slice(0, 300)}` })
    const count = decoded.data?.repository?.object?.history?.totalCount
    if (count === undefined || count < 1)
      return yield* new ApiError({ detail: `GitHub gave no commit count for the commit ${sha}` })
    return count
  })
