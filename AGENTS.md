# Contributing

The rules every change follows. [docs/development.md](docs/development.md) explains the commands and how a release is made.

## The principle

Worker App is for people first and agents second, and has to work well for both. The history, the code and the docs read as a person wrote them, and a person can follow them without knowing which tool made them.

Do the same thing the same way everywhere, so that when two things differ, the difference means something. Before you add something, look at how the repository already does it.

## Safety

The actions hold a token that can push to a branch or publish a release, so their safety rests on these guards. A change that touches one needs a test that fails without it.

Squash Reconcile, whose key can push to a protected branch:

- The merge pushed to the integration branch changes no file, unless it brings a pull request from the stabilization branch, which a repository has to turn on.
- A push only adds commits, and only while the branch is still the commit the merge was made on (the lease).
- Merges run without a work tree, in a new clone outside the action's folder.
- Branch names are checked before they reach Git.
- Only fetch and push receive the token. The after-merge script of a repository gets neither the token nor a link to the clone.
- Code of a pull request runs only in the build phase, which has no secret, as a user of its own that can write only to its own folders.
- The push phase takes nothing from a build on trust: the files belong to that pull request and its commits, are regular, are marked `linguist-generated` on the protected base branch, and are not under `.github/`.

Release:

- A published release is never changed, and a tag is only created, never moved.
- The files go into a draft, and the release is published last. No draft or release is ever deleted, because another run can publish a draft at any moment.

Check Pull Request:

- It only reads, and never checks out or runs a file of the pull request.

All of them:

- Text from a pull request, a tag, a file name or an input never becomes part of a command, or a workflow command in the log.

## Code

- Use Effect for effects and errors, with tagged errors, and call `Effect.runPromise` only at an entry point. Decode everything read from GitHub with Effect Schema before using it.
- An action is generic. What only one repository needs stays in that repository, in a script or a workflow of its own.
- Prefer Bun's APIs and the Bun Shell `$` to Node's.
- Write JSDoc on everything exported. Open with what it does for its caller.
- Add a test only for a failure that matters and that no other test would catch. Name it as a short sentence about behavior.
- Keep the round trips and requests of a run from growing (`mise run bench`).

## Done

- Done means `mise run verify` passes.
- Titles of commits and pull requests follow [this grammar](docs/development.md#titles), in English. Write as the author, about what the change does and why.
- Pull requests go into `dev` and merge by squash. Only `dev` is released into `main`.
- The version is in `package.json` only, is `0.X.Y`, and changes through `mise run bump:patch` or `bump:minor`.
- Dependencies use zeroed carets (`^1.0.0`, `^0.4.0`), and external actions a full commit SHA with a `# vX.Y.Z` comment.

## The README

Keep its sections and their order, which `tests/readme.test.ts` checks: the pitch, `## 📦 How do I install it?`, `## 💡 Why Worker App?`, `## 🔧 Development`, `## ❤️ Special thanks` and `## 📄 License`. An emoji marks a section heading only. Write it for someone who has never seen the project, and put the detail in `docs/`.
