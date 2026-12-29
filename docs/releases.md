# macOS release infrastructure

## GPUI signing and notarization

`bun run build:macos` builds an ad-hoc [Mac desktop app](../gpui/mac/README.md). The [Apple Silicon workflow](../.github/workflows/gpui-mac.yml) tests it, then uses a disposable, self-signed identity to rehearse signing a copy, creating a DMG and checking the mounted app. PRs, pushes and manual runs with an empty `sign_commit` do not use release credentials.

To verify Developer ID signing **without releasing**, after approval dispatch this workflow on `main` with the reviewed, full 40-character current main SHA:

```sh
gh workflow run gpui-mac.yml --ref main -f sign_commit="$REVIEWED_SHA"
```

The protected job only accepts the same run’s tested production bundle and verifies its digest and main SHA before using the five Apple secrets in the existing main-only `release` environment. It doesn't install dependencies or rebuild. The CI-only Swift helper imports the certificate over stdin into a disposable Keychain, restores the search list, and removes the keychain. It uses macOS file-keychain APIs and requires the Security partition-list SPI. The original arm64 Bun 1.3.14 executable stays vendor-signed for JIT; update its SHA-256 pin in `scripts/macos/bundle.ts` when upgrading Bun.

The app and DMG must each receive an Accepted [Apple Notary API](https://developer.apple.com/documentation/notaryapi/submitting-software-for-notarization-over-the-web) result and pass stapling, signature and Gatekeeper checks. The hosted runner's AWS CLI uploads each submission with Apple's temporary, scoped credentials. After cleanup the runner launches the signed app from the image against a disposable profile.

Verify the exact run's `desktop` **and** `sign` jobs succeeded. The `gpui-signed-<run>-<attempt>` artifact contains the DMG and `receipt.json` with source SHA, version, hash and both submission IDs. Compare the DMG SHA-256 before testing. Artifacts in this public repository may be downloadable; the build input expires after one day and the signed candidate after seven. A failed or skipped signing job is not acceptance.

A candidate dispatch does **not** bump versions, create a tag, write a release, publish updater files or use the updater private key. It embeds the same pinned public key as a release.

## GPUI releases

Use the [release skill](../.agents/skills/release/SKILL.md) for versioning, dispatch, draft review and publication. [Release](../.github/workflows/release.yml) reuses the Apple Silicon build and [provenance checks](../.github/actions/prepare-gpui-sign/action.yml). Keep each `environment: release` signing job in its directly dispatched workflow: the reusable signing workflow received empty environment secrets. Only the draft path has repository write permission. It mounts the verified DMG read-only, archives exactly its stapled `Tau.app`, signs the archive, verifies all four assets and rechecks the main SHA, release and tag before creating the draft. It does not upload the signed DMG as a separate workflow artifact. The ad-hoc build input can be downloaded for one day.

Only the GPUI app is built and released. The locked `@tauri-apps/cli` package is retained solely as a standalone updater signature tool, not as an app runtime or build path. Preserve the existing updater key, fingerprint and signature format so installed clients continue to trust releases.

## Apple setup

Paid [Apple Developer Program](https://developer.apple.com/programs/enroll/) membership is required. The team's Account Holder creates a **Developer ID Application** certificate using **G2 Sub-CA** in [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/certificates/list). Follow [Apple's CSR and certificate instructions](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/), install the certificate in the login keychain, and confirm `security find-identity -v -p codesigning` lists the identity.

For CI, export the identity **with its private key** from Keychain Access → My Certificates as a password-protected `.p12`. A `.cer` alone is insufficient; a missing private key must come from the originating Mac or a new certificate. Encode the export with `base64 -i /path/to/DeveloperID.p12 | pbcopy`, store it in the secret below, then clear the clipboard. Keep all credentials and certificate exports outside the repository and chat.

For notarization, an Account Holder or Admin creates a **team API key** with Developer role in [App Store Connect → Users and Access → Integrations](https://appstoreconnect.apple.com/access/integrations/api). Request API access if prompted. Record the Key ID and Issuer ID; Apple permits downloading the `.p8` private key only once. An individual API key does not fit this issuer-based setup. See [Apple's API key instructions](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api).

## GitHub environment

Create the **release** environment in repository Settings → Environments. Restrict deployments to selected branch **main**, not tags; optionally require reviewers. Configure these environment secrets:

| Secret                               | Source                                                                        |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| `APPLE_CERTIFICATE`                  | Base64 `.p12` containing Developer ID Application certificate and private key |
| `APPLE_CERTIFICATE_PASSWORD`         | `.p12` export password                                                        |
| `APPLE_API_PRIVATE_KEY`              | Entire downloaded `.p8`, including BEGIN/END lines                            |
| `APPLE_API_KEY`                      | App Store Connect Key ID                                                      |
| `APPLE_API_ISSUER`                   | Team API key Issuer ID                                                        |
| `TAURI_SIGNING_PRIVATE_KEY`          | Complete encoded updater private key                                          |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Updater-key password; unset for an unencrypted key                            |
| `TAU_UPDATER_PUBLIC_KEY`             | Complete encoded updater `.pub` content, bundled before signing               |

Actions policy must allow the built-in `GITHUB_TOKEN` to use `contents: write`; no personal token is needed. The workflow captures `main`'s HEAD for both checkout and tagging, creates a lightweight version tag and a draft, and removes temporary signing credentials in an always-run cleanup step. Draft assets remain unavailable to installed clients until publication as the latest stable release.

## Updater trust and recovery

Generate the updater keypair **once**, not for each release:

```sh
bunx tauri signer generate -w ~/.tauri/tau-updater.key
```

Back up both files and the password securely. Losing or rotating the private key prevents existing installations from trusting updates. The public key is not secret; its lowercase SHA-256 fingerprint is pinned in `scripts/updater-public-key.sha256`. Verify a restored public key before configuring CI:

```sh
printf '%s' "$(cat ~/.tauri/tau-updater.key.pub)" \
  | base64 --decode \
  | shasum -a 256
```

Each release verifies the configured public key against that fingerprint. Rotation requires an authorized transition shipped to existing installations first; changing only the fingerprint and secret strands clients.

## Install and update compatibility

Installed Tauri versions request `https://github.com/Destiner/tau/releases/latest/download/latest.json`. Keep the `darwin-aarch64` manifest entry, immutable versioned URL, base64-wrapped Minisign signature and single `Tau.app` archive root. Those legacy clients verify the signature and exchange that directory at restart. GPUI retains `com.destiner.tau` and `Contents/MacOS/tau`. Sessions and projects are shared; **save unsent legacy drafts before upgrading**; they are not imported. Preserve old profiles and Pi data. No project/session conversion or restore is required. Mention migration requirements and any unsupported Mac features when relevant in release notes.

Signed GPUI apps in `/Applications` or `~/Applications` check on launch and every six hours, and via **Tau → Check for Updates…**. The app downloads only newer stable versions, validates the pinned updater signature and offers **Restart** in the sidebar version popover. Cancelling a restart or failing the draft drain does not install. Tau rechecks the archive signature, bundle version, identifier, updater key, Developer ID signature and Gatekeeper assessment before a same-volume atomic swap. The install location must be writable. If it is not, use the DMG or install in `~/Applications`. Ad-hoc builds, previews, translocated apps and mounted DMGs don't check for updates.

Mac CI rehearses the archive with disposable signing keys, verifies its contents against the mounted app and exercises legacy-compatible extraction and the GPUI verifier with a temporary install. This isn't a live update of a user's installed app. For a migration smoke test, use a disposable macOS account and profile. Never run both apps against the same sessions.

## Local verification

With Node 24 on Apple Silicon and the pinned `TAU_UPDATER_PUBLIC_KEY` available in the environment, run `bun run verify:macos-release -- /path/to/assets` from the exact release checkout. It checks the pinned key and signature, manifest, signed and stapled DMG, Gatekeeper, bundle inventory, unchanged vendor-signed Bun, architecture, system linkage and byte-for-byte app equality. Compare the printed SHA-256 checksums with the protected job. Without a directory the default is `gpui/target/release-assets/<version>`. The workflow creates assets only in a fresh directory on the runner.

## Failed or partial releases

Concurrency is not FIFO: a new dispatch can replace a pending run. Inspect existing runs before retrying. Existing tags/releases (including drafts) and API errors stop preflight; never move tags or overwrite assets. `--verify-tag` proves existence, not commit identity; verify the exact SHA, and use tag protection for downstream immutability. Tags pushed by `GITHUB_TOKEN` do not trigger tag/push workflows.

Before tagging, fix the failure and rerun. After tagging, runner artifacts are not retained: inspect the tag and partial draft, and obtain explicit permission before deleting either. Complete manually only with the exact verified assets already uploaded or independently retained. Never delete or retarget a published release to reuse its version; bump instead. Notarization delays may require retry.

## Optional distribution smoke test

This is optional, not a publication gate. Download the exact verified DMG over HTTPS in Safari on a clean test Mac, compare its SHA-256, drag Tau into Applications, and open it without `xattr`, `chmod`, or Gatekeeper overrides. Run `spctl --assess --type execute --verbose=4 /Applications/Tau.app`; expect `accepted` and `source=Notarized Developer ID`.

Do not use Telegram for this check: its App Sandbox quarantine metadata can cause `File created by an AppSandbox, exec/open not allowed` even for a valid app.
