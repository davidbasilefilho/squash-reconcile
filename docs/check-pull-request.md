# Check Pull Request

This action checks what a pull request says about itself: its title and, if you want, the branches it goes from and to and the version it carries. You choose the rules with [inputs](#inputs). If something is wrong, the run fails and names every problem at once, each with the way to fix it. It never checks out or runs a file of the pull request.

## How to use it

Add this as `.github/workflows/pull-request.yml`:

```yaml
name: Pull request

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]

permissions:
  contents: read
  pull-requests: read

jobs:
  pull-request:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Check the pull request
        uses: davidbasilefilho/worker-app/check-pull-request@<full commit SHA> # v0.3.0
```

Replace `<full commit SHA>` with the commit of the [release of Worker App](https://github.com/davidbasilefilho/worker-app/releases) you want, 0.3.0 or newer. The job needs the permissions `contents: read` and `pull-requests: read` and nothing else: no secret and no GitHub App. Keep `edited` in the list, so a new title or another base branch is checked again.

To stop a pull request that fails from being merged, open Settings, Rules, Rulesets, and add `pull-request` to the required status checks of your branches.

Without inputs, the action checks only the title, which suits any repository. The other checks start when you set their inputs.

## A customized project

This project releases from `dev` into `main`, has its own types and scopes, takes no pull requests from forks, and asks for a new version unless only documentation changed:

```yaml
jobs:
  pull-request:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
    steps:
      - name: Check the pull request
        uses: davidbasilefilho/worker-app/check-pull-request@<full commit SHA> # v0.3.0
        with:
          types: feat, fix, docs, chore, release
          scopes: api, app
          source-branch: dev
          allow-forks: false
          version-file: package.json
          version-ignore: |
            docs/**
            AGENTS.md
```

## What it checks

**The title** has the form of [Conventional Commits](https://www.conventionalcommits.org): `fix: keep the author's commit` or `feat(api): add a search`. When GitHub squashes a pull request, its title can become the commit, so this keeps your history readable. The usual types are `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore` and `revert`. To turn this check off, set `check-title: false`. If your repository uses another form, set `title-pattern` (a regular expression the whole title has to match) and optionally `title-help` (the sentence shown when a title does not match). Do not combine `title-pattern` with `types`, `emojis` or `scopes`.

**The branches**, when you set `source-branch` or `branches`. Use `source-branch` for your release branch when only one integration branch may enter it: with `source-branch: dev`, only `dev` of your repository (not a fork) may open a pull request into `main`, and it has to be protected and at the same commit as the pull request. It also tells `version-ignore` that pull requests into `release-branch` are releases and always need a new version. Use `branches` to say which branches of your repository may open pull requests into each base, one line per base, such as `dev: feat/** fix/**` and `main: dev`. Any base not listed is refused, and a fork cannot pass as a branch of your repository through its name. Set both together when you want branch naming rules on `dev` and the stronger protection and commit check on `main`.

**Forks**, when you set `allow-forks: false`. Every pull request then has to come from a branch of your repository.

**The version**, when you set `version-file`. It has to be higher than the one on `main`, and three numbers, such as `1.2.3`. To restrict its form (for example while staying on `0.X.Y`), set `version-pattern` to three parts of a number or `*`, such as `0.*.*`. The action looks at the result of the merge, so a branch that is behind `dev` passes when `dev` already has the new version. While `main` has no such file, any version passes.

A pull request that changes only files in `version-ignore` needs no new version. A renamed file counts under both its names. With `source-branch` set, a pull request into `main` is a release and always needs one.

## What it does not cover

- **A pull request can change the workflow that checks it.** GitHub runs the workflow as the pull request has it, so someone could turn the check off there. Look at changes in `.github/workflows` before you merge.
- **A green check stays green when `main` moves.** The check does not run again by itself, so after a release an open pull request can carry a version that is no longer higher. Run its check again, or push to it.
- **Merge queues are not supported.** The action accepts only the `pull_request` event, so a required check would never pass in a queue.

## Inputs

| Input             | Default              | What it is                                                                                                                                    |
| ----------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`           | the workflow's token | A token that can read Contents and Pull requests                                                                                              |
| `check-title`     | `true`               | Whether the title is checked                                                                                                                  |
| `types`           | the usual types      | The types a title may have, such as `feat, fix, docs`                                                                                         |
| `emojis`          | none                 | The [emoji](#titles-with-an-emoji) each type starts with. It names the types too, so leave `types` out                                        |
| `scopes`          | any                  | The scopes a title may name, such as `api, docs`                                                                                              |
| `title-pattern`   | none                 | A regular expression the whole title has to match, instead of Conventional Commits. Cannot be combined with `types`, `emojis` or `scopes`     |
| `title-help`      | none                 | The sentence shown when a title does not match `title-pattern`                                                                                |
| `release-branch`  | `main`               | The branch that receives releases                                                                                                             |
| `source-branch`   | any                  | The one protected branch of your repository that may open a pull request into the release branch, at the same commit                          |
| `branches`        | any                  | Which branches of your repository may enter each base, one line per base (`dev: feat/** fix/**`). Unlisted bases are refused                  |
| `allow-forks`     | `true`               | Whether a pull request may come from a fork. Into the release branch it cannot once `source-branch` is set, and never into a `branches` rule  |
| `version-file`    | none                 | The file whose version is checked: a JSON file with a `version`, or a `Cargo.toml`                                                            |
| `version-pattern` | `*.*.*`              | Three parts of a number or `*` that the version has to match, such as `0.*.*`, where `version-file` is checked                                |
| `version-ignore`  | none                 | The files that can change without a new version, one path or pattern per line, in the syntax of [Bun.Glob](https://bun.com/docs/runtime/glob) |

**To ask for a new version only in a release**, leave the file empty for the other pull requests:

```yaml
with:
  version-file: ${{ github.base_ref == 'main' && 'package.json' || '' }}
```

### Titles with an emoji

Write one emoji per line, followed by the types it leads. A title then has to start with the emoji of its type, and only the types you list are accepted:

```yaml
with:
  emojis: |
    :sparkles: feat
    :bug: fix
    :wrench: chore, ci, build
```

This accepts `:bug: fix: keep the author's commit`. The emoji can be its text code, as here, or the character itself.

## When a run fails

A problem of the pull request says what to change in it. After you edit the title or push, the check runs again by itself. These messages are about the setup instead:

| The message says                       | What to do                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| not for a pull request                 | Start the workflow on `pull_request`. Other events, `pull_request_target` included, are not accepted |
| The branch does not exist              | Set `release-branch` and `source-branch` to the names your repository uses                           |
| is not protected                       | Add a ruleset to the source branch, then run the check again                                         |
| has moved since this run started       | Look at the run of the newest commit. This one is out of date                                        |
| has newer commits than this run        | Look at the newest run of the pull request. Repeating an old one checks an old commit                |
| The base changed                       | The same: the newest run looks at the merge into the new base                                        |
| has no file                            | Set `version-file` to the file with your version, from the root of the repository                    |
| Resource not accessible by integration | Give the job the permissions `contents: read` and `pull-requests: read`                              |

Only github.com is supported.
