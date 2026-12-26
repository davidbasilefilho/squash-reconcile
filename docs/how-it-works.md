# How it works

This page explains what the action does after each push, what it refuses to do, and what a run costs. The examples use the default names, `main` for the release branch and `dev` for the integration branch.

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

This part is off unless you set `stabilization-branch` ([setup](setup.md#with-a-branch-that-closes-a-version)). The examples call that branch `next`: `dev` squashes into it, it takes the last fixes of a version, and it squashes into `main`.

After a release, `main` goes back into `next`, the branch the release came from, with the same checks as above and no file changed. Then `dev` gets what `next` gained, one pull request at a time:

- **Changes that do not touch each other** both stay.
- **Where both changed the same lines**, those of `dev` stay, so the version in development is not overwritten. The pull request gets a comment that names the files, so you can check whether its fix is still missing in `dev`.
- **Where one has a file and the other a folder or a link** of the same name, the one of `dev` stays, and the comment names it too.
- **A file that `next` added to a folder `dev` renamed** goes into the renamed folder.
- **A file that `dev` changed and `next` renamed** gets the change under its new name. When following the new names would lose a change of `dev`, for example because `dev` already uses one, that merge is made without them and the old and the new file both stay.
- **A file that `next` renamed to a name `dev` uses for another file** is no longer in `dev`, and one that `dev` had deleted comes back when `next` renamed it in such a merge. The comment names both.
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

## What a run costs

It fetches every branch it needs at once, and again only when a push shows that a branch moved. These numbers come from `mise run bench`, against a repository on the same machine:

| Run                                                       | Fetches and pushes | Git commands | Requests to GitHub |
| --------------------------------------------------------- | ------------------ | ------------ | ------------------ |
| After a release                                           | 2                  | 16           | 1                  |
| After a push to `dev`, with 5 pull requests that are fine | 1                  | 31           | 2                  |
