import { afterEach, describe, expect, test } from "bun:test"

import { Effect, Schema } from "effect"

import { makeClient, makeGitHub } from "./github.ts"

interface Seen {
  readonly method: string
  readonly path: string
  readonly authorization: string | null
  readonly body: string
}

const servers: Array<{ stop: () => void }> = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop()
})

/** A local stand-in for api.github.com that records each request and answers from `routes`. */
const stub = (routes: (seen: Seen) => { status: number; body: unknown } | undefined) => {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const entry: Seen = {
        method: request.method,
        path: `${url.pathname}${url.search}`,
        authorization: request.headers.get("authorization"),
        body: await request.text(),
      }
      seen.push(entry)
      const answer = routes(entry) ?? { status: 404, body: { message: "Not Found" } }
      return Response.json(answer.body, { status: answer.status })
    },
  })
  servers.push(server)
  const options = {
    repository: "o/r",
    token: "secret-token",
    baseUrl: `http://127.0.0.1:${server.port}`,
  }
  const api = makeGitHub(options)
  const client = makeClient(options)
  return { api, client, seen }
}

const pull = (number: number) => ({
  number,
  state: "open",
  merged_at: null,
  merge_commit_sha: null,
  html_url: `https://github.com/o/r/pull/${number}`,
  user: { login: "someone" },
  head: { ref: `b${number}`, sha: "a".repeat(40), repo: { id: 1, full_name: "o/r" } },
  base: { ref: "dev", sha: "b".repeat(40), repo: { id: 1, full_name: "o/r" } },
})

describe("the GitHub client", () => {
  test("sends the token only as a bearer header and reads every page of open pull requests", async () => {
    const { api, seen } = stub(({ path }) => {
      if (path.endsWith("&page=1"))
        return { status: 200, body: Array.from({ length: 100 }, (_, i) => pull(i + 1)) }
      if (path.endsWith("&page=2")) return { status: 200, body: [pull(101)] }
      return undefined
    })

    const pulls = await Effect.runPromise(api.openPulls("dev"))

    expect(pulls).toHaveLength(101)
    expect(seen.map(({ path }) => path)).toEqual([
      "/repos/o/r/pulls?state=open&base=dev&per_page=100&page=1",
      "/repos/o/r/pulls?state=open&base=dev&per_page=100&page=2",
    ])
    expect(new Set(seen.map(({ authorization }) => authorization))).toEqual(
      new Set(["Bearer secret-token"]),
    )
    expect(seen.map(({ path }) => path).join("")).not.toContain("secret-token")
  })

  test("turns a failed request into an error that names the request and GitHub's message", async () => {
    const { api } = stub(() => ({ status: 403, body: { message: "Resource not accessible" } }))

    const error = await Effect.runPromise(Effect.flip(api.pull(5)))

    expect(error.status).toBe(403)
    expect(error.message).toContain("GET /pulls/5 failed: Resource not accessible")
  })

  test("refuses data that is not a pull request", async () => {
    const { api } = stub(() => ({ status: 200, body: { number: "five" } }))

    const error = await Effect.runPromise(Effect.flip(api.pull(5)))

    expect(error.message).toContain("unexpected data")
  })

  test("keeps only the merged pull requests of the recently closed ones", async () => {
    const merged = { ...pull(2), state: "closed", merged_at: "2026-12-01T00:00:00Z" }
    const { api } = stub(() => ({ status: 200, body: [pull(1), merged] }))

    const pulls = await Effect.runPromise(api.mergedPulls("dev"))

    expect(pulls.map(({ number }) => number)).toEqual([2])
  })

  test("posts a GraphQL query with its variables and decodes data", async () => {
    const { client, seen } = stub(() => ({
      status: 200,
      body: { data: { repository: { deleteBranchOnMerge: true } } },
    }))
    const schema = Schema.Struct({
      repository: Schema.Struct({ deleteBranchOnMerge: Schema.Boolean }),
    })

    const data = await Effect.runPromise(
      client.graphql(schema, "query($owner: String!) { repository { deleteBranchOnMerge } }", {
        owner: "o",
      }),
    )

    expect(data).toEqual({ repository: { deleteBranchOnMerge: true } })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.method).toBe("POST")
    expect(seen[0]?.path).toBe("/graphql")
    expect(seen[0]?.authorization).toBe("Bearer secret-token")
    expect(JSON.parse(seen[0]?.body ?? "{}")).toEqual({
      query: "query($owner: String!) { repository { deleteBranchOnMerge } }",
      variables: { owner: "o" },
    })
  })

  test("turns a GraphQL errors array into an error that names its message", async () => {
    const { client } = stub(() => ({
      status: 200,
      body: { data: null, errors: [{ message: "Field does not exist" }] },
    }))

    const error = await Effect.runPromise(
      Effect.flip(client.graphql(Schema.Unknown, "query { nope }")),
    )

    expect(error.message).toContain("POST /graphql failed: Field does not exist")
  })
})
