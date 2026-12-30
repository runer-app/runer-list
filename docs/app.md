# The app

How the client is built: the Rust vault, the headless `client-core`, the Svelte UI and the Tauri shell.

The protocol is not repeated here. Its rules are in [E2EE](protocol/e2ee-protocol.md) (**E2EE §n**), [Sync](protocol/sync-protocol.md) (**Sync §n**) and the [API reference](protocol/api-reference.md); this page covers only the choices the protocol leaves to the client.

---

## 1. Goals and non-goals

- **Fast capture.** Adding or completing a task never waits on the network or on crypto.
- **One codebase** for macOS, Windows, Linux, iOS and Android (Tauri 2). Every platform capability sits behind an adapter (§4).
- **Keys stay in Rust.** The vault holds every key and verified log (§8); `client-core` does everything else that isn't UI. Both run unchanged in Node for tests.
- **Plaintext never touches disk** (E2EE §3.5), except reminder text in the OS notification store (§7.2). The device's log (§9) is plaintext too and holds no content.
- **Offline-first.** Edits queue in the outbox (Sync §4).

Not built: attachments, comments, recurring tasks, sub-tasks, calendar integration, team workspaces, granular access, per-device keys, ownership transfer, server push. Accepted trade-offs: the owner can't leave a list, deleting a list removes it for everyone, and lists are never archived.

---

## 2. Architecture

```mermaid
flowchart TB
  UI["packages/ui<br/>Svelte 5, rows not a document editor"]
  subgraph Core["packages/client-core (TypeScript, no keys)"]
    direction LR
    ACC["account/"]
    SYNC["sync/"]
    LIST["list/"]
    VIEWS["views/ · search/ · reminders/ · invite/"]
  end
  subgraph Plat["Platform interface (§4)"]
    direction LR
    V["vault"]:::trust
    ST["storage"]
    TR["transport"]
    OTH["links · lifecycle · notifications"]
  end
  VAULT["crates/runer-vault<br/>keys, verified logs, every signature and seal"]:::trust
  CRYPTO["crates/runer-crypto<br/>byte-level crypto (E2EE §3–§7)"]:::trust
  SERVER[("server/")]

  UI --> Core --> Plat
  V --> VAULT --> CRYPTO
  TR <--> SERVER

  classDef trust fill:#fde68a,stroke:#b45309,color:#000
```

- **Dependency rule:** `ui` → `client-core` → `Platform`. Only the shells import a platform implementation; no `@tauri-apps/*` import outside `platform-tauri` and `apps/tauri` (lint rule).
- **Yellow holds keys.** TypeScript never sees a key, a raw signing operation or an unverified log. It holds handles and gets back plaintext bodies and verified list state.
- **What leaves the device** is ciphertext, signed log entries, public keys, and at sign-in the app version and system. The server also sees the IP address, timing and sizes, and which accounts share a list; what it keeps is on [runer.app/privacy.html](https://runer.app/privacy.html).

### 2.1 Layout (`app/`)

```text
app/
├── packages/
│   ├── client-core/        headless client; test/platform-node is the Node platform for tests
│   ├── ui/                 Svelte components and screens
│   └── platform-tauri/     TS side of the Tauri adapter
├── crates/
│   ├── runer-crypto/       byte-level crypto (§8)
│   ├── runer-vault/        keys, verified logs and their rules (§8)
│   └── runer-vault-node/   the vault as a Node add-on (napi-rs), for tests
├── apps/tauri/             one Tauri 2 project for desktop and mobile
└── e2e/                    client-core against the real server
```

---

## 3. `client-core`

| Module | Responsibility | Reference |
|---|---|---|
| `account/` | Sign-up, sign-in, silent re-auth, change of account key, settings | E2EE §3, §9 |
| `invite/` | Parsing invite links and the join flow | E2EE §6 |
| `sync/` | WebSocket, outbox, catch-up, Yjs provider; `logs.ts` fetches membership logs for the vault | Sync |
| `list/` | The list document (§3.1) | E2EE §5.1 |
| `views/`, `search/` | Today, My tasks and search over decrypted lists (§3.6) | |
| `reminders/` | Which notifications this device should have scheduled (§7.2) | |

No TypeScript decides who is a member: the vault verifies the logs and `client-core` shows its `ListState` (owner, members, epoch, open invites).

### 3.1 The list document

One Yjs document per list:

```text
meta:   Y.Map                    // minReader?: the lowest DOC_SCHEMA that may edit the document
name:   Y.Text
order:  Y.Array<item_id>
items:  Y.Map<item_id, Y.Map>   // {type: task|note, title, body?, done, due?, remind_at?, assignee?, repeat?}; title and body are Y.Text
views:  Y.Map<view, item_id[]>  // Inbox only: the user's order of Today and My tasks
people: Y.Map<member id, name>   // §3.7
```

- **Tasks and notes, flat.** A note's `title` is Markdown: `#`–`###`, `-`/`1.` lists, `>`, `---`, bold, italic, code, strike; a line ending in `\` continues the block. The lines between two tasks are one note. No sub-tasks; a heading is a line of a note.
- **Text merges.** `title`, `body` and `name` are `Y.Text`, written as a diff between common prefix and suffix (never splitting a surrogate pair). Reads also accept a plain string. Other fields are last-writer-wins.
- **Fields.** `due` is a local date `YYYY-MM-DD`. `remind_at` is Unix ms; the UI shows it as a time on the `due` date, not as a separate reminder. `assignee` is a member's `identity_sign_pub` (base64url) from the verified log.
- **Repeat.** `repeat` (tasks only) is a string in a subset of the RFC 5545 RRULE syntax (`list/repeat.ts`): `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY`, `INTERVAL=n` (1–999), `BYDAY` (weekly only: plain weekdays, `MO,TU,WE,TH,FR` is every weekday) and `BYMONTHDAY=n` (monthly only, 1–31; a month without that day uses its last day). It is written in canonical form (parts in that order, no `INTERVAL=1`). Any other part, value or spelling is refused on write (`ListError` `invalid-repeat`) and ignored on read: the task is shown, and ticks, as one without a repeat. So is a `repeat` on a task with no `due` or with `done` set.
  - **Occurrences** are counted from `due` (RFC 5545's DTSTART), weeks starting on Monday. Setting a repeat moves `due` to the rule's first date on or after it, or on or after today for a task without a date; a monthly rule without `BYMONTHDAY` gets `due`'s day, so a task on the 31st keeps to each month's last day. A yearly task on 29 February falls on the 28th in other years.
  - **Ticking** a repeating task doesn't set `done`: `due` moves to the rule's first date after both the old `due` and today (`nextDue`), so missed dates are skipped and the next one is counted from the schedule, not the day it was ticked. `remind_at` moves to the same wall-clock time on the new date, in the time zone of the device that ticks (the document holds no zone). Two devices ticking it offline on the same day write the same values, so the tick lands once.
  - Clearing `due` also removes `repeat`. Views and reminders see only the current `due` and `remind_at`.
- **Unknown `type`s** from a newer client are shown as text and kept.
- **Document version.** The format this app reads and writes is `DOC_SCHEMA` (1), a constant in `list/doc.ts`; the document itself carries only `meta.minReader`, the lowest format that can still edit it safely, and a document without it counts as 1. `minReader` goes up only with a breaking change, one an older app's edits would corrupt (a restructuring). A new field or block type never raises it: older apps keep what they don't know. Below `minReader` the list is read-only (`ListDoc.updateNeeded` = `doc`): every mutator is a no-op, no snapshot is written, remote updates still apply, and the list view says "Update to edit this list". The same holds for a list whose log has an entry from a newer app (`log`, §8.1).
- **Moving between lists** keeps the id: insert into the target, then delete from the source. If a crash left both, the copy in the list with the smallest id wins. If either list is read-only (`ListDoc.readOnly`) the move is refused and the item stays where it is; the list picker doesn't offer such a list.
- **Moving within a list** is delete + insert in `order`; reads skip repeats and unknown ids and append items missing from `order`.
- **Mutators return `false`** for an item that no longer exists, since a sync can remove it under the UI.

The UI never touches Yjs: `list/` exposes typed operations (`addTask`, `addNote`, `setTitle`, `toggleDone`, `setDue`, `setReminder`, `setRepeat`, `assign`, `move`, `remove`, `moveToList`). `toggleDone` returns the task's `done` and, for a repeating task, the date it moved to.

### 3.2 Public API

One `ClientCore` per signed-in account (`client-core/src/core/`):

```ts
class ClientCore {
  static signUp(platform: Platform, server: ServerUrl, name?: string): Promise<{ core: ClientCore; accountKeyWords: string[] }>;
  static signIn(platform: Platform, server: ServerUrl, words: string[]): Promise<ClientCore | null>; // null: typo
  static resume(platform: Platform): Promise<ClientCore[]>;   // startup, from the cache

  server: ServerUrl;
  me: string;                                     // our identity_sign_pub
  unsent(sending?: () => void): Promise<'lists' | 'edits' | null>; // what signing out would lose for good
  signOut(): Promise<void>;
  changeAccountKey(): Promise<{ accountKeyWords: string[] }>;
  keyChange: Readable<KeyChange | null>;          // unconfirmed, kept (not replaced), or the new words until keyChangeSeen()
  keyChangeSeen(): Promise<void>;
  showAccountKey(): Promise<string[]>;

  lists: Readable<ListSummary[]>;
  inbox: ListId;
  createList(name: string): Promise<ListId>;
  list(id: ListId): ListHandle;                   // content, ops (§3.1), role, members, delete
  invites: InviteApi;

  today: Readable<TaskRef[]>;
  myTasks: Readable<MyTasks>;
  search(query: string): Promise<SearchHit[]>;

  connection: Readable<ConnectionState>;
  fetching: Readable<boolean>;                    // a new device whose lists aren't all here yet
  warnings: Readable<SecurityWarning[]>;
  stop(): Promise<void>;
}
```

- `Readable` is the Svelte store contract, so `client-core` doesn't depend on Svelte.
- `ListHandle.role` (`owner` | `member`) comes from the verified log; the UI hides owner-only actions. The owner deletes a list, members leave it.
- **A list can be made offline.** Its genesis waits in the local store (`created`) until the server takes it on the next connect.
- Accounts are identified by vault handle, server and `auth_pub`; nothing uses the server's `account_id`.

### 3.3 Security warnings

Each is a typed `SecurityWarning`, shown as a banner on every screen with a detail screen, for as long as the app runs, once per kind and list. There is no dismiss. Each says what the reader can do; a list's says to compare both the people and their safety codes, since matching codes alone don't show who is in the list. With nobody else in the list, a warning about its history says to ask whoever runs the server instead.

| Warning | Source |
|---|---|
| `log-fork` / `log-rollback` | E2EE §4.4 |
| `bundle-rollback` | A lower `bundle_gen` than seen (E2EE §3.3) |
| `withheld-removal` | Live update with an older epoch (E2EE §4.4) |
| `invite-already-used` | E2EE §6.2 |

A spent, revoked or expired link invite gives `InviteError('not-usable')` instead: the server answers all three with the same `410`, so the client can't tell them apart.

### 3.4 Sharing

- **Known contact first** (E2EE §6.3): anyone who is or was in a verified log of one of our lists. "Share with…" lists them before the link option; the vault builds the `add` only for keys from a verified log.
- **Link invite** (E2EE §6.1) for anyone else. Expires after 48 hours by default. The approve-first invite (E2EE §6.2) has no UI.
- **Rotation due** is the vault's call: `ListState.rotationDue` is `member-left` (any member's app rotates) or `invite-revoked` (only the owner's app rotates). The owner's app also rotates after an unused invite expires. A racing rotation loses with `409` and finds it no longer due.
- **Notices** are made only when a log this device already held grows; a log fetched from genesis replays silently, and our own entries make none.
- **Lost access.** A list someone else owns that the server stops listing is forgotten here with a `lost-access` notice ("You no longer have access to Groceries"), without saying whether it was deleted or we were removed.

### 3.5 Multi-server

The server URL is part of the account, so one user can be on several servers. Instances are keyed by `(server URL, auth_pub)`.

### 3.6 Views

- A task is "mine" when assigned to me or to nobody (the same rule as reminders).
- My tasks sits under Today: overdue and today, "Next 7 days", "Later". Undated tasks aren't listed.
- The order of Today and My tasks is kept in the Inbox document (`views`), so it syncs to the user's devices only. A task is dragged within its section only.

### 3.7 Account name and settings

- **The server holds no name or email.** Sign-up sends keys only.
- **Settings** are `{"v": 1, "clock": "12h" | "24h", "name": "…", "theme": "…", "reminderTitles": bool, "widgetTitles": bool}`, every field optional, sealed on the server (E2EE §3.3, `AccountSettings` in `src/account/`). Unset privacy settings mean titles are shown; a theme this app doesn't know counts as unset. Unknown fields are kept. A change applies at once and offline: kept in `LocalStore` tables `account-settings` and `account-settings-unsent` (sealed), sent in the background, retried every 30 s until the server has them, and exchanged at every connection and foreground (`Account.syncSettings`); on `409` it refetches, reapplies and retries.
- **Settings also update live.** After a write the server sends every connection of the account a `settings` frame with the new `settings_gen` and nothing else (Sync §3). A device holding an older one fetches the settings (`Account.settingsChanged`), at most once every 3 s however many frames come; the fetched blob is opened and checked as at any other fetch. A change from another device takes effect at once: reminders are rescheduled and the widget redrawn. Against a server without the frame, a device has the change at its next connection or foreground.
- **Hand-over.** The theme and the two privacy settings were once kept per device. A device that still holds one offers it to the account (`Account.handOver`): the next exchange adds it only where the server's settings have none, so an account's own value is kept even when this device's copy is old. The privacy settings stay in the device's `settings` row until the account has them; the theme's copy in `localStorage` stays as the first-paint cache (§7.1).
- **The name is optional** and cleaned the same way everywhere (`cleanName` in `src/list/doc.ts`: trimmed, control characters and line breaks to spaces, direction overrides dropped, 60 characters).
- **Members read names from the list**, never from the server: each app writes its own name into the list's `people` map (`ClientCore.shareName`) when membership changes and when the name changes. A device that hasn't seen a change only fills an empty slot, and only once the list's content has arrived, so it can't write an old name back; clearing writes an empty entry for the same reason.
- **No name** shows as "Member 3FA2" (four hex digits of the signing key), the same on every device.
- **Names are untrusted.** They're cleaned again wherever they're read (`ListDoc.people`, `openInvite`). The `people` map is ordinary shared content, so a modified client could overwrite someone's entry; the safety code is the real check.
- **Invites carry the owner's name** (`owner_name`, E2EE §6.1), so Join can say "Anna invited you to a list". A link itself has no name.
- **Per device** stay light, dark or system (§7.1), the notification permission and a dismissed reminder hint (§7.2), and the server address.

---

## 4. The `Platform` interface

The only thing each shell implements (`client-core/src/platform/`):

```ts
interface Platform {
  vault: Vault;                 // keys, verified logs, every signature and seal (§8)
  storage: LocalStore;          // content ciphertext, outbox
  transport: Transport;         // HTTP + WebSocket to the server
  links: LinkSource;            // incoming invite links
  lifecycle: Lifecycle;         // foreground/background, online/offline
  notifications: Notifier;      // local reminders
  widget?: Widget;              // the home screen widget's file (iOS only)
  info: { kind: 'desktop' | 'ios' | 'android' | 'node' };
}

interface LocalStore {          // everything stored is already ciphertext
  get(table: string, key: string): Promise<Uint8Array | null>;
  put(table: string, key: string, value: Uint8Array): Promise<void>;
  delete(table: string, key: string): Promise<void>;
  range(table: string, prefix: string, opts?: { after?: string; limit?: number }): AsyncIterable<[string, Uint8Array]>;
  tx<T>(fn: (tx: LocalStore) => Promise<T>): Promise<T>;
}

interface Transport {
  request(method: string, path: string, body?: unknown): Promise<HttpResponse>;
  openSocket(path: string): Promise<Socket>;
}

interface Notifier {
  readonly maxPending: number;  // 64 on iOS
  replaceAll(reminders: { id: string; at: Date; title: string; body?: string }[]): Promise<void>;
  permission(): Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission(): Promise<'granted' | 'denied' | 'prompt'>;
  openSettings(): Promise<void>;  // the app's page in iOS Settings; rejects elsewhere
}
```

`Vault` (`platform/vault.ts`) hands out handles, never key bytes, and takes batches for bulk work. Only the vault touches the keychain.

### 4.1 Implementations

| Capability | Tauri (desktop, iOS, Android) | Node (tests) |
|---|---|---|
| `vault` | `runer-vault` behind Tauri commands; OS keychain (§6.2) | `runer-vault` via napi-rs; in-memory keychain |
| `storage` | SQLite written from Rust (`store` commands) | In memory |
| `transport` | Rust-side HTTP + WS that holds the cookie (§5) | Unit: `MemoryServer.transport()` (`test/platform-node/memory-server.ts`). e2e: the real server (`e2e/http-transport.ts`) |
| `links` | `tauri-plugin-deep-link` (§6.3) | Direct call |
| `lifecycle` | Window focus, `online`; app foreground on mobile | Manual |
| `notifications` | `tauri-plugin-notification`; iOS limit 64 | Recorder |
| `widget` | iOS only: the `widget_save` command (§6.5) | None, or a recorder |

---

## 5. Networking and authentication

- **All HTTP and WebSocket traffic goes through Rust**, which holds the session cookie. No CORS, no webview cookies.
- **Origin.** The Rust transport sends `Origin: tauri://localhost` on everything.
- **TLS.** rustls with the aws-lc-rs provider, one config for HTTP and the WebSocket (`tls_config` in `src-tauri/src/net.rs`): TLS 1.3 or 1.2, the hybrid post-quantum key exchange `X25519MLKEM768` offered first, then X25519, P-256 and P-384 for a server without it. Its tests run handshakes against both kinds of server. aws-lc-rs is also installed as the process's default provider.
- **Protocol level** (API reference: Protocol level). The Rust transport sends `Runer-Protocol` (`PROTOCOL_LEVEL` in `src-tauri/src/net.rs` and in client-core, both tested against `protocol/version.json`). Every response goes through one check (`data()` in `src/account/`): `426 client_too_old` means this app is too old, and a lower `Runer-Protocol` from the server means the server is. A missing header counts as 1 only on a response with the API envelope; one with neither (a proxy's page during a restart) is a network error, retried like one. Either verdict sets `Account.update`: sync stops as `update-app` or `update-server` and the app shows "Update needed" or "This server needs an update" in place of everything else. `update-server` is checked again (`GET /v1/account`) when the network comes back, in the foreground and on the reconnect backoff; an answer at our level clears it and sync resumes. `update-app` stays until the app is updated. Sign-in and sign-up show the same text, and the network error for a proxy page.
- **Login** signs the URL the client connected to, never one the server supplies (E2EE §3.4).
- **Device id**: every login sends the account's `device_id` from the vault (E2EE §3.4): the same on every start and after an update, new after a sign-out and sign-in.
- **New-device notice** (E2EE §9.1): `Account.newDevices` holds the `new_devices` dates from `GET /v1/account`, fetched with the settings (at start, every connection and foreground, §3.7). The banner says "A new device signed in on 3 Oct. Not you? Change your account key.", with a button to Settings; Dismiss (`dismissNewDevices`) sends `POST /v1/account/devices/seen` with the newest date shown, so the server doesn't show those on this device again. An older server sends no `new_devices`: no banner.
- **Re-auth is silent**: the vault signs a new login when a session is lost or expired. If the server refuses it twice (`401 invalid_credentials`; once can be a stale challenge), the key changed or the account is gone: sync stops as `signed-out`, and the app shows a screen that clears this device and goes to sign-in with the account key. A network failure never does this.

### 5.1 Reconnect and lifecycle

Beyond Sync §2:

- Subscribe to every list on connect; Today needs all of them.
- On mobile, close the socket in the background and reconnect in the foreground.
- **Background refresh (iOS)** (`app.runer.list.refresh`, `src-tauri/src/wake.rs`): iOS runs it when it sees fit. Rust holds the wake and emits `runer://wake`; the webview claims it with `wake_pending`, on that event and once when it starts listening, for a wake that came before. It connects, catches up, reconciles and waits until settled (at most 20 s), waits until the reminders are with the OS, closes the socket again and calls `wake_done`. Rust ends the run after 25 s if the webview doesn't.
- **Reconcile** (`GET /v1/groups`, catch up changed logs, `checkHead`, drop lost lists, add new ones) on a `group` frame, on foreground, hourly and after a `forbidden`.

### 5.2 Sync

`client-core/src/sync/sync.ts` keeps one `Replica` per list (its `ListDoc`, `since`, held catch-up and snapshot counters) and runs frame handling and list refreshes one at a time on one promise queue. Sealing edits and storing them in the outbox has a queue of its own (`save`), which never waits for a request, so an edit reaches the disk also while one hangs.

```mermaid
sequenceDiagram
  participant UI
  participant S as Sync
  participant V as Vault
  participant LS as LocalStore
  participant Srv as Server
  participant B as Other device
  UI->>S: Yjs update (applied at once)
  S->>V: sealContent (one per tick)
  S->>LS: outbox/<cid>
  S->>Srv: update
  Srv-->>B: update {list, seq, msg}
  Srv-->>S: ack {cid, seq}
  S->>LS: outbox → content, cursor = seq
  B->>V: openContents([msg])
```

- **Edits in one tick become one update** (`Y.mergeUpdates`, sealed once per microtask).
- **`since` moves on our own `ack`s too**, once `synced` for the list has arrived (Sync §4, ordering per connection). Without it a device that writes alone would never snapshot.
- **Snapshots** follow Sync §7. Only our own acknowledged snapshot replaces stored content; others' are stored beside the updates (E2EE §7).
- **HTTP `429`** is waited out for its `Retry-After` and tried again (`retryRateLimited`), up to three times and for waits up to a minute, without a message; a sign-in starts again from a new challenge.
- **Plan limits** (`list_limit`, `member_limit`) fail the step with an `ApiError` carrying `limit`, and the UI says it in one sentence. A list refused at creation is removed from the device. One made offline that meets the limit when it reaches the server stays on the device read-only (`ListDoc.noRoom`, every write refused) with a `no-room` notice; it is offered again at each connect and after a list is deleted, and unlocks with its content once the server takes it.
- **Write errors:** `stale-epoch` catches up the log, opens our outbox items with the old key in the vault and seals them again (no plaintext outbox). `rate-limited` resends after 1 s, keeping its place in flight; at most 20 writes are in flight per socket, the rest wait their turn. Updates over 350 KiB are split first (`sync/split.ts`). No refused write is deleted: `forbidden` keeps it until the list itself goes, and `too-large` and `bad-request` mark it in the outbox (`refused`), so it is never sent again and `settled` doesn't wait for it.
- **Server trouble** (`rate-limited` with `server-error`, or an older server's `bad-request` without a detail) takes a list's writes out of flight, so other lists carry on. `sync/retries.ts` tries the list again after 1 s, 2 s, 4 s … up to 5 minutes, and once at each connect: one write that failed and one that hasn't, so a write that always fails holds back no other. A list whose `sub` is refused or fails waits the same way, and those due together go in one frame. After three failures in a row `settled` stops waiting for the list, so a background wake ends.
- **Store first, then open.** What the server delivers is stored with the cursor before the vault opens it. If it needs a newer log and that can't be fetched, the list waits (`Replica.unopened`): `sync/retries.ts` fetches the log again after 1 s, 2 s, 4 s … up to 5 minutes, beside the queue so a request that hangs holds up no other list, and then opens the stored content. The refresh at each connect does the same. Until then the list stays subscribed and uploads no snapshot. What is still rejected with the log up to date is final. A log from a newer app isn't fetched again before a restart (`catchUp`).
- **An edit that can't be sealed or stored** stays pending in memory (nothing is stored unsealed) and is tried again with the same waits, at each connect and when a log brings news. Closing the app before that loses it.
- **Timeouts** (`net.rs`): 10 s to connect, 30 s without receiving anything during a request (not on its total time, so a long log on a slow line arrives), 15 s to open the WebSocket.
- **Unsynced changes:** `ListDoc.unsynced` is set while the outbox holds a refused write, or once a list's writes, or saving its edits, have failed for about 30 seconds. The list stays editable and says so (`list.unsynced`).
- **Text limit:** a text field takes 100,000 characters (`MAX_TEXT`), since a single insertion can't be split over updates and must fit a frame. `TextLimit.svelte` refuses a paste or drop over it with a message; `ListDoc` throws `too-long` for one edit that adds more.
- **Our own list missing on the server** (E2EE §8.5): without our signed deletion it stays, not subscribed, read-only (`ListDoc.lost`, `ListSummary.lost`) until the user answers `LostList.svelte` with `ListHandle.keep` or `discard`. A missing Inbox stays usable, with an `inbox-lost` notice.
- **A server that went back** (Sync §4): `Sync.wentBack` starts a list over and `sendMissing` queues what the server lacks. The waits between tries are in memory (`rereadMs`), so a restart tries at once.

---

## 6. Tauri shell (`apps/tauri`)

### 6.1 Rust side

| Module | Purpose |
|---|---|
| `store` commands (`rusqlite`) | `LocalStore`: `store_get`, `store_range`, `store_write` (one batch, all or nothing). No SQL reaches the webview; the vault's file is separate |
| `net` commands (`reqwest`, `tokio-tungstenite`, rustls with aws-lc-rs) | `Transport`. Own cookie jar per server origin, so the `Secure` cookie also reaches an `http://` dev server; in memory only |
| `vault` commands | `runer-vault` on the keychain and its own SQLite file. Bytes cross IPC as base64url. Without a keychain every call fails with `Storage` and the UI says why |
| `notify` commands | Desktop: the plugin shows notifications at once, so Rust keeps the schedule and fires each reminder while the app runs |
| `widget` command | iOS: writes the home screen widget's file (§6.5); elsewhere does nothing |
| `tauri-plugin-deep-link` | `runer://join`, `runer://today` (the widget) and, on iOS, universal links to `/join`, forwarded as the `runer://link` event; `links_initial` |
| `tauri-plugin-updater` | Desktop; registered only when the release workflow adds `plugins.updater`, so a local build never updates itself. Checked at start from Rust, which verifies the download's signature; macOS and Linux install it at once, Windows keeps it. The `runer://update-ready` event shows "Restart to update", and `update_restart` (refused until then) installs it on Windows and restarts. No other updater command reaches the webview |
| `tauri-plugin-single-instance` | Desktop: a second launch hands over to the running app |
| `tauri-plugin-opener` | Used only from Rust: `open_site` opens runer.app's privacy or support page, by name, so the webview can't pass a URL |

**Lockdown.** The one capability (`capabilities/default.json`) grants the app's own commands and event listening; no plugin command, filesystem, shell or HTTP reaches the webview. CSP is `'self'` only, `connect-src` IPC only.

**Desktop window:** the app runs up to the window's top edge. macOS has an overlay title bar, with the traffic lights over the sidebar. Linux and Windows have no system title bar (`decorations: false` in `tauri.linux.conf.json` and `tauri.windows.conf.json`, which repeat the main window's settings because a merge replaces the window list; a test checks they match): the app draws minimize, maximize and close top right (`WindowControls.svelte`, through `Shell.windowControls`). The UI keeps `--titlebar` (36px, `apps/tauri/src/chrome.ts`) free, drags the window there, and a double-click maximizes.

### 6.2 Secret storage

| OS | Backend |
|---|---|
| macOS, Windows | `keyring` crate (Keychain, Credential Manager) |
| Linux | Secret Service via `keyring`. No daemon: fail loudly, never fall back to plaintext |
| iOS | Keychain via the Security framework (`OsKeychain` in `src-tauri/src/device.rs`), `AfterFirstUnlockThisDeviceOnly`; a write deletes then adds so the class sticks |
| Android | Keystore-wrapped key; there is no Android build yet |

### 6.2a Platform notes

- **Notifications.** On iOS the plugin reads a scheduled time as local, so it is passed shifted by the time zone offset. On macOS it ignores schedules (§6.1).
- **`runer://`** registers only in an installed build, not in `cargo tauri dev`.
- **iOS builds** need `rustup component add llvm-tools`: Xcode 27 makes Swift `@_cdecl` exports local in Release, and `scripts/ios-swift-helpers.sh` (run after "Build Rust Code") makes the `SwiftRs` helpers and Tauri's own exports (`log_stdout`, `register_plugin`, `on_webview_created`, `run_plugin_command`) global again. Xcode needs `ENABLE_USER_SCRIPT_SANDBOXING = NO` and `cargo` on its PATH, and the crate builds no `cdylib` for iOS.
- **iOS icons** (`gen/apple/Assets.xcassets/AppIcon.appiconset`) must be square and have no alpha channel, or App Store Connect rejects the upload. Generate them with `tauri icon <svg> --ios-color "#2A2240"` (the tile colour fills the rounded corners), then save them without alpha.

### 6.3 Invite links

- A link is `https://<server>/join#s`; the server's `/join` page hands it on as `runer://join?host=…#s`, the same on every platform. It can also be pasted where a list is added.
- **On iOS**, links on `api.runer.app` open the app directly (universal links: `appLink` in `plugins.deep-link`, which writes the Associated Domains entitlement; the server serves the file when `APPLE_APP_ID` is set). Only domains in the app's entitlement can, so other servers go through `/join` and `runer://`. The app gets the https link itself and parses it like any other.
- **The fragment never leaves the parser**: not to the server, logs or anywhere else (unit-tested).
- **Links are shared by copying.** The app keeps no copy of the secret; "re-send" makes a new link.
- **Joining needs an account on the link's server.** A link received while signed out waits until sign-up or sign-in. Join refuses a link for another server (`other-server`).
- Text that looks like a link but isn't an invite never becomes a list name.

### 6.4 Webview minimums

Minimums: macOS 14 (`minimumSystemVersion` in `app/apps/tauri/src-tauri/tauri.conf.json`), iOS 18.6 (set in `app/apps/tauri/src-tauri/gen/apple/project.yml`), Windows 10 with Evergreen WebView2, Android API 24, Linux with `webkit2gtk-4.1`. Raise one only when the UI needs it.

### 6.5 The iOS widget

A home screen widget, small and medium (no lock screen), shows Today: the overdue and today's tasks that are the user's, in the order they dragged them into (§3.6), and how many are overdue. Each row shows the title, the time for a task due today and, on the medium widget, the list. It is read-only, and a tap opens the app on Today (`runer://today`).

- **The file.** After every recompute that changes it, `ClientCore` hands the platform's `widget` a snapshot: Today, then tomorrow's tasks, each with its date and, unless the setting is off, its title, time and list name (the UI's name for the Inbox), and the account's clock setting; also the theme the app shows, which the UI hands the core (`setWidgetTheme`). Rust (`src/widget.rs`) parses it, so only that shape is written, and `RunerWidgetFile` (`gen/apple/runer-widget/WidgetFile.swift`) writes `today.json` into the App Group container `group.app.runer.list` and tells WidgetKit to reload. Sign-out deletes the file.
- **Midnight.** The widget (`runer-widget`, bundle id `app.runer.list.widget`, `TodayWidget.swift`) picks the tasks due on or before the current date from the file, and redraws at midnight, so tomorrow's tasks move up without the app. Days later it shows what it last had, until the app or a background refresh (§5.1) runs.
- **Privacy setting.** "Show task titles" under Settings → Widget, in the account's settings like the reminder setting (§3.7, §7.2), on by default. Off, the file holds dates only and the widget shows counts.
- **At rest** the file is plaintext outside the app's encryption, with Data Protection `completeUntilFirstUserAuthentication` (readable once the phone was unlocked after a restart, so the widget draws on a locked phone). It holds no keys or ids: only due dates, the theme's name and, with titles on, titles, times, list names and the clock setting.
- **Colors.** "Today" takes the theme's accent, in the phone's light or dark mode (the widget doesn't follow the app's own light/dark choice). The widget can't read `theme.css`, so `TodayWidget.swift` repeats each theme's `--accent`: a theme or accent change updates both.
- **Version.** An extension must carry its app's version; a build phase copies it from the app's `Info.plist`, which the Tauri CLI writes.
- **The Xcode project is edited by hand.** `project.yml` doesn't regenerate `project.pbxproj` as it is (xcodegen names the product differently and drops what the Tauri CLI wrote), so the widget target lives in `project.pbxproj` only.

---

## 7. UI (`packages/ui`)

- **Svelte 5, own editor over rows.** No Tiptap or ProseMirror. Markdown is parsed into elements (`ui/markdown.ts`), never into HTML. URLs show as text, never as links.
- **A list is a page edited in place.** Enter after a task starts a task, Enter on an empty task row starts text, Shift+Enter is a new line in a block. `/` and Markdown prefixes change a line's type; so does its gutter badge. Drag by the gutter handle or Alt+↑/↓.
- **Notes regroup** (`ui/blocks.ts`): rearranging lines keeps a note's id where it can, so concurrent edits stay on one item.
- **Saves** happen when a block is left or split, so one edit is one sealed update. The time field is plain text (`dates.ts`, `parseTime`), not `type="time"`.
- **Typed dates.** "Call mom tomorrow 9:30" in a new task sets the date and time and leaves "Call mom"; "Gym every monday at 9" also sets a repeat, whose first date is the due date (the next one if that is today and the time has passed). A chip shows what was read; Escape keeps the words. The parser is `client-core/src/nl/` (`parse.ts`, one data file per language with its test examples); the UI passes it the device's clock.
- **Repeating tasks** show a repeat icon in their row. Ticking one leaves it unticked on its next date and says "Next: <date>" for a few seconds; there is no Undo.
- **Layout:** one responsive tree. Desktop: sidebar and list. Mobile: tab bar and stack. Touch targets ≥ 44 px, no hover-only actions.
- **Quiet security:** a small "Encrypted" marker.
- **Strings** live in one catalogue (`messages.ts`); the product name is one constant.

### 7.1 Screens

| Screen | Requirements |
|---|---|
| Welcome | Create account / Sign in; a self-hosted URL behind a small link; says so when an invite link is waiting |
| Create account | Show the 12-word account key once; the user confirms they have saved it. Creates the Inbox |
| Sign in | The account key, typed as 12 words; word list and checksum checked before any request |
| Today | Start screen: capture field (to Inbox) and My tasks across lists |
| Inbox, List | The page of tasks and text; members line; offline indicator; never blocks on the network |
| Task detail | Done, title, description, date (with optional time), repeat (none, daily, weekly with its weekdays, monthly with its day, yearly; every n of them; stop), assignee (this list's members), list. A done task has no repeat row |
| Share list | Owner only. Members, known contacts, link invite, pending invites (revoke), one "Show safety codes" line, remove ("keeps what they've already seen") |
| Join | Shows the list and inviter's name from the package, then sign in or up, then join |
| Settings | Name, show/change account key, notifications, the widget (iOS, §6.5), appearance, time format; Support: Report a problem, links to runer.app's support and privacy pages, and the device's log under Show log; Advanced: the sync server ("Runer" on the build's default server, otherwise its host), sign out, delete account (`ClientCore.deleteAccount`: leaves others' lists, then `DELETE /v1/account`, which deletes the account and the lists it owns at once, with no undo) |
| Help | What can be typed, from the parser's own examples |
| Security warnings | Banner and detail for every `SecurityWarning` (§3.3) |
| New-device notice | Banner on every screen until dismissed (§5) |
| Update needed | The server can't serve this app (§5): "Update needed", with the restart button when the desktop updater has one ready, or "This server needs an update". Nothing else is shown |

**Appearance** is a theme (Default, Harbor, Ember) and a mode (System, Light, Dark). The theme follows the account (`theme` in the settings, §3.7); the mode is the device's. Both are kept in the webview's `localStorage` (`appearance.svelte.ts` in `packages/ui`), outside `LocalStore`, because that holds before sign-in and is read synchronously before the first paint. Once signed in, the account's theme wins and is written back to that copy; one the app doesn't know leaves the copy as it is. The entry calls `startAppearance()`, which sets `data-theme` and `data-mode` (light or dark, resolved from the system setting for System) on the root element. The colors are tokens in `theme.css`, one block per theme and mode; a new theme is one more pair of blocks and a name in `THEMES`.

### 7.2 Reminders

Computed on the device. After every change, at most once per tick, `reminders/` plans the reminders for tasks with `remind_at` that are assigned to the user or to nobody, and calls `notifications.replaceAll` with the nearest `maxPending` when the set changed. Past reminders are dropped.

- **Text:** the task title, list name as body. A privacy setting in the account's settings (`reminderTitles`, §3.7) switches to a generic title with no body, since scheduled notifications sit in plaintext outside the app.
- **Permission (phones).** iOS shows a scheduled notification only once the user has allowed notifications, and takes one without an error when they haven't; the app isn't listed under Settings → Notifications until it has asked once. So the app asks when a reminder is first set on the phone (`setReminder`, or `addTask` with `remindAt`) while the permission is `prompt`: iOS shows its prompt, once. The reminder is saved whatever the answer. Reminders also arrive by sync, so while the phone has upcoming reminders (the plan is non-empty, also with ones set on other devices or by others in a shared list) and the permission isn't `granted`, Today shows a hint (`ClientCore.reminderHint`). With `prompt` its button asks and it can't be dismissed. With `denied` its button opens the app's page in iOS Settings (`notify_open_settings`, `UIApplicationOpenSettingsURLString`), and Settings → Reminders has the same button; this hint can be dismissed, and the dismissal is kept in the `settings` row with the permission state it was dismissed at, so it comes back once the permission changes. The permission is read again on every return to the foreground; when it turns `granted`, the plan is handed to the OS again. On desktop the plugin always says `granted`, so none of this shows.
- **What iOS holds.** The plugin resolves before iOS has taken a notification, so "scheduled with the OS" only means the plugin took it. After each plan, at the end of each background refresh and on each return to the foreground, the app asks iOS for its pending notifications and logs the count (`reminders: iOS holds <n> pending`). On a phone each plan's log line carries the permission state.
- **No push.** A device knows a reminder only once it has synced, so one set elsewhere may not fire, a moved one may fire late, and every device fires its own. On iOS the background refresh (§5.1) may sync in between, but iOS decides when: a few times a day at best, not in Low Power Mode, with Background App Refresh off, or after the app is swiped away.

---

## 8. The vault and the crypto

Keys, crypto and membership logs run in Rust so that JavaScript in the webview, the part most exposed to compromise (a malicious npm package, say), can't copy keys out. Calls cross the boundary in batches: per-item calls are what's slow.

- **`runer-crypto`**: stateless byte-level crypto (E2EE §3–§7), checked against `protocol/vectors`.
- **`runer-vault`**: holds the Account Key (in the keychain), the identity, list keys per epoch and every list's verified log. It verifies logs (canonical form, signatures, rules 1–12, fork and rollback), and builds, signs and seals everything the client sends. It must agree with the Go validator on every file in `protocol/log-fixtures`.

What it guarantees even to a compromised webview:

- **No key leaves it**, except the account key on the two screens that show it.
- **Key material moves only where verified state allows**: a list key to members of the verified log, an `add` only for an identity from a verified log, an invite package only for an invite open in the log.
- **It signs only what it builds** from typed arguments and its own state, never caller-supplied bytes.

So a compromised webview can act as the user while the compromise lasts, but it can still read whatever is decrypted. Therefore:

- **Runtime dependencies of `client-core` and `ui` need the owner's approval.** Approved: `svelte`, `yjs`. Lockfile changes are reviewed like code.
- **Nothing is loaded at run time** (§6.1).
- **Crypto dependencies** (`ed25519-dalek`, `hkdf`, `hmac`, `sha2`, `aes-gcm`, `hpke` with its `mlkem` feature for X-Wing, which brings `x-wing` and `ml-kem`, `bip39`, `zeroize`, `getrandom`; for TLS, rustls's `aws-lc-rs`) are a security decision to change. The `hpke` version is part of the protocol (E2EE §10). The identity's agreement key is X-Wing, kept as its 32-byte seed. Randomness comes from the OS; secrets are zeroized.
- **Vectors** are generated by `crates/runer-crypto/tests/generate.rs` (`VECTORS_WRITE=1 cargo test -p runer-crypto --test generate the_committed`) and must also pass the Go check (`go test ./internal/cryptovectors/ ./internal/sync/` in `server/`).

### 8.1 Logs in the vault

- **Same checks, same order, same reasons as Go** (`validate_entry`; `tests/log_fixtures.rs` pins each reason), including Go's base64url and JSON escaping quirks.
- **A fork keeps nothing.** If `applyLog` meets a different entry at a known seq, it drops the batch and returns `log-fork`.
- **`checkHead`** compares each head from `GET /groups` with the verified log: lower is `log-rollback`, a different hash is `log-fork`. A lower head alone is read once more first: it may predate one of our own appends, which the server takes before the vault applies it; it is reported only if still lower. Catch-up refetches from our own head, so a swap there is caught too.
- **`applyLog` checks the genesis against the list id** (`WrongList`).
- **An entry from a newer app** (E2EE §4.5) fails as `Unsupported` instead of its rule's code, only when a current member's signature on it checks out. Only the vault does this, not `validate_entry`, so the fixtures and the Go mirror are unchanged. `catchUp` records the list in `Account.newerLogs`, and the list stays read-only (§3.1) until the app is updated.
- **The vault stores logs, not keys.** Logs are re-verified from genesis at startup, which reopens the keys; a log that no longer verifies is dropped and refetched. The one key from outside a log, a link invite's `K_e`, is stored on its own (`key/<account>/<list>/<epoch>`). A store whose cache key is gone is cleared.

---

## 9. Local data

| Data | Where |
|---|---|
| Account Keys (`account/<handle>`), a new one while its change is unsettled (`account-next/<handle>`, E2EE §9.2), device cache key (`cache-key`) | OS keychain, read only by the vault |
| Identity secrets (the Ed25519 and X-Wing seeds), bundle_gen, server, device id (`acct/<handle>`, format version 3; versions 1 and 2 held an X25519 key and aren't read: the account is gone from the device); verified log entries (`log/<handle>/<list>/<seq>`) | Vault store, sealed under the cache key |
| Updates and snapshots (`<handle>/<list>/u/<seq>`, `/s/<covers_seq>`), cursor (`since`) and the `sig` at it (`cursor-sig`), outbox (`<cid>`) | `LocalStore`, server ciphertext unchanged |
| Device settings: a dismissed reminder hint, and the privacy settings of an app from before until the account has them (table `settings`, key `<handle>`) | `LocalStore`, plain JSON; never synced |
| Yjs documents, search index, Today, My tasks | Memory only |
| The widget's snapshot (`today.json`): Today and tomorrow: due dates and, unless the widget's setting is off, titles, times and list names | iOS: App Group container `group.app.runer.list`, plaintext, Data Protection `completeUntilFirstUserAuthentication` (§6.5). The only plaintext content at rest |
| Scheduled reminders | OS notification store, plaintext (§7.2) |
| The log (`debug.log`, at most 256 KB; `debug.ids`, the ids behind its labels) | App data directory, plaintext; holds no content |

The vault store is a SQLite file written from Rust (memory in Node); TypeScript can't read or roll it back. Sign-out (`Sync.signOut`) deletes the account from the vault, all its `LocalStore` rows, its scheduled notifications and the widget's file, and empties the log. Before that, Settings warns of what only this device has (`Sync.unsent`): edits not on the server, refused ones included, and lists the server doesn't have. While connected, what can still go out gets 3 seconds first.

The log says what the app did, so a problem on someone's device can be read there: start, version and OS kind, foreground and background, sign-in and sign-out, the sync's connection and catch-up, updates, every step of a reminder, uncaught errors and panics. It stays on the device; Settings → Support → Show log shows it with Copy and Clear. Report a problem (`report_problem` in `lib.rs`) opens a mail draft to support with the app version, platform, sync server and the log's newest lines, read in Rust and trimmed so the `mailto:` link stays under 2,000 characters; the app sends nothing, the user sends the mail or not. When the mail app can't be opened, Settings shows the address with Copy. It holds events, counts and durations. Content, list names, keys, invite ids and the account key never reach it; `debuglog.rs` replaces anything shaped like an id with a label that means something only within this log (`list-1`), errors are reduced to a code or fixed text (`logReason`), and reminder lines hold no title, list or absolute time.

---

## 10. No browser version

A browser app would load its code from a server on every visit, so whoever controls that server could take the keys. The server's `/join` page only hands a link to the installed app. The design preview (`npm run design -w @runer/ui`) runs the real UI on sample data and is never shipped.

---

## 11. Testing

| Suite | What | Run by |
|---|---|---|
| `cargo test` | Vectors, Ed25519 edge cases, log fixtures, vault behaviour | `make test` |
| vitest (`client-core`, `ui`) | List, views, search, reminders, invite links; the vault through the add-on; the sync engine against an in-memory server; components | `make test` |
| e2e (`e2e/against-server.sh`) | `client-core` with the real vault against the real server and PostgreSQL: sharing, removal, concurrent edits, stale-epoch resend, the adversarial proxy, a plaintext canary; then, on its own, a real database backup and restore (`restore.test.ts`) | `make test`, CI |
| Smoke | Sign up → add a task → restart → still there; reminders on a real phone | By hand |

The in-memory server checks little of what the real one does; the e2e suite is what holds the app to the server. There is no WebDriver test: Tauri's driver runs only on Linux.

---

## 12. Build and release

`.github/workflows/app-release.yml` builds signed-for-update installers for macOS 14 and newer (`.dmg`, signed with the certificate it is given, so the keychain keeps trusting it across updates, and notarized when an App Store Connect API key is set), Windows (`.msi`, `.exe`) and Linux (AppImage, `.deb`, `.rpm`) from an `app-v*` tag, published as a release once all of them are built.

Installed copies install an update only when its signature matches the public key built into the app, so the updater key is part of the trusted base (E2EE §1): releases are built only in CI, and the app contacts only its server and the update feed.

---

## 13. Where each name is written

A rename or a fork touches only these places. Changing the label prefix changes every derived key, so existing accounts and lists can no longer be opened.

| What | Where |
|---|---|
| Label prefix `runer/v1/` | `crates/runer-crypto/src/labels.rs`, then regenerate `protocol/vectors`; the server has its own copy |
| Link scheme `runer` | `APP_SCHEME` in `packages/client-core/src/invite/link.ts`; `plugins.deep-link` in `tauri.conf.json`; the server's `/join` page |
| App id `app.runer.list` | `identifier` in `tauri.conf.json`; `DEV_CONFIG` in `Makefile` and `.cargo/run-signed.sh` (`app.runer.list.dev`); `apps/tauri/src-tauri/gen/apple` |
| Product name `Runer` | `PRODUCT_NAME` in `packages/ui/src/product.ts`; `productName` and window `title` in `tauri.conf.json`; `apps/tauri/index.html` |

Dev builds are a separate app (`app.runer.list.dev`, "Runer dev") with their own data and keychain entries. `RUNER_PROFILE=<name>` gives a debug build its own data directory and keychain service, so `make dev2` runs a second account beside the first.
