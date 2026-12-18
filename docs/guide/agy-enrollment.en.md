<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Enroll an AGY account while the engine is running

[中文](agy-enrollment.md)

See the [AGY live snapshot](../agy-live-screen.en.md) for draft privacy, storage and how to stop recording. Enrollment alone does not create a snapshot.

On the console’s **AGY accounts** page, **Add an account** launches an isolated AGY terminal login. Open the Google link in your own browser and paste the authorization code or the complete landing-page URL back into the console. After import the engine appends the account to the existing pool and reloads it. Its quota initially shows as unknown and can be read when the account becomes active.

## Management RPC

All four requests use the engine’s existing management authentication.

| Operation | Input | Behavior |
| --- | --- | --- |
| `begin_agy_enrollment` | `{}` | Start enrollment. Returns `busy` and the existing `enrollment` if a session is in progress. |
| `read_agy_enrollment` | `{ enrollmentId }` | Read progress. Final states remain available for 30 minutes. Old IDs return `not-found` after an engine restart. |
| `submit_agy_enrollment_code` | `{ enrollmentId, code }` | Accept one code while waiting. After trimming, accept 1–4096 characters without control characters. Retry on `bad-code`. |
| `cancel_agy_enrollment` | `{ enrollmentId }` | Cancel login and preserve existing files. Repeated cancellation returns the final result. |

Success returns `ok: true` and `enrollment`. Failure includes `ok: false`, `error` and a Chinese `message`. See the [state and error fixtures](../../test/fixtures/agy-enrollment-states.json). The login URL appears only while awaiting a code. Allow up to 60 seconds for the URL, ten minutes to enter the code and two minutes after submission.

After an interruption the helper resumes the lowest-numbered imported account outside the pool or a login directory with complete credentials. A rejected code with no credentials allows reuse of the account name. Directories identified as the main account or a duplicate are retained and skipped. A fresh account uses one more than the highest number in the login directories, account store and configured pool. The helper stops the login process group on cancellation or engine disconnect.

If account credentials were imported but the pool could not be saved or read back, check the engine’s write access to the deployment’s `config.json` and its containing directory. In Docker, check `$AGENT_DEPLOY_ROOT/config.json` in the app volume. After fixing the permissions, return to **AGY accounts** and choose **Add an account** again. The helper can reuse the imported credentials and finish adding the account to the pool.

## Linux deployment

1. Generate companion files and staged units following the [deployment profile guide](deploy-profile.en.md). Install the three `enrollment_*.py` scripts, `add_account_lib.py`, the executable `enroll_account.sh` from `services/agy-helpers/accounts/` and the generated `deploy-profile.sh` at the instance service’s `ExecStart` location. Run the helper under a dedicated account. If you already use a switching service, reuse its isolated account.
2. Create the login root and account store at the paths in the companion configuration. Give the isolated account ownership of both directories and set their mode to `0700`. The example profile sets `AGY_PROFILE_REQUIRE_MAIN='0'` so you can enroll the first account into an empty store. If `_main` exists, the helper must still be able to read its OAuth token to exclude the main account from enrollment. Set the flag to `'1'` for deployments that require a reserved main account. Omitting it also requires the main-account check. Use `0700` for new account directories and `0600` for both credential files.
3. Install the staged `tmpfiles` definition and run `systemd-tmpfiles --create FILE` with its path. The isolated account must be able to open the enrollment lock. The example uses `0660`, owned by root and the isolated account’s group. Change permissions while enrollment is idle, preserving the lock path.
4. Install `agent-agy-enrollment.socket` and `agent-agy-enrollment@.service`. Run `systemctl daemon-reload`, then enable and start the socket. Limit connections to the engine user with mode `0600`. If the engine runs in a container, see the [console guide](console.en.md#linux-docker) for socket ownership on the host and the directory mount. An instance runs for at most 15 minutes. The first deployment requires the updated engine. Subsequent enrollments reload the roster in the running engine.
5. Use the matching bridge and engine for `/model` settings. Ensure the pool roster and engine use the same `config.json` and that the engine user can atomically replace it in its directory.

On first real login, confirm the installed AGY version produces both an OAuth token and user-scoped credentials. A missing item returns `credentials-incomplete` and preserves the directory. The existing switching service waits for AGY processes under the isolated account to exit.
