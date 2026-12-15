# Setup

Everything here is done once per repository by its owner, in this order. No workflow can do it, and nothing is repeated per release or per pull request. The examples use the default branch names, `main` for the release branch and `dev` for the integration branch.

## What the repository needs

- Two protected branches, each with a ruleset that requires pull requests and blocks force pushes and deletion.
- Squash as the only merge method: in Settings, General, Pull Requests, leave "Allow merge commits" and "Allow rebase merging" off. That setting, not the methods a ruleset lists, is what limits merges. The action needs no other method.
- github.com. GitHub Enterprise Server is not supported.
- A runner with Git 2.38 or newer (`git merge-tree --write-tree`); `ubuntu-latest` has it.
- A plan with environments for the repository: environments, their secrets and deployment branch policies are available for public repositories on every plan, and for private repositories on GitHub Pro, Team and Enterprise ([environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)).
- The action's repository must be public for your workflow to use it ([finding actions](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/find-and-customize-actions)).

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

| Input                | Default  | What it is                                                                                                                                                                                                                                                                                                       |
| -------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`              | required | The App installation token, from `actions/create-github-app-token` with Contents, Pull requests and Workflows write.                                                                                                                                                                                             |
| `release-branch`     | `main`   | The branch that receives release pull requests from the integration branch.                                                                                                                                                                                                                                      |
| `integration-branch` | `dev`    | The branch that receives every other pull request.                                                                                                                                                                                                                                                               |
| `skip-branches`      | none     | Pull request branches never to update, one glob per line, matched with [Bun.Glob](https://bun.com/docs/runtime/glob): `*` stays within a path segment and `**` crosses them. A pattern that starts with `!` is a negation and matches every branch except the ones it names, so `!main` skips nearly everything. |

The two branch inputs must be plain branch names (letters, digits, `.`, `_`, `-` and `/`, starting with a letter or digit, at most 200 characters, without `..`, `//`, a trailing `/` or `.`, or a `.lock` ending) and must differ. A pull request branch whose name is not plain is skipped the same way.

The action picks what to do from the pushed branch: a push to the release branch reconciles it into the integration branch, and a push to the integration branch does that when needed and then updates the open pull requests. A run for any other ref, or for a branch GitHub reports as unprotected, fails, so run it only on pushes to those two protected branches. It installs Bun on the runner's `PATH` and needs no checkout step.

## In an organization

The same steps work for repositories owned by an organization, with these differences:

- **One App for many repositories.** The organization can own the App: create it under the organization's Settings, Developer settings, GitHub Apps, then install it on all or only selected repositories ([registering](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [installing](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)). Each repository still mints its own token, which covers only that repository.
- **Keep the key in each repository's `reconcile` environment.** Organization secrets can be shared with selected repositories, but they have no branch or environment restriction, so every workflow on every branch of those repositories could read the App key, including one a contributor pushes on a new branch ([secrets](https://docs.github.com/en/actions/how-tos/security-for-github-actions/security-guides/using-secrets-in-github-actions)). An environment secret with a deployment branch policy reaches only jobs on the two branches. On GitHub Free, organization secrets are not available to private repositories at all.
- **The bypass can live in an organization ruleset.** Where your plan offers organization rulesets, one ruleset can target the integration branch across repositories, by name or by property, and list the App as a bypass actor on Always allow ([organization rulesets](https://docs.github.com/en/organizations/managing-organization-settings/creating-rulesets-for-repositories-in-your-organization)). GitHub's pages disagree on which plans those are: that page names Team and Enterprise, while [about rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) names only Enterprise, so check Settings, Rules in your organization. A ruleset on each repository works as well.
- **A fork of the action.** An organization that wants to run its own copy can fork this repository. A private repository's actions can be used only by other private repositories of the same owner, after Settings, Actions, General, Access allows it ([sharing from a private repository](https://docs.github.com/en/actions/how-tos/sharing-automations/sharing-actions-and-workflows-with-your-organization)).

## What this trusts

The `reconcile` environment hands the App key to every run on the two branches, and a run executes the workflow file of the commit that triggered it. So anyone who can merge a pull request into either branch can change that file and run their own code with the key: read it, or push to `dev` as the bypass actor, which no ruleset rule stops, force pushes and deletion included. The action only fast-forwards, but a program holding the key could do more. The key keeps working after the commit that exposed it is reverted.

For a sole owner this adds nothing. Before someone else gets merge access, narrow it: require an approving review on every pull request into `dev`, or use separate Apps for the two branches. A review rule on a list of paths is no boundary, because the workflow file is not the only file a job reads.

The action itself runs its own code, from the commit your workflow pins, in its own folder, and merges in a fresh clone under the runner's temporary folder. No file of your repository is loaded by the program that holds the token.

## Rotating the key

When someone with merge access leaves, or the key may have leaked: on the App's page choose Generate a private key, replace the `APP_PRIVATE_KEY` secret with it, then delete the old key. To stop the App at once, remove it from the bypass list or uninstall it.

## When a run fails

| Message                                            | What to do                                                                                                                                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The token input is empty                           | The environment lacks a secret, or the job is not in the `reconcile` environment.                                                                                                                                                     |
| The token is malformed                             | The token is not 20 to 4096 visible ASCII characters; check the minting step.                                                                                                                                                         |
| GitHub refused the push ... always bypass actor    | Add the App to the integration ruleset's bypass list, on Always allow.                                                                                                                                                                |
| not the merge of exactly one pull request          | The release branch moved by something other than one merged pull request from the integration branch. A person reconciles.                                                                                                            |
| differs from the tree ... of the released ... head | The release branch holds content the integration branch never had, such as a fix made on it directly. Merge it into the integration branch by hand through a reviewed change.                                                         |
| not a push to ...                                  | The workflow runs on a ref that is neither branch, or the inputs name other branches than `on.push.branches`.                                                                                                                         |
| is not a protected branch                          | GitHub reports the pushed branch as unprotected. Protect both branches with a ruleset or branch protection first.                                                                                                                     |
| is not a plain branch name                         | A branch input uses characters other than letters, digits, `.`, `_`, `-` and `/`, starts with something other than a letter or digit, is longer than 200 characters, holds `..` or `//`, ends with `/`, `.` or `.lock`, or is `HEAD`. |

A rerun of a failed run on the release branch uses that commit's workflow, and so the same action version. When the cause was a defect in the action, the next push to the integration branch with a fixed version pinned heals it, because a run there reconciles the release branch first.
