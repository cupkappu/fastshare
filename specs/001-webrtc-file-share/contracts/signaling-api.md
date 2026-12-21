# Signaling and Relay Server API Contract

**Version**: 2.0 (public-mode pairing + session authorization)
**Protocol**: WebSocket
**Endpoints**: `/signal` (P2P pairing/signaling), `/` or `/ws` (Relay)

## Security model

- Public mode is the default (`PUBLIC_MODE=true`, `TRUSTED_LAN_DISCOVERY=false`):
  no discovery, no device/client broadcasts, no metadata in registration
  responses about other connections, and no interaction by device/client ID.
- The only way to establish authorization is a server-generated, one-time
  pairing code (`crypto.randomInt`, format `XXXXXX-YY`, SHA-256 hash stored,
  never logged). Codes have an explicit short TTL (default 120 s, configurable
  1–300 s via `PAIRING_CODE_TTL_SECONDS`), a per-submitted-code failure cap
  and per-connection sliding verify window/rate limit
  (`PAIRING_CODE_MAX_ATTEMPTS`, default 5, clamped 1–10;
  `PAIRING_VERIFY_WINDOW_SECONDS`, default 60 s), atomic
  single-use claim, and replay tombstone (hash only until original expiry).
  Per-submitted-code failures include wrong/unknown, expired, already-used,
  self-pair, and owner-unavailable; reaching the cap removes an active entry
  and burns the submitted code hash (`MAX_ATTEMPTS_REACHED`) without letting
  unrelated guesses invalidate a valid code.
- Each WebSocket receives a server-random opaque identity at registration
  (`peer-<24 hex>`). A client-supplied `deviceId` is ignored, is not an index or
  occupancy key, and never yields an existence oracle; it is never echoed as
  identity. A connection registers at most once (`ALREADY_REGISTERED`).
  Successful pairing binds the two actual WebSocket connections in a
  server-side `session`; every forwarded P2P signaling message and every Relay
  text/file/control message is validated against that session and both
  connection memberships.
- The server ignores socket IP addresses, `X-Forwarded-*` headers, and
  client-supplied routing fields. Forwarded `from`/`to`/`sessionId` are written
  from server-known state. Mismatched payload fields are rejected, not trusted.
- `peer-disconnect`, socket close, and failed/replaced frontend transport clear
  both sides' session bindings, active/pending codes, and in-flight relay
  transfers. Clients close old RTC connections/data channels and discard partial
  transfers, transitioning in-progress incoming/outgoing items to visible
  `Error` states (`Connection closed` P2P, `Session closed` Relay). Reconnecting
  requires a new one-time code.
- `TRUSTED_LAN_DISCOVERY=true` requires `PUBLIC_MODE=false`; any
  `PUBLIC_MODE=true` (or unset, default true) combined with
  `TRUSTED_LAN_DISCOVERY=true` is a fail-closed startup configuration error.
  With both explicit flags, discovery/list broadcasts and `lan-connect` are
  restored; `lan-connect` creates the same server-authorized session before
  signaling. Default public mode rejects `lan-connect` with
  `DISCOVERY_DISABLED`.

## Connection greeting

Immediately after either WebSocket opens, the server sends:

```json
{
  "type": "hello",
  "payload": {
    "protocol": 2,
    "publicMode": true,
    "discoveryEnabled": false,
    "pairing": {
      "codeTtlMs": 120000,
      "maxAttempts": 5,
      "verifyWindowMs": 60000
    }
  }
}
```

No connection/device ID or peer metadata is included. Server-issued own
`deviceId` is returned only in the registration ack.

## Client → Server (common)

### `register`

```json
{
  "type": "register",
  "payload": {
    "deviceId": "optional display hint (ignored; not validated/indexed)",
    "displayName": "sanitized 1-64 chars",
    "capabilities": ["file-transfer", "short-code"]
  }
}
```

Ack `register-ack` on `/signal`, `registered` on relay:

```json
{
  "type": "register-ack",
  "payload": {
    "deviceId": "peer-server-random-own-id",
    "name": "own display name only",
    "publicMode": true,
    "discoveryEnabled": false,
    "pairing": { "codeTtlMs": 120000, "maxAttempts": 5 },
    "timestamp": 0
  }
}
```

The ack contains only the connection's own server-random ID and display name;
it never contains other devices' IDs/names, never reveals whether a supplied
ID exists, and never allocates a client-chosen ID. Duplicate/replayed `register`
on the same connection returns `ALREADY_REGISTERED` and does not change its
identity or session.

### `generate-short-code`

Payload `{}` (server config controls TTL/attempts; client cannot extend TTL).
Requires registration and no active session; replaces/revokes any earlier pending
code for the connection.

Response:

```json
{
  "type": "short-code-generated",
  "payload": {
    "shortCode": "XXXXXX-YY",
    "expiresAt": 0,
    "ttlMs": 120000,
    "maxAttempts": 5
  }
}
```

### `verify-short-code`

```json
{ "type": "verify-short-code", "payload": { "shortCode": "XXXXXX-YY" } }
```

Checks/accounting (synchronously, before any claim): registered, unpaired,
per-connection window not exceeded, checksum/format, per-submitted-code failure
count below cap, replay tombstone, code exists for same endpoint, not expired,
not self, owner socket still registered/open/unpaired. Wrong/unknown, expired,
already-used, self-pair, and owner-unavailable verifies increment the
per-submitted-code failure counter keyed by the normalized submitted code hash;
reaching the cap removes any active code entry and burns that submitted hash
(subsequent attempts get `MAX_ATTEMPTS_REACHED` until expiry/window). On success
the code is consumed atomically, any other pending codes of both connections are
revoked, a session is created, and both connections receive results
(`peer.deviceId` is the peer's server-issued opaque ID):

- Owner/generator receives:

```json
{
  "type": "pair-established",
  "payload": {
    "sessionId": "random-server-session-id",
    "role": "generator",
    "reason": "short-code",
    "peer": { "deviceId": "owner-peer-server-id", "displayName": "Peer" }
  }
}
```

- Verifier receives:

```json
{
  "type": "short-code-verified",
  "payload": {
    "sessionId": "random-server-session-id",
    "role": "verifier",
    "reason": "short-code",
    "peer": { "deviceId": "verifier-peer-server-id", "displayName": "Peer" }
  }
}
```

Concurrent/replayed attempts receive `SHORT_CODE_USED` (or `SHORT_CODE_INVALID`
after tombstone expiry); expired codes receive `SHORT_CODE_EXPIRED` (counted as
failures for the submitted code hash). Rejections due to attempt limit return
`MAX_ATTEMPTS_REACHED`.

### `revoke-short-code`

Payload `{}` revokes the connection's active pending code (optionally
`{ "shortCode": "..." }` if owned by the same connection). Response
`short-code-revoked` payload `{ "revoked": true }`; no code echoed/logged.

### `lan-connect` (explicit trusted LAN only)

Payload `{ "to": "discovered-device-id" }`. Rejected with
`DISCOVERY_DISABLED` unless `discoveryEnabled` is true; requires registered,
unpaired sender and unpaired registered target on the same endpoint. Atomically
creates a session (`reason: "trusted-lan"`) and sends `pair-established` to both
(`role: "initiator"` / `"responder"`) with the same `sessionId` and peer info.
Busy/invalid target returns `PAIRING_UNAVAILABLE`.

### `peer-disconnect`

Requires active paired session; payload must include matching `sessionId` (and
if present, matching `from`/`to`). Server forwards `peer-disconnect` to the peer
with authoritative `{ sessionId, from, to, reason }`, then clears both sides'
sessions, active codes, and relay transfer maps.

### `heartbeat`

Payload `{}` → `heartbeat-ack` `{ "timestamp": number }`.

## P2P signaling (`/signal`) — paired session required

Every message must include:

- `sessionId`: exactly the sender connection's session;
- `from` (optional): if present must equal sender's `deviceId`;
- `to` (optional): if present must equal paired peer's `deviceId`.

Any unpaired sender gets `NOT_PAIRED`; wrong session gets
`FORBIDDEN_SESSION`; wrong source/target gets `FORBIDDEN_SOURCE` /
`FORBIDDEN_TARGET`; nothing is forwarded on rejection. The server constructs
forwarded payloads with authoritative `sessionId`, `from`, `fromName`, `to`.

- `offer`: payload `{ sessionId, from?, to?, sdp: RTCSessionDescriptionInit }`.
  Peer receives `offer`; sender receives `offer-forwarded`
  `{ sessionId, from, to }`.
- `answer`: payload `{ sessionId, from?, to?, sdp }`. Peer receives `answer`;
  sender receives `answer-forwarded`.
- `ice-candidate`: payload `{ sessionId, from?, to?, candidate }`. Peer receives
  `ice-candidate`; sender receives `ice-candidate-forwarded`.
- `discover`: returns `device-list` with `devices: []`, `discoveryEnabled:false`,
  `publicMode:true` in public mode. In explicit trusted-LAN mode returns the
  registered device list excluding self and the server broadcasts updates.

In explicit trusted-LAN mode, the server broadcasts `device-list` payload:

```json
{ "devices": [{ "deviceId": "...", "displayName": "...", "status": "online", "lastSeenAt": 0 }], "discoveryEnabled": true, "publicMode": false }
```

No IP/address fields are included.

## Relay (`/` or `/ws`) — paired session required

Every message below requires an active session on the relay endpoint, matching
`sessionId`, matching optional `from`/`to`, and (for file lifecycle) sender
ownership of the transfer. Unpaired gets `NOT_PAIRED`; forged source/target/
session get `FORBIDDEN_*` and no forwarding.

### `clients`

Returns `client-list`; public mode: `{ "clients": [], "discoveryEnabled": false,
"publicMode": true }`. Trusted LAN mode lists registered relay connections
excluding self: `{ clientId, name, connectedAt }`; broadcasts updates on
register/close.

### `text`

Payload `{ sessionId, from?, to?, text }` (UTF-8 ≤ 1.5 MB). Peer receives
`{ type: "text", payload: { sessionId, from: sender.deviceId, fromName, text } }`.
Only paired peer receives it; third parties never do.

### File lifecycle

1. `file-meta` payload:
   `{ sessionId, from?, to?, transferId, fileName, fileSize, fileType }`.
   Validates transferId format, fileName (1–255), `fileSize` integer
   0–512 MiB, active-transfer cap, unique transferId within session; records
   transfer owned by sender; peer receives `file-meta` with authoritative
   `from`/`fromName`/`sessionId`; sender receives `file-meta-sent`.
2. `file-chunk` payload:
   `{ sessionId, from?, to?, transferId, chunk(base64), chunkIndex, totalChunks }`.
   Requires transfer owned by sender, exact next sequential `chunkIndex`, consistent
   `totalChunks`, decoded chunk ≤ 128 KiB and cumulative bytes ≤ declared
   `fileSize`. Peer receives forwarded chunk with authoritative `from`.
3. `file-end` payload `{ sessionId, from?, to?, transferId }`. Requires transfer
   owned by sender, complete chunk count/bytes (or valid empty file); forwarded
   to peer, then transfer map entry is deleted.
4. `file-cancel` payload `{ sessionId, from?, to?, transferId, reason? }`.
   Allowed for either paired party of that transfer; forwarded and deletes
   transfer.

Disconnect/unpair/socket close clears all transfer map entries for the session;
subsequent chunks/ends for old transfer IDs return `NOT_PAIRED` /
`TRANSFER_NOT_FOUND`.

## Server → Client events (no unsolicited metadata in public mode)

- `hello`, `register-ack` / `registered`, `heartbeat-ack`.
- `short-code-generated` (owner only), `short-code-revoked` (owner only).
- `pair-established`, `short-code-verified` (pairing participants only).
- `offer`, `answer`, `ice-candidate`, `offer-forwarded`, `answer-forwarded`,
  `ice-candidate-forwarded` (paired peer/sender only).
- `peer-disconnect` (paired peer only, including when peer socket closes).
- `text`, `file-meta`, `file-meta-sent`, `file-chunk`, `file-end`, `file-cancel`
  (paired participants only).
- `device-list` / `client-list` with empty arrays in public mode; populated only
  with explicit `TRUSTED_LAN_DISCOVERY=true`.
- `error` `{ code, message, originalType? }`.

## Error codes

| Code | Meaning |
| --- | --- |
| `INVALID_FORMAT` | Malformed payload/type/field bounds |
| `NOT_REGISTERED` | Connection not registered |
| `ALREADY_REGISTERED` | Connection already registered; identity is server-fixed |
| `NOT_PAIRED` | No active paired session (or session was cleaned) |
| `FORBIDDEN_SESSION` | `sessionId` not owned by connection |
| `FORBIDDEN_SOURCE` | Payload `from` does not match sender connection |
| `FORBIDDEN_TARGET` | Payload `to` is not the paired peer |
| `SHORT_CODE_INVALID` | Unknown/wrong/revoked code |
| `SHORT_CODE_EXPIRED` | Code TTL elapsed |
| `SHORT_CODE_USED` | Code already consumed / concurrent loser / replay |
| `MAX_ATTEMPTS_REACHED` | Per-connection window/rate limit or per-submitted-code failure cap hit |
| `CANNOT_PAIR_SELF` | Owner attempted to verify own code (counted failure) |
| `ALREADY_PAIRED` | Active session exists; disconnect first |
| `PAIRING_UNAVAILABLE` | Target unavailable/busy or session creation failed |
| `DISCOVERY_DISABLED` | `lan-connect` rejected in public mode |
| `TRANSFER_EXISTS` / `TOO_MANY_TRANSFERS` | Relay transfer map limits |
| `TRANSFER_NOT_FOUND` | Unknown/cleaned/cancelled relay transfer |
| `FORBIDDEN_TRANSFER` | Sender/party does not own relay transfer |
| `INCOMPLETE_TRANSFER` | End before all declared chunks/bytes |
| `SERVER_ERROR` | Internal server failure (no secrets logged) |

## Limits and logging

- WebSocket payload cap 2 MiB; relay text ≤ 1.5 MB; chunk base64 ≤ 200 KiB
  (≤128 KiB decoded); relay file ≤ 512 MiB; ≤16 active transfers per session.
  Idle transfers are pruned after 300 s (configurable via
  `RELAY_TRANSFER_IDLE_TTL_SECONDS`, clamped 1–3600 s) measured from the last
  meta/chunk activity, not creation time; housekeeping interval configurable via
  `TRANSFER_PRUNE_INTERVAL_MS` (clamped 100–60000 ms).
- Short codes are never logged or persisted in plaintext; server logs contain
  only event labels and internal connection identifier (no IP, no proxy header,
  no code, no peer metadata in public mode).
- Server does not use IP addresses or proxy headers for auth/limiting. WS
  Origin headers are not validated; keep trusted-LAN discovery isolated and use
  outer access control (Caddy + Authelia covering all paths including `/signal`
  and `/ws` for remote exposure).
- Standard codes: all message types above are case-sensitive; JSON only.

## Version history

| Version | Notes |
| --- | --- |
| 1.0 | Initial unauthenticated discovery/short-code contract (superseded) |
| 2.0 | Public mode default, atomic one-time code pairing, server-bound sessions, full per-message authorization, explicit trusted-LAN opt-in, cleanup |
| 2.1 | Server-issued registration IDs (client deviceId ignored, no probe/oracle, single registration), fail-closed PUBLIC_MODE/TRUSTED_LAN_DISCOVERY conflict, per-submitted-code failure caps/burn, last-activity relay pruning, partial-transfer disconnect UI cleanup |
