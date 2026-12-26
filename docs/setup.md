# Setup

This page takes you from an ordinary repository to one that reconciles by itself. You do it once per repository, as its owner. The examples use the default names, `main` for the release branch and `dev` for the integration branch.

## Before you start

You need:

- **Two protected branches.** `main` and `dev` each need a ruleset that requires pull requests and blocks force pushes and deletion.
- **Squash as the only merge method.** In Settings, General, Pull Requests, turn off "Allow merge commits" and "Allow rebase merging".
- **Environments and rulesets in your plan.** Public repositories have both on every plan. A private repository needs GitHub Pro, Team or Enterprise ([GitHub's page on environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)).
- **github.com.** GitHub Enterprise Server is not supported.
- **Git 2.38 or newer on the runner**, or 2.43 with a branch that closes a version. `ubuntu-latest` has both.

If the ruleset of `dev` has "Require branches to be up to date before merging", consider turning it off. The action leaves alone a pull request that already merges cleanly, so with that rule you still update those by hand.

## 1. Create the GitHub App

`dev` accepts only pull requests, and a push made with the workflow's own `GITHUB_TOKEN` starts no checks ([GitHub's documentation](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token#using-the-github_token-in-a-workflow)). A GitHub App can be allowed past the ruleset, and its key does not expire. It has to be yours, because whoever has the key can push to your repository.

1. Open Settings, Developer settings, GitHub Apps, New GitHub App. For an organization, start from the organization's settings.
2. Give it a name, and your repository's address as the homepage.
3. Under Webhook, turn off Active.
4. Under Repository permissions, set Contents, Pull requests and Workflows to "Read and write". Workflows is needed because GitHub otherwise refuses a push that changes a file under `.github/workflows`.
5. Allow it "Only on this account", and create it.
6. On the App's page, note the Client ID and choose Generate a private key. A `.pem` file downloads.

## 2. Install the App

On the App's page, choose Install App, your account, Only select repositories, and your repository.

## 3. Create the environment

In the repository's Settings, Environments, create `reconcile`.

1. Under Deployment branches and tags, choose Selected branches and tags, and add `main` and `dev`. Only this keeps another branch, with its own copy of the workflow, from getting the key.
2. Add no required reviewers and no wait timer. They would hold up every run.
3. Add the secrets `APP_CLIENT_ID` (the Client ID) and `APP_PRIVATE_KEY` (the whole `.pem` file, its BEGIN and END lines included).
4. Delete the `.pem` file.

To check it, run these with your repository's name. The first must show `custom_branch_policies: true`, and the second only `main` and `dev`:

```sh
gh api repos/OWNER/REPO/environments/reconcile --jq .deployment_branch_policy
gh api repos/OWNER/REPO/environments/reconcile/deployment-branch-policies --jq '.branch_policies[].name'
```

## 4. Let the App push to `dev`

In Settings, Rules, Rulesets, open the ruleset of `dev`. Under Bypass list, add the App and leave it on "Always allow". Change nothing on `main`: the action never pushes there.

## 5. Add the workflow

Copy the workflow from the [README](../README.md#-how-do-i-install-it) to `.github/workflows/reconcile.yml`. Name the action by the full commit SHA of a release, as for any action that receives a token.

Keep it as a workflow of its own, so a failure here never holds up a release. The first run is the next push to `main` or `dev`.

## Inputs

| Input                  | Default | What it is                                                                          |
| ---------------------- | ------- | ----------------------------------------------------------------------------------- |
| `token`                | none    | The App's token, from the step before. Required                                     |
| `release-branch`       | `main`  | The branch your releases go into                                                    |
| `integration-branch`   | `dev`   | The branch your other pull requests go into                                         |
| `stabilization-branch` | none    | The branch where a version is closed before its release, such as `next`             |
| `after-merge`          | none    | A command that finishes the merge of that branch into `dev`                         |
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

**With this on, the action changes files on `dev`.** Where both branches changed the same lines, those of `dev` stay, and the pull request that lost lines gets a comment ([how it works](how-it-works.md#after-a-push-to-the-branch-that-closes-a-version)).

If your repository has files that must be built again or checked after a merge, set `after-merge`. It is a Bash command that runs in the merged files. What it changes becomes part of the merge, and nothing is pushed if it fails:

```yaml
stabilization-branch: next
after-merge: |
  bun install --frozen-lockfile --ignore-scripts
  bun run build
  bun run check
```

Mark built files as `linguist-generated` in `.gitattributes`, so the comment leaves them out. Install the tools the command needs in a step before the action. In the command, `$RECONCILE_INTEGRATION_COMMIT` is the commit `dev` was at, so `git show "$RECONCILE_INTEGRATION_COMMIT:package.json"` prints the file as `dev` had it.

The command does not receive the token. But it runs your repository's code, and that of the packages the code installs, on the machine that holds it. So everyone who can merge into `next` or `dev` has to be someone you trust with the key.

## In an organization

The steps are the same, with these differences:

- **One App can serve many repositories.** Create it in the organization's settings, and install it on the repositories you choose. Each run still gets a token for its own repository only.
- **Keep the key in each repository's `reconcile` environment.** An organization secret cannot be limited to branches, so a workflow on any branch could read it.
- **The bypass can be in an organization ruleset**, if your plan has them. Look for Settings, Rules in your organization, because GitHub's pages disagree on which plans do ([one](https://docs.github.com/en/organizations/managing-organization-settings/creating-rulesets-for-repositories-in-your-organization), [the other](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)). A ruleset on each repository works as well.

## What you trust with it

**Anyone who can merge into `main`, `dev` or the branch that closes a version controls code that runs with the App's key.** That person could change the workflow, read the key, and push to `dev` past every rule. The key keeps working after the change is reverted.

If you are the only one who can merge, that adds no risk. Before you give someone else merge access, require an approving review on every pull request into `dev`. A review rule for certain files is not enough, because the workflow file is not the only one a job reads.

**To replace the key**, when someone leaves or it may have leaked: generate a new one on the App's page, replace the `APP_PRIVATE_KEY` secret, then delete the old one. To stop the App at once, take it off the bypass list or uninstall it.

## When a run fails

| The message says                             | What to do                                                                                                                 |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The token input is empty                     | The environment lacks a secret, or the job does not name `environment: reconcile`                                          |
| The token is malformed                       | Check that `token` comes from the step that creates the App's token                                                        |
| GitHub refused the push, always bypass actor | Add the App to the bypass list of `dev`, on "Always allow" ([step 4](#4-let-the-app-push-to-dev))                          |
| not the merge of exactly one pull request    | Something other than one pull request from `dev` moved `main`. Bring `main` into `dev` yourself, with a pull request       |
| differs from the tree of the released head   | `main` has something `dev` never had, such as a fix made there directly. Bring it into `dev` yourself, with a pull request |
| not a push to `main` or `dev`                | The workflow runs for another branch, or the inputs name other branches than `on.push.branches`                            |
| the after-merge command failed               | Merge `next` into a branch of `dev`, fix what the message shows, and open a pull request into `dev`                        |
| not the squash of a pull request into it     | Someone pushed to `next` without a pull request. Bring that commit into `dev` yourself, with a pull request                |
| is not a protected branch                    | Add a ruleset to both branches first                                                                                       |
| is not a plain branch name                   | Use a branch name with only letters, digits, `.`, `_`, `-` and `/`, up to 200 characters                                   |

Running a failed run on `main` again uses the same version of the action. If the action itself had the defect, update it on `dev`: the push to `dev` that brings the new version also repairs `main`.
