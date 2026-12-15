# How it works

Every pull request ends as a squash, so after a squash the integration branch (`dev` here) and the open pull request branches hold history the squash commit does not, and Git sees conflicts that are not real. The action runs on every push to the release branch (`main` here) and to `dev`. It reads the current heads of the branches and the open pull requests, not the event, so a rerun, a skipped run and two quick merges converge on the same result. The workflow in the README queues runs per branch and never cancels them; GitHub keeps only the newest pending run of a group, which loses nothing for that reason, and the two branches have separate groups so a `dev` run never replaces a pending `main` run.

## After a squash into `main`

When `main` is not an ancestor of `dev`:

1. It finds the one merged pull request from `dev` into `main` whose merge commit is the head of `main`, and requires `main`'s tree to equal the tree of that pull request's head, the `dev` commit that was released, and that commit to be in `dev`'s history. If either fails, the run fails and a person reconciles; `-s ours` is never used blindly.
2. It makes a `git merge -s ours` of `main` onto the current `dev` and checks that the result has `dev`'s tree.
3. Right before the push it fetches `dev` again and requires `git merge-tree --write-tree` of `dev` and that commit to yield exactly `dev`'s tree. This holds for any history, so what is pushed cannot revert or add content however `dev` moved meanwhile.
4. It pushes the commit to `dev` as a plain fast-forward, never forced, with the App token, which the `dev` ruleset lets through as a bypass actor. No pull request is opened, and no required check waits on a commit whose tree already passed them. If `dev` moved after the last look, the push is refused, whether as not a fast-forward or because the server's own update of the ref failed after the push began, and the merge is built again on the new `dev`, up to three attempts, after which the run fails.
5. A run that finds `main` already in `dev` does nothing.

The commit is titled `chore: reconcile main into dev after the release squash (#N)` and authored as `github-actions[bot]`; the App's token makes the push. The push starts `dev`'s workflows, this one included, which finds `main` already in `dev` and updates the open pull requests.

## After any push to `dev`

The run first does the same as a run on `main` when `main` is not an ancestor of `dev`, with every guard above, and then updates the open pull requests. This heals a failed `main` run with `dev`'s pinned version of the action, which a rerun on `main` cannot do. Both steps run even when the first fails, and the run fails if either did, so a green `dev` run means `main` is in `dev`.

## Updating the open pull requests

For each open pull request whose base is `dev` and whose branch is in the same repository. Forks, other bases, the two long-lived branches, branch names that are not plain (letters, digits, `.`, `_`, `-` and `/`) and branches matching `skip-branches` are left alone.

- A branch that already holds `dev` is left alone.
- `dev` is merged into the branch when that is clean, with a normal merge commit and no force push. Git refuses the push if the branch moved meanwhile, and the pull request is read again before the push, so a pull request that changes during the run is decided again or left alone. The App token starts the pull request's own checks on that push.
- When the merge conflicts, `-s ours` is used only if every commit `dev` gained since the branch diverged is a content-free merge or the exact squash of a merged pull request whose head the branch already contains: the squash commit's tree equals Git's own merge of that head onto the squash's parent. This is the case of a pull request stacked on one that has since been squashed. The branch keeps its tree, and its later squash carries only its own changes.
- Otherwise the branch is untouched and the pull request gets one comment naming the conflicting files. The comment lists at most 30 paths, each cut to 200 characters, so it stays far below GitHub's 65536-character limit. It ends with a hidden marker derived from the file list and the branch tip, so a rerun does not post it twice, while a branch the author pushed to that conflicts again gets a new comment.

A pull request that cannot be updated for another reason is reported in the log and fails the run once the others are handled.

## What runs with the token

- The action runs its own code from the commit the workflow pins, in its own folder, with its own locked dependencies installed without scripts. It never runs from the workspace, so a `bunfig.toml`, `.env` or `node_modules` of the repository cannot configure it.
- It merges in a fresh, empty clone under the runner's temporary folder, removed afterwards, so a branch's files are only ever data.
- Git authenticates with an HTTP header scoped to `github.com` that only the fetch and push commands receive. Local commands (checkout, merge, merge-tree) run without the credential, with hooks, user and system configuration and signing turned off, and the raw token is in the environment of no Git command. The token and its header are masked in the log.
- Everything read from GitHub is decoded with a schema that checks every field it uses, and branch names from pull requests and inputs are checked before they reach Git.
