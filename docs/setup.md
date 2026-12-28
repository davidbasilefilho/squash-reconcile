# Setup

This page creates the GitHub App and adds [`squash-reconcile`](squash-reconcile.md), the one action that needs it, to a repository. You create the App once, and repeat the steps after it for each repository, as its owner. The examples use the default names, `main` for the release branch and `dev` for the integration branch.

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

On the App's page, choose Install App, your account, Only select repositories, and your repository. The same App serves every repository of the account: install it on each one, and give each its own environment.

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

## In an organization

The steps are the same, with these differences:

- **The App belongs to the organization.** Create it in the organization's settings, and install it on the repositories you choose. Each run gets a token for its own repository only.
- **Keep the key in each repository's `reconcile` environment.** An organization secret cannot be limited to branches, so a workflow on any branch could read it.
- **The bypass can be in an organization ruleset**, if your plan has them. Look for Settings, Rules in your organization, because GitHub's pages disagree on which plans do ([one](https://docs.github.com/en/organizations/managing-organization-settings/creating-rulesets-for-repositories-in-your-organization), [the other](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)). A ruleset on each repository works as well.

## What you trust with it

**Put the App on the bypass list of only `dev` and the branch that closes a version.** The action updates the branch of an open pull request like anyone with write access. If another protected branch of yours, such as `1.x`, also lets the App bypass its rules, a pull request from it into `dev` would bring `dev` into it.

**Anyone who can merge into `main`, `dev` or the branch that closes a version controls code that runs with the App's key.** That person could change the workflow, read the key, and push to `dev` past every rule. The key keeps working after the change is reverted.

**Someone who can only push a pull request branch does not get the App's key or the runner's runtime token**, even when [`rebuild-generated`](squash-reconcile.md#rebuilding-generated-files-on-pull-requests) is on. The pull request's build runs in a separate job with no environment, no secrets and only a read-only workflow token, as an unprivileged system user under `systemd-run` so it cannot use `sudo`, read the runner's memory, poison the Actions cache of `dev` or `main`, or replace another pull request's artifact; the push runs in another job that executes nothing from the pull request, reads `linguist-generated` from the protected base branch only, verifies that only regular generated files changed, and pushes only to that pull request's branch.

If you are the only one who can merge, that adds no risk. Before you give someone else merge access, require an approving review on every pull request into `dev`. A review rule for certain files is not enough, because the workflow file is not the only one a job reads.

**To replace the key**, when someone leaves or it may have leaked: generate a new one on the App's page, replace the `APP_PRIVATE_KEY` secret, then delete the old one. To stop the App at once, take it off the bypass list or uninstall it.
