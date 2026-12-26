<div align="center">

# Worker App

Ready-made GitHub Actions for the routine work of a repository, done by a GitHub App that is yours.

[Install](#-how-do-i-install-it) · [Setup](docs/setup.md) · [Squash Reconcile](docs/squash-reconcile.md)

</div>

Some routine work cannot be done with a workflow's built-in token, because it may not push to a protected branch and its pushes start no checks. A GitHub App can do both. You create one App, install it on the repositories you want, and add the actions each of them needs:

| Action                                         | What it does                                                                                                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`squash-reconcile`](docs/squash-reconcile.md) | Connects the history again after each squash, so releases from `dev` into `main` and your open pull requests do not show conflicts in changes that are already merged |

An action knows nothing about your project. When one repository needs something more, it keeps that in a script of its own, and the action finds it there.

## 📦 How do I install it?

It takes a few minutes, once per repository. You need a GitHub App of your own, because the workflow's built-in token cannot push to a protected `dev`.

1. Create a GitHub App that can write Contents, Pull requests and Workflows, and install it on your repository.
2. Create an environment named `reconcile` that only `main` and `dev` can use, and put the App's `APP_CLIENT_ID` and `APP_PRIVATE_KEY` in its secrets.
3. Allow the App to bypass the ruleset of `dev`.
4. Add a workflow that calls the action. For `squash-reconcile`, this is `.github/workflows/reconcile.yml`:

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
        uses: davidbasilefilho/worker-app/squash-reconcile@<full commit SHA> # v0.2.0
        with:
          token: ${{ steps.app-token.outputs.token }}
```

Replace `<full commit SHA>` with the commit of the [release](https://github.com/davidbasilefilho/worker-app/releases) you want. The [setup guide](docs/setup.md) shows where each setting is, and the [page of the action](docs/squash-reconcile.md#inputs) how to use other branch names, skip branches or add a third branch such as `next`.

### With your agent

Or paste this into your coding agent. It does what it can and tells you which steps are yours.

```text
Set up the squash-reconcile action of Worker App in this repository.

Read docs/setup.md of the latest release of
https://github.com/davidbasilefilho/worker-app and follow it.

Add the workflow on a branch, pinned to the full commit SHA of that
release, and open a pull request. Ask me before you change a ruleset,
an environment or any other repository setting. Never ask me to paste
the App's private key in the chat: tell me where to save it.

Report what you verified and what is left for me to do.
```

## 💡 Why Worker App?

- **One App for all your repositories.** The App and its key are yours, and each run gets a token for its own repository only.

- **Your key stays out of reach.** An action runs only its own code, and no file from a branch can change the program that holds the token ([what it trusts](docs/setup.md#what-you-trust-with-it)).

- **Nobody's commit is lost.** An action never overwrites a branch. If someone pushes while it works, it starts again from the new commit.

- **Releases without false conflicts.** After a release, `squash-reconcile` puts `main` back into `dev` with a merge that changes no file. You open no pull request and do nothing by hand.

- **It asks when it matters.** A pull request with a real conflict gets one comment that names the files, and its branch stays as you left it. When `main` has something `dev` never had, the run stops and says so.

- **Safe to run again.** It looks at the branches as they are now, so a repeated run or two quick merges end in the same place.

## 🔧 Development

The contributing rules are in [AGENTS.md](AGENTS.md). The commands, the checks and how a release is made are in [docs/development.md](docs/development.md).

```sh
mise trust && mise install
bun install --frozen-lockfile
mise run verify
```

## ❤️ Special thanks

- [HolyAgent](https://github.com/davidbasilefilho/holyagent), where the first action was written.
- [actions/create-github-app-token](https://github.com/actions/create-github-app-token) and [oven-sh/setup-bun](https://github.com/oven-sh/setup-bun), the actions it builds on.
- [Effect](https://effect.website), [Bun](https://bun.sh), [mise](https://mise.jdx.dev), [hk](https://hk.jdx.dev) and [arbitre](https://github.com/jdx/arbitre), the software it is built with.

## 📄 License

Worker App is licensed under the Apache License 2.0. See [LICENSE](LICENSE).
