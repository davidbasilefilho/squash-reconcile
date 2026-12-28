# Clean Branches

This action finds branches left behind after finished work. By default it only lists them in the run summary. When you turn deletion on, it deletes only the branches whose tip commit is already in the repository through a merged pull request into the default branch or a protected branch, and lists every other branch for a person to judge.

## Turn on GitHub's own setting first

Before adding this action, turn on **Automatically delete head branches** in your repository:

1. Open **Settings**, **General**.
2. Scroll to **Pull Requests**.
3. Check **Automatically delete head branches**.

That setting handles most future merges as soon as they happen. This action adds two things GitHub's setting does not do:

- It cleans up branches left over from before you turned the setting on.
- It lists the branches nobody merged into a protected branch, such as closed pull requests, branches with commits added after a merge, or branches with no pull request, so a person can decide what to do with them.

## How to use it

Add this as `.github/workflows/clean-branches.yml`. Replace `<full commit SHA>` with the commit of the [release of Worker App](https://github.com/davidbasilefilho/worker-app/releases) you want:

```yaml
name: Clean branches

on:
  schedule:
    - cron: "0 9 * * 1"
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read

jobs:
  clean-branches:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Clean branches
        uses: davidbasilefilho/worker-app/clean-branches@<full commit SHA> # v0.4.0
```

This runs once a week (Mondays at 09:00 UTC) and whenever you start it by hand. While `delete` is `false`, the job needs only `contents: read` and `pull-requests: read`: no secret and no GitHub App.

After you have checked the summary and want the action to delete the first list, give the job `contents: write` and set `delete: true`:

```yaml
permissions:
  contents: write
  pull-requests: read

jobs:
  clean-branches:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Clean branches
        uses: davidbasilefilho/worker-app/clean-branches@<full commit SHA> # v0.4.0
        with:
          delete: true
          keep: |
            release/**
```

## What it leaves alone and what it lists

The action leaves these branches alone without listing them:

- The default branch.
- Branches protected by branch protection or by an active ruleset.
- Branches that match any glob pattern in `keep`.

- Branches that are the head (in this repository) or the base of an open pull request.

Protect every branch that lives on after a merge, such as `dev`, or name it in `keep`. Otherwise it looks like finished work once its last commit was merged into the default branch.

Every other branch goes into one of two lists in the run summary:

1. **Branches ready to delete** (deleted only when `delete: true`): the branch's tip commit is exactly the head commit of a merged pull request of this repository whose head was this branch (not a fork's branch of the same name), and that pull request went into the default branch or a protected branch. A branch reused after its merge has a different tip commit, so it stays.
2. **Branches for a person to judge** (never deleted): every other branch, with its pull request number (if any), the date of its last commit, and the reason:
   - Commits after the merge.
   - Pull request closed without merging.
   - Merged into a branch that is not protected.
   - No pull request.
   - More pull requests than were read, an unknown tip commit, an unknown pull request state, or a branch name that is not a plain branch name.

The action reads open pull requests again right before deleting, so a pull request opened after the listing keeps its branch. Each deletion checks that the branch still points to the commit that was checked, using GitHub's GraphQL `updateRefs` mutation with `beforeOid` and an all-zero `afterOid`. Because `updateRefs` is all or nothing for a single call, if a batch fails for a non-permission reason (such as a branch that moved), the action retries the branches in that batch one by one so that one moved branch does not stop the others.

The job needs no checkout.

## How to bring a deleted branch back

Every deleted branch is recorded in the run summary and in the job log with its full 40-character commit id. To restore one locally and push it back to GitHub:

```sh
git fetch origin <commit-id>
git push origin <commit-id>:refs/heads/<branch>
```

If you already have the commit in your clone, you only need the `git push` command.

## Inputs

| Input    | Default              | What it is                                                                                                                    |
| -------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `token`  | the workflow's token | A token with `contents: read` and `pull-requests: read` while listing, and `contents: write` when `delete` is `true`          |
| `keep`   | none                 | Branch patterns never to list or delete, one per line, in the syntax of [Bun.Glob](https://bun.com/docs/runtime/glob)         |
| `delete` | `false`              | When `true`, deletes only the first list (checked against each branch's commit id); when `false`, only writes the run summary |

## When a run fails

| The message says                                              | What to do                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| delete must be true or false                                  | Set `delete` to `true` or `false`                                                            |
| keep has more than 50 patterns                                | Combine patterns with globs or remove unused lines                                           |
| Resource not accessible by integration                        | Give the job `contents: read` and `pull-requests: read` (or `contents: write` when deleting) |
| Repository has branches but no default branch                 | Confirm the repository has a default branch configured on GitHub                             |
| Repository has more branches than this action reads           | Too many branches for the action's pagination limit (10,000)                                 |
| Repository has more open pull requests than this action reads | Too many open pull requests for the action's pagination limit (10,000)                       |

Only github.com is supported.
