# Contributing

- `bun run check` must pass: type-check (tsrs), lint (Oxlint, type-aware), format check (Oxfmt) and tests (`bun test`). Format with `bun run format`. `bun run bench` measures a run's round trips, Git commands and API calls; keep them from growing.
- Use Effect for effects and errors, with tagged errors. Decode every value read from GitHub with Effect Schema before using it. Call `Effect.runPromise` only in `src/main.ts`.
- Prefer Bun APIs and the Bun Shell `$` over Node equivalents.
- Write JSDoc on every exported function, type and interface.
- The action's safety rests on its guards: the content-free check before every push to the integration branch, pushes that only fast-forward the exact commit a merge was built on (the lease), merges computed without a work tree, branch names checked before they reach Git, the token only in the scoped header of fetch and push, and a fresh clone outside the action's folder. A change that touches one of them needs a test that fails without it.
- Dependency ranges are zeroed carets (`^1.0.0`, `^0.4.0`); `tests/package.test.ts` checks them. Pin every external action to a full commit SHA with a `# vX.Y.Z` comment.
- The version lives in `package.json` only, is ZeroVer (`0.Y.Z`) and must be greater than `main`'s on every pull request.
- Branches: pull requests go into `dev` and merge by squash; `dev` is released into `main` by squash. Commits and pull request titles follow Conventional Commits, in English.
- Keep `README.md` to its six sections, in order: `# Squash Reconcile`, `## How do I install it?`, `## Why Squash Reconcile?`, `## Development`, `## Special thanks`, `## License`. Detail goes in `docs/`.
