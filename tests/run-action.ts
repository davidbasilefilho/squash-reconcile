import { Effect } from "effect"

/** What a run of an action's entry point showed. */
export interface Run {
  readonly exitCode: number
  /** The lines on the error output, one for each `console.error`. */
  readonly errors: ReadonlyArray<string>
  /** Everything the run printed, as the log of the job has it. */
  readonly log: string
}

/**
 * Runs the entry point of an action with `env`, and answers its requests with `github` in place of
 * the real GitHub.
 */
export const runAction = async (
  main: (env: Readonly<Record<string, string | undefined>>) => Effect.Effect<void>,
  env: Readonly<Record<string, string | undefined>>,
  github: (request: Request) => Response | Promise<Response>,
): Promise<Run> => {
  const { log, error } = console
  const send = globalThis.fetch
  const printed: string[] = []
  const errors: string[] = []
  console.log = (...parts: unknown[]) => {
    printed.push(parts.join(" "))
  }
  console.error = (...parts: unknown[]) => {
    errors.push(parts.join(" "))
    printed.push(parts.join(" "))
  }
  globalThis.fetch = (async (url: string, init?: RequestInit) =>
    github(new Request(url, init))) as typeof fetch
  try {
    await Effect.runPromise(main(env))
    return { exitCode: Number(process.exitCode ?? 0), errors, log: printed.join("\n") }
  } finally {
    Object.assign(console, { log, error })
    globalThis.fetch = send
    process.exitCode = 0
  }
}
