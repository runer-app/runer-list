# Self-hosting

Run your own server. Quickest is the released Docker image with a PostgreSQL database; to run it from source, see [Running from source](#running-from-source).

> **Self-hosting is provided as-is.** The server is open source (AGPL-3.0) and you're welcome to run it, but there is no support for self-hosted instances. Bug reports about the code are welcome as issues; questions about your own setup may go unanswered.
>
> **Keep your server up to date.** The app updates itself, so a server that falls behind may stop working with newer app versions. Update the server first, or together with the app.

## What to know before you start

- **One instance or several.** Instances behind a load balancer share their state through PostgreSQL: no sticky sessions, no Redis. A few limits count per instance ([Shape of a deployment](#shape-of-a-deployment)).
- **PostgreSQL 16 or newer (tested on 18), reached directly or through a pooler in session mode.** A pooler in transaction mode (e.g. PgBouncer with `pool_mode = transaction`) can't carry `LISTEN`, which live updates need, even on one instance ([Shape of a deployment](#shape-of-a-deployment)).
- **You run the backups.** Everything worth keeping is in PostgreSQL ([Backups](#backups)).
- **You own the TLS and proxy setup**, including `TRUSTED_PROXIES` ([Configuration](#configuration)). Use TLS 1.3 with the hybrid post-quantum key exchange ([TLS](#tls)).
- **A database from a server before X-Wing agreement keys can't be used.** The server refuses to start on it and changes nothing ([Databases from older servers](#databases-from-older-servers)).

## Quick start with Docker

The container listens on port 8080 and needs a PostgreSQL database. `DATABASE_URL`, `ORIGIN` and `PUBLIC_URL` are required; behind a reverse proxy, set `TRUSTED_PROXIES` too ([Configuration](#configuration)).

```sh
docker run -p 8080:8080 \
  -e DATABASE_URL='postgres://user:pass@db:5432/runer' \
  -e ORIGIN='tauri://localhost' \
  -e PUBLIC_URL='https://api.example.com' \
  -e TRUSTED_PROXIES='10.0.1.0/24' \
  ghcr.io/runer-app/runer-api:latest
```

Point the platform's health check at `GET /healthz`.

## Shape of a deployment

One container, one PostgreSQL database. There's no Redis, no object storage and no worker process. Migrations are embedded in the binary and run on startup. The daily [purge](#data-retention) runs inside the server process.

```text
client ──HTTPS/WSS──► reverse proxy (TLS) ──► server:8080 ──► PostgreSQL
```

### TLS

The server speaks plain HTTP; the proxy terminates TLS. Content is end-to-end encrypted either way, but TLS protects the session cookie, logins and metadata. Serve **TLS 1.3 with the hybrid post-quantum key exchange `X25519MLKEM768`** (RFC 10024) preferred, and classical X25519 as the fallback. The app offers `X25519MLKEM768` first and falls back to classical groups against a proxy without it, so it connects either way.

- **Caddy and Traefik** offer `X25519MLKEM768` by default in releases built with Go 1.24 or newer.
- **nginx** needs OpenSSL 3.5 or newer: `ssl_protocols TLSv1.3;` (or `TLSv1.2 TLSv1.3`) and `ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1;`.
- **Check it** with OpenSSL 3.5 or newer: `openssl s_client -connect api.example.com:443 -groups X25519MLKEM768` should report `X25519MLKEM768` as the negotiated group.

**Several instances.** Run as many containers as you like against the same database, behind a load balancer that spreads both HTTP requests and WebSockets in any way (round robin is fine; sticky sessions are not needed). Give every instance the same configuration, in particular the same `PUBLIC_URL`: the load balancer's. Instances started together, as in a rolling deploy, take turns migrating.

```text
                                      ┌──► server:8080 ──┐
client ──HTTPS/WSS──► load balancer ──┼──► server:8080 ──┼──► PostgreSQL
                         (TLS)        └──► server:8080 ──┘
```

What the instances share lives in PostgreSQL: login and rekey challenges, the join limit per invite, and live updates, which reach the other instances through `LISTEN/NOTIFY`. So each instance keeps **one PostgreSQL connection open for listening**: `DATABASE_URL` must reach PostgreSQL directly or through a pooler in session mode, not one in transaction mode, which can't carry `LISTEN`. That holds for a single instance too. The server checks this at startup: it sends itself a probe over `LISTEN/NOTIFY` and, if it doesn't arrive within 5 s, exits with `PostgreSQL did not deliver a LISTEN/NOTIFY probe within 5s: DATABASE_URL likely goes through a connection pooler in transaction mode, which can't carry LISTEN; use a direct or session-mode connection (see docs/self-hosting.md)`. If an instance loses that connection, it closes its WebSockets and refuses new ones (`503`) until it listens again; the app reconnects and catches up.

Some limits are **per instance**, so N instances allow N times as much: the per-IP limits on login challenges, sign-ups and invite package reads, the WebSocket connections per account, and the sync writes and membership log entries per account. The proof-of-work, not the counter, is what makes sign-up spam expensive. The join limit per invite, the lists per account and the people per list are shared.

The [retention purge](#data-retention) runs on every instance. It is idempotent, so this only repeats work.

**Upgrading to several instances.** A rolling upgrade from a version that ran single-instance only is safe: old and new instances can run side by side for the overlap, and no edit is lost. Edits made through an old instance reach clients connected to new ones at their next catch-up rather than live. Each instance holds one more database connection than before (the listener), so leave room under PostgreSQL's `max_connections`.

## Configuration

All configuration comes from environment variables.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DATABASE_URL` | yes | | PostgreSQL connection string: PostgreSQL 16 or newer, directly or through a session-mode pooler, never a transaction-mode one |
| `ORIGIN` | yes | | The single `Origin` accepted on mutations and the WebSocket upgrade, e.g. `tauri://localhost` for the desktop app |
| `PUBLIC_URL` | yes | | The canonical API URL, e.g. `https://api.runer.app`. Login signatures cover it, so it must be exactly what clients connect to (a trailing `/` is stripped). |
| `LISTEN_ADDR` | no | `:8080` | Bind address |
| `TRUSTED_PROXIES` | no | none | Comma-separated CIDRs whose `X-Forwarded-For` header is trusted. **Set it behind a reverse proxy** (e.g. Traefik's Docker network), or every user shares the proxy's IP and one rate-limit bucket. |
| `SIGNUP_POW_BITS` | no | `20` | Sign-up proof-of-work difficulty, 8–28. Each bit doubles the work; 20 is about a second of CPU. Clients read it from every challenge. |
| `SIGNUPS_PER_IP_PER_HOUR` | no | `100` | Sustained sign-ups per client IP |
| `SIGNUP_BURST_PER_IP` | no | `20` | Sign-ups one IP can make at once before the hourly rate applies |
| `CHALLENGES_PER_IP_PER_MINUTE` | no | `120` | Login challenges per client IP |
| `INVITE_READS_PER_IP_PER_MINUTE` | no | `30` | Unauthenticated invite package reads per client IP |
| `LISTS_PER_ACCOUNT` | no | `50` | Lists an account can own, its Inbox aside. Lists it joined don't count |
| `PEOPLE_PER_LIST` | no | `1` | People a list can have besides its owner. Open invites count, so the owner meets the limit when inviting, never the invitee when joining |
| `SYNC_WRITES_PER_ACCOUNT_PER_MINUTE` | no | `300` | Sync writes (updates and snapshots) an account's connections share, on top of each connection's own limit ([Sync §6](protocol/sync-protocol.md#6-limits)) |
| `APPLE_APP_ID` | no | none | An iOS app, `<Team ID>.<bundle id>`, that may open this server's `/join` links directly. Set, the server serves `/.well-known/apple-app-site-association` for it; it only works for an app whose Associated Domains entitlement names this server's domain. Unset, invite links open the `/join` page, which hands them to the app. |
| `NEW_DEVICE_NOTICE_GRACE_DAYS` | no | `14` | Days after the update that brought device ids (its migration) in which a new device makes no new-device notice, 0–365. Every existing device signs in with an id for the first time then. 0 turns the window off. |

**Why the per-IP limits are loose.** Many people share one public IP: offices, schools, mobile carriers (carrier-grade NAT), VPNs and iCloud Private Relay. A tight per-IP cap locks out real users and barely slows an attacker who rotates IPs anyway. The per-IP caps are only flood guards; the **proof-of-work** is what makes every account cost something, whoever creates it. If sign-up abuse shows up, raise `SIGNUP_POW_BITS` first. Every sign-up logs one `signup` line and every refused one a `signup rate-limited` line, so a flood is visible as a spike. The server logs the limits it runs with at startup.

**Rate limits and plan limits.** A rate limit answers `429 rate_limited` with `Retry-After` (on the WebSocket, a `rate-limited` error); the app waits and tries again without telling the user. The lists per account and the people per list are different: the server refuses with `403 list_limit` or `403 member_limit` and the limit, and the app says which limit was met. Nothing is ever removed for being over a limit. A list over one when you lower it keeps its members and keeps syncing; only adding someone is refused, also through an invite it already had open.

**About `TRUSTED_PROXIES`:** per-IP rate limits use the client IP. If the proxy isn't trusted, every user appears to come from the proxy's address and they all share one rate-limit bucket. If you trust too much, clients can spoof their IP.

**Check it after deploying.** The server doesn't log client IPs, so test the limit: from one address, send more than `CHALLENGES_PER_IP_PER_MINUTE` requests to `POST /v1/auth/challenge` until they get `429`, then send one from a different address. It should still be answered normally. If it also gets `429`, every client shares one bucket: check `TRUSTED_PROXIES`, then that the proxy itself sees real client IPs (behind Docker Swarm's ingress network it needs host-mode ports or the PROXY protocol).

## Docker image

- Build: `docker build .` in `server/`. It's a static binary on `distroless/static:nonroot`, with no shell and base images pinned by digest.
- Health check: `GET /healthz` (it pings the database).
- Released images: `ghcr.io/runer-app/runer-api:X.Y.Z`, `:X.Y` and `:latest`. Multi-arch: linux/amd64 and linux/arm64.

## Security headers

Every response gets `nosniff`, `X-Frame-Options: DENY`, `CSP: default-src 'none'`, `Referrer-Policy: no-referrer`, and HSTS when served over TLS. HTTP bodies are capped at 1 MiB.

## Logs

Request logs record the method, the **route pattern** (never the raw URL, because invite ids are credentials), status and latency.

The logs never include client IPs, and no log line names an account, list or invite. Rate limits hold IPs in memory only.

## Data retention

Deleting is immediate. There is no retention window and no way to undo a deletion on the server; the app's confirmation is the guard.

| What | When it's removed |
|---|---|
| A list's content: its log, updates and snapshots | Kept while the list exists; old updates aren't trimmed |
| An account | Kept until it is deleted, however long it is unused |
| A deleted list (with log, memberships, invites, join requests, updates and snapshots) | At once, for every member |
| The owner's signed deletion of a list: the list's id, the owner's account id, a signature and an order number, nothing about the list's name, content or members, and no time | With the owner's account; before that only when the account has more than 1000, oldest first. The owner's other devices use it to tell a deleted list from a lost one ([E2EE §8.5](protocol/e2ee-protocol.md#85-deleting-a-list)) |
| A deleted account | At once, with every list it owns, its signed list deletions, its sessions and its join requests. Its public keys stay only inside the signed history of lists it had joined and that still exist, where the other members need them to verify what it wrote ([E2EE §8.4](protocol/e2ee-protocol.md#84-deleting-an-account)). |
| An invite's package, sealed with the secret in the link; a link invite's holds the list key | At once when the invite is used, revoked or voided by a key change; on expiry, by the purge. The rest of the invite's row stays while the list exists |
| Sessions | At once on logout, account key change or account deletion; expired ones by the purge |

The purge runs at startup and then every 24 hours, and logs one `retention purge complete` line with the counts. Deleted data stays in your [backups](#backups) for as long as you keep them.

## Limits at a glance

| Area | Limit |
|---|---|
| Login challenges | 120 per minute per IP per instance (configurable), valid 60 s |
| Sign-up | 20 at once then 100 per hour per IP per instance, + 20-bit proof-of-work (all configurable) |
| Sessions | 30 days idle, 180 days absolute |
| Invite package reads | 30 per minute per IP per instance (configurable) |
| Lists per account | 50 owned, the Inbox aside (configurable) |
| People per list | 1 besides the owner, open invites included (configurable) |
| Sync writes | 50/s per connection, and 300 per minute per account per instance (configurable) |
| Membership log entries (invites, adds, removals, leaves, key changes) | 300 at once then 60 per minute, per account per instance |
| Join requests and link-invite accepts | 10 per invite (burst), then 10 a day, shared by all instances |
| Invite lifetime | 7 days |
| Log entry `ts` | at most 5 minutes in the future |

The WebSocket's limits are in [Sync §6](protocol/sync-protocol.md#6-limits).

## Databases from older servers

Identity agreement keys are X-Wing keys ([E2EE §10](protocol/e2ee-protocol.md#10-primitives-and-libraries)). A database written by a server from before them holds X25519 keys and list keys wrapped to them, which this server can't use. On such a database the server **refuses to start**: it logs that the database holds data from an older server version, changes nothing and deletes nothing. Start it with a new, empty database. Everyone then signs up again in the app and recreates their lists; the app no longer opens the old accounts either.

Delete the old database and **its backups** when you no longer need them: they hold list keys wrapped only with X25519.

## Backups

Everything worth keeping is in PostgreSQL. Back up the database, and test a restore. The server keeps no copy of deleted lists or accounts, so a backup is the only way back from a deletion, and it holds deleted data until you rotate it out. A leaked database dump exposes metadata, never content ([E2EE §1](protocol/e2ee-protocol.md)).

**After a restore,** the devices notice that the server went back and send it what it lacks, so lists end up as the devices last had them. What a restore still changes:

- Whatever no device has any more, or only a device that never connects again, is gone.
- A list deleted after the backup is back. Its owner can delete it again.
- A list made after the backup is no longer on the server. Its owner's devices keep it, read-only, and ask whether to keep it or delete it. For the other members of a shared list it is gone, until they are invited again.
- An account made after the backup doesn't exist, and its devices are signed out.
- If an account key was changed after the backup, that account's devices are signed out, and signing in again (with the key from before) starts them from what the server has. If members or a list's key changed, that list can't be written to on devices that know the change.

## Running from source

You need Go (the version in `server/go.mod`) and PostgreSQL 16 or newer (the tests run on 18). From `server/`:

```sh
# 1. A database
docker run -d --name runer-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=runer -p 5432:5432 postgres:18

# 2. The server (migrations run automatically on startup)
make run
```

`make run` uses these defaults. Override any of them on the command line, e.g. `make run ORIGIN=http://localhost:5173`:

| Variable | Default in `make run` |
|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/runer?sslmode=disable` |
| `ORIGIN` | `tauri://localhost` |
| `PUBLIC_URL` | `http://localhost:8080` |
| `LISTEN_ADDR` | `:8080` |

Check it's alive:

```sh
curl localhost:8080/healthz   # → ok
```

All settings are under [Configuration](#configuration).
