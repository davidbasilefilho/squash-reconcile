# Update Fork

This action keeps a fork that carries patches of its own up to date with the original repository. It follows a branch or a published release of the original, applies each patch branch as one commit, runs your tests on the result, and moves the branch you run only when those tests pass.

## How to use it

Add this as `.github/workflows/update-fork.yml` on your fork's default branch. GitHub runs scheduled workflows only from the default branch.

```yaml
name: Update fork

on:
  schedule:
    - cron: "17 */6 * * *"
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: update-fork
  cancel-in-progress: false

jobs:
  compose:
    name: Compose
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: write
    outputs:
      commit: ${{ steps.compose.outputs.commit }}
      changed: ${{ steps.compose.outputs.changed }}
    steps:
      - name: Compose patched candidate
        id: compose
        uses: davidbasilefilho/worker-app/update-fork@<full commit SHA> # v0.4.0
        with:
          mode: compose
          upstream: owner/original
          follow: main
          leave-out: |
            .github/**

  test:
    name: Test
    needs: compose
    if: needs.compose.outputs.changed == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
    steps:
      - name: Check out candidate
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ needs.compose.outputs.commit }}
          persist-credentials: false
      - name: Run tests
        run: ./run-tests.sh

  publish:
    name: Publish
    needs: [compose, test]
    if: needs.compose.outputs.changed == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: write
    steps:
      - name: Move target branch
        uses: davidbasilefilho/worker-app/update-fork@<full commit SHA> # v0.4.0
        with:
          mode: publish
          commit: ${{ needs.compose.outputs.commit }}
```

Replace `<full commit SHA>` with the commit of the [release of Worker App](https://github.com/davidbasilefilho/worker-app/releases) you want, and replace `owner/original` and `./run-tests.sh` with your upstream repository and test command.

To follow the newest published release whose tag matches a pattern instead of a branch, set `follow: release:v*` (or for example `follow: release:v*-nightly.*`). Pre-releases count when their tag fits the pattern; drafts are ignored.

## What is trusted and what is not

The workflow splits the work into three jobs so untrusted code never shares a job with a write token:

- **`compose` (holds the token, runs no project code).** It runs only Worker App's own code on Git objects in a fresh clone with no work tree. It never checks out or runs files from the original repository or from a patch branch.
- **`test` (no secret, read-only token).** It checks out the exact `commit` that `compose` pushed and runs the project's tests. This job runs the original's code and any patch branch's code, so give it no write permission and no secret.
- **`publish` (holds the token, runs no project code).** It moves `target` forward to the exact `commit` that passed `test`, with a leased fast-forward push, and only while that commit is still the head of `candidate`. If a newer candidate arrived in the meantime, `publish` refuses to overwrite `target`.

## Which token you need

When `leave-out` excludes `.github/**`, the workflow's own `GITHUB_TOKEN` (with `permissions: contents: write`) is enough to push `candidate` and `target`.

Keep three GitHub rules in mind:

- **The workflow's own token cannot push workflow files.** If the composed branch keeps or changes any file under `.github/workflows/`, GitHub refuses the push unless you pass a token from a GitHub App (or a personal access token) with Contents write and Workflows write.
- **The original's workflows run in your fork unless left out.** If you do not list `.github/**` (or at least `.github/workflows/**`) in `leave-out`, workflows copied from the original stay on your patched branches and can run in your fork, with its secrets. With the token of a GitHub App, the push to `candidate` can already start them, before any test.
- **A push made with the workflow's own token starts no other workflow.** If another workflow in your fork should run when `target` moves (for example, to build an installer or publish an image), put that step in the same workflow after `publish`, or pass a GitHub App token.

The token is sent when fetching from the fork, pushing to it, and reading metadata from the original repository through GitHub's REST and GraphQL APIs (`api.github.com`, where unauthenticated requests share a 60 requests/hour limit per IP). The Git fetch of the original repository runs first, without a token, as a blobless partial clone with no tags other than the one being followed; the fork's branches are then fetched without a filter using the token, so only objects the original does not have are downloaded and missing blobs are asked of the original only.

## How patches are composed

1. Branches of the fork matching `patches` (default `patches/**`) are applied in name order.
2. Each patch becomes one commit carrying the title, author and date of the first own commit of its branch. A patch built on top of another patch adds only its own part.
3. A patch leaves by itself (and is listed under `taken`) when applying it changes nothing, when all of its own commits belong to pull requests merged into the followed version (matched by commit through GitHub's GraphQL API, regardless of the branch name), or when its name ends in `pull-suffix` followed by the number of a pull request merged into the followed version. If only the first commits of a patch were merged, only the remaining ones are applied. A pull request that the original reverted later still counts as merged, so look at `taken` when you miss a patch.
4. A patch whose added lines are already in the followed version for a third or more is still applied, and listed under `review` so you can check whether the original solved the same problem another way.
5. A patch that conflicts is left out and named with its files. When `allow-left-out` is `false` (the default), nothing is pushed and the job fails so a patch is never dropped silently. When `allow-left-out` is `true`, the candidate is pushed without that patch.
6. Paths matching `leave-out` are removed after all patches are applied, using [Bun.Glob](https://bun.com/docs/runtime/glob) syntax (a leading `!` keeps matching files again).
7. When the composed candidate matches `target`, nothing is pushed and `changed` is `false`, so the test and publish jobs do not run. If a candidate was pushed earlier but its tests failed or were cancelled before `publish` moved `target`, the next run keeps the same commit and still sets `changed` to `true`, so a version whose tests fail is tested again at each scheduled run until a patch or the original changes. Repeating a run with the same inputs produces the same commit.
8. Both `candidate` and `target` only move forward, with the previous commit recorded as a second parent. Patch branches are never pushed or deleted.

Each run writes a plain-English summary to the job's summary page showing the followed version, which patches are in, which were left out with their files, which were dropped because the original already has them, and which are worth a look.

## Inputs

| Input               | Default                                      | What it is                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`             | workflow's token                             | A token with Contents write (and Workflows write if composed files change `.github/workflows/**`)                                                                                                                |
| `mode`              | none                                         | `compose` to build the candidate branch, or `publish` to move the target branch to a tested commit. Required                                                                                                     |
| `upstream`          | none                                         | The original repository on github.com as `owner/name`. Required in `compose` mode                                                                                                                                |
| `follow`            | none                                         | Branch name in the original, or `release:<glob>` for the newest published matching release tag. Required in `compose` mode                                                                                       |
| `patches`           | `patches/**`                                 | Pattern of the fork's patch branches, in [Bun.Glob](https://bun.com/docs/runtime/glob) syntax, applied in name order                                                                                             |
| `pull-suffix`       | none                                         | Optional suffix before a pull request number at the end of a patch branch name (for example `-pr` for `patches/09-pr65484`), so patches that carry someone else's pull request leave once the original merges it |
| `candidate`         | `patched/candidate`                          | Branch where `compose` pushes the version to test                                                                                                                                                                |
| `target`            | `patched/main`                               | Branch that `publish` moves forward to the tested candidate commit                                                                                                                                               |
| `leave-out`         | none                                         | Paths of the original not to carry, one [Bun.Glob](https://bun.com/docs/runtime/glob) pattern per line, such as `.github/**`                                                                                     |
| `compose-message`   | `chore: compose {follow} {commit}`           | Title of the commit that composes a version (`{follow}` and short `{commit}`); trailers are always added below                                                                                                   |
| `leave-out-message` | `chore: leave out configured upstream paths` | Title of the commit that removes the paths listed in `leave-out`                                                                                                                                                 |
| `allow-left-out`    | `false`                                      | Push the candidate even when a patch conflicts, leaving it out, instead of failing with nothing pushed                                                                                                           |
| `commit`            | none                                         | The exact 40-character candidate commit that passed tests. Required in `publish` mode                                                                                                                            |

The action refuses to run when `candidate` or `target` matches `patches`, when either equals the branch being followed, when `candidate` and `target` are the same, or when any branch or tag name is not safe to pass to Git.

## Outputs

| Output     | What it is                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `commit`   | The candidate commit id (empty when `compose` stopped after a conflict with nothing pushed)                                  |
| `changed`  | `true` while `compose` has a candidate that `target` does not match yet, or when `publish` moved `target`; otherwise `false` |
| `left-out` | Patch branches left out because of a conflict, separated by spaces                                                           |
| `taken`    | Patch branches dropped because the original already holds their change, separated by spaces                                  |
| `review`   | Patch branches applied whose added lines were already in the original for a third or more                                    |

## When a run fails

| The message says                   | What to do                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Left out by a conflict             | Rebase the named patch branch onto the new version, or set `allow-left-out: true` if you want the other patches to keep updating                       |
| Refusing to publish                | `candidate` moved after tests started, or `target` is not an ancestor of `commit`. Let the newer run finish, or inspect `target` for unexpected pushes |
| cannot match patches               | Choose `candidate` and `target` names that do not match your `patches` pattern                                                                         |
| cannot be the followed branch      | Choose `candidate` and `target` names that differ from `follow`                                                                                        |
| refusing to allow a GitHub App     | A composed file touches `.github/workflows/**`. Add `.github/**` to `leave-out`, or pass a GitHub App token with Workflows write                       |
| No published release ... matches   | Check the glob after `release:` and make sure the original has at least one non-draft release whose tag fits                                           |
| Could not resolve to a PullRequest | The number after `pull-suffix` in a branch name is no pull request of the original. Rename that branch, or leave `pull-suffix` empty                   |
| API rate limit exceeded            | GitHub limited API requests for this token. Wait and rerun, or schedule the workflow less often                                                        |

Only github.com is supported.
