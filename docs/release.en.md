<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Release procedure

[中文](release.md)

Generate the release candidate using the public export manifest in the maintenance worktree. Authorized maintainers publish the verified candidate to GitHub after completing the checks below. For installing a release, see [Install with Docker](guide/install.en.md).

This page is for repository maintainers. You do not need it to install a release. Sections 1 and 2 take place in the maintainers’ own worktree. `release.cjs`, the exporter and the persona checks under `apps/scripts/refactor/` used there are not part of the public package. Sections 3 and later use the public repository.

Passing the snapshot lock check confirms file bytes, sizes and modes. A candidate with a working name or placeholder homepage is for [offline trials](guide/install.en.md#try-it-offline). Before tagging, confirm the final name, zero unregistered working names, consistent release parameters and a valid HTTPS homepage.

## 1. Set release parameters

In the maintenance worktree’s `release/public/release.json`, enter the final product name, repository slug, organization display name, public repository URL, homepage and Compose parameters. Set `installScriptUrl` and `releaseArchiveUrl` to the final agent repository’s `/releases/latest/download/install.sh` and `/releases/latest/download/source.tar.gz` URLs. Check that `repositorySlug` is the lowercased last segment of the agent repository URL. The exporter uses these parameters for the published docs, site and installer.

For changes to the built-in example persona, generate and scan a snapshot from the maintenance worktree root. Check that the example pack is selected, then review the snapshot and text slated for publication.

```sh
mkdir -p deploy/local
node apps/scripts/refactor/prompt-snapshot.cjs --pack example --out deploy/local/example-prompts.json
node apps/scripts/refactor/persona-leak-check.cjs
```

### Fill in the changelog and release notes

In the maintenance worktree, update [`CHANGELOG.md`](../CHANGELOG.md) and both language versions of the [release notes](release-notes.en.md). Replace `vX.Y.Z` and `YYYY-MM-DD` with the version and date. For later releases, rewrite the release notes and add a new section at the top of the changelog. The tag check in section 4 refuses to package leftover placeholders. The release workflow joins the two sets of notes, English first, into the Release page text.

## 2. Export and verify the release candidate

Use Node.js 24 or 26, Git and npm. Run the following from the maintenance worktree root. Keep the private name list outside the worktree, with one entry per line. The tool trims each line and skips blanks and lines starting with a hash. Include at least one active entry. Choose a `--target` outside the maintenance tree that does not yet exist.

```sh
node apps/scripts/release/release.cjs rehearse \
  --names "$PRIVATE_NAMES_FILE" \
  --author-name 'Project maintainers' \
  --target "$NEW_CANDIDATE_DIR" > release-report.json
```

The parent of the new candidate directory must already exist. Use `--author-name` and `--author-email` to set the author identity. The default email is `noreply@example.invalid`. Review the intended release identity because the scan covers both author and committer fields. If you omit `--target`, rehearsal cleans up the temporary directory and still produces a report.

The tool uses the existing exporter, compares two hash locks and creates a new repository with a single initial commit at a fixed timestamp. It reports the commit hash and file manifest. It then scans the candidate worktree, all Git objects and license evidence, and clones the same commit to a clean directory for verification. Git uses local file transport. Both trees have empty remote configurations.

Check the retained candidate for release names. A release must have zero unregistered working names. You can also rerun the privacy and license scans directly on the candidate.

```sh
node "$NEW_CANDIDATE_DIR/apps/scripts/export/check-release-names.cjs" "$NEW_CANDIDATE_DIR"
node apps/scripts/release/release.cjs scan \
  --root "$NEW_CANDIDATE_DIR" --names "$PRIVATE_NAMES_FILE" > scan-report.json
node apps/scripts/release/release.cjs headers \
  --root "$NEW_CANDIDATE_DIR" --names "$PRIVATE_NAMES_FILE" > headers-report.json
```

`release.cjs` writes JSON to standard output and a Chinese summary to standard error. Exit code `0` means automated checks passed, `1` means the report contains failed checks, and `2` means the command could not run. Use the report to determine the result, even if you specified `--target`. The candidate directory remains available for diagnosis.

### Review the report

- **Resolve every required finding.** These include private names, credential shapes, sensitive identities and absolute paths, plus environment, database and log file patterns. The report retains only locations and rules. Private name matches use list numbers and omit excerpts.
- **Review every manual finding.** The report lists files larger than 1 MB and binary files. Check their contents and why they are included before deciding whether to release.
- The allowlist records the reasons for known example emails, reserved networks and reviewed public fixtures. Trace new matches and fix the public manifest or publishable content, then export into an empty directory.
- `headers` checks SPDX in JS, Python, `.sh`, extensionless scripts starting with `#!`, HTML and CSS, plus project declarations, third-party terms and registered credits. When splitting ported code, update the attribution registry and third-party notices for each file.

Verification in a clean clone attempts `npm ci --offline --ignore-scripts`. The current snapshot declares no npm dependencies and has no npm lockfile. When npm reports `EUSAGE` for this case, the verifier records that installation is unnecessary and continues. Follow [Local tests in the contribution guide](../CONTRIBUTING.md#local-tests) to select and install the example profile and run public verification. This setup works offline. If future npm dependencies require locked artifacts absent from the local cache, rehearsal will report the affected step.

Also complete the full maintenance `verify`, prompt and path comparisons, test-count review, static checks and smoke checks. Publish the candidate commit hash that passed review.

## 3. Push public source to GitHub

For the initial publication, push `main` from the verified candidate. Read `PUBLIC_REPO_URL` from the candidate’s `repositories.agent`.

```sh
PUBLIC_REPO_URL=$(cd "$NEW_CANDIDATE_DIR" && node -p 'require("./release/public/release.json").repositories.agent')
git -C "$NEW_CANDIDATE_DIR" remote add origin "$PUBLIC_REPO_URL"
git -C "$NEW_CANDIDATE_DIR" push -u origin main
```

If public `main` already exists, start with a clean checkout of that branch and update it to the new export’s file set, preserving the public commit history. Recheck the hash lock, release names and privacy on the committed candidate, then push normally. On GitHub, verify that `main` points to the reviewed commit and that public verification and the Docker workflow passed.

## 4. Push the version tag and wait for the Release

Run these commands from a public repository checkout. Set `VERIFIED_COMMIT` to the reviewed public commit hash and `TAG` to this release’s version.

Extract the verified commit into a fresh directory and set `CLEAN_ARCHIVE_ROOT` to its root. It must contain only the lock and its listed files. Run the additional tag check before pushing. It also verifies the repository and installer URLs. Stop if it fails.

```sh
node apps/scripts/export/verify-agent-public.cjs --tag "$CLEAN_ARCHIVE_ROOT"
```

```sh
TAG=v0.1.0
git tag -a "$TAG" "$VERIFIED_COMMIT" -m "$TAG"
git push origin "refs/tags/$TAG"
```

Find the tag’s release workflow in GitHub Actions and confirm that packaging, provenance and publishing all succeed. The Release page should list `install.sh`, `source.tar.gz` and `SHA256SUMS`. The root of `source.tar.gz` contains `public-export.lock.json` and `deploy/docker/Dockerfile`. Packaging pins the archive SHA-256 in the installer. The installer downloads the archive from that tag, verifies its digest, extracts it and builds locally with Compose.

## 5. Verify the assets and install

Follow [Verify a specific release](guide/install.en.md#verify-a-specific-release) in the public checkout. Enter the tag just released and change into the printed directory only after all three attestations and both SHA-256 checks pass. Run `sh ./install.sh --dry-run` and confirm the source URL path is `/releases/download/<this tag>/source.tar.gz`. On a clean machine with Python 3.9, Docker and Compose v2, follow the README to download, verify and run the installer. Confirm that the latest release downloads and builds, Compose health checks pass and the console opens. Record the verified tag and commit.

When release signing material is available, set `releaseSignatureUrl` and the PEM `releaseSigningPublicKey` together in `release/public/release.json`. Set the signature URL to `/releases/latest/download/source.tar.gz.sig`; packaging pins it to the release tag. The release workflow creates a **draft (`--draft`)** Release so users do not hit a 404 before the signature is uploaded. After the assets pass their checks, sign the downloaded `source.tar.gz` on the machine that holds the private key with `openssl dgst -sha256 -sign <private key> -out source.tar.gz.sig source.tar.gz`, upload it with `gh release upload <tag> source.tar.gz.sig`, verify the production artifact with the public key, and then publish with `gh release edit <tag> --draft=false`. If both fields are empty, the installer still checks the archive digest and file list, and reports that it did not verify a detached signature. If only one is set, the exporter fails and the installer refuses to continue.

## 6. Withdraw a bad release

Withdraw a release at once if it destroys data, leaks credentials, sends messages to the wrong people, or if its assets were replaced. For minor problems, publish a fixed version instead.

These commands need write access to the repository. `BAD` is the version to withdraw and `GOOD` is the last working version. For a first release with no predecessor, skip the line that uses `GOOD`.

```sh
REPO=owner/repository
BAD=v0.0.0
GOOD=v0.0.0
gh release download "$BAD" --repo "$REPO" --dir "withdrawn-$BAD"
gh release edit "$GOOD" --repo "$REPO" --latest
gh release edit "$BAD" --repo "$REPO" --prerelease
for asset in install.sh source.tar.gz source.tar.gz.sig SHA256SUMS; do
  gh release delete-asset "$BAD" "$asset" --repo "$REPO" --yes || true
done
```

1. Save the assets as evidence. Then make the previous version the latest, mark the bad one as a prerelease and delete its three assets. Old install commands now stop on a failed download instead of installing the bad version.
2. Open the latest download URL in a private browser window and confirm that it serves the previous version. For a withdrawn first release it should return 404.
3. Keep the tag and the Release page. Put the notice below at the top of that page and under the title of both READMEs. After editing the READMEs, refresh the release lock as described in the [contribution guide](../CONTRIBUTING.md#local-tests) and push.
4. For a security problem, publish an advisory on the repository’s Security page with the affected versions and what to do. Pin an issue as well, so that people who already downloaded it can find the notice.
5. Publish the fix under a new version number. Never reuse the withdrawn version or tag.

Notice template. Replace the text in brackets.

```text
[vX.Y.Z] 已撤下，请不要安装。
问题：[一句话说清会发生什么]
受影响：[版本和安装方式]
已经装了的话：[停用命令，或退回哪个版本]
凭据是否需要更换：[是/否，哪些]
修复版：[版本号，或预计怎么通知]

[vX.Y.Z] has been withdrawn. Do not install it.
Problem: [what happens, in one sentence]
Affected: [versions and installation methods]
If you already installed it: [stop command, or the version to return to]
Replace credentials: [yes/no, which ones]
Fixed version: [version, or how it will be announced]
```

Record the time, the person who withdrew it, the reason and links to the notices.
