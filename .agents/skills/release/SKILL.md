---
name: release
description: Prepares and publishes Tau releases through the GitHub Actions Release workflow. Use when the user explicitly asks to release Tau, cut a patch/minor/major release, prepare a draft, or publish an approved draft.
disable-model-invocation: true
---

# Release Tau

Follow this flow only when explicitly invoked. Creating or editing this skill is not authorization to release. A release request authorizes the version-bump commit, normal push, workflow dispatch, draft notes, and a post-publication README download-link commit and normal push—not publication.

## Sources and boundaries

Read `AGENTS.md`, `docs/releases.md`, `.github/workflows/release.yml`, `.github/workflows/gpui-mac.yml`, `.github/actions/prepare-gpui-sign/action.yml`, and `scripts/release-preflight.sh` before acting. Current repository code and docs are authoritative; stop and clarify if they conflict with this flow. Use `gh` for GitHub operations and resolve the repository from `origin`; pass `--repo "$REPO"` explicitly. Variables in commands below must be filled from verified state, not guessed.

This skill does not change release infrastructure, manage signing credentials, merge branches, fix unrelated code, force-push, overwrite tags/assets, or publish without approval. Never expose credentials. Do not use Pi's multi-agent workflow tool: “Release workflow” here means GitHub Actions `.github/workflows/release.yml`.

## 1. Preflight and choose a version

- Check GitHub authentication, `git status --short`, branch, remotes, and pending commits. Require a completely clean working tree, including untracked files. If dirty, stop and ask the user to commit or set aside changes; do not commit, stash, or discard them.
- Require local `main`. Fetch `origin` and tags without forcing updates. If behind, fast-forward only; if diverged or on another branch, stop rather than merge, rebase, or switch automatically.
- Inspect all local commits that will be pushed. Show their scope with the proposed release version before pushing; ask if anything appears unrelated or unexpected.
- Inspect existing releases (including drafts), tags, and active/pending Release runs. Do not dispatch a competing run. If an unfinished draft/run exists, ask whether to resume it or prepare a separate release; never silently publish, delete, or supersede it.
- Require `node scripts/release-version.mjs` to succeed. It checks the GPUI app, both Cargo manifests and lockfiles, the native plist and the remaining Tauri metadata.
- Unless the user already specified `patch`, `minor`, or `major`, ask with all three resulting version numbers. Apply ordinary stable SemVer arithmetic: patch increments patch; minor increments minor and resets patch; major increments major and resets minor and patch. Do not infer a bump from the diff or make special exceptions for `0.x`.
- Set `VERSION` and `TAG=v<version>`. Verify neither the exact tag nor a release for it exists remotely. API errors are not evidence of absence. Stop on collisions rather than replacing anything.

For an explicit request to resume a draft, skip bumping and dispatching only after identifying its exact version, tag, successful workflow run, and commit. Continue with the verification and approval gates below; if provenance cannot be established, stop.

## 2. Bump and verify

Update only the version fields in:

- `package.json`
- `src-tauri/tauri.conf.json`
- `src-tauri/Cargo.toml` and `gpui/Cargo.toml` (package versions only)
- `gpui/mac/Info.plist` (both `CFBundleShortVersionString` and `CFBundleVersion`)

Refresh each lock with Cargo, not a broad dependency update:

```sh
cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --filter-platform aarch64-apple-darwin >/dev/null
(cd gpui && cargo metadata --format-version 1 --filter-platform aarch64-apple-darwin >/dev/null)
node scripts/release-version.mjs
```

Expect only `tau` in `src-tauri/Cargo.lock` and `tau` plus `tau-gpui` in `gpui/Cargo.lock` to change. Stop on unexplained churn.

Run the full checks every time before committing and pushing:

```sh
bun run format
bun run lint
bun run build
bun run test
bun run test:e2e
bun run test:gpui
(cd gpui && cargo fmt --check && cargo clippy --locked --features app --all-targets -- -D warnings && cargo test --locked --features app && cargo build --locked --features app)
cargo fmt --check --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

`build` includes TypeScript checks. Do not substitute cached results or the CI production build for these checks. Report failed or unavailable checks and stop. Inspect auto-format changes; do not bundle unrelated formatting fixes into the release commit. Any code changes require rechecking the resulting tree.

Review the final version-only diff, stage explicit paths, and commit as `chore: release v<version>`. Record the full commit SHA as `RELEASE_SHA`. Ensure the tree is clean.

## 3. Push and dispatch

Push all intended local `main` commits, including the version bump, with a normal `git push origin main`. Never create or push the version tag here: an existing tag prevents the workflow from running.

Verify the remote `main` SHA equals `RELEASE_SHA` immediately before dispatch. Stop if it differs; do not dispatch against an unreviewed newer commit.

```sh
gh workflow run release.yml --repo "$REPO" --ref main
```

Identify the newly dispatched run by workflow, `workflow_dispatch` event, `main`, full `headSha == RELEASE_SHA`, and dispatch time/new run ID. Inspect pre-existing run IDs before dispatch when needed. Never blindly watch the latest run. If ambiguous, stop and resolve the exact run; if dispatch status is uncertain, look for the run before retrying.

```sh
gh run watch "$RUN_ID" --repo "$REPO" --exit-status
```

Wait for completion and require conclusion `success`. If environment approval is pending, tell the user; do not bypass it. On interruption, retain and re-query the same run ID instead of dispatching another run. Cancellation, timeout, or failure is not success.

## 4. Verify the draft and tag

After workflow success, query the release for `TAG` and verify:

- It exists and `isDraft` is true; “published as a draft” means created but **not publicly published**.
- Its title is `Tau <version>` and it is not a prerelease.
- It contains exactly four uploaded assets, each with nonzero size and completed upload state: `tau-<version>-apple-silicon.dmg`, `tau-<version>-darwin-aarch64.tar.gz`, `tau-<version>-darwin-aarch64.tar.gz.sig`, and `latest.json`. GitHub's automatic source archives are not uploaded assets.
- The successful Release run built `RELEASE_SHA` and its protected signing, notarization, signed launch, updater verification and draft creation steps all succeeded. Do not count the standalone GPUI candidate workflow as a release.

The workflow already creates a lightweight `v<version>` tag immediately before the draft. Fulfill “tag the release commit” by verifying that remote tag targets exactly `RELEASE_SHA`, then fetching and checking it locally. For example, inspect `gh api "repos/$REPO/git/ref/tags/$TAG"`, require `object.type == commit` and `object.sha == RELEASE_SHA`, fetch without force, and check `git rev-parse "$TAG^{commit}"`.

Do not rely on a release's `target_commitish` or `--verify-tag` alone as proof of the commit. A missing/mismatched tag or non-draft release is a stop condition, not permission to create, move, or repair it automatically.

Download all four draft assets with authenticated `gh release download "$TAG" --repo "$REPO" --dir "$ASSETS_DIR"` into a new temporary directory outside the repository. Compare every file's SHA-256 against the checksums printed by the successful run's verification step. Stop if checksums are missing or differ. Keep these exact files through the post-publication checks; a local build is not a substitute for the runner's artifacts.

Check `latest.json` against the schema in `scripts/updater-release.ts`: the exact release version, only the `darwin-aarch64` platform, the immutable archive URL `https://github.com/Destiner/tau/releases/download/$TAG/tau-$VERSION-darwin-aarch64.tar.gz`, and signature content matching the `.sig` asset exactly. Require the run's artifact verification to have succeeded, including cryptographic updater signature verification against the pinned public key. Do not regenerate signatures, manifests, or assets. The updater endpoint is fixed to `Destiner/tau`; stop if the resolved repository does not match.

## 5. Write Features/Fixes notes

Read the bodies of the latest two or three **published** releases for style; exclude drafts. Identify the preceding published version in this release's ancestry, fetch its tag, and verify it is an ancestor of `RELEASE_SHA`. If there is no clear baseline, ask rather than guess. For a genuine first release, review history from the start.

Inspect both commits and the actual diff from that baseline to `RELEASE_SHA` (not the current working tree or a later `main`). Use commit messages as a guide, not the sole source of truth. Write concise, user-facing bullets describing shipped behavior, grouped into:

```md
### Features

- ...

### Fixes

- ...
```

Match previous releases' brevity, capitalization, and grouping. Keep feature descriptions simple: use a short, plain-language action describing what the user can do. Omit technical qualifiers, exhaustive lists of supported variants, and secondary interaction details unless they materially change the meaning. For example, prefer “Rename projects from the menu” over “Rename local and remote project display names from the project menu or command palette”. Omit empty sections. Exclude routine version bumps, internal refactors, tests, CI, and skill/docs changes unless they have a clear user-facing effect. Never mention admin-mode changes in changelogs, including admin-only features, fixes, setup, diagnostics, or migrations. Do not invent benefits or claim fixes unsupported by the diff. Flag breaking changes or required migration steps for non-admin features prominently when present. For the first GPUI release, tell Tauri users to save unsent work before updating (drafts do not transfer), note any unsupported Mac features and explain that installed projects and sessions remain available. If there are no user-facing changes, use a short accurate maintenance note rather than fictional features/fixes.

Write notes to a temporary Markdown file outside the repository, then update the draft:

```sh
gh release edit "$TAG" --repo "$REPO" --notes-file "$NOTES_FILE"
```

Read back the body and draft status. Preserve any existing manually authored notes when resuming; propose changes instead of silently replacing them.

## 6. Explicit publication approval

Present the version, exact commit, successful run URL, draft URL, all four asset names, and complete proposed release notes. Report check results. The manual DMG distribution smoke test in `docs/releases.md` is optional, not a publication gate: do not require it or ask for confirmation before publishing. Never claim it passed based on CI signing checks alone.

Then ask explicitly: **“Publish Tau <version> with these release notes?”** Leave it as a draft while awaiting an answer. Selecting a bump, asking to release, approving a push, or silence does not count. Approval applies only to the specific version, commit, and notes just shown; material changes require renewed approval.

Only after explicit approval, recheck draft status, non-prerelease status, exact tag SHA, all four assets (including checksums), successful run, and approved body. If anything changed, stop and ask again. Publish as the latest stable release:

```sh
gh release edit "$TAG" --repo "$REPO" --draft=false --latest
```

Query it again and require `isDraft == false`, `isPrerelease == false`, and a publication timestamp. Verify GitHub's latest release resolves to this exact tag (for example, `gh api "repos/$REPO/releases/latest"`), corresponding to the **Latest** badge.

## 7. Verify public updater distribution

Before announcing completion, follow `docs/releases.md` to verify the public updater endpoint without authentication. Use the retained checksum-verified draft assets, not a guessed local `target/release-assets` directory; CI artifacts are not automatically present locally. Set `PUBLIC_MANIFEST` to a new temporary file outside the repository:

```sh
curl -fsSL https://github.com/Destiner/tau/releases/latest/download/latest.json \
  -o "$PUBLIC_MANIFEST"
cmp "$ASSETS_DIR/latest.json" "$PUBLIC_MANIFEST"
curl -fIL "$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["platforms"]["darwin-aarch64"]["url"])' "$PUBLIC_MANIFEST")"
```

Require the public manifest to be byte-for-byte identical to the verified draft manifest and its immutable archive URL to be reachable. Only after these checks pass, continue to the README update below. The current repository is public; publishing exposes both the DMG and updater assets. Publication also makes the release discoverable by installed clients through the latest endpoint.

## 8. Update the README download link

After publication and public distribution verification succeed, update the Download link and its adjacent published version / app label in `README.md` to `https://github.com/Destiner/tau/releases/download/$TAG/tau-$VERSION-apple-silicon.dmg`. Verify that public URL is reachable. Do not point the README at an unpublished draft.

Require a clean working tree on `main`; stop if unrelated changes appeared. Fetch `origin` and fast-forward only if needed; stop on divergence. If the link already matches, do not create an empty commit. Otherwise run the repository's pre-commit checks from `AGENTS.md`, inspect the diff for only the intended download change, stage `README.md` explicitly, and commit as `docs: update download link to v<version>`. Push with a normal `git push origin main`; never move the release tag to this follow-up commit. Report failures without undoing the already-published release.

Return the release URL, version, and README commit SHA (or note that the link was already current).

## Failures and partial runs

Stop on failed checks, push failure, unsuccessful workflow, missing assets, inconsistent provenance, or GitHub API errors. Report the exact stage, run URL, and any existing draft/tag; do not claim completion or blindly retry. Local version commits or a successful push do not authorize further repair actions. If post-publication checks fail, report that the release is already published but distribution verification failed; do not announce completion, unpublish, replace assets, or dispatch another run automatically.

A workflow may create its tag and then fail to create/upload the draft. Inspect both before proposing recovery. Follow `docs/releases.md`: incomplete draft/tag deletion requires explicit permission, and manual completion requires the exact verified artifact. Never delete or retarget a published release to reuse a version. Resume verified existing state instead of bumping again or starting duplicate runs.
