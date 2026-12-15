# Setup

Everything here is done once per repository by its owner, in this order. No workflow can do it, and nothing is repeated per release or per pull request. The examples use the default branch names, `main` for the release branch and `dev` for the integration branch.

## What the repository needs

- Two protected branches, each with a ruleset that requires pull requests and blocks force pushes and deletion.
- Squash as the only merge method: in Settings, General, Pull Requests, leave "Allow merge commits" and "Allow rebase merging" off. That setting, not the methods a ruleset lists, is what limits merges. The action needs no other method.
- github.com. GitHub Enterprise Server is not supported.

## 1. Create the GitHub App

Settings, Developer settings, GitHub Apps, New GitHub App (for an organization, the organization's settings).

- Give it a name and the repository URL as its homepage.
- Clear Webhook, Active. The action needs no events.
- Repository permissions: Contents, Pull requests and Workflows set to Read and write. Workflows is required: GitHub refuses a push that creates or changes a file under `.github/workflows` unless the token holds it, and both kinds of push can do that. The merge onto `dev` brings `main`'s side of the history, and merging a `dev` that changed workflow files into a pull request branch changes them there.
- Where can this GitHub App be installed: Only on this account.

Create it, note the Client ID, and under Private keys choose Generate a private key; a `.pem` file downloads.

Why your own App: a ruleset bypass actor is what lets a push skip the pull request rule, and a GitHub App is one ([bypass permissions](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository#granting-bypass-permissions-for-your-branch-or-tag-ruleset)). Its installation token also starts your normal `push` and `pull_request` workflows, which a push with `GITHUB_TOKEN` never does ([GITHUB_TOKEN](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token#using-the-github_token-in-a-workflow)), and its private key does not expire. The key has to be in your repository's secrets to mint that token, so an App cannot be shared between owners.

## 2. Install the App

On the App's page: Install App, your account, Only select repositories, the repository, Install.

## 3. Create the environment

Repository Settings, Environments, New environment, `reconcile`.

- Deployment branches and tags: Selected branches and tags, then add `main` and `dev`. This policy is what keeps a branch someone pushes, with a copy of the workflow, from receiving the secrets, because a job's own `if` comes from the pushed commit.
- No required reviewers and no wait timer, which would stall every run.
- Environment secrets: `APP_CLIENT_ID` (the Client ID) and `APP_PRIVATE_KEY` (the whole `.pem` file, BEGIN and END lines included). Then delete the `.pem` file.

Check it with the GitHub CLI: `gh api repos/OWNER/REPO/environments/reconcile --jq .deployment_branch_policy` shows `custom_branch_policies: true`, and `gh api repos/OWNER/REPO/environments/reconcile/deployment-branch-policies --jq '.branch_policies[].name'` lists only `main` and `dev`.

## 4. Let the App bypass the integration ruleset

Repository Settings, Rules, Rulesets, the ruleset of `dev`, Bypass list, Add bypass, select the App, keep Always allow (not "For pull requests only") and save. Change nothing on the `main` ruleset: the action never pushes there.

## 5. Add the workflow

Add the workflow from the [README](../README.md#how-do-i-install-it) as `.github/workflows/reconcile.yml`, with your branch names in both `on.push.branches` and the inputs. Keep it a workflow of its own, so a failed reconcile never blocks or cancels a release workflow, and keep `contents: read`: the writes use the App token only.

The first run is the next push to either branch.

## Inputs

| Input                | Default  | What it is                                                                                                                                                                 |
| -------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`              | required | The App installation token, from `actions/create-github-app-token` with Contents, Pull requests and Workflows write.                                                       |
| `release-branch`     | `main`   | The branch that receives release pull requests from the integration branch.                                                                                                |
| `integration-branch` | `dev`    | The branch that receives every other pull request.                                                                                                                         |
| `skip-branches`      | none     | Pull request branches never to update, one glob per line, matched with [Bun.Glob](https://bun.com/docs/runtime/glob) (`*` stays within a path segment, `**` crosses them). |

The action picks what to do from the pushed branch: a push to the release branch reconciles it into the integration branch, and a push to the integration branch does that when needed and then updates the open pull requests. A run for any other ref fails, so run it only on pushes to those two branches. It installs Bun on the runner's `PATH` and needs no checkout step.

## What this trusts

The `reconcile` environment hands the App key to every run on the two branches, and a run executes the workflow file of the commit that triggered it. So anyone who can merge a pull request into either branch can change that file and run their own code with the key: read it, or push to `dev` as the bypass actor, which no ruleset rule stops, force pushes and deletion included. The action never forces, but a program holding the key could. The key keeps working after the commit that exposed it is reverted.

For a sole owner this adds nothing. Before someone else gets merge access, narrow it: require an approving review on every pull request into `dev`, or use separate Apps for the two branches. A review rule on a list of paths is no boundary, because the workflow file is not the only file a job reads.

The action itself runs its own code, from the commit your workflow pins, in its own folder, and merges in a fresh clone under the runner's temporary folder. No file of your repository is loaded by the program that holds the token.

## Rotating the key

When someone with merge access leaves, or the key may have leaked: on the App's page choose Generate a private key, replace the `APP_PRIVATE_KEY` secret with it, then delete the old key. To stop the App at once, remove it from the bypass list or uninstall it.

## When a run fails

| Message                                         | What to do                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The token input is empty                        | The environment lacks a secret, or the job is not in the `reconcile` environment.                                                                                             |
| The token is malformed                          | The token is not 20 to 4096 visible ASCII characters; check the minting step.                                                                                                 |
| GitHub refused the push ... always bypass actor | Add the App to the integration ruleset's bypass list, on Always allow.                                                                                                        |
| not the merge of exactly one pull request       | The release branch moved by something other than one merged pull request from the integration branch. A person reconciles.                                                    |
| differs from the tree of the released head      | The release branch holds content the integration branch never had, such as a fix made on it directly. Merge it into the integration branch by hand through a reviewed change. |
| not a push to ...                               | The workflow runs on a ref that is neither branch, or the inputs name other branches than `on.push.branches`.                                                                 |

A rerun of a failed run on the release branch uses that commit's workflow, and so the same action version. When the cause was a defect in the action, the next push to the integration branch with a fixed version pinned heals it, because a run there reconciles the release branch first.
