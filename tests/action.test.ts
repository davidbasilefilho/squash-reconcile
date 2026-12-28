import { describe, expect, test } from "bun:test"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

interface Action {
  inputs: Record<string, unknown>
  runs: {
    using: string
    steps: Array<{
      name: string
      uses?: string
      run?: string
      shell?: string
      "working-directory"?: string
      env?: Record<string, string>
      with?: Record<string, string | boolean>
    }>
  }
}

/** Each action, with the variables its program reads and the input each one carries. */
const actions: ReadonlyArray<[string, Record<string, string>]> = [
  [
    "squash-reconcile",
    {
      RECONCILE_TOKEN: "token",
      RECONCILE_RELEASE_BRANCH: "release-branch",
      RECONCILE_INTEGRATION_BRANCH: "integration-branch",
      RECONCILE_STABILIZATION_BRANCH: "stabilization-branch",
      RECONCILE_SKIP_BRANCHES: "skip-branches",
      RECONCILE_REBUILD_GENERATED: "rebuild-generated",
      RECONCILE_PHASE: "phase",
      RECONCILE_BUILD_COMMAND: "build-command",
      RECONCILE_REBUILDS: "rebuilds",
      RECONCILE_RELEASE_MERGE_MESSAGE: "release-merge-message",
      RECONCILE_STABILIZATION_MERGE_MESSAGE: "stabilization-merge-message",
      RECONCILE_PULL_MERGE_MESSAGE: "pull-merge-message",
      RECONCILE_CONFLICT_COMMENT: "conflict-comment",
      RECONCILE_KEPT_COMMENT: "kept-comment",
      RECONCILE_BUILD_FAILED_NOTE: "build-failed-note",
    },
  ],
  [
    "release",
    {
      RELEASE_TOKEN: "token",
      RELEASE_VERSION: "version",
      RELEASE_VERSION_FILE: "version-file",
      RELEASE_PRERELEASE: "prerelease",
      RELEASE_TAG_PREFIX: "tag-prefix",
      RELEASE_NAME: "name",
      RELEASE_TITLE: "title",
      RELEASE_PRERELEASE_FORMAT: "prerelease-format",
      RELEASE_FILES: "files",
      RELEASE_NOTES: "notes",
    },
  ],
  [
    "check-pull-request",
    {
      CHECK_TOKEN: "token",
      CHECK_TITLE: "check-title",
      CHECK_TYPES: "types",
      CHECK_EMOJIS: "emojis",
      CHECK_SCOPES: "scopes",
      CHECK_TITLE_PATTERN: "title-pattern",
      CHECK_TITLE_HELP: "title-help",
      CHECK_RELEASE_BRANCH: "release-branch",
      CHECK_SOURCE_BRANCH: "source-branch",
      CHECK_BRANCHES: "branches",
      CHECK_ALLOW_FORKS: "allow-forks",
      CHECK_VERSION_FILE: "version-file",
      CHECK_VERSION_PATTERN: "version-pattern",
      CHECK_VERSION_IGNORE: "version-ignore",
    },
  ],
  [
    "apply-settings",
    {
      SETTINGS_TOKEN: "token",
      SETTINGS_MODE: "mode",
      SETTINGS_FILES: "files",
      SETTINGS_ENVIRONMENT: "environment",
      SETTINGS_APPROVED: "approved",
      SETTINGS_ALWAYS_ASK: "always-ask",
    },
  ],
  [
    "clean-branches",
    {
      CLEAN_TOKEN: "token",
      CLEAN_KEEP: "keep",
      CLEAN_DELETE: "delete",
    },
  ],
  [
    "update-fork",
    {
      UPDATE_FORK_TOKEN: "token",
      UPDATE_FORK_MODE: "mode",
      UPDATE_FORK_UPSTREAM: "upstream",
      UPDATE_FORK_FOLLOW: "follow",
      UPDATE_FORK_PATCHES: "patches",
      UPDATE_FORK_PULL_SUFFIX: "pull-suffix",
      UPDATE_FORK_CANDIDATE: "candidate",
      UPDATE_FORK_TARGET: "target",
      UPDATE_FORK_LEAVE_OUT: "leave-out",
      UPDATE_FORK_COMPOSE_MESSAGE: "compose-message",
      UPDATE_FORK_LEAVE_OUT_MESSAGE: "leave-out-message",
      UPDATE_FORK_ALLOW_LEFT_OUT: "allow-left-out",
      UPDATE_FORK_COMMIT: "commit",
    },
  ],
]

describe.each(actions)("%s", (name, variables) => {
  const read = async () => {
    const action = Bun.YAML.parse(await Bun.file(join(root, name, "action.yml")).text()) as Action
    const steps = action.runs.steps
    return {
      action,
      steps,
      runSteps: steps.filter((step) => step.run !== undefined),
      program: steps.find((step) => step.run === `bun --no-env-file ${name}/main.ts`),
    }
  }

  test("is composite, with the inputs its page describes", async () => {
    const { action } = await read()
    expect(action.runs.using).toBe("composite")
    expect(Object.keys(action.inputs).sort()).toEqual(Object.values(variables).sort())
    const page = await Bun.file(join(root, "docs", `${name}.md`)).text()
    for (const input of Object.keys(action.inputs)) expect(page).toContain(`| \`${input}\` `)
  })

  test("no expression reaches a run script: every input goes through the step's environment", async () => {
    const { runSteps } = await read()
    expect(runSteps.length).toBeGreaterThan(0)
    for (const step of runSteps) expect(step.run).not.toContain("${{")
  })

  test("every run step runs in the folder of this repository's files, never in the workspace", async () => {
    for (const step of (await read()).runSteps)
      expect(step["working-directory"]).toBe("${{ github.action_path }}/..")
  })

  test("dependencies install from the action's own lockfile, without scripts or dev tools, and without the token", async () => {
    const install = (await read()).runSteps.find((step) => step.run?.startsWith("bun install"))
    expect(install?.run).toBe("bun install --frozen-lockfile --production --ignore-scripts")
    expect(JSON.stringify(install?.env ?? {})).not.toContain("token")
  })

  test("only the program's step receives the token, under the names the program reads", async () => {
    const { steps, program } = await read()
    expect(program?.env).toEqual(
      Object.fromEntries(
        Object.entries(variables).map(([variable, input]) => [variable, `\${{ inputs.${input} }}`]),
      ),
    )
    for (const step of steps.filter((other) => other !== program))
      expect(JSON.stringify(step)).not.toContain("inputs.token")
  })

  test("neither a workspace file nor the cache picks the Bun that runs", async () => {
    const setup = (await read()).steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"))
    expect(setup?.with?.["bun-version"]).toBeString()
    expect(setup?.with?.["bun-version-file"]).toBeUndefined()
    expect(setup?.with?.["no-cache"]).toBe(true)
  })
})
