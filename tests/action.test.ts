import { expect, test } from "bun:test"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const action = Bun.YAML.parse(await Bun.file(join(root, "action.yml")).text()) as {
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
      with?: Record<string, string>
    }>
  }
}
const steps = action.runs.steps
const runSteps = steps.filter((step) => step.run !== undefined)
const reconcile = steps.find((step) => step.name === "Reconcile")

test("the action is composite, with the inputs the docs describe", () => {
  expect(action.runs.using).toBe("composite")
  expect(Object.keys(action.inputs).sort()).toEqual(
    [
      "after-merge",
      "integration-branch",
      "release-branch",
      "skip-branches",
      "stabilization-branch",
      "token",
    ].sort(),
  )
})

test("no expression reaches a run script: every input goes through the step's environment", () => {
  expect(runSteps.length).toBeGreaterThan(0)
  for (const step of runSteps) expect(step.run).not.toContain("${{")
})

test("every run step runs in the action's own folder, never in the workspace", () => {
  for (const step of runSteps) expect(step["working-directory"]).toBe("${{ github.action_path }}")
})

test("dependencies install from the action's own lockfile, without scripts or dev tools, and without the token", () => {
  const install = runSteps.find((step) => step.run?.startsWith("bun install"))
  expect(install?.run).toBe("bun install --frozen-lockfile --production --ignore-scripts")
  expect(JSON.stringify(install?.env ?? {})).not.toContain("token")
})

test("only the reconcile step receives the token, under the names the program reads", () => {
  expect(reconcile?.run).toBe("bun --no-env-file src/main.ts")
  expect(reconcile?.env).toEqual({
    RECONCILE_TOKEN: "${{ inputs.token }}",
    RECONCILE_RELEASE_BRANCH: "${{ inputs.release-branch }}",
    RECONCILE_INTEGRATION_BRANCH: "${{ inputs.integration-branch }}",
    RECONCILE_STABILIZATION_BRANCH: "${{ inputs.stabilization-branch }}",
    RECONCILE_AFTER_MERGE: "${{ inputs.after-merge }}",
    RECONCILE_SKIP_BRANCHES: "${{ inputs.skip-branches }}",
  })
  for (const step of steps.filter((other) => other !== reconcile))
    expect(JSON.stringify(step)).not.toContain("inputs.token")
})

test("no workspace file picks the Bun version", () => {
  const setup = steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"))
  expect(setup?.with?.["bun-version"]).toBeString()
  expect(setup?.with?.["bun-version-file"]).toBeUndefined()
})
