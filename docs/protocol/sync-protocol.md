# Sync Protocol

**Related:** [E2EE Protocol](./e2ee-protocol.md) · [API Reference](./api-reference.md) (HTTP endpoints)

> The WebSocket protocol for list documents. Content is always ciphertext; this is about framing, ordering and catch-up. Code comments cite it as **Sync §n**.

---

# 1. Principles

- The server stores an **ordered log of encrypted updates per list** plus occasional encrypted snapshots. It never inspects them.
- Delivery is **at-least-once, in server `seq` order**. Updates are idempotent; the client also de-duplicates by `seq`.
- Frames are **JSON text**, binary fields **base64url**.
- One WebSocket per app instance, multiplexing all subscribed lists.
- The protocol version is in the URL (`/v1/…`).

---

# 2. Connection

```text
GET wss://host/v1/sync
Cookie: session=…
Origin: tauri://localhost   (the server's configured ORIGIN)
Runer-Protocol: 2           (the client's protocol level, API reference: Protocol level)
```

- `426` `client_too_old` below the server's minimum protocol level: the app must update, so don't retry. `401` without a valid session, `403` on an `Origin` mismatch, `503` when the server can't deliver live updates right now: retry with the usual backoff.
- The server pings every 30 s and closes a connection with no pong for 60 s. A client that receives nothing for 90 s, pings included, treats the connection as dead and reconnects.
- The session is re-checked on every frame and every ping; a connection whose session ended gets `bye` `session-revoked`.
- A client that stops reading is disconnected rather than slowing anyone else; it recovers through catch-up.
- The server may also close a connection without `bye` (close code `1013`) when it can no longer guarantee complete live delivery on it; the client reconnects and catches up as after any other close.
- Clients reconnect with exponential backoff (1 s, 2 s, 4 s … capped at 30 s, plus up to 1 s jitter), re-subscribe with their stored `since` per list, and resend their outbox (§4).

---

# 3. Messages

Every frame is `{ "t": "<type>", … }`. `cid` is a client-chosen id that correlates acknowledgements.

## Client → server

| `t` | Fields | Meaning |
|---|---|---|
| `sub` | `lists: [{list, since}], [cid]` | Subscribe; `since` is the highest `seq` the client holds (0 for none). |
| `unsub` | `lists: [{list}]` | Stop live delivery. |
| `update` | `cid, header, nonce, ct, sig` | Encrypted update ([E2EE §7](./e2ee-protocol.md)). `header` is base64url of the exact signed bytes of `{type: "update", list, epoch, author, log_head}`, canonically encoded. |
| `snapshot` | `cid, header, nonce, ct, sig` | Encrypted full state. Signed header `{type: "snapshot", list, epoch, covers_seq, author, log_head}`; covers every update with `seq ≤ covers_seq`, which must not exceed the list's head. |

## Server → client

| `t` | Fields | Meaning |
|---|---|---|
| `snapshot` | `list, epoch, covers_seq, msg` | Sent first in catch-up if one exists with `covers_seq > since`. |
| `update` | `list, seq, msg` | Catch-up or live. `msg` is `{header, nonce, ct, sig}` exactly as the author sent them. |
| `synced` | `list, head, [since_sig]` | Catch-up for this list is complete; `head` is the highest `seq` sent, or the client's `since` if there was nothing. `since_sig` is the `sig` of the list's update stored at the client's `since`, `""` if there is none; left out when `since` is 0. |
| `ack` | `cid, seq` | The client's update/snapshot was persisted. |
| `error` | `cid?, list?, code, detail?` | §5. With `cid`, it applies to that frame only; with `list`, to that list of a `sub`. |
| `group` | `group, head_seq` | A list was created, its membership log grew, or it was deleted. Sent live to members and at connect for every list. The client fetches the log over HTTP and re-verifies. |
| `settings` | `gen` | The account's sealed settings were written and are now at `settings_gen` `gen`. Sent live to every connection of the account, the writer's included; it carries no settings. A client holding an older `gen` fetches them over HTTP (`GET /v1/account`) and opens them as at any other fetch; the frame decides nothing. Older servers don't send it: clients also fetch at every connection. |
| `bye` | `reason` | The server is closing. `session-revoked` (logout, rekey elsewhere, account deleted, expiry): log in again; a refused login means the device is signed out. `remove` / `leave`: reconnect and refetch lists. |

---

# 4. Catch-up and the outbox

**Catch-up** on `sub`, per list:

1. If a snapshot has `covers_seq > since`, send it, then every `update` with `seq ≥ covers_seq`: the last one it covers goes along so the client has the `sig` to its new `since`.
2. Otherwise send every `update` with `seq > since`.
3. Send `synced`.

Live updates arriving during catch-up are held and delivered after it, in order, without gaps. A snapshot is merged **with** local state, never instead of it.

**A server that went back.** A server restored from a backup has lost updates and gives their numbers to new ones, so `since` alone can't show it. The client therefore stores the `sig` of the update at `since` together with `since`, in one transaction, and compares it with `since_sig`. If they differ, or `since_sig` is `""`, the client:

1. saves its whole document locally, in place of the content it stored by number, and sets `since` to 0, in one transaction;
2. subscribes again from 0 and merges what the server has;
3. queues, as its own updates under the current epoch, exactly what its document has and the server's lacks, before it moves `since`.

It does this at once the first time. If the server still doesn't match, it waits a minute before the next time, then twice as long each time up to an hour, across reconnects, until the server matches. In between, the list syncs as usual. A client without a stored `sig` takes `since_sig` as its own, unless it is `""`. When `since_sig` is missing, there is no check.

The check is there to repair, not to trust: a server that lies about `since_sig` causes a repeated catch-up, never lost content. What a device sends back is signed by that device's user, as every update is.

**Outbox.** Every locally produced encrypted update is written to the local cache with its `cid` before sending, and removed on `ack`. On reconnect or after `stale-epoch`, unacknowledged items are resent, re-encrypted under the current epoch if needed. An update larger than a frame is split into several, which merge to the same. A refused update is never deleted: one refused as `forbidden` stays in the outbox until the client drops the list, since the server may only have lost it, and one refused as `too-large` or `bad-request` stays there without being sent again. The editor never blocks on the network.

**Live delivery.** After `synced`, each new `update` is pushed in `seq` order to every subscriber except the author.

**Ordering per connection.** The server processes a connection's frames one at a time, in order, and every frame it sends on that connection (catch-up, live, `ack`, `error`) goes out in one ordered stream. So once `synced` for a list has arrived on a connection, and the list hasn't been unsubscribed since, an `ack {seq: X}` for an update to that list comes after every update to it with `seq < X`: other authors' updates are delivered first, and the client's own were acked earlier. Seqs are not contiguous, so a client can rely on this, not on gaps, to advance `since` to `X` on such an ack.

---

# 5. Error codes

| `code` | When | Client action |
|---|---|---|
| `stale-epoch` | `header.epoch` isn't the list's current epoch | Fetch the log, open the new envelope, re-encrypt the outbox, resend |
| `forbidden` | Not a member of the list (or it was deleted), or `header.author` isn't the session's identity | Unsubscribe; refresh lists |
| `too-large` | Frame over a limit, or too many subscriptions | Send smaller updates |
| `rate-limited` | Per-connection or per-account write rate exceeded, or too many `sub` frames | Back off 1 s and retry. Keep few writes in flight, so a refusal can't snowball |
| `rate-limited` with `detail` `server-error` | The server failed: it couldn't store the write (`cid`), or check access to a list or send its catch-up (`list`) | Keep the write, or subscribe the list again, with growing waits (1 s, 2 s, 4 s … capped at 5 minutes). Let other lists carry on |
| `bad-request` | Malformed frame, a header not in canonical form, `type` not matching the frame, or `covers_seq` beyond the head. Always with a `detail`; older servers send it without one for their own failures | Bug; log it, keep the write and don't send it again. Without a `detail`, treat it as `server-error` |

**A failure of the server is never the client's mistake.** An unexpected error in a write or a `sub` is answered with `rate-limited` and `server-error`, so the client keeps what it sent, and the connection stays open: a write or list that always fails must not cut off the others. Only a session check that fails closes it (§2).

---

# 6. Limits

| Limit | Default |
|---|---|
| `update` frame | 512 KiB |
| `snapshot` frame | 16 MiB |
| Writes per connection | 50/s |
| Writes per account, all its connections together | 300 per minute per server instance (`SYNC_WRITES_PER_ACCOUNT_PER_MINUTE`) |
| Subscribed lists per connection | 500 |
| Connections per account | 10 per server instance |

HTTP limits are in [Self-hosting](../self-hosting.md#limits-at-a-glance).

---

# 7. Snapshot policy

A client uploads a snapshot after it has synced and **either** 200 updates **or** 1 MiB of updates have accumulated since the last snapshot it knows of, after a random 0–30 s wait so clients don't all upload at once. It uploads none while content it was delivered is still unopened because its copy of the membership log is behind: a snapshot covers everything up to `covers_seq`, and would hide that content from new devices. Content rejected with the log up to date doesn't count. The server keeps only the newest snapshot per `(list, epoch)`. After a removal, the first snapshot under the new epoch moves the list forward.

---

# 8. What the client does on startup

1. Load the Account Key and device cache key from the keychain; decrypt cached identity and list keys.
2. Open the WebSocket. On `group` frames, fetch and verify log growth and open new envelopes.
3. Subscribe to every list (lists are small, and the Today view needs them all).
4. Render from cache immediately; apply catch-up as it arrives.
5. Rebuild the search index and the Today view from decrypted state, and reschedule local reminders.
