<div align="center">

# Worker App

Ready-made GitHub Actions for the routine work of a repository: checking pull requests, publishing releases and keeping branches together.

[Install](#-how-do-i-install-it) · [Setup](docs/setup.md) · [Squash Reconcile](docs/squash-reconcile.md) · [Release](docs/release.md) · [Check Pull Request](docs/check-pull-request.md) · [Apply Settings](docs/apply-settings.md) · [Clean Branches](docs/clean-branches.md) · [Update Fork](docs/update-fork.md)

</div>

Add the ones your repository needs, each by itself:

| Action                                             | What it does                                                                                                                                                            |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`squash-reconcile`](docs/squash-reconcile.md)     | Connects the history again after each squash, so releases from `dev` into `main` and your open pull requests do not show conflicts in changes that are already merged   |
| [`release`](docs/release.md)                       | Tags a commit and publishes its GitHub release with your files, once: running it again finishes what is missing and changes nothing that is published                   |
| [`check-pull-request`](docs/check-pull-request.md) | Checks the title of a pull request and, by the rules you set, its branches and its version, and says how to fix everything it finds                                     |
| [`apply-settings`](docs/apply-settings.md)         | Keeps the merge settings and rulesets of a repository equal to files in the repository, and changes them only after you confirm                                         |
| [`clean-branches`](docs/clean-branches.md)         | Lists branches that finished work left behind and, when turned on, deletes only the ones whose tip matches a merged pull request into the default or a protected branch |
| [`update-fork`](docs/update-fork.md)               | Keeps a fork carrying its own patches up to date with the original, tests each composed version and moves the branch you run only when it passes                        |

`release`, `check-pull-request` and `clean-branches` work with the token every workflow already has. `squash-reconcile` needs a GitHub App of your own, because that token may not push to a protected branch and its pushes start no checks. `apply-settings` needs another one, because the permission it uses is too strong to share, and `update-fork` needs a token that may change workflow files when the original changes its own.

An action knows nothing about your project. When one repository needs something more, it keeps that in a script of its own, and the action finds it there.

## 📦 How do I install it?

For `release`, `check-pull-request` and `clean-branches`, copy the workflow from the page of the action ([release](docs/release.md#how-to-use-it), [check-pull-request](docs/check-pull-request.md#how-to-use-it), [clean-branches](docs/clean-branches.md#how-to-use-it)). There is nothing else to set up. The pages of [`apply-settings`](docs/apply-settings.md) and [`update-fork`](docs/update-fork.md) say what each one needs first.

`squash-reconcile` takes a few minutes, once per repository:

1. Create a GitHub App that can write Contents, Pull requests and Workflows, and install it on your repository.
2. Create an environment named `reconcile` that only `main` and `dev` can use, and put the App's `APP_CLIENT_ID` and `APP_PRIVATE_KEY` in its secrets.
3. Allow the App to bypass the ruleset of `dev`.
4. Add the workflow `.github/workflows/reconcile.yml`:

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

- **One App for all your repositories.** Only `squash-reconcile` needs it. The App and its key are yours, and each run gets a token for its own repository only.

- **Your key stays out of reach.** An action runs only its own code, and no file from a branch can change the program that holds the token ([what it trusts](docs/setup.md#what-you-trust-with-it)).

- **Nobody's commit is lost.** An action never overwrites a branch. If someone pushes while it works, it starts again from the new commit.

- **Releases without false conflicts.** After a release, `squash-reconcile` puts `main` back into `dev` with a merge that changes no file. You open no pull request and do nothing by hand.

- **It asks when it matters.** A pull request with a real conflict gets one comment that names the files, and its branch stays as you left it. When `main` has something `dev` never had, the run stops and says so.

- **Releases that are whole.** `release` publishes only when every file is there, and never replaces a version that is out.

- **Problems told once.** `check-pull-request` names everything that is wrong with a pull request in one run, each with the way to fix it.

- **Safe to run again.** An action looks at the repository as it is now, so a repeated run ends in the same place.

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
