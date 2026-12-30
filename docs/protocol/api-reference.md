# API reference

Everything is under `/v1` except `/healthz` and `/join`. The protocol behind these endpoints is in the [E2EE Protocol](./e2ee-protocol.md); the WebSocket is in the [Sync Protocol](./sync-protocol.md).

## Conventions

- **Success:** `{"data": …}`
- **Error:** `{"error": {"code": "…", "message": "…"}}`. `message` is optional, and internal error details are never included. `list_limit` and `member_limit` add `limit`, the limit met.
- **Rate limits:** every `429` has `Retry-After` in seconds. Wait that long and try again.
- **Binary values:** base64url without padding.
- **Auth:** the `session` cookie from `/auth/login`. 🔒 in the tables below means a session is required.
- **Origin:** every `POST`/`PUT`/`PATCH`/`DELETE` and the WebSocket upgrade must send `Origin: <ORIGIN>`.
- **Body size:** 1 MiB maximum for HTTP bodies. WebSocket frames have their own limits.
- **Protocol level:** see below.

## Protocol level

An integer that goes up only when the HTTP or WebSocket API breaks, never for an addition old clients can ignore. The levels are in [`protocol/version.json`](../../protocol/version.json): `app` (what the app speaks), `server` (what the server speaks) and `serverMin` (the lowest level the server accepts).

- The client sends `Runer-Protocol: <level>` on every request and on the WebSocket upgrade. A request without it is level 0: an app from before levels.
- Below the server's minimum, every `/v1` request (the upgrade too) gets `426` `client_too_old`. The app must update; it stops and says so.
- The server sends `Runer-Protocol: <level>` on every response, `/healthz` included. A client that speaks a higher level than the server advertises says the server needs an update and stops. A response with the API's envelope (`{ "data": … }` or `{ "error": { "code": … } }`) but without the header comes from a server from before levels, which speaks level 1. A response with neither (a proxy's error page while the server restarts, a captive portal) did not come from a runer server: the client treats it as a network failure and retries.
- The server also sends `Runer-Version: <version>` (for example `0.8.1`, or `dev` for a build without a release version). It is informational: a client must not decide anything on it; the protocol level is the only compatibility signal.
- Apart from the login (see [Auth and sessions](#auth-and-sessions)), the client sends only the level: no app version or system.
- Level 2 made identity agreement keys X-Wing keys ([E2EE §10](./e2ee-protocol.md#10-primitives-and-libraries)). The server accepts no lower level: an app from before it can't read or make the new keys.

## Endpoints

### Health

| | Path | |
|---|---|---|
| `GET` | `/healthz` | `ok`, or `503` if the database is unreachable |
| `GET` | `/join` | The invite page (HTML). An invite link is `<server>/join#<s>`; the page hands it to the installed app as `runer://join?host=<server>#<s>`. Static: the fragment never reaches the server |

### Auth and sessions

| | Path | | Body → data |
|---|---|---|---|
| `POST` | `/v1/auth/challenge` | | `{auth_pub}` → `{nonce, pow_bits}` |
| `POST` | `/v1/auth/login` | | `{auth_pub, nonce, sig, [device_id], [identity_sign_pub, identity_agree_pub, identity_bundle, identity_sig, pow_nonce, inbox_entry, inbox_sig]}` → `{account_id, bundle_gen, session_id, inbox_id}` |
| `POST` | `/v1/auth/logout` | 🔒 | → `{revoked}` |

**App version and system.** The app sends `User-Agent: Runer/<version> (<system>)` on the login and on no other request, for example `Runer/0.5.5 (windows)`; `<system>` is `windows`, `linux`, `macos`, `ios` or `android`. The server keeps it on the session. It is optional and informational: any other value, or none, is stored as `null`, the login works the same, and nothing may be decided on it. It is never logged or sent to any client.

**Sign-up keys.** `identity_sign_pub` is an Ed25519 public key (32 bytes) and `identity_agree_pub` an X-Wing public key (1216 bytes), both base64url. A key of the wrong length, or an X-Wing key that isn't well-formed ([E2EE §4.2](./e2ee-protocol.md#42-validity-rules-identical-in-the-client-and-the-server) rule 8), is refused like a bad signature (`401`), and no account is made.

**Sign-up Inbox.** A sign-up also sends `inbox_entry` and `inbox_sig` (base64url): the signed `create` of the account's Inbox, checked as `POST /v1/groups` checks one, with `author` = `identity_sign_pub` and `author_agree` = `identity_agree_pub`. The account and its Inbox are created together; missing or invalid → `400 bad_request` and no account. `inbox_id` is in every login response (`null` only for accounts older than the Inbox).

**No personal account info.** A sign-up sends keys and nothing else about the person: the server stores no name and no email ([E2EE §3.3](./e2ee-protocol.md#33-what-the-server-stores-per-account)). Unknown fields in the body are ignored.

**Device id.** `device_id` is 16 random bytes (base64url) the app keeps per account on each install and sends at every login; any other length → `400 bad_request`. Without it the login counts as a new device ([E2EE §3.4](./e2ee-protocol.md#34-login)).

**Sign-up proof-of-work.** A first login (sign-up) needs `pow_nonce` such that `SHA-256(auth_pub ‖ nonce ‖ pow_nonce)` (raw bytes) has at least `pow_bits` leading zero bits. Use the `pow_bits` from the challenge: it's the same for every caller on a server (so it reveals nothing about whether an account exists), but operators can change it (`SIGNUP_POW_BITS`, [Self-hosting](../self-hosting.md#configuration)). Never hardcode it.

### Account

| | Path | | Body → data |
|---|---|---|---|
| `GET` | `/v1/account` | 🔒 | → `{id, identity_sign_pub, identity_agree_pub, bundle_gen, created_at, last_seen_at, inbox_id, settings_sealed, settings_gen, new_devices}`. `settings_sealed` is `null` until first set. `new_devices` is `[{first_seen}]` (RFC 3339), the account's other devices this one hasn't been told about, oldest first; never their ids |
| `PUT` | `/v1/account/settings` | 🔒 | `{settings_sealed, settings_gen}` → `{settings_gen}`. Replaces the sealed settings ([E2EE §3.3](./e2ee-protocol.md#33-what-the-server-stores-per-account)); 29..16384 bytes decoded (`400 bad_request`). `settings_gen` must be the current one (0 before the first write), else `409 conflict`: refetch, reapply, retry |
| `POST` | `/v1/account/devices/seen` | 🔒 | `{until}` → `{seen}`. `until` is the newest `first_seen` shown: those up to it aren't listed for this device again. Never moves back |
| `GET` | `/v1/account/bundle` | 🔒 | → `{identity_bundle, bundle_gen}` |
| `POST` | `/v1/account/rekey/challenge` | 🔒 | → `{nonce}` |
| `POST` | `/v1/account/rekey` | 🔒 | `{nonce, sig, new_auth_pub, new_bundle, bundle_gen}` → `{bundle_gen}` |
| `DELETE` | `/v1/account` | 🔒 | → `{deleted}`. Deletes the account and every list it owns at once, and ends every session. `409 account_has_lists` while the account is a member of a list it doesn't own: see below |

**Deleting an account.** Every list the account owns is deleted with it, at once and for all members: its Inbox and the lists it shares, as `DELETE /v1/groups/{id}` would (members sent a `group` frame). There is no ownership transfer. A list the account is only a member of is different: only a signed `leave` takes a member out of a log ([E2EE §8.4](./e2ee-protocol.md#84-deleting-an-account)), and the server can't sign one. So while the account is a member of a list it doesn't own, the server refuses with `409 account_has_lists` and changes nothing; the client appends a `leave` to each such list, then calls `DELETE /v1/account`. On success the account is gone at once: its keys, identity bundle, sealed settings, sessions, device records, join requests and signed list deletions are deleted, open sockets get `bye` with `session-revoked`, and the key can no longer log in. Its public keys remain only inside the signed history of lists it left that still exist. Nothing can be restored ([Data retention](../self-hosting.md#data-retention)).

### Lists

A list is called a group in the API: it's a membership log plus one encrypted document.

| | Path | | Body → data |
|---|---|---|---|
| `GET` | `/v1/groups` | 🔒 | → `[{id, head_seq, head_hash, epoch}]`, the lists you're a member of |
| `POST` | `/v1/groups` | 🔒 | `{entry, sig}` (a `create`) → list (`201`). `403 list_limit` once the account owns as many lists as the server allows, its Inbox aside |
| `GET` | `/v1/groups/{id}/log?from=N` | 🔒 | → `[{seq, entry, sig, hash}]` |
| `POST` | `/v1/groups/{id}/log` | 🔒 | `{entry, sig}` → list. `409` if the head moved; `403` for an `add` or `invite` on an account's Inbox; `403 member_limit` for an `add`, `invite` or `join` past the people per list (below); `429` past the account's append rate ([Self-hosting](../self-hosting.md#limits-at-a-glance)) |
| `GET` | `/v1/groups/{id}/members` | 🔒 | → `[{account_id, identity_sign_pub, role}]`, role `owner` or `member`. A convenience: clients trust the log |
| `DELETE` | `/v1/groups/{id}` | 🔒 owner | `{[sig]}` → `{deleted}`. Deletes the list at once for every member, with its log, content, invites and join requests. `sig` is the owner's signed deletion ([E2EE §8.5](./e2ee-protocol.md#85-deleting-a-list)), kept for the owner's other devices; `400 bad_request`, and nothing deleted, if it doesn't verify. An older app sends no body, and nothing is kept. `403` on an account's Inbox |
| `GET` | `/v1/groups/{id}/deletion` | 🔒 | → `{sig}`, for a list this account deleted. `404 not_found` for everyone else, and when none is kept |

### Invites

| | Path | | Body → data |
|---|---|---|---|
| `POST` | `/v1/groups/{id}/invites` | 🔒 owner | `{invite_id, package, expires_at, [invite_pub]}` → `{id, expires_at}` (`201`). `invite_pub` makes it a link invite: an open `invite` entry for that key must be in the log and expire no earlier than `expires_at`, else `409` |
| `GET` | `/v1/groups/{id}/join-requests` | 🔒 owner | → `[{id, invite_id, account_id, identity_sign_pub, identity_agree_pub, enc_display_name, mac}]` |
| `GET` | `/v1/invites/{invite_id}` | none | → `{package}`, while the invite is usable; else `410` |
| `POST` | `/v1/invites/{invite_id}/join` | 🔒 | `{enc_display_name, mac}` → `{id}` (`201`) |
| `DELETE` | `/v1/invites/{invite_id}` | 🔒 owner | → `{revoked}`. The package is deleted. For a link invite the log invite stays open; append `uninvite` to close it |
| `GET` | `/v1/invites/{invite_id}/log?from=N` | 🔒 | → `[{seq, entry, sig, hash}]`, the list's log, for an open link invite. The invitee isn't a member yet |
| `POST` | `/v1/invites/{invite_id}/accept` | 🔒 | `{entry, sig}` (the joiner's own `join`) → list. `409` if the head moved, `410` if the invite closed |

**People per list.** A list holds as many people besides its owner as the server allows (`PEOPLE_PER_LIST`, [Self-hosting](../self-hosting.md#configuration)). Its open link invites and its usable invite packages count too, so the owner meets the limit making an invite (`invite` entry, `add`, `POST …/invites`: `403 member_limit`) and the invitee never at the join. A `join` is refused only in a list that is already full, one that was over the limit before it was lowered. Nothing else is refused for it: a list over the limit keeps syncing, and its members can leave or be removed.

Two kinds of invite ([E2EE §6](./e2ee-protocol.md)). A **link invite** is consumed by the invitee's own `join` entry, sent to `/accept`; its package is deleted once the log closes the invite (join, `uninvite`, or a new epoch). An **approve-first invite** goes through join requests and is consumed, and its package deleted, when the owner's `add` entry citing it (`invite_proof`) is appended.

### Sync

| | Path | | |
|---|---|---|---|
| `GET` | `/v1/sync` | 🔒 | WebSocket; frames in the [Sync Protocol](./sync-protocol.md) |

## HTTP error codes

| Status | `code` | Typical cause |
|---|---|---|
| 400 | `bad_request` | Malformed body, invalid log entry, expiry too far out |
| 401 | `invalid_credentials` | Login failed (for any reason; deliberately vague). A stale challenge gives it too, so try once more with a fresh one; refused again, the key changed or the account is gone: stop and ask the user |
| 401 | `unauthenticated` | No session, or it ended: sign in again with the key |
| 403 | `origin_mismatch` | Missing or wrong `Origin` |
| 403 | `forbidden` | Not a member or not the owner; deleting or sharing an Inbox. Also returned for ids that don't exist. |
| 403 | `list_limit` | A new list past the lists per account; `limit` says how many |
| 403 | `member_limit` | An `add`, `invite`, `join` or invite package past the people per list; `limit` says how many |
| 404 | `not_found` | Unknown invite and similar |
| 409 | `account_has_lists` | `DELETE /v1/account` while the account is a member of a list it doesn't own: leave those lists first |
| 409 | `conflict` | Log head moved (refetch and retry), stale `bundle_gen` or `settings_gen`, already exists |
| 410 | `invite_not_usable` | Invite expired, revoked, consumed, or voided by a new epoch |
| 413 | `too_large` | Size limit |
| 426 | `client_too_old` | The request's `Runer-Protocol` level (missing = 0) is below the server's minimum: update the app ([Protocol level](#protocol-level)) |
| 429 | `rate_limited` | Slow down: try again after `Retry-After` seconds |
| 500 | `internal` | Server bug; the details are only in the server log |
