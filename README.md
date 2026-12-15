# Squash Reconcile

Squash Reconcile is a GitHub Action for repositories that merge everything by squash through two long-lived branches: pull requests squash into an integration branch (`dev`), and the integration branch squashes into a release branch (`main`). Squashes leave history behind that Git reads as conflicts, so the next release pull request and every open pull request soon show conflicts in changes that are already merged.

After each squash the action puts the history back, without changing a single file:

- After a squash into the release branch, it pushes a content-free merge of the release branch onto the integration branch, so the next release pull request diffs cleanly. No pull request, no manual step.
- After a squash into the integration branch, it brings every open pull request into it up to date, and comments once on a pull request whose conflict is real and needs a person.

## How do I install it?

You need a GitHub App of your own, because the push to the integration branch has to bypass its ruleset and start your checks, which the workflow's `GITHUB_TOKEN` cannot do. Setting it up takes a few minutes, once per repository, and [docs/setup.md](docs/setup.md) walks through it:

1. Create a GitHub App with Contents, Pull requests and Workflows set to Read and write, no webhook, and install it on the repository.
2. Create an environment named `reconcile`, limited to the two branches, with the secrets `APP_CLIENT_ID` and `APP_PRIVATE_KEY`.
3. Add the App to the integration branch's ruleset as an always-allowed bypass actor.
4. Add this workflow as `.github/workflows/reconcile.yml`, with the branch names you use:

```yaml
name: Reconcile

on:
  push:
    branches: [main, dev]

permissions:
  contents: read

concurrency:
  group: reconcile-${{ github.ref }}
  cancel-in-progress: false

jobs:
  reconcile:
    if: github.ref_protected
    environment: reconcile
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - name: Mint the GitHub App token
        id: app-token
        uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3.4.0
        with:
          client-id: ${{ secrets.APP_CLIENT_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
          permission-contents: write
          permission-pull-requests: write
          permission-workflows: write
      - name: Reconcile
        uses: davidbasilefilho/squash-reconcile@<full commit SHA> # v0.1.0
        with:
          token: ${{ steps.app-token.outputs.token }}
          release-branch: main
          integration-branch: dev
```

Pin the action to a full commit SHA, as for any action that receives a token. The inputs are listed in [docs/setup.md](docs/setup.md#inputs). In an organization, one App owned by the organization can serve many repositories and the bypass can live in an organization ruleset, but the key stays in each repository's `reconcile` environment, because an organization secret cannot be limited to branches: [docs/setup.md](docs/setup.md#in-an-organization) has the details.

## Why Squash Reconcile?

- **Squash only, with no conflicts left behind.** Each branch keeps one commit per pull request, and neither the release pull request nor the open pull requests drift into conflicts that are not real.
- **It never changes content.** The merge it pushes to the integration branch must have exactly that branch's tree, checked against Git's own merge right before the push, so nothing can be reverted or added. Every push is a fast-forward made only while the branch is still the commit the merge was built on, so a commit pushed or removed meanwhile is never lost or brought back.
- **It refuses rather than guesses.** A release branch that holds content the integration branch never had, a head that is not the merge of exactly one release pull request, or a conflict the squash did not cause stops the run, or gets one comment, for a person to decide.
- **Reruns are safe.** It reads the current branch heads and pull requests, not the event, so a rerun, a skipped run or two quick merges end in the same state.
- **Your repository's files never run with the key.** The action runs its own pinned code, clones into a temporary folder and computes merges from Git's objects without writing any branch's files, so no file on a branch can change the program that holds the token.
- **Few round trips.** One fetch brings every branch a run needs, so a push to `dev` with five open pull requests costs six fetches and pushes and six API calls. [How it works](docs/how-it-works.md) has the details and the guards.
- **Any branch names.** `main` and `dev` are only the defaults, and branches you never want touched can be skipped with globs.

## Development

The action is TypeScript run by [Bun](https://bun.sh), written with [Effect](https://effect.website). The contributing rules are in [AGENTS.md](AGENTS.md).

```sh
bun install --frozen-lockfile
bun run check   # type-check (tsrs), lint (Oxlint), format check (Oxfmt) and tests
```

Pull requests go into `dev` and merge by squash, and `dev` is released into `main`. Commits and pull request titles follow Conventional Commits, and the version in `package.json` is ZeroVer and grows with every release.

## Special thanks

- [HolyAgent](https://github.com/davidbasilefilho/holyagent), where this reconcile was first written and is still used.
- [actions/create-github-app-token](https://github.com/actions/create-github-app-token) and [oven-sh/setup-bun](https://github.com/oven-sh/setup-bun), the actions it builds on.
- [Effect](https://effect.website) and [Bun](https://bun.sh), the software it runs on, and [Oxc](https://oxc.rs) and [tsrs](https://github.com/oxc-project/tsrs), the tools that check it.

## License

Squash Reconcile is licensed under the Apache License 2.0. See [LICENSE](LICENSE).
