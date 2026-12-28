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
import { type ApiError, type GitHubClient, makeClient, open, orAbsent } from "../src/github.ts"
import { inlineCode } from "../src/markdown.ts"
import {
  type ActualRuleset,
  bypassActorsEqual,
  type DesiredSettings,
  type FileRef,
  formatPlanSummary,
  type JsonObject,
  mergeSettingsFile,
  parseFileRefs,
  planSettings,
  repositoryFieldMap,
  repositoryKeys,
  type RepositoryKey,
  rulesetPayload,
  type SettingsError,
} from "./settings.ts"

/** Applying settings failed or was refused before writing. */
export class ApplyError extends Data.TaggedError("ApplyError")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** Every way `apply-settings` can fail. */
export type Failure = ApplyError | ApiError | SettingsError | Usage

const failApply = (detail: string) => Effect.fail(new ApplyError({ detail }))

/** The checked inputs of a run. */
export interface Inputs {
  readonly repository: string
  readonly token: string
  readonly mode: "plan" | "apply"
  readonly files: ReadonlyArray<FileRef>
  readonly environment: string
  readonly approved: string
  readonly alwaysAsk: boolean
  readonly sha: string
  readonly ref: string
}

/** What a run produced as step outputs. */
export interface Outcome {
  readonly changes: boolean
  readonly approved: string
}

const digestShape = /^[0-9a-f]{64}$/
const commitShape = /^[0-9a-f]{40}$/

/**
 * Reads and checks the inputs from the environment set by `action.yml`: `SETTINGS_TOKEN`,
 * `SETTINGS_MODE`, `SETTINGS_FILES`, `SETTINGS_ENVIRONMENT`, `SETTINGS_APPROVED` and
 * `SETTINGS_ALWAYS_ASK`, plus `GITHUB_REPOSITORY`, `GITHUB_SHA` and `GITHUB_REF`.
 */
export const readInputs = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const usage = (detail: string) => Effect.fail(new Usage({ detail }))
    const input = (name: string) => (env[name] ?? "").trim()

    const mode = input("SETTINGS_MODE")
    if (mode !== "plan" && mode !== "apply")
      return yield* usage(`mode must be plan or apply, not ${JSON.stringify(mode)}`)

    const token = yield* readToken(
      env["SETTINGS_TOKEN"],
      "The token input is empty. Pass the workflow's token in plan, or the App token in apply",
    )
    const repository = yield* readRepository(env)
    const files = yield* parseFileRefs(env["SETTINGS_FILES"] ?? "")
    const environment = input("SETTINGS_ENVIRONMENT")
    if (environment === "" || environment.length > 255 || /[\p{Cc}]/u.test(environment))
      return yield* usage("environment must be a non-empty name of at most 255 characters")
    const alwaysAsk = yield* readFlag("always-ask", input("SETTINGS_ALWAYS_ASK"))
    const approved = input("SETTINGS_APPROVED")
    if (mode === "apply" && !digestShape.test(approved))
      return yield* usage("approved must be the 64-character digest output by plan")

    const sha = env["GITHUB_SHA"] ?? ""
    if (mode === "plan" && !commitShape.test(sha)) return yield* usage("GITHUB_SHA is not a commit")
    const ref = env["GITHUB_REF"] ?? ""
    if (mode === "apply") {
      if (!ref.startsWith("refs/heads/") || !isPlainBranch(ref.slice("refs/heads/".length)))
        return yield* usage("GITHUB_REF must be a branch (refs/heads/<name>) in apply mode")
    }

    return {
      repository,
      token,
      mode,
      files,
      environment,
      approved,
      alwaysAsk,
      sha,
      ref,
    } satisfies Inputs
  })

const FileContentSchema = open({
  type: Schema.Literal("file"),
  encoding: Schema.Literal("base64"),
  content: Schema.String,
})

const BranchSchema = open({
  name: Schema.String,
  commit: open({ sha: Schema.String }),
})

const ProtectionRuleSchema = open({
  type: Schema.String,
  reviewers: Schema.optionalKey(Schema.Array(open({ type: Schema.String }))),
})

const EnvironmentSchema = open({
  name: Schema.String,
  protection_rules: Schema.optionalKey(Schema.Array(ProtectionRuleSchema)),
  deployment_branch_policy: Schema.NullOr(
    open({
      protected_branches: Schema.Boolean,
      custom_branch_policies: Schema.Boolean,
    }),
  ),
})

const BranchPoliciesSchema = open({
  total_count: Schema.Number,
})

const RulesetSummarySchema = open({
  id: Schema.Number,
  name: Schema.String,
})

const RulesetDetailSchema = open({
  id: Schema.Number,
  name: Schema.String,
  target: Schema.optionalKey(Schema.String),
  enforcement: Schema.optionalKey(Schema.String),
  conditions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  rules: Schema.optionalKey(
    Schema.Array(
      open({
        type: Schema.String,
        parameters: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
  bypass_actors: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
})

const GraphQlRepositorySchema = Schema.Struct({
  repository: Schema.NullOr(
    open({
      mergeCommitAllowed: Schema.Boolean,
      squashMergeAllowed: Schema.Boolean,
      rebaseMergeAllowed: Schema.Boolean,
      squashMergeCommitTitle: Schema.String,
      squashMergeCommitMessage: Schema.String,
      mergeCommitTitle: Schema.String,
      mergeCommitMessage: Schema.String,
      autoMergeAllowed: Schema.Boolean,
      allowUpdateBranch: Schema.Boolean,
      deleteBranchOnMerge: Schema.Boolean,
      webCommitSignoffRequired: Schema.Boolean,
    }),
  ),
})

const repositorySettingsQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    squashMergeCommitTitle
    squashMergeCommitMessage
    mergeCommitTitle
    mergeCommitMessage
    autoMergeAllowed
    allowUpdateBranch
    deleteBranchOnMerge
    webCommitSignoffRequired
  }
}`

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/")

/** Checks that the approval environment exists, requires a reviewer, and limits its branches. */
const checkEnvironment = (client: GitHubClient, name: string) =>
  Effect.gen(function* () {
    const encoded = encodeURIComponent(name)
    const environment = yield* orAbsent(client.get(EnvironmentSchema, `/environments/${encoded}`))
    if (environment === undefined)
      return yield* failApply(
        `The environment ${JSON.stringify(name)} does not exist, so the approval would protect nothing`,
      )
    const hasReviewer = (environment.protection_rules ?? []).some(
      (rule) =>
        rule.type === "required_reviewers" &&
        rule.reviewers !== undefined &&
        rule.reviewers.length > 0,
    )
    if (!hasReviewer)
      return yield* failApply(
        `The environment ${JSON.stringify(name)} has no required reviewer, so the approval would protect nothing`,
      )
    const policy = environment.deployment_branch_policy
    if (policy === null || (!policy.protected_branches && !policy.custom_branch_policies))
      return yield* failApply(
        `The environment ${JSON.stringify(name)} does not limit its branches, so any branch could use the App key`,
      )
    if (policy.custom_branch_policies) {
      const policies = yield* client.get(
        BranchPoliciesSchema,
        `/environments/${encoded}/deployment-branch-policies`,
      )
      if (policies.total_count <= 0)
        return yield* failApply(
          `The environment ${JSON.stringify(name)} has no deployment branch policy configured`,
        )
    }
  })

const maxRemoteBytes = 1024 * 1024

/**
 * Fetches a pinned settings file from `raw.githubusercontent.com` without sending any token,
 * refusing redirects and bounding the response size.
 */
const fetchRemoteFile = (ref: Extract<FileRef, { kind: "remote" }>) =>
  Effect.gen(function* () {
    const url = `https://raw.githubusercontent.com/${ref.repository}/${ref.sha}/${encodePath(ref.path)}`
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(url, {
          method: "GET",
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        }),
      catch: () =>
        new ApplyError({ detail: `Could not reach raw.githubusercontent.com for ${ref.label}` }),
    })
    if (response.status === 404)
      return yield* failApply(`The settings file ${ref.label} was not found at ${ref.sha}`)
    if (response.status < 200 || response.status >= 300) {
      yield* Effect.tryPromise({
        try: async () => {
          await response.body?.cancel()
        },
        catch: () =>
          new ApplyError({ detail: `Could not read ${ref.label}: HTTP ${response.status}` }),
      })
      return yield* failApply(`Could not read ${ref.label}: HTTP ${response.status}`)
    }
    const contentLength = response.headers.get("content-length")
    if (
      contentLength !== null &&
      /^\d+$/.test(contentLength) &&
      Number(contentLength) > maxRemoteBytes
    ) {
      yield* Effect.tryPromise({
        try: async () => {
          await response.body?.cancel()
        },
        catch: () =>
          new ApplyError({
            detail: `The settings file ${ref.label} is larger than ${maxRemoteBytes} bytes`,
          }),
      })
      return yield* failApply(
        `The settings file ${ref.label} is larger than ${maxRemoteBytes} bytes`,
      )
    }
    const bytes = yield* Effect.tryPromise({
      try: async () => {
        if (response.body === null) return new Uint8Array(0)
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxRemoteBytes) {
            await reader.cancel()
            throw new Error("too large")
          }
          chunks.push(value)
        }
        const merged = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        return merged
      },
      catch: (error) =>
        new ApplyError({
          detail:
            error instanceof Error && error.message === "too large"
              ? `The settings file ${ref.label} is larger than ${maxRemoteBytes} bytes`
              : `Could not read ${ref.label}`,
        }),
    })
    return new TextDecoder("utf-8").decode(bytes)
  })

/** Reads and merges every configured settings file at `commit` (remote files use their own SHA). */
const loadDesiredSettings = (client: GitHubClient, refs: ReadonlyArray<FileRef>, commit: string) =>
  Effect.gen(function* () {
    let merged: DesiredSettings = { repository: {}, rulesets: [] }
    for (const ref of refs) {
      let text: string
      if (ref.kind === "remote") {
        text = yield* fetchRemoteFile(ref)
      } else {
        const found = yield* orAbsent(
          client.get(
            FileContentSchema,
            `/contents/${encodePath(ref.path)}?ref=${encodeURIComponent(commit)}`,
          ),
        )
        if (found === undefined)
          return yield* failApply(`The settings file ${ref.label} was not found at ${commit}`)
        text = Buffer.from(found.content, "base64").toString("utf8")
      }
      merged = yield* mergeSettingsFile(merged, text, ref.label)
    }
    return merged
  })

const readRepositorySettings = (client: GitHubClient, repository: string) =>
  Effect.gen(function* () {
    const [owner = "", name = ""] = repository.split("/")
    const answer = yield* client.graphql(GraphQlRepositorySchema, repositorySettingsQuery, {
      owner,
      name,
    })
    if (answer.repository === null)
      return yield* failApply(`Repository ${repository} was not found by GraphQL`)
    const result: Partial<Record<RepositoryKey, boolean | string>> = {}
    for (const key of repositoryKeys) {
      const value = answer.repository[repositoryFieldMap[key]]
      if (typeof value === "boolean" || typeof value === "string") result[key] = value
    }
    return result
  })

const readRepositoryRulesets = (client: GitHubClient) =>
  Effect.gen(function* () {
    const summaries = yield* client.paged(RulesetSummarySchema, "/rulesets?includes_parents=false")
    const seenNames = new Map<string, number>()
    const rulesets: ActualRuleset[] = []
    for (const summary of summaries) {
      if (seenNames.has(summary.name))
        return yield* failApply(
          `More than one repository ruleset is named ${JSON.stringify(summary.name)}; give each ruleset its own name`,
        )
      seenNames.set(summary.name, summary.id)
      const detail = yield* client.get(RulesetDetailSchema, `/rulesets/${summary.id}`)
      rulesets.push({
        id: detail.id,
        name: detail.name,
        ...(detail.target === undefined ? {} : { target: detail.target }),
        ...(detail.enforcement === undefined ? {} : { enforcement: detail.enforcement }),
        ...(detail.conditions === undefined ? {} : { conditions: detail.conditions as JsonObject }),
        ...(detail.rules === undefined
          ? {}
          : {
              rules: detail.rules.map((rule) => ({
                type: rule.type,
                ...(rule.parameters === undefined
                  ? {}
                  : { parameters: rule.parameters as JsonObject }),
              })),
            }),
        ...(detail.bypass_actors === undefined
          ? {}
          : { bypass_actors: detail.bypass_actors as ReadonlyArray<JsonObject> }),
      })
    }
    return rulesets
  })

const writeFile = (file: string, content: string, what: string) =>
  Effect.tryPromise({
    try: () => appendFile(file, content),
    catch: () => new ApplyError({ detail: `Could not write ${what}` }),
  })

const writeOutputs = (file: string, outcome: Outcome) =>
  writeFile(file, `changes=${outcome.changes}\napproved=${outcome.approved}\n`, "the step outputs")

const cleanLine = (text: string) => text.replace(/[\r\n\t\p{Cc}]+/gu, " ")

/** Runs `plan` or `apply` against GitHub and returns the step outputs. */
export const applySettings = (client: GitHubClient, inputs: Inputs, summaryFile?: string) =>
  Effect.gen(function* () {
    if (inputs.mode === "plan") {
      yield* checkEnvironment(client, inputs.environment)
      const desired = yield* loadDesiredSettings(client, inputs.files, inputs.sha)
      const actualRepo =
        Object.keys(desired.repository).length === 0
          ? {}
          : yield* readRepositorySettings(client, inputs.repository)
      const actualRulesets = yield* readRepositoryRulesets(client)
      const plan = planSettings(desired, actualRepo, actualRulesets)
      const summary = formatPlanSummary(plan, inputs.alwaysAsk)
      if (summaryFile !== undefined && summaryFile !== "")
        yield* writeFile(summaryFile, summary, "the run summary")
      const changes = plan.visibleChanges || inputs.alwaysAsk
      yield* Console.log(
        changes
          ? `Plan found changes to confirm (approved=${plan.digest}).`
          : "No changes are needed.",
      )
      return { changes, approved: plan.digest } satisfies Outcome
    }

    const branch = inputs.ref.slice("refs/heads/".length)
    const head = yield* client.get(BranchSchema, `/branches/${encodeURIComponent(branch)}`)
    const desired = yield* loadDesiredSettings(client, inputs.files, head.commit.sha)
    const actualRepo =
      Object.keys(desired.repository).length === 0
        ? {}
        : yield* readRepositorySettings(client, inputs.repository)
    const actualRulesets = yield* readRepositoryRulesets(client)
    const plan = planSettings(desired, actualRepo, actualRulesets)

    if (plan.digest !== inputs.approved)
      return yield* failApply(
        `The files or repository settings changed since the plan (approved ${inputs.approved}, current ${plan.digest}). Run plan again`,
      )

    const actualById = new Map<number, ActualRuleset>(
      actualRulesets.map((ruleset) => [ruleset.id, ruleset]),
    )

    const operations: Array<{
      readonly label: string
      readonly run: Effect.Effect<void, ApiError>
    }> = []

    if (plan.repoChanges.length > 0) {
      const body: Record<string, boolean | string> = {}
      for (const [key, value] of Object.entries(desired.repository)) {
        if (value !== undefined) body[key] = value
      }
      // GitHub requires the paired title whenever a commit message field is sent.
      const requiredPairs: ReadonlyArray<readonly [RepositoryKey, RepositoryKey]> = [
        ["squash_merge_commit_message", "squash_merge_commit_title"],
        ["merge_commit_message", "merge_commit_title"],
      ]
      for (const [messageKey, titleKey] of requiredPairs) {
        if (messageKey in body && !(titleKey in body)) {
          const currentTitle = actualRepo[titleKey]
          if (currentTitle !== undefined) body[titleKey] = currentTitle
        }
      }
      operations.push({
        label: `repository settings (${plan.repoChanges.map((c) => c.key).join(", ")})`,
        run: client.send("PATCH", "", body),
      })
    }

    for (const ruleset of plan.rulesetChanges) {
      if (ruleset.kind === "create") {
        operations.push({
          label: `create ruleset ${cleanLine(ruleset.name)}`,
          run: client.send("POST", "/rulesets", rulesetPayload(ruleset.spec)),
        })
      } else if (ruleset.kind === "update" && ruleset.existingId !== undefined) {
        operations.push({
          label: `update ruleset ${cleanLine(ruleset.name)}`,
          run: client.send("PUT", `/rulesets/${ruleset.existingId}`, rulesetPayload(ruleset.spec)),
        })
      } else if (
        ruleset.kind === "unchanged" &&
        ruleset.hasWantedBypass &&
        ruleset.existingId !== undefined
      ) {
        const existing = actualById.get(ruleset.existingId)
        const differs =
          existing?.bypass_actors === undefined ||
          !bypassActorsEqual(ruleset.wantedBypass, existing.bypass_actors)
        if (differs) {
          operations.push({
            label: `update ruleset ${cleanLine(ruleset.name)} (bypass list)`,
            run: client.send(
              "PUT",
              `/rulesets/${ruleset.existingId}`,
              rulesetPayload(ruleset.spec),
            ),
          })
        }
      }
    }

    const made: string[] = []
    for (let i = 0; i < operations.length; i++) {
      const operation = operations[i]!
      const failed = yield* operation.run.pipe(
        Effect.as<ApiError | undefined>(undefined),
        Effect.catch((error) => Effect.succeed(error)),
      )
      if (failed !== undefined) {
        const notMade = operations.slice(i + 1).map((pending) => pending.label)
        if (summaryFile !== undefined && summaryFile !== "") {
          const lines = [
            "## Repository settings apply failed",
            "",
            `- Failed: ${inlineCode(operation.label)} (${inlineCode(failed.message)})`,
            `- Made: ${made.length === 0 ? "none" : made.map(inlineCode).join(", ")}`,
            `- Not made: ${notMade.length === 0 ? "none" : notMade.map(inlineCode).join(", ")}`,
            "",
          ]
          yield* writeFile(summaryFile, `${lines.join("\n")}\n`, "the run summary")
        }
        return yield* failApply(
          `Failed to ${operation.label}: ${failed.message}. Made: ${
            made.length === 0 ? "none" : made.join("; ")
          }. Not made: ${notMade.length === 0 ? "none" : notMade.join("; ")}`,
        )
      }
      made.push(operation.label)
    }

    if (summaryFile !== undefined && summaryFile !== "") {
      const lines = [
        "## Repository settings applied",
        "",
        made.length === 0
          ? "No changes were needed."
          : made.map((item) => `- ${inlineCode(item)}`).join("\n"),
        "",
      ]
      yield* writeFile(summaryFile, `${lines.join("\n")}\n`, "the run summary")
    }
    yield* Console.log(
      made.length === 0 ? "No changes were needed." : `Applied: ${made.join("; ")}.`,
    )
    return { changes: made.length > 0, approved: plan.digest } satisfies Outcome
  })

/**
 * Applies or plans repository settings from the environment (see `readInputs`), writes outputs to
 * `GITHUB_OUTPUT` and summary to `GITHUB_STEP_SUMMARY`, and reports a failure with exit code 1.
 */
export const main = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const inputs = yield* readInputs(env)
    yield* Console.log(`::add-mask::${inputs.token}`)
    const outcome = yield* applySettings(makeClient(inputs), inputs, env["GITHUB_STEP_SUMMARY"])
    const output = env["GITHUB_OUTPUT"] ?? ""
    if (output !== "") yield* writeOutputs(output, outcome)
  }).pipe(Effect.catch((error: Failure) => reportErrors([`${error._tag}: ${error.message}`])))
