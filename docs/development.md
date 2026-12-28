# Development

This page is for working on Worker App itself: setting up a clone, running the checks and getting a change released. The rules every change follows are in [AGENTS.md](../AGENTS.md).

## Start here

Install [mise](https://mise.jdx.dev/getting-started.html), then run this in a fresh clone:

```sh
mise trust && mise install
bun install --frozen-lockfile
mise run verify
```

After that, a normal change goes like this:

1. Branch from `dev`, as `release/<version>/<type>/<change>`, or as `<type>/<change>` when the change has no release yet.
2. Make the change, with a test if it changes what a run does.
3. Run `mise run verify`. It runs every check and changes no file.
4. Open a pull request into `dev`, with a title like `:wrench: fix(action): keep the author's commit` ([titles](#titles)).

## The stack

Each action is a composite GitHub Action written in TypeScript. [Bun](https://bun.sh) runs it with no build step, and also checks the types, lints, formats and runs the tests. [Effect](https://effect.website) handles effects, errors and the validation of data. [mise](https://mise.jdx.dev) installs the tools and holds the commands, [hk](https://hk.jdx.dev) runs the Git hooks, and [arbitre](https://github.com/jdx/arbitre) checks the workflows.

## Commands

`mise.toml` is the one source of commands. The `package.json` scripts, the Git hooks and CI call it.

| Task                       | What it does                                                             |
| -------------------------- | ------------------------------------------------------------------------ |
| `verify`                   | Everything below that only checks: types, lint, workflows, format, tests |
| `check`                    | Checks the types                                                         |
| `lint`, `lint:fix`         | Lints the code, or also fixes it                                         |
| `lint:workflows`           | Checks the GitHub workflows                                              |
| `fmt`, `fmt:check`         | Formats the files, or only checks them                                   |
| `test`                     | Runs the tests                                                           |
| `bench`                    | Measures the Git commands and requests of a run                          |
| `bump:patch`, `bump:minor` | Raises the version                                                       |
| `prepare`                  | Installs the Git hooks. `bun install` runs it for you                    |

## Layout

```text
squash-reconcile/        an action, with the name a repository calls it by
  action.yml             its inputs and steps
  main.ts                the entry point
  reconcile.ts           what a run decides and does
  context.ts             the texts it writes and what its phases share
  generated.ts           the rebuild of generated files that conflict
release/                 another action
  releases.ts            its requests about tags and releases
  release.ts             what a run decides and does
check-pull-request/      another action
  title.ts               the form of a title, which the Git hook checks too
  check.ts               what a run checks
apply-settings/          another action
  settings.ts            the settings files, and how they compare with GitHub
  apply.ts               what a run decides and does
clean-branches/          another action
  clean.ts               what a run decides and does
update-fork/             another action
  github.ts              its requests about the original repository
  update-fork.ts         what a run decides and does
src/                     what the actions share
  action.ts              the checks of inputs and the errors a run shows
  git.ts                 the Git commands
  github.ts              the requests to GitHub
  markdown.ts            the escaping of names in a summary or comment
  template.ts            the texts a repository can change
  version.ts             the reading of a version from a file
bench/                   the measurements of a run of squash-reconcile
scripts/                 the check of commit titles
tests/                   the checks of the actions' files, the package and the README
docs/                    the setup, and one page for each action
```

A new action gets a folder of its own beside `squash-reconcile/`, a page in `docs/` and a row in the README's table. It has to be of use to any repository: what only one repository needs stays in that repository.

The tests of a run use a stand-in for GitHub, and those of `squash-reconcile` and `update-fork` build real Git repositories in a temporary folder, so they need no network and no token.

## Titles

Every commit and pull request title reads `<emoji> <type>(<scope>): <summary>`, as in HolyAgent. The emoji is the text code, and each type has one:

| Emoji         | Types                                                         |
| ------------- | ------------------------------------------------------------- |
| `:tada:`      | `feat`, `perf`, `release`                                     |
| `:wrench:`    | `fix`                                                         |
| `:blue_book:` | `docs`                                                        |
| `:broom:`     | `chore`, `refactor`, `test`, `ci`, `build`, `style`, `revert` |

The scope is optional. The emojis, the types and the scopes are listed once, in the `branch-model` job of `.github/workflows/validation.yml`, which checks the title of a pull request with [`check-pull-request`](check-pull-request.md) because it becomes the commit on `dev`. A Git hook reads the same list and checks each commit.

## Checks on a pull request

| Check          | What it proves                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `branch-model` | The title is right, the version is newer than the one on `main`, and a pull request into `main` comes from the current `dev` |
| `check`        | `mise run verify` passes, and the version is newer than the one on `main`                                                    |
| `action`       | Each action installs and starts as it does in a repository that uses it. It sends nothing to GitHub                          |

Pushes to `dev` and `main` run `check` and `action` again before anything is published.

## Releases

Versions are `0.X.Y`, and the version is only in `package.json`. The first pull request after a release raises it with `mise run bump:patch` or `mise run bump:minor`, because every change must carry a version newer than the one on `main`.

- **A push to `dev`** publishes a pre-release, such as `v0.1.0-dev.2026-12-26.15-30-00.g1a2b3c4`.
- **A push to `main`** publishes the release, such as `v0.1.0`. To make one, open a pull request from `dev` into `main` titled `:tada: release: Worker App 0.1.0`.

Both use this repository's own [`release`](release.md) action, and publish only from a protected branch. Running a workflow again changes nothing that is already published, and a version is never replaced: a fix takes a new one.

This repository uses `squash-reconcile` to keep `main` and `dev` together (`.github/workflows/reconcile.yml`). Until the [setup](setup.md) is done here, a run on `dev` only warns and a run on `main` fails.

## Settings

The merge settings and the rulesets of this repository are in `.github/settings.json`, and [`apply-settings`](apply-settings.md) applies them (`.github/workflows/settings.yml`). A run on `main` shows what differs, and changes it only after the owner approves the run in the `settings` environment. Change the file, not the settings on GitHub.

## Dependencies

`package.json` and `mise.toml` name the oldest version accepted, and `bun.lock` and `mise.lock` record the exact ones. To update them, run `bun update` and `mise upgrade && mise lock`, then `mise run verify`. Bun installs nothing that was published less than a day ago (`bunfig.toml`).

Actions of other projects are named by their full commit SHA, with the version in a comment, because a tag can be moved to other code.
