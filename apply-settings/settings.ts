import { Data, Effect, Schema } from "effect"

import { Usage } from "../src/action.ts"
import { inlineCode } from "../src/markdown.ts"

/** A settings file cannot be parsed or breaks the rules of GitHub's settings schema. */
export class SettingsError extends Data.TaggedError("SettingsError")<{ readonly detail: string }> {
  /** The description shown to the user. */
  override get message() {
    return this.detail
  }
}

/** A plain JSON object. */
export type JsonObject = Readonly<Record<string, unknown>>

/** A reference to a settings file, either in this repository or pinned in a public one. */
export type FileRef =
  | { readonly kind: "local"; readonly path: string; readonly label: string }
  | {
      readonly kind: "remote"
      readonly repository: string
      readonly path: string
      readonly sha: string
      readonly label: string
    }

/** The REST key of each managed repository setting and its GraphQL field name. */
export const repositoryFieldMap = {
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

/** A REST key of a managed repository setting. */
export type RepositoryKey = keyof typeof repositoryFieldMap

/** The GraphQL field name of a managed repository setting. */
export type GraphQlRepositoryKey = (typeof repositoryFieldMap)[RepositoryKey]

/** The REST keys of repository settings accepted by the action. */
export const repositoryKeys = Object.keys(repositoryFieldMap) as ReadonlyArray<RepositoryKey>

const repositorySchemas: Readonly<Record<RepositoryKey, Schema.Codec<boolean | string>>> = {
  allow_merge_commit: Schema.Boolean,
  allow_squash_merge: Schema.Boolean,
  allow_rebase_merge: Schema.Boolean,
  squash_merge_commit_title: Schema.Literals(["PR_TITLE", "COMMIT_OR_PR_TITLE"]),
  squash_merge_commit_message: Schema.Literals(["PR_BODY", "COMMIT_MESSAGES", "BLANK"]),
  merge_commit_title: Schema.Literals(["PR_TITLE", "MERGE_MESSAGE"]),
  merge_commit_message: Schema.Literals(["PR_BODY", "PR_TITLE", "BLANK"]),
  allow_auto_merge: Schema.Boolean,
  allow_update_branch: Schema.Boolean,
  delete_branch_on_merge: Schema.Boolean,
  web_commit_signoff_required: Schema.Boolean,
}

const topLevelKeys = new Set(["repository", "rulesets"])
const repositoryKeySet = new Set<string>(repositoryKeys)

/** Writable fields of a GitHub repository ruleset in the REST API. */
export const rulesetWritableKeys = [
  "name",
  "target",
  "enforcement",
  "conditions",
  "rules",
  "bypass_actors",
] as const

const rulesetWritableKeySet = new Set<string>(rulesetWritableKeys)

/** Read-only fields GitHub includes when exporting a ruleset; accepted in files and ignored. */
const rulesetReadOnlyKeys = new Set([
  "id",
  "node_id",
  "source_type",
  "source",
  "created_at",
  "updated_at",
  "_links",
  "current_user_can_bypass",
])

const rulesetKeySet = new Set([...rulesetWritableKeySet, ...rulesetReadOnlyKeys])

/** A validated ruleset entry carrying only writable REST API fields. */
export interface RulesetSpec {
  readonly name: string
  readonly target?: "branch" | "tag" | "push" | undefined
  readonly enforcement?: "active" | "disabled" | "evaluate" | undefined
  readonly conditions?: JsonObject | undefined
  readonly rules?: ReadonlyArray<RuleSpec> | undefined
  readonly bypass_actors?: ReadonlyArray<JsonObject> | undefined
}

/** A single rule object inside a ruleset. */
export interface RuleSpec {
  readonly type: string
  readonly parameters?: JsonObject | undefined
}

/** The merged settings described by all files in order. */
export interface DesiredSettings {
  readonly repository: Partial<Record<RepositoryKey, boolean | string>>
  readonly rulesets: ReadonlyArray<RulesetSpec>
}

/** One repository setting difference between the files and GitHub. */
export interface RepoChange {
  readonly key: RepositoryKey
  readonly from: boolean | string | undefined
  readonly to: boolean | string
}

/** One visible value difference inside a ruleset, ready for the plan summary. */
export interface FieldDiff {
  readonly path: string
  readonly from: unknown
  readonly to: unknown
}

/** One value of a ruleset, with the dotted path that leads to it. */
export interface Leaf {
  readonly path: string
  readonly value: unknown
}

/** A rule change inside a ruleset. */
export interface RuleDiff {
  readonly gained: ReadonlyArray<RuleSpec>
  readonly lost: ReadonlyArray<RuleSpec>
  readonly changed: ReadonlyArray<FieldDiff>
  /** What GitHub has in the rules and conditions and the files do not name. */
  readonly unnamed: ReadonlyArray<Leaf>
}

/** The planned state of one ruleset named in the files. */
export interface RulesetChange {
  readonly name: string
  readonly kind: "create" | "update" | "unchanged"
  readonly existingId?: number | undefined
  readonly fieldDiffs: ReadonlyArray<FieldDiff>
  readonly ruleDiff: RuleDiff
  readonly hasWantedBypass: boolean
  readonly wantedBypass: ReadonlyArray<JsonObject>
  readonly spec: RulesetSpec
}

/** The full comparison between desired settings and visible GitHub state. */
export interface SettingsPlan {
  readonly repoChanges: ReadonlyArray<RepoChange>
  readonly rulesetChanges: ReadonlyArray<RulesetChange>
  readonly unmanagedRulesets: ReadonlyArray<string>
  readonly visibleChanges: boolean
  readonly digest: string
}

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const failSettings = (detail: string) => Effect.fail(new SettingsError({ detail }))

const isSafePath = (path: string) =>
  path !== "" &&
  path.length <= 500 &&
  !path.startsWith("/") &&
  !/[\p{Cc}]/u.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..")

const repoPart = /^[A-Za-z0-9_.-]+$/
const commitSha = /^[0-9a-f]{40}$/

/**
 * Parses the `files` input lines into local paths or pinned public repository references
 * (`owner/repo/path@<full commit SHA>`). Rejects traversal, control characters and unpinned refs.
 */
export const parseFileRefs = (raw: string) =>
  Effect.gen(function* () {
    const lines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
    if (lines.length === 0)
      return yield* Effect.fail(new Usage({ detail: "files must name at least one settings file" }))
    const refs: FileRef[] = []
    for (const line of lines) {
      if (line.includes("@")) {
        const at = line.lastIndexOf("@")
        const target = line.slice(0, at)
        const sha = line.slice(at + 1)
        const parts = target.split("/")
        const owner = parts[0] ?? ""
        const repo = parts[1] ?? ""
        const path = parts.slice(2).join("/")
        if (
          parts.length < 3 ||
          !repoPart.test(owner) ||
          !repoPart.test(repo) ||
          /^\.+$/.test(owner) ||
          /^\.+$/.test(repo) ||
          !isSafePath(path) ||
          !commitSha.test(sha)
        )
          return yield* Effect.fail(
            new Usage({
              detail: `files entry ${JSON.stringify(line)} must be a path or owner/repo/path@<40-character commit SHA>`,
            }),
          )
        refs.push({ kind: "remote", repository: `${owner}/${repo}`, path, sha, label: line })
      } else {
        if (!isSafePath(line))
          return yield* Effect.fail(
            new Usage({
              detail: `files entry ${JSON.stringify(line)} must be a relative path inside the repository`,
            }),
          )
        refs.push({ kind: "local", path: line, label: line })
      }
    }
    return refs
  })

const checkKeys = (object: JsonObject, allowed: ReadonlySet<string>, where: string) => {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) return failSettings(`${where} has unknown key ${JSON.stringify(key)}`)
  }
  return Effect.void
}

const RulesetTarget = Schema.Literals(["branch", "tag", "push"])
const RulesetEnforcement = Schema.Literals(["active", "disabled", "evaluate"])

const parseRule = (value: unknown, where: string) =>
  Effect.gen(function* () {
    if (!isRecord(value)) return yield* failSettings(`${where} must be an object`)
    yield* checkKeys(value, new Set(["type", "parameters"]), where)
    const type = value["type"]
    if (typeof type !== "string" || type.trim() === "")
      return yield* failSettings(`${where} must have a non-empty string "type"`)
    const parameters = value["parameters"]
    if (parameters !== undefined && !isRecord(parameters))
      return yield* failSettings(`${where}.parameters must be an object`)
    return {
      type,
      ...(parameters === undefined ? {} : { parameters }),
    } satisfies RuleSpec
  })

const parseRuleset = (value: unknown, where: string) =>
  Effect.gen(function* () {
    if (!isRecord(value)) return yield* failSettings(`${where} must be an object`)
    yield* checkKeys(value, rulesetKeySet, where)
    const name = value["name"]
    if (typeof name !== "string" || name.trim() === "")
      return yield* failSettings(`${where} must have a non-empty string "name"`)

    let target: RulesetSpec["target"]
    if (value["target"] !== undefined) {
      target = yield* Schema.decodeUnknownEffect(RulesetTarget)(value["target"]).pipe(
        Effect.mapError(
          () =>
            new SettingsError({
              detail: `${where}.target must be branch, tag or push`,
            }),
        ),
      )
    }

    let enforcement: RulesetSpec["enforcement"]
    if (value["enforcement"] !== undefined) {
      enforcement = yield* Schema.decodeUnknownEffect(RulesetEnforcement)(
        value["enforcement"],
      ).pipe(
        Effect.mapError(
          () =>
            new SettingsError({
              detail: `${where}.enforcement must be active, disabled or evaluate`,
            }),
        ),
      )
    }

    let conditions: JsonObject | undefined
    if (value["conditions"] !== undefined) {
      if (!isRecord(value["conditions"]))
        return yield* failSettings(`${where}.conditions must be an object`)
      conditions = value["conditions"]
    }

    let rules: RuleSpec[] | undefined
    if (value["rules"] !== undefined) {
      if (!Array.isArray(value["rules"]))
        return yield* failSettings(`${where}.rules must be an array`)
      rules = []
      for (let i = 0; i < value["rules"].length; i++) {
        rules.push(yield* parseRule(value["rules"][i], `${where}.rules[${i}]`))
      }
    }

    let bypassActors: JsonObject[] | undefined
    if (value["bypass_actors"] !== undefined) {
      if (!Array.isArray(value["bypass_actors"]))
        return yield* failSettings(`${where}.bypass_actors must be an array`)
      bypassActors = []
      for (let i = 0; i < value["bypass_actors"].length; i++) {
        const actor = value["bypass_actors"][i]
        if (!isRecord(actor))
          return yield* failSettings(`${where}.bypass_actors[${i}] must be an object`)
        yield* checkKeys(
          actor,
          new Set(["actor_id", "actor_type", "bypass_mode"]),
          `${where}.bypass_actors[${i}]`,
        )
        bypassActors.push(actor)
      }
    }

    return {
      name,
      ...(target === undefined ? {} : { target }),
      ...(enforcement === undefined ? {} : { enforcement }),
      ...(conditions === undefined ? {} : { conditions }),
      ...(rules === undefined ? {} : { rules }),
      ...(bypassActors === undefined ? {} : { bypass_actors: bypassActors }),
    } satisfies RulesetSpec
  })

/**
 * Decodes one JSON settings file and merges it onto `previous`. Rejects unknown keys by name. A
 * `null` value for a key of `repository` removes that key; `null` for `repository` or `rulesets`
 * clears the earlier entries; a ruleset with the same `name` replaces the earlier one.
 */
export const mergeSettingsFile = (previous: DesiredSettings, text: string, label: string) =>
  Effect.gen(function* () {
    const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
      text,
    ).pipe(Effect.mapError(() => new SettingsError({ detail: `${label} is not valid JSON` })))
    if (!isRecord(parsed)) return yield* failSettings(`${label} must be a JSON object`)
    yield* checkKeys(parsed, topLevelKeys, label)

    const repository: Partial<Record<RepositoryKey, boolean | string>> = { ...previous.repository }
    if ("repository" in parsed) {
      const repoSection = parsed["repository"]
      if (repoSection === null) {
        for (const key of repositoryKeys) delete repository[key]
      } else {
        if (!isRecord(repoSection))
          return yield* failSettings(`${label}.repository must be an object or null`)
        yield* checkKeys(repoSection, repositoryKeySet, `${label}.repository`)
        for (const [key, value] of Object.entries(repoSection)) {
          const repoKey = key as RepositoryKey
          if (value === null) {
            delete repository[repoKey]
          } else {
            const decoded = yield* Schema.decodeUnknownEffect(repositorySchemas[repoKey])(
              value,
            ).pipe(
              Effect.mapError(
                () =>
                  new SettingsError({
                    detail: `${label}.repository.${key} has an invalid value`,
                  }),
              ),
            )
            repository[repoKey] = decoded
          }
        }
      }
    }

    const rulesets = new Map<string, RulesetSpec>(
      previous.rulesets.map((ruleset) => [ruleset.name, ruleset]),
    )
    if ("rulesets" in parsed) {
      const list = parsed["rulesets"]
      if (list === null) {
        rulesets.clear()
      } else {
        if (!Array.isArray(list))
          return yield* failSettings(`${label}.rulesets must be an array or null`)
        for (let i = 0; i < list.length; i++) {
          const ruleset = yield* parseRuleset(list[i], `${label}.rulesets[${i}]`)
          rulesets.set(ruleset.name, ruleset)
        }
      }
    }

    return {
      repository,
      rulesets: [...rulesets.values()],
    } satisfies DesiredSettings
  })

/** Converts a ruleset specification into the JSON payload sent to GitHub's REST API. */
export const rulesetPayload = (spec: RulesetSpec): JsonObject => {
  const payload: Record<string, unknown> = { name: spec.name }
  if (spec.target !== undefined) payload["target"] = spec.target
  if (spec.enforcement !== undefined) payload["enforcement"] = spec.enforcement
  if (spec.conditions !== undefined) payload["conditions"] = spec.conditions
  if (spec.rules !== undefined) payload["rules"] = spec.rules
  if (spec.bypass_actors !== undefined) payload["bypass_actors"] = spec.bypass_actors
  return payload
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Recursively sorts object keys and array elements so semantically equal JSON structures produce
 * the same serialized string regardless of property or list order.
 */
export const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const items = value.map(canonicalize)
    return items.sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b)))
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort(compareText)) {
      const entry = value[key]
      if (entry !== undefined) sorted[key] = canonicalize(entry)
    }
    return sorted
  }
  return value
}

const canonicalJson = (value: unknown) => JSON.stringify(canonicalize(value))

/** Builds a recursive key mask from an array of wanted objects for projecting actual elements. */
const mergeShape = (target: Record<string, unknown>, source: JsonObject) => {
  for (const [key, value] of Object.entries(source)) {
    if (isRecord(value)) {
      const current = isRecord(target[key]) ? { ...(target[key] as JsonObject) } : {}
      mergeShape(current, value)
      target[key] = current
    } else if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) {
      const existing = target[key]
      const current =
        Array.isArray(existing) && isRecord(existing[0]) ? { ...(existing[0] as JsonObject) } : {}
      for (const item of value) mergeShape(current, item)
      target[key] = [current]
    } else if (!(key in target)) {
      target[key] = true
    }
  }
}

/**
 * Projects `actual` onto only the keys named in `template`, so defaults and metadata added by
 * GitHub do not count as differences or enter the approval digest.
 */
const projectOnto = (template: unknown, actual: unknown): unknown => {
  if (isRecord(template)) {
    if (!isRecord(actual)) return actual
    const result: Record<string, unknown> = {}
    for (const [key, childTemplate] of Object.entries(template)) {
      if (key in actual) result[key] = projectOnto(childTemplate, actual[key])
    }
    return canonicalize(result)
  }
  if (Array.isArray(template)) {
    if (!Array.isArray(actual)) return actual
    if (template.length > 0 && template.every(isRecord)) {
      const shape: Record<string, unknown> = {}
      for (const item of template) mergeShape(shape, item)
      return canonicalize(actual.map((item) => projectOnto(shape, item)))
    }
    return canonicalize(actual)
  }
  return canonicalize(actual)
}

/**
 * Lists every value of `actual` that `template` does not name, at any depth. GitHub replaces rules
 * and conditions whole, so an update would lose these. An item of a list is named by the part of it
 * that the files have. An empty list and `null` hold nothing to lose.
 */
const unnamedIn = (path: string, template: unknown, actual: unknown, out: Leaf[]) => {
  if (isRecord(template) && isRecord(actual)) {
    for (const key of Object.keys(actual).sort(compareText)) {
      const value = actual[key]
      if (key in template) unnamedIn(`${path}.${key}`, template[key], value, out)
      else if (
        value !== undefined &&
        value !== null &&
        !(Array.isArray(value) && value.length === 0)
      )
        out.push({ path: `${path}.${key}`, value })
    }
    return
  }
  if (
    Array.isArray(template) &&
    Array.isArray(actual) &&
    template.length > 0 &&
    template.every(isRecord)
  ) {
    const shape: Record<string, unknown> = {}
    for (const item of template) mergeShape(shape, item)
    for (const item of actual)
      unnamedIn(`${path}[${canonicalJson(projectOnto(shape, item))}]`, shape, item, out)
  }
}

/** Compares two bypass actor lists without caring about order or GitHub-added keys. */
export const bypassActorsEqual = (
  wanted: ReadonlyArray<JsonObject>,
  actual: ReadonlyArray<JsonObject>,
): boolean => canonicalJson(wanted) === canonicalJson(projectOnto(wanted, actual))

/** A ruleset as read from GitHub's REST API. */
export interface ActualRuleset {
  readonly id: number
  readonly name: string
  readonly target?: string | undefined
  readonly enforcement?: string | undefined
  readonly conditions?: JsonObject | undefined
  readonly rules?: ReadonlyArray<RuleSpec> | undefined
  readonly bypass_actors?: ReadonlyArray<JsonObject> | undefined
}

const diffProjected = (path: string, wanted: unknown, actual: unknown, out: FieldDiff[]) => {
  if (canonicalJson(wanted) === canonicalJson(actual)) return
  if (isRecord(wanted) && isRecord(actual)) {
    const keys = [...new Set([...Object.keys(wanted), ...Object.keys(actual)])].sort(compareText)
    for (const key of keys) {
      diffProjected(path === "" ? key : `${path}.${key}`, wanted[key], actual[key], out)
    }
    return
  }
  out.push({ path, from: actual, to: wanted })
}

const flattenLeaves = (prefix: string, value: unknown, out: Leaf[]) => {
  if (isRecord(value)) {
    const keys = Object.keys(value).sort(compareText)
    if (keys.length === 0) return
    for (const key of keys) {
      flattenLeaves(prefix === "" ? key : `${prefix}.${key}`, value[key], out)
    }
    return
  }
  out.push({ path: prefix, value })
}

const compareRules = (
  wantedRules: ReadonlyArray<RuleSpec>,
  actualRules: ReadonlyArray<RuleSpec>,
): { readonly diff: RuleDiff; readonly projectedActual: ReadonlyArray<unknown> } => {
  const group = (list: ReadonlyArray<RuleSpec>) => {
    const map = new Map<string, RuleSpec[]>()
    for (const rule of list) {
      const bucket = map.get(rule.type)
      if (bucket === undefined) map.set(rule.type, [rule])
      else bucket.push(rule)
    }
    return map
  }
  const wantedByType = group(wantedRules)
  const actualByType = group(actualRules)

  const gained: RuleSpec[] = []
  const lost: RuleSpec[] = []
  const changed: FieldDiff[] = []
  const unnamed: Leaf[] = []
  const projectedActual: unknown[] = []

  for (const type of [...wantedByType.keys()].sort(compareText)) {
    const wantedGroup = wantedByType.get(type) ?? []
    const actualGroup = actualByType.get(type)
    if (actualGroup === undefined) {
      gained.push(...wantedGroup)
      continue
    }
    const wantedShapes = wantedGroup.map((rule) =>
      rule.parameters === undefined ? { type } : { type, parameters: rule.parameters },
    )
    const wantedTemplate: Record<string, unknown> = {}
    for (const item of wantedShapes) mergeShape(wantedTemplate, item)
    const actualProjected = actualGroup.map((rule) => {
      const shape = rule.parameters === undefined ? { type } : { type, parameters: rule.parameters }
      return projectOnto(wantedTemplate, shape)
    })
    projectedActual.push(...actualProjected)
    // A rule is written whole, so what only GitHub has would be lost without a word.
    for (const rule of actualGroup)
      unnamedIn(type, wantedTemplate["parameters"] ?? {}, rule.parameters ?? {}, unnamed)
    if (canonicalJson(wantedShapes) !== canonicalJson(actualProjected)) {
      if (wantedGroup.length === 1 && actualProjected.length === 1) {
        const wantedParams = wantedGroup[0]?.parameters ?? {}
        const actualParamsRaw = (actualProjected[0] as JsonObject | undefined)?.["parameters"]
        const actualParams = isRecord(actualParamsRaw) ? actualParamsRaw : {}
        diffProjected(type, wantedParams, actualParams, changed)
      } else {
        changed.push({ path: type, from: actualProjected, to: wantedShapes })
      }
    }
  }

  for (const type of [...actualByType.keys()].sort(compareText)) {
    if (!wantedByType.has(type)) {
      for (const rule of actualByType.get(type) ?? []) {
        lost.push(rule)
        projectedActual.push(
          rule.parameters === undefined
            ? { type }
            : { type, parameters: canonicalize(rule.parameters) },
        )
      }
    }
  }

  return {
    diff: { gained, lost, changed, unnamed },
    projectedActual: canonicalize([...projectedActual, ...unnamed]) as ReadonlyArray<unknown>,
  }
}

/**
 * Computes the differences between `desired` and the visible GitHub state, along with the SHA-256
 * digest over the full desired settings and only the visible present values compared.
 */
export const planSettings = (
  desired: DesiredSettings,
  actualRepo: Partial<Record<RepositoryKey, boolean | string>>,
  actualRulesets: ReadonlyArray<ActualRuleset>,
): SettingsPlan => {
  const repoKeys = (Object.keys(desired.repository) as RepositoryKey[]).sort(compareText)
  const repoChanges: RepoChange[] = []
  const repoWanted: Record<string, unknown> = {}
  const repoActual: Record<string, unknown> = {}

  for (const key of repoKeys) {
    const wanted = desired.repository[key]
    if (wanted === undefined) continue
    const actual = actualRepo[key]
    repoWanted[key] = wanted
    repoActual[key] = actual ?? null
    if (actual !== wanted) repoChanges.push({ key, from: actual, to: wanted })
  }

  const byName = new Map<string, ActualRuleset>(
    actualRulesets.map((ruleset) => [ruleset.name, ruleset]),
  )
  const wantedNames = new Set(desired.rulesets.map((ruleset) => ruleset.name))
  const unmanagedRulesets = actualRulesets
    .map((ruleset) => ruleset.name)
    .filter((name) => !wantedNames.has(name))
    .sort(compareText)

  const rulesetChanges: RulesetChange[] = []
  const digestRulesets: unknown[] = []

  for (const spec of [...desired.rulesets].sort((a, b) => compareText(a.name, b.name))) {
    const existing = byName.get(spec.name)
    const wantedBypass = spec.bypass_actors ?? []
    const hasWantedBypass = spec.bypass_actors !== undefined
    const wantedDigestEntry = canonicalize(rulesetPayload(spec))

    if (existing === undefined) {
      const ruleDiff: RuleDiff = {
        gained:
          spec.rules === undefined
            ? []
            : [...spec.rules].sort((a, b) => compareText(a.type, b.type)),
        lost: [],
        changed: [],
        unnamed: [],
      }
      const fieldDiffs: FieldDiff[] = []
      if (spec.target !== undefined)
        fieldDiffs.push({ path: "target", from: undefined, to: spec.target })
      if (spec.enforcement !== undefined)
        fieldDiffs.push({ path: "enforcement", from: undefined, to: spec.enforcement })
      if (spec.conditions !== undefined) {
        const leaves: Leaf[] = []
        flattenLeaves("conditions", spec.conditions, leaves)
        for (const leaf of leaves)
          fieldDiffs.push({ path: leaf.path, from: undefined, to: leaf.value })
      }
      rulesetChanges.push({
        name: spec.name,
        kind: "create",
        fieldDiffs,
        ruleDiff,
        hasWantedBypass,
        wantedBypass,
        spec,
      })
      digestRulesets.push({ name: spec.name, wanted: wantedDigestEntry, actual: null })
      continue
    }

    const fieldDiffs: FieldDiff[] = []
    const actualVisible: Record<string, unknown> = { name: existing.name }
    if (spec.target !== undefined) {
      actualVisible["target"] = existing.target ?? null
      if (existing.target !== spec.target)
        fieldDiffs.push({ path: "target", from: existing.target, to: spec.target })
    }
    if (spec.enforcement !== undefined) {
      actualVisible["enforcement"] = existing.enforcement ?? null
      if (existing.enforcement !== spec.enforcement)
        fieldDiffs.push({ path: "enforcement", from: existing.enforcement, to: spec.enforcement })
    }
    if (spec.conditions !== undefined) {
      const projected = projectOnto(spec.conditions, existing.conditions ?? null)
      actualVisible["conditions"] = projected
      diffProjected("conditions", spec.conditions, projected, fieldDiffs)
    }
    const unnamedConditions: Leaf[] = []
    unnamedIn("conditions", spec.conditions, existing.conditions, unnamedConditions)
    if (unnamedConditions.length > 0) actualVisible["unnamed_conditions"] = unnamedConditions

    let ruleDiff: RuleDiff = { gained: [], lost: [], changed: [], unnamed: [] }
    if (spec.rules !== undefined) {
      const compared = compareRules(spec.rules, existing.rules ?? [])
      ruleDiff = compared.diff
      actualVisible["rules"] = compared.projectedActual
    }

    const hasChanges =
      fieldDiffs.length > 0 ||
      ruleDiff.gained.length > 0 ||
      ruleDiff.lost.length > 0 ||
      ruleDiff.changed.length > 0

    rulesetChanges.push({
      name: spec.name,
      kind: hasChanges ? "update" : "unchanged",
      existingId: existing.id,
      fieldDiffs,
      ruleDiff: { ...ruleDiff, unnamed: [...unnamedConditions, ...ruleDiff.unnamed] },
      hasWantedBypass,
      wantedBypass,
      spec,
    })
    digestRulesets.push({
      name: spec.name,
      wanted: wantedDigestEntry,
      actual: canonicalize(actualVisible),
    })
  }

  const visibleChanges =
    repoChanges.length > 0 || rulesetChanges.some((change) => change.kind !== "unchanged")

  const digestPayload = canonicalJson({
    repository: { wanted: repoWanted, actual: repoActual },
    rulesets: digestRulesets,
  })
  const digest = new Bun.CryptoHasher("sha256").update(digestPayload).digest("hex")

  return {
    repoChanges,
    rulesetChanges,
    unmanagedRulesets,
    visibleChanges,
    digest,
  }
}

const formatSettingValue = (value: unknown): string => {
  if (typeof value === "boolean") return value ? "on" : "off"
  if (typeof value === "number") return String(value)
  if (value === undefined) return "unset"
  if (value === null) return "null"
  if (typeof value === "string") return inlineCode(value)
  return inlineCode(canonicalJson(value))
}

const formatRuleLines = (verb: "Gains" | "Loses", rule: RuleSpec): string[] => {
  const leaves: Leaf[] = []
  if (rule.parameters !== undefined) flattenLeaves(rule.type, rule.parameters, leaves)
  if (leaves.length === 0) return [`- ${verb} rule ${inlineCode(rule.type)}`]
  return leaves.map(
    (leaf) => `- ${verb} ${inlineCode(leaf.path)}: ${formatSettingValue(leaf.value)}`,
  )
}

/** Formats the plan summary written to `GITHUB_STEP_SUMMARY` in plain Markdown. */
export const formatPlanSummary = (plan: SettingsPlan, alwaysAsk: boolean): string => {
  const lines: string[] = ["## Repository settings plan", ""]

  if (!plan.visibleChanges) {
    lines.push(
      alwaysAsk
        ? "No visible differences found. Approval is still requested because `always-ask` is `true`."
        : "No changes are needed. Nothing is asked.",
    )
    lines.push("")
  }

  if (plan.repoChanges.length > 0) {
    lines.push("### Repository", "")
    for (const change of plan.repoChanges) {
      lines.push(
        `- ${inlineCode(change.key)}: ${formatSettingValue(change.from)} → ${formatSettingValue(change.to)}`,
      )
    }
    lines.push("")
  }

  for (const ruleset of plan.rulesetChanges) {
    const asked = plan.visibleChanges || alwaysAsk
    if (ruleset.kind === "unchanged" && !(asked && ruleset.hasWantedBypass)) continue
    lines.push(`### Ruleset ${inlineCode(ruleset.name)}`, "")
    if (ruleset.kind === "create") {
      lines.push("Will be created.")
      for (const diff of ruleset.fieldDiffs)
        lines.push(`- ${inlineCode(diff.path)}: ${formatSettingValue(diff.to)}`)
    } else if (ruleset.kind === "update") {
      lines.push("Will be updated:")
      for (const diff of ruleset.fieldDiffs) {
        lines.push(
          `- ${inlineCode(diff.path)}: ${formatSettingValue(diff.from)} → ${formatSettingValue(diff.to)}`,
        )
      }
    } else {
      lines.push("No visible differences.")
    }
    for (const diff of ruleset.ruleDiff.changed) {
      lines.push(
        `- ${inlineCode(diff.path)}: ${formatSettingValue(diff.from)} → ${formatSettingValue(diff.to)}`,
      )
    }
    for (const rule of ruleset.ruleDiff.gained) lines.push(...formatRuleLines("Gains", rule))
    for (const rule of ruleset.ruleDiff.lost) lines.push(...formatRuleLines("Loses", rule))
    for (const leaf of ruleset.ruleDiff.unnamed) {
      lines.push(
        `- ${inlineCode(leaf.path)}, now ${formatSettingValue(leaf.value)}, is not in the files, so an update of this ruleset leaves its value to GitHub. Name it in the files to keep it.`,
      )
    }
    if (ruleset.hasWantedBypass) {
      const actors =
        ruleset.wantedBypass.length === 0
          ? "none"
          : ruleset.wantedBypass.map((actor) => inlineCode(canonicalJson(actor))).join(", ")
      lines.push(
        `- Bypass list (wanted): ${actors}. The present bypass list cannot be seen before the approval.`,
      )
    }
    lines.push("")
  }

  if (plan.unmanagedRulesets.length > 0) {
    lines.push("### Rulesets only on GitHub", "")
    lines.push("These rulesets are not in the settings files and will never be deleted:")
    for (const name of plan.unmanagedRulesets) lines.push(`- ${inlineCode(name)}`)
    lines.push("")
  }

  return `${lines.join("\n")}\n`
}
