<div align="center">

# Squash Reconcile

Merge everything by squash, without the conflicts it leaves behind.

[Install](#-how-do-i-install-it) · [Setup](docs/setup.md) · [How it works](docs/how-it-works.md)

</div>

Squash Reconcile is a GitHub Action for repositories where pull requests squash into `dev`, and `dev` squashes into `main`. A squash makes a new commit that Git does not connect to the ones it came from, so the next release shows conflicts in changes that are already merged.

After each squash, the action connects the history again. It never changes what is in your files on `dev`, and when a conflict is real it tells you and leaves the decision to you.

## 📦 How do I install it?

It takes a few minutes, once per repository. You need a GitHub App of your own, because the workflow's built-in token cannot push to a protected `dev`.

1. Create a GitHub App that can write Contents, Pull requests and Workflows, and install it on your repository.
2. Create an environment named `reconcile` that only `main` and `dev` can use, and put the App's `APP_CLIENT_ID` and `APP_PRIVATE_KEY` in its secrets.
3. Allow the App to bypass the ruleset of `dev`.
4. Add this file as `.github/workflows/reconcile.yml`:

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
        uses: actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e # v3.5.0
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
```

Replace `<full commit SHA>` with the commit of the [release](https://github.com/davidbasilefilho/squash-reconcile/releases) you want. The [setup guide](docs/setup.md) shows where each setting is, and how to use other branch names, skip branches or add a third branch such as `next`.

### With your agent

Or paste this into your coding agent. It does what it can and tells you which steps are yours.

```text
Set up Squash Reconcile in this repository.

Read docs/setup.md of the latest release of
https://github.com/davidbasilefilho/squash-reconcile and follow it.

Add the workflow on a branch, pinned to the full commit SHA of that
release, and open a pull request. Ask me before you change a ruleset,
an environment or any other repository setting. Never ask me to paste
the App's private key in the chat: tell me where to save it.

Report what you verified and what is left for me to do.
```

## 💡 Why Squash Reconcile?

- **Releases without false conflicts.** After a release, `main` goes back into `dev` with a merge that changes no file. You open no pull request and do nothing by hand.

- **Your open pull requests stay mergeable.** One built on work that was already squashed is brought up to date. One that merges cleanly is left alone, so its checks do not run again.

- **It asks when it matters.** A real conflict gets one comment that names the files, and the branch stays as you left it. When `main` has something `dev` never had, the run stops and says so.

- **Nobody's commit is lost.** It never overwrites a branch. If someone pushes while it works, it starts again from the new commit.

- **Your key stays out of reach.** The action runs only its own code, and no file from a branch can change the program that holds the token ([what it trusts](docs/setup.md#what-you-trust-with-it)).

- **Safe to run again.** It looks at the branches as they are now, so a repeated run or two quick merges end in the same place.

## 🔧 Development

The contributing rules are in [AGENTS.md](AGENTS.md). The commands, the checks and how a release is made are in [docs/development.md](docs/development.md).

```sh
mise trust && mise install
bun install --frozen-lockfile
mise run verify
```

## ❤️ Special thanks

- [HolyAgent](https://github.com/davidbasilefilho/holyagent), where this was first written and is still used.
- [actions/create-github-app-token](https://github.com/actions/create-github-app-token) and [oven-sh/setup-bun](https://github.com/oven-sh/setup-bun), the actions it builds on.
- [Effect](https://effect.website), [Bun](https://bun.sh), [mise](https://mise.jdx.dev), [hk](https://hk.jdx.dev) and [arbitre](https://github.com/jdx/arbitre), the software it is built with.

## 📄 License

Squash Reconcile is licensed under the Apache License 2.0. See [LICENSE](LICENSE).
