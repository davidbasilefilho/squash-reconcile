# Squash Reconcile

This action is for repositories where pull requests squash into `dev`, and `dev` squashes into `main`. This page explains what it does after each push, what it refuses to do, its inputs and what a run costs. To install it, follow the [setup](setup.md). The examples use the default names, `main` for the release branch and `dev` for the integration branch.

## The problem

A squash turns a pull request into one new commit. The files are right, but Git does not know that the new commit holds the old ones. The next time the two branches meet, Git compares them from a point far in the past and reports conflicts in changes that are already merged.

The action fixes that by recording a merge, so Git knows the two sides are connected. It runs after every push to `main` and `dev`, and looks at the branches as they are at that moment, not at the event. Running it again, or missing a run, ends in the same result.

## After a release

A release squashes `dev` into `main`. The action then puts `main` into `dev` with a merge that changes no file, the same commit `git merge -s ours` makes. It does so only when it can prove that nothing is lost:

1. The head of `main` must be the squash of exactly one pull request from `dev`. Its files must equal those of that pull request, and that commit must still be in `dev`'s history. If not, the run fails and a person decides.
2. It makes the merge and checks that `dev`'s files stay the same.
3. It pushes only if `dev` is still the commit the merge was made on. If `dev` moved meanwhile, it starts again, three attempts at most.

It opens no pull request. The commit is titled `chore: reconcile main into dev after the release squash (#N)`, its author is `github-actions[bot]`, and the App makes the push, so `dev`'s own workflows start as usual.

## After a push to `dev`

It first repeats the step above if `main` is not in `dev` yet, so a run that failed on `main` heals here. Then it looks at every open pull request into `dev` whose branch is in the same repository:

- **It merges cleanly.** The branch is left alone. Updating it would only start its checks again.
- **It merges cleanly, but holds commits that were already squashed.** `dev` is merged into the branch, so the pull request shows only its own changes.
- **It conflicts only because of commits that were already squashed.** The branch's files stay and the conflict is gone. This is the usual case of a pull request built on top of another one. The action accepts it only when everything `dev` gained is either the exact squash of a pull request the branch already holds, or a merge that changed nothing.
- **It has a real conflict.** The branch is left alone, and the pull request gets one comment with the files, grouped by folder, and the commands to fix it. A new run does not repeat it. If you push to the branch and it conflicts again, you get a new comment.

Pull requests from forks, into other branches, or from a branch that matches `skip-branches` are left alone. So are branches whose names have unusual characters: only letters, digits, `.`, `_`, `-` and `/` are accepted.

If one pull request cannot be updated for another reason, the others are still handled, and the run fails at the end and names it.

## After a push to the branch that closes a version

This part is off unless you set `stabilization-branch` ([how](#with-a-branch-that-closes-a-version)). The examples call that branch `next`: `dev` squashes into it, it takes the last fixes of a version, and it squashes into `main`.

After a release, `main` goes back into `next`, the branch the release came from, with the same checks as above and no file changed. Then `dev` gets what `next` gained, one pull request at a time:

- **Changes that do not touch each other** both stay.
- **Where both changed the same lines**, those of `dev` stay, so the version in development is not overwritten. The pull request gets a comment that names the files, so you can check whether its fix is still missing in `dev`.
- **Where one has a file and the other a folder or a link** of the same name, the one of `dev` stays, and the comment names it too.
- **A file that `next` added to a folder `dev` renamed** goes into the renamed folder.
- **A file that `dev` changed and `next` renamed** gets the change under its new name. When following the new names would lose a change of `dev`, for example because `dev` already uses one, that merge is made without them and the old and the new file both stay.
- **A file that `next` renamed to a name `dev` uses for another file** is no longer in `dev`, and one that `dev` had deleted comes back when `next` renamed it in such a merge. The comment names both, and the log of the run has the whole list.
- **The squash of `dev` into `next`** brings nothing: `dev` already has it, and its files stay.
- **A commit that no pull request made** stops the run, because nobody reviewed it.

If `dev` has the script `.github/squash-reconcile/after-merge.sh`, the action then runs it on the result, in a folder of its own. What it changes becomes part of the merge, except inside a submodule, and if it fails nothing is pushed.

## What keeps it safe

- **It never forces a push over someone's work.** Every push only adds commits, and GitHub accepts it only while the branch is still the commit the merge was made on (`--force-with-lease` with that exact commit). A commit pushed or removed meanwhile is neither lost nor brought back.
- **It runs only its own code**, and the `after-merge.sh` of your repository if there is one. The program and its dependencies come from the commit your workflow names, and install without scripts. It works in its own folder, so a `bunfig.toml`, `.env` or `node_modules` of your repository cannot change it.
- **It never opens your files.** Merges are computed from Git's own data (`git merge-tree` and `git commit-tree`) in an empty clone, which is deleted afterwards. Only for `after-merge.sh` are they written to a folder, a separate repository that does not know the clone.
- **The token goes only where it is needed.** Only `git fetch` and `git push` receive it, for `github.com` alone, and it is hidden in the log. Hooks and the machine's own Git settings are off.
- **It checks what it reads.** Answers from GitHub, branch names and inputs are validated before they are used.
- **It refuses unprotected branches.** If GitHub says the branch that was pushed is not protected, the run stops.

## Inputs

| Input                  | Default | What it is                                                                          |
| ---------------------- | ------- | ----------------------------------------------------------------------------------- |
| `token`                | none    | The App's token, from the step before. Required                                     |
| `release-branch`       | `main`  | The branch your releases go into                                                    |
| `integration-branch`   | `dev`   | The branch your other pull requests go into                                         |
| `stabilization-branch` | none    | The branch where a version is closed before its release, such as `next`             |
| `skip-branches`        | none    | Branches of open pull requests that are never touched, one name or pattern per line |

**With other branch names**, set the two inputs, and use the same names in the workflow's `on.push.branches`, in the environment and in the rulesets.

**To skip branches**, write one pattern per line, in the syntax of [Bun.Glob](https://bun.com/docs/runtime/glob). `*` stops at a `/`, and `**` does not:

```yaml
skip-branches: |
  bot/state
  experiments/**
```

A pattern that starts with `!` means every branch except the ones it names, so `!main` skips nearly everything.

## With a branch that closes a version

Some projects squash `dev` into a third branch, such as `next`, to finish a version there while `dev` moves on to the one after it. The release then goes from `next` to `main`. To have the action bring the fixes of `next` into `dev` by itself:

1. Give `next` the same ruleset as `dev`, with the App on its bypass list.
2. Add `next` to the workflow's `on.push.branches` and to the branches of the `reconcile` environment.
3. Set `stabilization-branch: next`.

**With this on, the action changes files on `dev`.** Where both branches changed the same lines, those of `dev` stay, and the pull request that lost lines gets a comment ([how it works](#after-a-push-to-the-branch-that-closes-a-version)).

If your repository has files that must be built again or checked after a merge, add the Bash script `.github/squash-reconcile/after-merge.sh` to `dev`. The action finds it there and runs it in the merged files, and it stops at the first command that fails. What it changes becomes part of the merge, and nothing is pushed if it fails:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run check
```

Mark built files as `linguist-generated` in `.gitattributes`, so the comment leaves them out. Install the tools the script needs in a step before the action. In the script, `$RECONCILE_INTEGRATION_COMMIT` is the commit `dev` was at, so `git show "$RECONCILE_INTEGRATION_COMMIT:package.json"` prints the file as `dev` had it.

The script does not receive the token. But it runs your repository's code, and that of the packages the code installs, on the machine that holds it. So everyone who can merge into `next` or `dev` has to be someone you trust with the key.

## When a run fails

| The message says                             | What to do                                                                                                                 |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The token input is empty                     | The environment lacks a secret, or the job does not name `environment: reconcile`                                          |
| The token is malformed                       | Check that `token` comes from the step that creates the App's token                                                        |
| GitHub refused the push, always bypass actor | Add the App to the bypass list of `dev`, on "Always allow" ([step 4](setup.md#4-let-the-app-push-to-dev))                  |
| not the merge of exactly one pull request    | Something other than one pull request from `dev` moved `main`. Bring `main` into `dev` yourself, with a pull request       |
| differs from the tree of the released head   | `main` has something `dev` never had, such as a fix made there directly. Bring it into `dev` yourself, with a pull request |
| not a push to `main` or `dev`                | The workflow runs for another branch, or the inputs name other branches than `on.push.branches`                            |
| after-merge.sh failed                        | Merge `next` into a branch of `dev`, fix what the message shows, and open a pull request into `dev`                        |
| not the squash of a pull request into it     | Someone pushed to `next` without a pull request. Bring that commit into `dev` yourself, with a pull request                |
| is not a protected branch                    | Add a ruleset to both branches first                                                                                       |
| is not a plain branch name                   | Use a branch name with only letters, digits, `.`, `_`, `-` and `/`, up to 200 characters                                   |

Running a failed run on `main` again uses the same version of the action. If the action itself had the defect, update it on `dev`: the push to `dev` that brings the new version also repairs `main`.

## What a run costs

It fetches every branch it needs at once, and again only when a push shows that a branch moved. These numbers come from `mise run bench`, against a repository on the same machine:

| Run                                                       | Fetches and pushes | Git commands | Requests to GitHub |
| --------------------------------------------------------- | ------------------ | ------------ | ------------------ |
| After a release                                           | 2                  | 16           | 1                  |
| After a push to `dev`, with 5 pull requests that are fine | 1                  | 31           | 2                  |
