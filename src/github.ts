import { Data, Effect, Schema } from "effect"

/** A GitHub request failed, or its answer was not what the action expects. */
export class ApiError extends Data.TaggedError("ApiError")<{
  readonly detail: string
  readonly status?: number
}> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** A schema of the fields an action reads from an object, which may have others. */
export const open = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)])

const Repo = open({ id: Schema.Number, full_name: Schema.String })

const PullSchema = open({
  number: Schema.Int,
  state: Schema.String,
  merged_at: Schema.NullOr(Schema.String),
  merge_commit_sha: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  head: open({ ref: Schema.String, sha: Schema.String, repo: Schema.NullOr(Repo) }),
  base: open({ ref: Schema.String, sha: Schema.String, repo: Schema.NullOr(Repo) }),
})

/** The fields of a pull request the reconciler reads. */
export type Pull = typeof PullSchema.Type

const BranchSchema = open({ name: Schema.String, protected: Schema.Boolean })

const CommentSchema = open({ id: Schema.Number, body: Schema.NullOr(Schema.String) })

/** A comment on a pull request. */
export type Comment = typeof CommentSchema.Type

/** The GitHub operations the reconciler uses; tests replace it with a stub. */
export interface GitHubApi {
  /** The pull requests GitHub associates with a commit. */
  readonly commitPulls: (sha: string) => Effect.Effect<ReadonlyArray<Pull>, ApiError>
  /** Every open pull request into `base`. */
  readonly openPulls: (base: string) => Effect.Effect<ReadonlyArray<Pull>, ApiError>
  /** The most recently updated merged pull requests into `base`, newest first. */
  readonly mergedPulls: (base: string) => Effect.Effect<ReadonlyArray<Pull>, ApiError>
  /** One pull request. */
  readonly pull: (number: number) => Effect.Effect<Pull, ApiError>
  /** Whether a ruleset or branch protection guards a branch. */
  readonly isProtected: (branch: string) => Effect.Effect<boolean, ApiError>
  /** The comments on a pull request. */
  readonly comments: (number: number) => Effect.Effect<ReadonlyArray<Comment>, ApiError>
  /** Adds a comment to a pull request. */
  readonly comment: (number: number, body: string) => Effect.Effect<void, ApiError>
}

/** How the live client reaches GitHub. */
export interface GitHubOptions {
  readonly repository: string
  readonly token: string
  readonly baseUrl?: string | undefined
  readonly fetch?: typeof fetch | undefined
}

const pageSize = 100
const maxPages = 10

const GraphQlResponse = open({
  data: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(Schema.Array(open({ message: Schema.String }))),
})

/** What is sent with a request. */
interface Body {
  readonly type: string
  readonly data: string | Blob
}

/**
 * Sends requests about one repository to the REST and GraphQL APIs of GitHub and decodes the
 * answers. The token goes only in the Authorization header.
 */
export const makeClient = (options: GitHubOptions) => {
  const root = options.baseUrl ?? "https://api.github.com"
  const base = `${root}/repos/${options.repository}`
  const uploads = `${options.baseUrl ?? "https://uploads.github.com"}/repos/${options.repository}`
  const send = options.fetch ?? fetch

  const request = (method: string, origin: string, path: string, body?: Body, timeout = 20000) =>
    Effect.tryPromise({
      try: async () => {
        const response = await send(`${origin}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${options.token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body === undefined ? {} : { "Content-Type": body.type }),
          },
          ...(body === undefined ? {} : { body: body.data }),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(timeout),
        })
        const text = await response.text()
        return { status: response.status, text }
      },
      catch: () => new ApiError({ detail: `${method} ${path} could not reach GitHub` }),
    })

  const message = (text: string) => {
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === "object" && parsed !== null && "message" in parsed)
        return String((parsed as { message: unknown }).message).slice(0, 300)
    } catch {
      // Not JSON: fall through to the raw start of the body.
    }
    return text.slice(0, 300)
  }

  const decodeValue = <S extends Schema.Top>(schema: S, path: string, value: unknown) =>
    Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
      Effect.mapError(
        () => new ApiError({ detail: `GitHub answered ${path} with unexpected data` }),
      ),
    ) as Effect.Effect<S["Type"], ApiError, never>

  const decode = <S extends Schema.Top>(schema: S, path: string, text: string) =>
    decodeValue(Schema.fromJsonString(schema), path, text)

  const accepted = (method: string, path: string, answer: { status: number; text: string }) =>
    answer.status >= 200 && answer.status < 300
      ? Effect.succeed(answer.text)
      : Effect.fail(
          new ApiError({
            detail: `${method} ${path} failed: ${message(answer.text)}`,
            status: answer.status,
          }),
        )

  const expect2xx = (method: string, path: string, body?: unknown) =>
    request(
      method,
      base,
      path,
      body === undefined ? undefined : { type: "application/json", data: JSON.stringify(body) },
    ).pipe(Effect.flatMap((answer) => accepted(method, path, answer)))

  const get = <S extends Schema.Top>(schema: S, path: string) =>
    expect2xx("GET", path).pipe(Effect.flatMap((text) => decode(schema, path, text)))

  const write = <S extends Schema.Top>(schema: S, method: string, path: string, body: unknown) =>
    expect2xx(method, path, body).pipe(Effect.flatMap((text) => decode(schema, path, text)))

  const graphql = <S extends Schema.Top>(
    schema: S,
    queryText: string,
    variables?: Readonly<Record<string, unknown>>,
  ) =>
    request("POST", root, "/graphql", {
      type: "application/json",
      data: JSON.stringify(
        variables === undefined ? { query: queryText } : { query: queryText, variables },
      ),
    }).pipe(
      Effect.flatMap((answer) => accepted("POST", "/graphql", answer)),
      Effect.flatMap((text) => decode(GraphQlResponse, "/graphql", text)),
      Effect.flatMap((response) => {
        if (response.errors !== undefined && response.errors.length > 0)
          return Effect.fail(
            new ApiError({
              detail: `POST /graphql failed: ${response.errors
                .map(({ message: detail }) => detail)
                .join("; ")
                .slice(0, 300)}`,
            }),
          )
        if (response.data === undefined)
          return Effect.fail(
            new ApiError({ detail: "GitHub answered /graphql with unexpected data" }),
          )
        return decodeValue(schema, "/graphql", response.data)
      }),
    )

  // A release file can be large, so an upload has more time than other requests.
  const upload = <S extends Schema.Top>(schema: S, path: string, file: Blob) =>
    request("POST", uploads, path, { type: "application/octet-stream", data: file }, 600000).pipe(
      Effect.flatMap((answer) => accepted("POST", path, answer)),
      Effect.flatMap((text) => decode(schema, path, text)),
    )

  const paged = <S extends Schema.Top>(schema: S, path: string, limit = maxPages) =>
    Effect.gen(function* () {
      const items: Array<S["Type"]> = []
      const separator = path.includes("?") ? "&" : "?"
      for (let page = 1; page <= limit; page++) {
        const batch = yield* get(
          Schema.Array(schema),
          `${path}${separator}per_page=${pageSize}&page=${page}`,
        )
        items.push(...batch)
        if (batch.length < pageSize) break
      }
      return items
    })

  return {
    /** Sends a request whose answer is not read. */
    send: (method: string, path: string, body?: unknown) =>
      expect2xx(method, path, body).pipe(Effect.asVoid),
    /** Reads one answer. */
    get,
    /** Reads every page of a list, up to `limit` pages. */
    paged,
    /** Sends a change and reads the answer. */
    write,
    /** Sends a GraphQL query or mutation and decodes its `data`. */
    graphql,
    /** Sends a file to the host GitHub has for uploads, and reads the answer. */
    upload,
  }
}

/** The requests about one repository, for the actions to build their own on. */
export type GitHubClient = ReturnType<typeof makeClient>

/** What `request` reads, or undefined when GitHub answers that there is no such thing (404). */
export const orAbsent = <A>(request: Effect.Effect<A, ApiError>) =>
  request.pipe(
    Effect.catch((error) =>
      error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  )

const query = (parameters: Record<string, string>) =>
  `?${new URLSearchParams(parameters).toString()}`

/** The GitHub operations of the reconciler, over the REST API. */
export const makeGitHub = (options: GitHubOptions): GitHubApi => {
  const { get, paged, send } = makeClient(options)
  return {
    commitPulls: (sha) => paged(PullSchema, `/commits/${sha}/pulls`, 2),
    openPulls: (target) => paged(PullSchema, `/pulls${query({ state: "open", base: target })}`),
    mergedPulls: (target) =>
      get(
        Schema.Array(PullSchema),
        `/pulls${query({ state: "closed", base: target, sort: "updated", direction: "desc", per_page: String(pageSize) })}`,
      ).pipe(Effect.map((pulls) => pulls.filter((pull) => pull.merged_at !== null))),
    pull: (number) => get(PullSchema, `/pulls/${number}`),
    isProtected: (branch) =>
      get(BranchSchema, `/branches/${encodeURIComponent(branch)}`).pipe(
        Effect.map((found) => found.protected),
      ),
    comments: (number) => paged(CommentSchema, `/issues/${number}/comments`),
    comment: (number, body) => send("POST", `/issues/${number}/comments`, { body }),
  }
}
