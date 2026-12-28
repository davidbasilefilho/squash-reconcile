# Apply Settings

This action keeps the merge settings and rulesets of a repository equal to JSON files in the repository, so you can review every change in a pull request instead of clicking through Settings. Nothing changes on GitHub until you see the difference and confirm it. A ruleset that exists only on GitHub is named and never deleted.

It runs as two jobs:

- **`plan`** compares your files with GitHub, writes each difference in the run summary in plain words, and outputs `changes` and a digest called `approved`.
- **`apply`** runs only when `plan` found changes, waits for your confirmation in the `settings` environment, mints the token of a dedicated GitHub App, and makes the approved changes. If the files or visible settings moved since `plan`, it fails and changes nothing.

## Before you start

You need:

- **Environments and rulesets in your plan.** Public repositories have both on every plan. A private repository needs GitHub Pro, Team or Enterprise ([GitHub's page on environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)).
- **github.com.** GitHub Enterprise Server is not supported.

## 1. Create a second GitHub App

Create a separate GitHub App for `apply-settings`. Do **not** reuse the App that [`squash-reconcile`](squash-reconcile.md) uses:

- The `reconcile` environment has no required reviewer, so its key works on every push to `main` or `dev` without a person approving it.
- The `Administration` permission can remove every branch protection and ruleset, change repository settings, and delete releases. Keeping it in its own App behind a required reviewer means nothing can use that power without your approval.

Steps:

1. Open Settings, Developer settings, GitHub Apps, New GitHub App (or the organization's settings for an organization).
2. Give it a name (for example, `my-repo-settings`), and your repository's address as the homepage.
3. Under Webhook, turn off Active.
4. Under Repository permissions, set **Administration** to "Read and write" and **Contents** to "Read-only". GitHub adds Metadata read automatically.
5. Allow it "Only on this account", and create it.
6. On the App's page, note the Client ID and choose Generate a private key. A `.pem` file downloads.
7. Choose Install App, your account, Only select repositories, and your repository.

## 2. Create the `settings` environment

In your repository's Settings, Environments, create `settings`:

1. Under **Required reviewers**, add yourself (or the maintainers who approve setting changes). If you are the only maintainer, leave "Prevent self-review" off so you can approve your own runs.
2. Under **Deployment branches and tags**, choose **Selected branches and tags**, and add `main` only. Otherwise another branch could change the workflow and ask for the key.
3. Add the secrets `SETTINGS_APP_CLIENT_ID` (the Client ID) and `SETTINGS_APP_PRIVATE_KEY` (the whole `.pem` file, its BEGIN and END lines included).
4. Delete the downloaded `.pem` file.

`plan` checks this environment before it asks for anything. It fails when the environment does not exist, has no required reviewer, or does not limit its branches (including when custom branch policies are enabled with no branch policy added).

## 3. Add the workflow

Add this as `.github/workflows/settings.yml`. Replace `<full commit SHA>` with the commit of the [release of Worker App](https://github.com/davidbasilefilho/worker-app/releases) you want:

```yaml
name: Settings

on:
  push:
    branches: [main]
  schedule:
    - cron: "0 9 * * 1"
  workflow_dispatch:

permissions:
  contents: read
  actions: read

concurrency:
  group: settings
  # A newer push replaces the question that still waits, instead of queueing behind it.
  # A run cut short is safe, because the next plan compares again.
  cancel-in-progress: true

jobs:
  plan:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      changes: ${{ steps.plan.outputs.changes }}
      approved: ${{ steps.plan.outputs.approved }}
    steps:
      - name: Plan settings
        id: plan
        uses: davidbasilefilho/worker-app/apply-settings@<full commit SHA> # v0.4.0
        with:
          mode: plan

  apply:
    needs: plan
    if: needs.plan.outputs.changes == 'true'
    environment: settings
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Mint the GitHub App token
        id: app-token
        uses: actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e # v3.5.0
        with:
          client-id: ${{ secrets.SETTINGS_APP_CLIENT_ID }}
          private-key: ${{ secrets.SETTINGS_APP_PRIVATE_KEY }}
          permission-administration: write
          permission-contents: read
      - name: Apply settings
        uses: davidbasilefilho/worker-app/apply-settings@<full commit SHA> # v0.4.0
        with:
          mode: apply
          token: ${{ steps.app-token.outputs.token }}
          approved: ${{ needs.plan.outputs.approved }}
```

`actions: read` lets `plan` read the `settings` environment and its branch policies on private repositories. On public repositories, GitHub allows those reads without it too.

GitHub hands out `SETTINGS_APP_PRIVATE_KEY` only after the required reviewer approves the `apply` job.

## Settings files

The default file is `.github/settings.json`. It is JSON with GitHub's own field names, so GitHub's documentation and its ruleset export match directly. An unknown key fails by name.

```json
{
  "repository": {
    "allow_merge_commit": false,
    "allow_squash_merge": true,
    "allow_rebase_merge": false,
    "squash_merge_commit_title": "PR_TITLE",
    "squash_merge_commit_message": "PR_BODY",
    "allow_auto_merge": true,
    "allow_update_branch": false,
    "delete_branch_on_merge": true,
    "web_commit_signoff_required": false
  },
  "rulesets": [
    {
      "name": "main",
      "target": "branch",
      "enforcement": "active",
      "conditions": {
        "ref_name": {
          "include": ["refs/heads/main"],
          "exclude": []
        }
      },
      "rules": [
        { "type": "deletion" },
        { "type": "non_fast_forward" },
        {
          "type": "pull_request",
          "parameters": {
            "required_approving_review_count": 1
          }
        }
      ]
    }
  ]
}
```

### Supported `repository` keys

- `allow_merge_commit` (boolean)
- `allow_squash_merge` (boolean)
- `allow_rebase_merge` (boolean)
- `squash_merge_commit_title` (`PR_TITLE` or `COMMIT_OR_PR_TITLE`)
- `squash_merge_commit_message` (`PR_BODY`, `COMMIT_MESSAGES`, or `BLANK`)
- `merge_commit_title` (`PR_TITLE` or `MERGE_MESSAGE`)
- `merge_commit_message` (`PR_BODY`, `PR_TITLE`, or `BLANK`)
- `allow_auto_merge` (boolean)
- `allow_update_branch` (boolean)
- `delete_branch_on_merge` (boolean)
- `web_commit_signoff_required` (boolean)

`plan` reads these through GraphQL because GitHub hides them from a reader in REST. When anything differs, `apply` sends every key the files name in a single `PATCH` request, adding the present title when the files name only `squash_merge_commit_message` or `merge_commit_message`.

### Rulesets

Each entry in `rulesets` uses the REST API shape: `name`, `target`, `enforcement`, `conditions`, `rules`, and `bypass_actors`. Read-only fields from GitHub's ruleset export (`id`, `node_id`, `source_type`, `source`, `created_at`, `updated_at`, `_links`, `current_user_can_bypass`) are accepted and ignored.

When comparing rulesets:

- Only the fields your file names are compared, so defaults that GitHub adds do not show up as differences.
- Order does not matter in lists.
- A rule type that only GitHub has in a ruleset your file names counts as a difference.

Only repository rulesets are read (`includes_parents=false`). Organization rulesets are left alone.

### Sharing and merging files

List one file per line in `files`. A line can also reference a file in a public repository pinned to a full 40-character commit SHA:

```yaml
with:
  files: |
    acme/repo-defaults/base.json@0123456789abcdef0123456789abcdef01234567
    .github/settings.json
```

Files from another repository are read from `raw.githubusercontent.com` without sending your repository's token, refusing redirects and capping file size at 1 MiB.

Files are merged in order:

- A key in `repository` from a later file replaces the earlier one. Set a key to `null` to remove it from the merged settings.
- Setting `"repository": null` clears all earlier repository keys.
- A ruleset with the same `name` in a later file replaces the earlier one.
- Setting `"rulesets": null` clears all earlier rulesets. (Because `rulesets` is a list in the REST API format, a single ruleset cannot be removed by `null`; replace it by name or set its `enforcement` to `"disabled"`.)

GitHub replaces the rules and the conditions of a ruleset as a whole, so when a ruleset is updated, whatever your files do not name in them is left to GitHub, such as the app that a required check has to come from. `plan` lists what the ruleset has now, and `apply` stops when one of these changed after the plan. Name them in your files to keep them.

## What cannot be seen before approval

A reader token cannot see these settings on GitHub, so they are handled differently:

- **Ruleset bypass lists (`bypass_actors`).** `plan` prints the wanted list and says that the present one cannot be seen before the approval. The digest excludes the present bypass list so `plan` and `apply` still match. During `apply`, the App token compares and updates `bypass_actors` whenever it differs, regardless of `always-ask`. When only a bypass list changed, set `always-ask: true` on `plan` so it still asks for approval.
- **Allowed Actions, workflow token permissions, and environments.** These are left out because a reader cannot inspect them before the approval.

## Inputs

| Input         | Default                 | What it is                                                                                                                                       |
| ------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `token`       | the workflow's token    | A token with Contents read (and Actions read on private repos) in `plan`, or an App token with Administration write and Contents read in `apply` |
| `mode`        | `plan`                  | `plan` compares and writes the summary; `apply` applies what `plan` approved                                                                     |
| `files`       | `.github/settings.json` | Settings files, one per line (or `owner/repo/path@<full commit SHA>` for a public repo)                                                          |
| `environment` | `settings`              | The environment `plan` verifies before asking for approval                                                                                       |
| `approved`    | none                    | The 64-character digest output by `plan`. Required in `apply`                                                                                    |
| `always-ask`  | `false`                 | When `true`, `plan` outputs `changes: true` even without a visible difference                                                                    |

## Outputs

| Output     | What it is                                                                                |
| ---------- | ----------------------------------------------------------------------------------------- |
| `changes`  | `true` if `plan` found visible differences (or `always-ask` is `true`), `false` otherwise |
| `approved` | The SHA-256 digest of the wanted settings and the visible present settings                |

## When a run fails

| The message says                                            | What to do                                                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| environment ... does not exist                              | Create the environment named in `environment` (default `settings`)                            |
| has no required reviewer                                    | Add at least one required reviewer to the environment                                         |
| does not limit its branches                                 | Set deployment branches and tags to protected branches or selected branches (such as `main`)  |
| has no deployment branch policy configured                  | Add `main` under the environment's selected branches and tags                                 |
| has unknown key                                             | Fix the key name in the settings file named in the error                                      |
| changed since the plan                                      | Files or visible GitHub settings moved after `plan`. Run `plan` again and review the new diff |
| Failed to ... Made: ... Not made: ...                       | Fix the problem GitHub reported and run `plan` and `apply` again; completed changes stay      |
| More than one repository ruleset is named                   | Give each ruleset on GitHub a unique name before managing it                                  |
| must be a path or owner/repo/path@<40-character commit SHA> | Pin remote settings files to a full 40-character commit SHA                                   |
| is larger than 1048576 bytes                                | Keep shared settings files under 1 MiB                                                        |

Only github.com is supported.
