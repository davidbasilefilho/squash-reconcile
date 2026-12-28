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
- **It conflicts only in files marked `linguist-generated`.** By default, that counts as a real conflict and gets a comment. When you turn on [`rebuild-generated`](#rebuilding-generated-files-on-pull-requests), the action leaves those pull requests for a separate build job without secrets, checks that only files marked `linguist-generated` on the base branch changed as plain regular files, and pushes the result. One conflict in any other file leaves the branch alone, with the comment as today.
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

Open pull requests into `next` get the same care as those into `dev`, with the same limits: same repository only, `skip-branches`, plain branch names, and `next` must be protected.

## What keeps it safe

- **It never forces a push over someone's work.** Every push only adds commits, and GitHub accepts it only while the branch is still the commit the merge was made on (`--force-with-lease` with that exact commit). A commit pushed or removed meanwhile is neither lost nor brought back.
- **It runs only its own code**, and the `after-merge.sh` of your repository if there is one. The program and its dependencies come from the commit your workflow names, and install without scripts. It works in its own folder, so a `bunfig.toml`, `.env` or `node_modules` of your repository cannot change it.
- **Pull request code never runs where the App's key or runner tokens are.** When you turn on `rebuild-generated`, the build runs in a separate job with no environment, no secrets and only a read-only workflow token, and `build-command` executes as a fresh unprivileged system user under `systemd-run` (`NoNewPrivileges=yes`, `PrivateTmp=yes`, `ProtectProc=invisible`, `ProtectSystem=strict`, `KillMode=control-group` and a `/dev/shm` of its own) with a stripped environment and can write only to its checkout, that `HOME` and a `/tmp` of its own. So pull request code cannot use `sudo`, read the runner's memory, steal `ACTIONS_RUNTIME_TOKEN`, poison the Actions cache of `dev` or `main`, or replace another pull request's artifact. The push runs in another job with the App's token, executes nothing from the pull request or the artifact, reads `linguist-generated` from the protected base branch only, verifies that every changed or deleted path is a plain regular file marked `linguist-generated` there and outside `.github/`, and pushes only to that pull request's branch.
- **It never opens your files.** Merges are computed from Git's own data (`git merge-tree` and `git commit-tree`) in an empty clone, which is deleted afterwards. Only for `after-merge.sh` and `phase: build` are they written to a folder, a separate repository that does not know the clone.
- **The token goes only where it is needed.** Only `git fetch` and `git push` receive it, for `github.com` alone, and it is hidden in the log. Hooks and the machine's own Git settings are off.
- **It checks what it reads.** Answers from GitHub, branch names, manifests and inputs are validated before they are used.
- **It refuses unprotected branches.** If GitHub says the branch that was pushed, or the stabilization branch, is not protected, the run stops.

## Inputs

| Input                         | Default                                                                    | What it is                                                                                                                                        |
| ----------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                       | none                                                                       | The App's token (`reconcile` and `push`), or the read-only `github.token` (`build`). Required                                                     |
| `release-branch`              | `main`                                                                     | The branch your releases go into                                                                                                                  |
| `integration-branch`          | `dev`                                                                      | The branch your other pull requests go into                                                                                                       |
| `stabilization-branch`        | none                                                                       | The branch where a version is closed before its release, such as `next`                                                                           |
| `skip-branches`               | none                                                                       | Branches of open pull requests that are never touched, one name or pattern per line                                                               |
| `rebuild-generated`           | `false`                                                                    | Whether to queue pull requests whose only conflicts are `linguist-generated` files for `build`                                                    |
| `phase`                       | `reconcile`                                                                | Which job is running: `reconcile`, `build` (without secrets) or `push` (verifies and pushes)                                                      |
| `build-command`               | none                                                                       | Bash command that builds the generated files when `phase` is `build`                                                                              |
| `rebuilds`                    | none                                                                       | One entry from `outputs.rebuilds` (`phase: build`), or the whole array (`phase: push`)                                                            |
| `release-merge-message`       | `chore: reconcile {from} into {into} after the release squash (#{number})` | Template for the release-back merge commit message. Allowed fields: `{from}`, `{into}`, `{number}`                                                |
| `stabilization-merge-message` | `chore: reconcile {from} into {into} (#{number})`                          | Template for stabilization-to-integration merge commit messages. Allowed fields: `{from}`, `{into}`, `{number}`                                   |
| `pull-merge-message`          | `Merge branch '{from}' into {into}`                                        | Template for merging a base branch into an open pull request, including `phase: push`. Allowed fields: `{from}`, `{into}`, `{number}`             |
| `conflict-comment`            | none                                                                       | Template for the whole conflict comment. Allowed fields: `{base}`, `{branch}`, `{count}`, `{files}`, `{run}`, `{note}`. Empty keeps default       |
| `kept-comment`                | none                                                                       | Template for the whole stabilization kept-lines comment. Allowed fields: `{base}`, `{branch}`, `{count}`, `{files}`, `{run}`. Empty keeps default |
| `build-failed-note`           | none                                                                       | Template for the `{note}` line when an automatic build fails. Allowed field: `{run}`. Empty keeps default                                         |

## Outputs

| Output     | What it is                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| `rebuilds` | JSON array of open pull requests queued for `build`, or `[]` when there are none or the feature is off |

**With other branch names**, set the two inputs, and use the same names in the workflow's `on.push.branches`, in the environment and in the rulesets.

**To skip branches**, write one pattern per line, in the syntax of [Bun.Glob](https://bun.com/docs/runtime/glob). `*` stops at a `/`, and `**` does not:

```yaml
skip-branches: |
  bot/state
  experiments/**
```

A pattern that starts with `!` means every branch except the ones it names, so `!main` skips nearly everything.

## Changing the messages and comments

Every message and comment the action leaves in your repository can be replaced, for example to match your commit convention or write comments in another language. Leave an input empty to keep its default text.

- **Merge messages** (`release-merge-message`, `stabilization-merge-message` and `pull-merge-message`) accept `{from}`, `{into}` and `{number}`.
- For `stabilization-merge-message`, when a commit on the stabilization branch is itself a merge with no pull request, `{number}` is omitted together with an optional `#`, parentheses around it, and spaces right before it (so ` (#{number})` disappears cleanly).
- **Comments** (`conflict-comment` and `kept-comment`) replace the whole comment and accept `{base}`, `{branch}`, `{count}` (the number of files, such as `3`), `{files}` (the list grouped by folder) and `{run}` (the address of the workflow run, empty when there is none). `conflict-comment` also accepts `{note}`, which is empty unless an automatic build failed. The hidden marker that keeps conflict comments from repeating is always added by the action and is not a field.
- **`build-failed-note`** replaces the `{note}` line when an automatic build fails and accepts `{run}`.

Branch and file names are escaped the same way whatever the template. An unknown field, an empty first line on a message (including `stabilization-merge-message` without a pull request number), control characters other than line breaks, or a comment that could pass GitHub's 65,536-character limit with the longest file list stops the run before anything is pushed or posted. Values inserted into a template are never read as templates again.

```yaml
with:
  release-merge-message: "chore: merge {from} back into {into} (#{number})"
  stabilization-merge-message: "chore: sync {from} into {into} (#{number})"
  pull-merge-message: "chore: update {into} from {from} (#{number})"
  build-failed-note: "Automatic rebuild failed ([run log]({run}))."
  conflict-comment: |
    ### Conflicts with `{base}`

    {count} file(s) changed on both branches.
    {note}

    {files}

    Run `git fetch origin && git switch {branch} && git merge origin/{base}` to resolve them.
  kept-comment: |
    ### Some lines stayed from `{base}`

    {count} file(s) from `{branch}` overlapped with `{base}`:

    {files}

    Check [this run]({run}) and open a pull request if a fix is still missing.
```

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

## Rebuilding generated files on pull requests

Repositories that commit built files (such as `dist/**` or `*.generated.json`) often see every open pull request conflict as soon as one merges, even when the human-written files do not touch each other.

This is off by default: nothing changes unless you set `rebuild-generated: true` and add the two follow-up jobs below.

Because building runs code from the pull request's branch, it must never run in the job that holds the GitHub App's key. Split the work across three jobs:

1. **`reconcile`** (with `environment: reconcile`) reconciles the branches as usual, queues pull requests whose only conflicts are in files marked `linguist-generated` in their base branch's `.gitattributes`, and writes them to `outputs.rebuilds`. Files under `.github/` never count as generated here, whatever their mark, because a workflow there runs with your secrets. When there are none, the other two jobs are skipped.
2. **`build`** (no environment, no secrets, `contents: read` only, on a GitHub-hosted Linux runner) runs one isolated job per queued pull request (`fail-fast: false`), merges the base branch into it, runs `build-command` as an unprivileged system user under `systemd-run`, checks that only `linguist-generated` regular files changed, and uploads the plain `manifest.json` and content-addressed blobs as an artifact. If one pull request's build fails, it uploads nothing and the others still finish.
3. **`push`** (with `environment: reconcile`) downloads the artifacts, re-verifies every pull request against GitHub and Git, reads `linguist-generated` from the protected base branch only, verifies every blob is a plain regular file with its declared SHA-256 hash and that only `linguist-generated` regular files changed in the final tree, and pushes the merge commit to each pull request's own branch while its head has not moved. When a pull request's build failed or its artifact is refused, `push` leaves the branch alone and posts the conflict comment once per branch head with one line saying the automatic build failed and linking to the run (never quoting the build log).

Because the workflow starts only on pushes to the long-lived branches (`on.push.branches`), pushing to a pull request's branch starts no new round of runs as long as nobody adds pull request branches to `on.push`.

```yaml
jobs:
  reconcile:
    if: github.ref_protected
    environment: reconcile
    runs-on: ubuntu-latest
    timeout-minutes: 20
    outputs:
      rebuilds: ${{ steps.reconcile.outputs.rebuilds }}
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
        id: reconcile
        uses: davidbasilefilho/worker-app/squash-reconcile@<full commit SHA> # v0.4.0
        with:
          token: ${{ steps.app-token.outputs.token }}
          stabilization-branch: next
          rebuild-generated: "true"

  build:
    needs: reconcile
    if: needs.reconcile.outputs.rebuilds != '' && needs.reconcile.outputs.rebuilds != '[]'
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: read
    strategy:
      fail-fast: false
      matrix:
        pull: ${{ fromJSON(needs.reconcile.outputs.rebuilds) }}
    steps:
      - name: Check out
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      # Install the tools your build needs here (for example jdx/mise-action or setup-node).
      - name: Build the generated files
        uses: davidbasilefilho/worker-app/squash-reconcile@<full commit SHA> # v0.4.0
        with:
          token: ${{ github.token }}
          phase: build
          rebuilds: ${{ toJSON(matrix.pull) }}
          build-command: |
            bun install --frozen-lockfile --ignore-scripts
            bun run build

  push:
    needs: [reconcile, build]
    if: >-
      !cancelled() &&
      needs.reconcile.result == 'success' &&
      needs.reconcile.outputs.rebuilds != '' &&
      needs.reconcile.outputs.rebuilds != '[]' &&
      (needs.build.result == 'success' || needs.build.result == 'failure')
    environment: reconcile
    runs-on: ubuntu-latest
    timeout-minutes: 10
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
      - name: Push the built files
        uses: davidbasilefilho/worker-app/squash-reconcile@<full commit SHA> # v0.4.0
        with:
          token: ${{ steps.app-token.outputs.token }}
          stabilization-branch: next
          phase: push
          rebuilds: ${{ needs.reconcile.outputs.rebuilds }}
```

Pass the same `release-branch`, `integration-branch`, `stabilization-branch`, `skip-branches`, and any message or comment inputs to `reconcile` and `push`. Inside `build-command`, `$RECONCILE_BASE_BRANCH`, `$RECONCILE_BASE_COMMIT`, `$RECONCILE_HEAD_BRANCH` and `$RECONCILE_HEAD_COMMIT` name the pull request and its base.

**What is trusted and what is not:**

- **Trusted:** `.gitattributes` on the protected base branch (`dev` or `next`), the workflow on that branch, and anyone who can merge into `main`, `dev` or `next`.
- **Not trusted:** the code, scripts, packages and `.gitattributes` of an open pull request, and the files the `build` job uploads. `phase: build` runs `build-command` as a fresh unprivileged system user inside `systemd-run` (`NoNewPrivileges=yes`, `PrivateTmp=yes`, `ProtectProc=invisible`, `ProtectSystem=strict`, `KillMode=control-group`), with a stripped environment (`RECONCILE_*`, `GITHUB_ENV`/`PATH`/`OUTPUT`/`STATE`/`STEP_SUMMARY`, `ACTIONS_*`, `GITHUB_TOKEN` and `*TOKEN` removed), its own temporary `HOME`, and can write only to its checkout, that `HOME` and a `/tmp` of its own. It fails closed where `systemd` or passwordless `sudo` is missing (it requires a GitHub-hosted Linux runner). Because pull request code cannot use `sudo` or read the runner's memory, it cannot steal `ACTIONS_RUNTIME_TOKEN`, poison the Actions cache of `dev` or `main`, or replace another pull request's artifact; and the `push` job verifies every file against the base branch's `.gitattributes` before pushing only to that pull request's own branch.

## When a run fails

| The message says                             | What to do                                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| The token input is empty                     | The environment lacks a secret, or the job does not name `environment: reconcile`                                                                 |
| The token is malformed                       | Check that `token` comes from the step that creates the App's token                                                                               |
| GitHub refused the push, always bypass actor | Add the App to the bypass list of `dev`, on "Always allow" ([step 4](setup.md#4-let-the-app-push-to-dev))                                         |
| not the merge of exactly one pull request    | Something other than one pull request from `dev` moved `main`. Bring `main` into `dev` yourself, with a pull request                              |
| differs from the tree of the released head   | `main` has something `dev` never had, such as a fix made there directly. Bring it into `dev` yourself, with a pull request                        |
| not a push to `main` or `dev`                | The workflow runs for another branch, or the inputs name other branches than `on.push.branches`                                                   |
| after-merge.sh failed                        | Merge `next` into a branch of `dev`, fix what the message shows, and open a pull request into `dev`                                               |
| The build command failed                     | Fix the build on that pull request's branch; the other pull requests in the run were still handled                                                |
| requires a Linux runner hosted by GitHub     | Run the `build` job on `ubuntu-latest` (it needs `systemd` and passwordless `sudo` to isolate pull request code)                                  |
| Refusing to change files under .github       | The build touched a file under `.github/`, or one not marked `linguist-generated` on the base branch, so nothing was pushed for that pull request |
| not the squash of a pull request into it     | Someone pushed to `next` without a pull request. Bring that commit into `dev` yourself, with a pull request                                       |
| is not a protected branch                    | Add a ruleset to both branches first                                                                                                              |
| is not a plain branch name                   | Use a branch name with only letters, digits, `.`, `_`, `-` and `/`, up to 200 characters                                                          |

Running a failed run on `main` again uses the same version of the action. If the action itself had the defect, update it on `dev`: the push to `dev` that brings the new version also repairs `main`.

## What a run costs

It fetches every branch it needs at once, and again only when a push shows that a branch moved. These numbers come from `mise run bench`, against a repository on the same machine:

| Run                                                       | Fetches and pushes | Git commands | Requests to GitHub |
| --------------------------------------------------------- | ------------------ | ------------ | ------------------ |
| After a release                                           | 2                  | 16           | 1                  |
| After a push to `dev`, with 5 pull requests that are fine | 1                  | 31           | 2                  |
