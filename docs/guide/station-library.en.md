<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Station library and model chains

[中文](station-library.md)

In the console, enter a station name, its OpenAI-compatible API base URL and a key. Use an HTTP(S) URL without embedded credentials, a query or a fragment. The library strips trailing slashes and the `/chat/completions` suffix and appends `/v1` if missing. For example, `https://models.example.invalid/` is saved as `https://models.example.invalid/v1`. The name generates a stable station ID. Renaming a station preserves existing routes.

Verification first calls `GET /models`, then `POST /chat/completions` if needed. The probe requests one token using the model you enter. Each request has an eight-second limit. If the endpoint is missing, empty, unreadable or restricted, verification can use the probe model. When the console asks for a probe model, enter one the station supports and verify again. Authentication, rate limiting, timeouts, network errors and invalid responses have separate error categories. If verification fails when you add a station, it is still saved so you can change its URL or key and retry.

Once verified, select and order stations and models for the main, group and background chains. The main chain needs one to eight entries. Group primary and fallback models may use different stations, with a separate primary timeout. Set `groupSlowTimeoutMs` to a positive integer in milliseconds. It defaults to 20000. The public example profile also allows verified stations on the background chain. Built-in environment-backed stations appear read-only. After saving, restart the engine and any enabled background workers to reload settings.

Next to a saved station, select **Change address**, edit its API address, then select **Save and verify**. Path-only changes reuse the stored key. If the scheme, hostname, or port changes, enter the API key for the new address. If verification asks for a probe model, enter it in the same form and retry, re-entering the key when changing origins. The console saves the new address after successful verification and keeps the same station ID and chain references. If verification fails, the original address, key, models, and verification status stay in place. The same rules apply to address changes through the API.

A replacement key is saved only after it verifies successfully. A failed recheck is shown separately and the station keeps its last published settings. On startup, the engine logs and skips unavailable stations in a saved main chain. The remaining routes keep their order.

## Model outbound settings

Station verification and compatible model turns block sensitive addresses by default, including loopback, private networks, and link-local addresses. Deployers can list exact hostnames or IP addresses in `deployProfile.modelOutbound.allowHosts`, for example `['127.0.0.1', 'model.example.invalid']`. Every new connection uses an address checked during that connection's DNS lookup.

The default follows same-origin redirects. Set `redirects` to `follow` to allow cross-origin redirects, or `manual` to stop at the first redirect response. Use `verificationRedirects` to set a separate redirect policy for console verification. Every connection is subject to the address policy.

The same section accepts byte limits in `verificationBytes` (default 1 MiB), `errorBytes` (1 MiB), `responseBytes` (32 MiB), and `streamFrameBytes` (8 MiB). Limits apply to decoded bytes. Streaming turns check both the frame and total sizes. If either limit is exceeded, the full candidate is discarded as an upstream error.

| Deployment file | Contents and permissions |
| --- | --- |
| `stations.json` | Names, URLs, models and verification results, mode `0600`. |
| `secrets/stations.json` | Keys, with directory mode `0700` and file mode `0600`. The console reveals at most the final four characters. |
| `config.json` | Main `privateModelChain`, group `groupModel` and `groupModelChain`, background `foldModelChain`. Existing permissions and unrelated fields are preserved. |

The code entry points are `createStationLibrary({ root, verifier, now })` and `createChainSettings({ root, library })`, using the same deployment root. Writes use a temporary file in the same directory, sync it, rename it atomically and sync the directory. Chain saves include the `expectedRevision` from the read. On a conflict, reload before saving again. When deleting a station, the console passes `usedBy(id)` so the library can report chains still using it.
