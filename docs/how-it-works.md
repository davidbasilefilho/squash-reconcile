# How it works

Every pull request ends as a squash, so after a squash the integration branch (`dev` here) and the open pull request branches hold history the squash commit does not, and Git sees conflicts that are not real. The action runs on every push to the release branch (`main` here) and to `dev`. It reads the current heads of the branches and the open pull requests, not the event, so a rerun, a skipped run and two quick merges converge on the same result. The workflow in the README queues runs per branch and never cancels them; GitHub keeps only the newest pending run of a group, which loses nothing for that reason, and the two branches have separate groups so a `dev` run never replaces a pending `main` run.

## After a squash into `main`

When `main` is not an ancestor of `dev`:

1. It finds the one merged pull request from `dev` into `main` whose merge commit is the head of `main`, and requires `main`'s tree to equal the tree of that pull request's head, the `dev` commit that was released, and that commit to be in `dev`'s history. If either fails, the run fails and a person reconciles; `-s ours` is never used blindly.
2. It records a merge of `main` onto the current `dev` that keeps `dev`'s tree, the commit `git merge -s ours` would make, and checks that the result has `dev`'s tree and that `git merge-tree --write-tree` of `dev` and that commit yields exactly `dev`'s tree, so what is pushed cannot revert or add content.
3. It pushes the commit to `dev` with the App token, which the `dev` ruleset lets through as a bypass actor, only as a fast-forward of the `dev` it was built on and only while `dev` is still exactly that commit: the push carries a lease (`--force-with-lease=refs/heads/dev:<that commit>`), so GitHub updates the branch only if it has not moved in either direction, and the commit must descend from it, so nothing is ever overwritten. No pull request is opened, and no required check waits on a commit whose tree already passed them.
4. If `dev` moved after it was read, forward or back, the push is refused and the merge is decided again on the new `dev`, with every check above, up to three attempts, after which the run fails.
5. A run that finds `main` already in `dev` does nothing.

The commit is titled `chore: reconcile main into dev after the release squash (#N)` and authored as `github-actions[bot]`; the App's token makes the push. The push starts `dev`'s workflows, this one included, which finds `main` already in `dev` and updates the open pull requests.

## After any push to `dev`

The run first does the same as a run on `main` when `main` is not an ancestor of `dev`, with every guard above, and then updates the open pull requests. This heals a failed `main` run with `dev`'s pinned version of the action, which a rerun on `main` cannot do. Both steps run even when the first fails, and the run fails if either did, so a green `dev` run means `main` is in `dev`.

## Updating the open pull requests

For each open pull request whose base is `dev` and whose branch is in the same repository. Forks, other bases, the two long-lived branches, branch names that are not plain (letters, digits, `.`, `_`, `-` and `/`) and branches matching `skip-branches` are left alone.

- A branch that already holds `dev` is left alone.
- `dev` is merged into the branch when that is clean, with a normal merge commit, pushed with the same lease: only while the branch is still the commit the merge was built on, so a commit the author pushed, or removed, meanwhile is never lost or brought back. The pull request is read again before the push, so a pull request that changes during the run is decided again or left alone. The App token starts the pull request's own checks on that push.
- When the merge conflicts, `-s ours` is used only if every commit `dev` gained since the branch diverged is a content-free merge or the exact squash of a merged pull request whose head the branch already contains: the squash commit's tree equals Git's own merge of that head onto the squash's parent. This is the case of a pull request stacked on one that has since been squashed. The branch keeps its tree, and its later squash carries only its own changes.
- Otherwise the branch is untouched and the pull request gets one comment naming the conflicting files. The comment lists at most 30 paths, each cut to 200 characters, so it stays far below GitHub's 65536-character limit. It ends with a hidden marker derived from the file list and the branch tip, so a rerun does not post it twice, while a branch the author pushed to that conflicts again gets a new comment.

A pull request that cannot be updated for another reason is reported in the log and fails the run once the others are handled.

## What runs with the token

- The action runs its own code from the commit the workflow pins, in its own folder, with its own locked dependencies installed without scripts. It never runs from the workspace, so a `bunfig.toml`, `.env` or `node_modules` of the repository cannot configure it.
- It merges in a fresh, empty clone under the runner's temporary folder, removed afterwards, and computes every merge from Git's objects alone (`git merge-tree` and `git commit-tree`, the same merge algorithm as `git merge`), so nothing is checked out and the clone's work tree stays empty; only Git's own object database is written.
- Git authenticates with an HTTP header scoped to `github.com` that only the fetch and push commands receive. Local commands (merge-tree, commit-tree, rev-parse) run without the credential, with hooks, user and system configuration and signing turned off, and the raw token is in the environment of no Git command. The token and its header are masked in the log.
- Everything read from GitHub is decoded with a schema that checks every field it uses, and branch names from pull requests and inputs are checked before they reach Git.
- It refuses to run for a branch GitHub reports as unprotected (`GITHUB_REF_PROTECTED` set to `false`).

## How much a run costs

A run makes as few round trips to GitHub as it can. It fetches every branch it needs in one fetch, the long-lived branches and the branches of every pull request it may update, and fetches a branch again only after a push showed that it moved. It reads the merged pull requests only when a conflict needs them. Measured with `bun run bench` against a local remote (the round trips stand for network latency on GitHub):

| Scenario                                                      | Fetches and pushes | Git commands | API calls |
| ------------------------------------------------------------- | ------------------ | ------------ | --------- |
| Reconcile after a release                                     | 2                  | 16           | 1         |
| Push to `dev` with five open pull requests that merge cleanly | 6                  | 36           | 6         |
