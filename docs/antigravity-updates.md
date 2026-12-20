# Antigravity update log

What each Antigravity release changed that the switcher depends on, and how the
switcher adapted. Add an entry whenever an update breaks or shifts something, newest
first.

## How changes are recorded

The switcher checks every installed Antigravity target (app, IDE, `agy` CLI) 30 seconds
after it starts and every 6 hours. When a version changes it captures a fingerprint of
what the switcher relies on and diffs it against the previous one:

| Field | What it tracks |
| --- | --- |
| `version`, `changelist` | Release and language server build |
| `languageServerScheme` | `http` or `https`, from Antigravity's `main.log` |
| `languageServerMarkers` | Strings the switcher depends on inside the language server binary (credential slots, CSRF env var, RPC and Google API names) |
| `dataEntries` | Top-level names in `~/.gemini/<data dir>` |
| `summaryDbSchema` | Tables and columns of `conversation_summaries.db` |
| `stateKeyPrefixes` | Key prefixes in `state.vscdb` |

- `~/.antigravity-switcher/antigravity-updates.jsonl`: one line per detected update, with the diff.
- `~/.antigravity-switcher/antigravity-fingerprints.json`: the latest fingerprint per target.
- The switcher log gets an `[AntigravityUpdate]` line too.

After an update, start with the diff: a removed marker or a schema change usually names
the feature that broke.

## Checklist after an Antigravity update

1. Read the newest line of `antigravity-updates.jsonl`.
2. Switch accounts with Antigravity open, then ask its language server who is signed in:
   read `httpPort` and `csrfToken` from `~/.gemini/antigravity/daemon/hub_<port>.json`, then
   `POST http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/GetUserStatus`
   with headers `Content-Type: application/json`, `Connect-Protocol-Version: 1` and
   `x-codeium-csrf-token: <csrfToken>`, body `{}`.
3. Check the relay's `/health` shows an `upstreamPort`.
4. Group the switcher's `[WARN]`/`[ERROR]` lines by first-seen date and look for new ones.

## Releases

Dates are when each version first started on the maintainer's machine (from
Antigravity's `main.log`).

### 2.42.0 (2026-12-19)

- The language server writes `~/.gemini/antigravity/daemon/hub_<port>.json` with its
  `httpPort`, `csrfToken` and `pid`. Handy for checking which account is live.
- `conversation_summaries.db` gains a `conversation_parents` table (subagent → parent) next
  to the `conversations_fts` search index. Antigravity's own delete clears both; the
  cleaner now does too, so a pruned chat no longer shows in search.
- New `~/.gemini/antigravity/chapter_titles/<conversation>.pb` holds a chat's chapter
  headings. Backups and restores now carry it with the chat.
- On start the language server reconciles summaries against `conversations/*.db`
  ("[Summaries] reconcile ... restored, pruned"), so broken rows may now disappear on
  restart. Not yet verified how it treats a chat the healer rebuilt.
- `gemini-3.5-flash-lite` replaces `gemini-3.8-flash-low` as the flash-lite tier.
- Model placeholders seen in this version: Hydrogen M525–M531 and M578, Helium M556–M562,
  Neon M533/M536, Carbon M670, Claude Opus 5.5 M538, Claude Sonnet 5.5 M539.
  `MODEL_PLACEHOLDER_M318`, which chat resume used as its Gemini default, no longer exists.
- `CASCADE_RUN_STATUS_BUSY` and `CANCELING` exist in the run-status enum but have not been
  seen in data yet.

### 2.40.0 (2026-12-12)

- **Language server over plain HTTP.** `main.log` now announces
  `Local: http://127.0.0.1:<port>/` instead of `https://`, and the port refuses TLS. The
  switcher only matched `https`, so port discovery never found Antigravity: Remote Relay
  and chat auto-resume after a switch stopped working ("Port discovery timed out" in the
  log). Fixed: port discovery records the scheme and the relay and chat resume build URLs
  and the WebSocket origin from it. The `Host bridge server listening on http://` line is
  a different port and is never used.
- **Second credential slot for in-app sign-in.** Signing in inside Antigravity saves the
  session to keychain service `gemini`, account `antigravity-unified` (payload adds
  `unified`, `id_token_email`, `writer_id`) and creates the empty file
  `~/.gemini/antigravity-unified-session`. While that file exists the language server
  reads only the unified slot, so switches written to the legacy `gemini/antigravity` slot
  were ignored and the old account stayed. Fixed: every credential-store write removes the
  marker and the stale unified slot; reading the current account follows the marker.
- **Gemini 4 families** (`gemini-4-hydrogen`, `gemini-helium`, `gemini-4-carbon`,
  `gemini-4-neon`, each with `-low`…`-xhigh` and `-tiered-*` variants). Auto-switch could
  not match them to quota groups and fell back to an account-wide check, and the quota
  list showed every variant as its own row. They are now grouped by family.
- **Planner rows list the subagent model menu first.** The newest `gen_metadata` row of a
  chat contains strings such as `gemini-3.5-flash-lite` before the real model, and the
  turn detector took the first model-looking string, so auto-switch checked quota for the
  wrong model. It now decodes the protobuf `model_name` field.

### 2.39.0 (2026-12-09)

- Image generation uses `gemini-nano-banana-3` first (`imageGenerationModelIds` from
  `GetAvailableModels`), falling back to `gemini-3.1-flash-image`. Its id doesn't say
  "image", so it was counted as a chat model and an image 429 naming it was ignored. Image
  models are now recognised by `image` or `nano-banana`, and an image 429 that names no
  model is charged to `gemini-nano-banana-3`.

### 2.37.0 (2026-12-02)

- WebSocket upgrades are refused (HTTP 403) unless `Origin` is Antigravity's own origin.
  The relay sends it.
- Image quota errors in transcripts use a new format.

### 2.34 (2026-11)

- The CSRF token is no longer in the served page. The switcher reads
  `ANTIGRAVITY_SERVER_CSRF_TOKEN` from the language server's process environment
  (macOS, Linux and Windows).

### 2.0

- The app stores its OAuth session in the system credential store (`gemini`/`antigravity`,
  value prefixed `go-keyring-base64:`) instead of `state.vscdb`, so the switcher writes the
  credential store for 2.0+.

## Known gaps

- **Identity profiles.** On 2.42 nothing in the app or language server reads the
  `telemetry.*` / `storage.serviceMachineId` keys the switcher writes; the language server
  identifies the device by `IOPlatformUUID` and `~/.gemini/antigravity/installation_id`.
  Rotating a profile currently has no effect. Not dated.
- **agy binary patch.** Its byte anchors match neither agy 1.5.17 nor the 1.4.x binary;
  the feature has no UI entry point, so nothing user-facing breaks.
- **Quota summary 403.** `retrieveUserQuotaSummary` has returned 403 for the switcher
  since November (before these releases) while the language server gets it, so quota
  groups are often missing and auto-switch falls back to per-model quota.

## agy CLI

### 1.6.1 (2026-12-19)

- The CLI gained the unified slot the app got in 2.40. It obeys the same
  `~/.gemini/antigravity-unified-session` marker as the app, so an in-app sign-in in either
  one pins both. Clearing the marker on a switch, as 0.6.4 does, covers the CLI too.
- Without the marker it ignores both the unified keychain item and the new
  `antigravity-oauth-token-unified` file.
- Not tested: whether a CLI session still running on the pinned account writes the marker
  back after a switch. A copied legacy token can't stand in for a real in-app sign-in.

### 1.5.17 (2026-11-25)

- No unified slot or marker. It uses the shared `gemini/antigravity` credential, plus
  `~/.gemini/antigravity-cli/antigravity-oauth-token` when that folder exists.
