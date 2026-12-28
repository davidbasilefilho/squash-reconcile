import { Effect } from "effect"

import { main } from "./clean.ts"

// The action's entry point. The integration boundary: everything else is an Effect.
await Effect.runPromise(main(process.env))
