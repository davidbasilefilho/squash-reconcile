# Release

This action tags the commit of the run and publishes a GitHub release for it, with the files you give it. A version is released once: running the action again finishes what a failed run left, and changes nothing that is published.

## How to use it

Set `version` in your `package.json`, and add this as `.github/workflows/release.yml`. Every push to `main` then publishes the version it holds:

```yaml
name: Release

on:
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: release-${{ github.ref }}
  cancel-in-progress: false

jobs:
  release:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: write
    steps:
      - name: Release
        uses: davidbasilefilho/worker-app/release@<full commit SHA> # v0.3.0
```

Replace `<full commit SHA>` with the commit of the [release of Worker App](https://github.com/davidbasilefilho/worker-app/releases) you want, 0.3.0 or newer. The job needs the permission `contents: write` and nothing else: no secret and no GitHub App. The `concurrency` lines make a second push wait for the first.

Each push needs a version of its own, so raise it before you merge. A push that keeps the version of an earlier release fails and changes nothing. [`check-pull-request`](check-pull-request.md) can ask for the new version in the pull request already, with its input `version-file`.

The action reads the version from GitHub, so the job needs no checkout.

## With files

Build the files in a job that cannot write to the repository, and hand them to the job that publishes. The code you build, and that of its packages, then never runs where the token is. These jobs take the place of the one above, with your own commands in `Build`:

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Check out
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Build
        run: ./build.sh
      - name: Keep the files
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: files
          path: dist/
          if-no-files-found: error

  release:
    needs: build
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: write
    steps:
      - name: Get the files
        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: files
          path: dist
      - name: Release
        uses: davidbasilefilho/worker-app/release@<full commit SHA> # v0.3.0
        with:
          files: |
            dist/*.tar.gz
            dist/checksums.txt
```

`files` has one path or pattern per line. Paths start at the workspace, the folder the job works in. A full path such as `${{ runner.temp }}/app.zip` works too. Patterns use the syntax of [Bun.Glob](https://bun.com/docs/runtime/glob). Each line has to match a file, two files cannot have the same name, and a name can have only letters, digits, `.`, `_`, `+` and `-`.

The files go into a draft, which only people who can write to the repository see. It is published when every file is in it, so nobody downloads half a release.

## Pre-releases

To publish every push to `dev` as a pre-release, use the same workflow with `branches: [dev]` and this input:

```yaml
with:
  prerelease: true
```

A version such as `0.3.0` then becomes `0.3.0-dev.2026-12-26.19-34-34.g9feec6b`, with the time of the commit in UTC and its short hash. So each commit has its own version, and you raise the number only once per release. A version that already says it is a pre-release, such as `0.3.0-beta.1`, stays as it is.

To write that part yourself, set `prerelease-format`. With `dev.{number}`, the version becomes `0.3.0-dev.128`: `{number}` is how many commits the history of the commit holds, those of merged branches included. The others are `{date}`, `{time}` and `{sha}`, the short hash. The format needs `{sha}` or `{number}`, so that each commit has its own version.

A pre-release never becomes the latest release of the repository.

## Inputs

| Input               | Default                    | What it is                                                                                                  |
| ------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `token`             | the workflow's token       | A token that can write Contents                                                                             |
| `version`           | none                       | The version, such as `1.2.3`, when an earlier step knows it. Empty reads it from `version-file`             |
| `version-file`      | `package.json`             | The file with the version: a JSON file with a `version`, or a `Cargo.toml`, also of a workspace             |
| `prerelease`        | `false`                    | Whether this is a [pre-release](#pre-releases)                                                              |
| `tag-prefix`        | `v`                        | What the tag has before the version, such as `my-app-`                                                      |
| `name`              | the repository's name      | What the title has before the version                                                                       |
| `title`             | `{name} {version}`         | A template for the title of the release. Allowed fields: `{name}`, `{version}` and `{tag}`                  |
| `prerelease-format` | `dev.{date}.{time}.g{sha}` | What follows `-` on a [pre-release](#pre-releases). Allowed fields: `{date}`, `{time}`, `{sha}`, `{number}` |
| `files`             | none                       | The [files](#with-files) of the release, one path or pattern per line                                       |
| `notes`             | none                       | The text of the release. Empty lets GitHub list the pull requests merged since the last release             |

The version is always three numbers, with an optional pre-release part. The list of pull requests of a stable release starts at the newest stable tag of an older version, whatever pre-releases came in between.

## Outputs

| Output    | What it is                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------- |
| `version` | The released version, such as `1.2.3`                                                          |
| `tag`     | Its tag, such as `v1.2.3`                                                                      |
| `created` | `true` if this run published the release, `false` if it was [already there](#running-it-again) |

Give the step an `id` to read them, for example `${{ steps.release.outputs.tag }}`. A tag or a release made with the workflow's own token starts no other workflow, so put what comes after a release in the same one.

## Running it again

What a run does depends on what is there for the version:

- **Nothing.** The run publishes the release.
- **A tag on the same commit, or the draft of a run that failed.** The run finishes the release. It uploads the files to a draft of its own, because files built twice can differ, and tells you when the old draft is still there. Only people who can write to the repository see it, and you can delete it on the releases page. The action never deletes a draft or a release.
- **A published release on the same commit.** The run changes nothing and passes. The files stay those of the first run. If one that you name is missing there, the run fails.
- **A tag on another commit.** The run fails. Raise the version.

`created` says what this run saw. If GitHub published the release but its answer was lost on the way, that run fails, and the next one finds the release and says `false`. So do not use `created` as the only sign that a version is new, for example to announce it.

If two runs for one version overlap, one of them publishes and the other can fail and leave its draft.

## When a run fails

| The message says                                                                      | What to do                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| is already on the commit                                                              | The version was used for another commit. Raise it                                                                                                                                                                                             |
| is published without                                                                  | `files` names a file the published release does not have. Raise the version                                                                                                                                                                   |
| Resource not accessible by integration                                                | Give the job `permissions: contents: write`                                                                                                                                                                                                   |
| Resource not accessible by integration, or Not Found, and the job has that permission | The commit may change a file in `.github/workflows` that the default branch has in another form, which GitHub does not allow the workflow's own token to tag or release. Give `token` one from a GitHub App with Contents and Workflows write |
| is not in the commit                                                                  | `version-file` names a file that does not exist. The path starts at the root of the repository                                                                                                                                                |
| Set prerelease to true                                                                | The version has a pre-release part, such as `-beta.1`                                                                                                                                                                                         |
| matches no file                                                                       | The step that builds the files did not run, or puts them elsewhere                                                                                                                                                                            |
| could not reach GitHub                                                                | Run the failed job again. The release goes on from where it was                                                                                                                                                                               |

Only github.com is supported.
