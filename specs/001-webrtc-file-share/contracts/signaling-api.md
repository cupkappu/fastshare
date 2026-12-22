# Signaling and Relay Server API Contract

**Version**: 2.5 (Phase 2 same-account trusted-header identity, account-scoped device discovery, click-to-connect `account-connect`, per-account caps/rate limits; preserves Phase 1 TTL/grace/resume/QR/public mode)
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
- The server ignores socket IP addresses, `X-Forwarded-*`, `Cf-*`, and
  client-supplied routing fields. Forwarded `from`/`to`/`sessionId` are written
  from server-known state. Mismatched payload fields are rejected, not trusted.
- **Header identity (Phase 2, opt-in, default off)**: `IDENTITY_MODE=header`
  plus a shared `PROXY_TOKEN` (>=32 chars, no whitespace; startup fails closed
  if missing/short/invalid, never logged) enables same-account identity. A
  WebSocket upgrade is authenticated **only** when its HTTP handshake carries
  exactly one `X-FastShare-Proxy-Token` header matching `PROXY_TOKEN`
  (constant-time SHA-256 digest comparison) and exactly one sane `Remote-User`
  header (`^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$`, exact/case-sensitive, no
  multi-value/duplicate/ambiguous headers). Any missing/invalid/duplicate
  token or user header yields an anonymous connection (fail-closed): no device
  list, no account discovery, no `account-connect`; it may still use
  short-code/QR if public mode permits. The server never falls back to a
  client-supplied `Remote-User`, never uses `X-Forwarded-*`/`Cf-*`/source IP
  for identity or authorization, evaluates headers only at the upgrade
  handshake, and never logs the token or `Remote-User` value. When
  `IDENTITY_MODE` is off/unset, all identity headers are ignored and behavior
  is identical to Phase 1. Trusted proxy deployment must strip client-supplied
  `Remote-*`/`Cookie`/`Authorization`/`X-FastShare-Proxy-Token`, then inject
  `Remote-User` and `X-FastShare-Proxy-Token`, and must never expose the
  backend as an identity bypass. Authenticated connections are grouped by
  exact account; device lists/broadcasts contain only online registered
  connections of the same account & endpoint (self excluded, no IP/address
  fields). Anonymous/untrusted connections see empty lists exactly like public
  mode. Per-account caps per endpoint: 8 online devices and 8 active sessions
  (optional env tuning `ACCOUNT_MAX_DEVICES_PER_ENDPOINT` /
  `ACCOUNT_MAX_SESSIONS_PER_ENDPOINT`, clamped 1–64); account discovery
  requests are rate-limited (10 per second per connection,
  `RATE_LIMITED`); presence broadcasts are coalesced/throttled (~200 ms).
- **TTL semantics**:
  - **T1** `PAIRING_CODE_TTL_SECONDS` (default 120 s, clamped 1–300 s) governs
    only unpaired one-time codes/QR. It never expires an established session.
  - **T2** Active paired sessions have **no TTL**. They are never expired or
    disconnected by time; only explicit Disconnect/Unpair (`peer-disconnect`),
    socket close/network loss, server stop, or explicit revocation ends them.
  - **T3** `DISCONNECT_GRACE_SECONDS` (default 300 s, clamped 0–3600 s; `0`
    disables grace) starts **only after BOTH peers are disconnected** (the last
    peer disconnect). While one peer remains connected after the other drops,
    the session stays alive in a waiting state with no grace deadline and the
    remaining peer is notified (`peer-disconnect` with `sessionRetained: true`).
    If the remaining peer's socket closes, both are disconnected and grace
    starts; if the remaining peer explicitly Disconnects/Unpairs, the session is
    revoked immediately with no grace. During waiting/grace no message
    forwarding occurs and old-session messages are rejected (`NOT_PAIRED`).
    Grace expiry cleans the session, its transfers, and its resume tokens.
  - **T4** `RELAY_TRANSFER_IDLE_TTL_SECONDS` (default 300 s, clamped 1–3600 s)
    only prunes idle in-progress relay transfers by last meta/chunk activity. It
    never deletes a session.
- **Resume tokens**: short-code/QR (and trusted-LAN) paired sessions issue each
  peer a server-generated, high-entropy one-time resume token (32 random bytes,
  base64url, 43 chars). The server stores only SHA-256 hashes in a token index
  and never logs plaintext tokens. Within T3 grace (or while the session is
  retained waiting for an offline peer), a disconnected peer may reconnect and
  send `resume-session` with its token to reattach without a new code. On
  success the token is consumed and rotated (one-time); the old token hash is
  removed. Replayed/invalid tokens are rejected (`RESUME_TOKEN_INVALID`), and
  grace-expired sessions return `RESUME_EXPIRED` or `RESUME_TOKEN_INVALID`
  after cleanup. Explicit unpair/expiry/old sessions invalidate tokens. Clients
  keep tokens in memory and `sessionStorage` only (never URLs/logs/analytics);
  clients without a token simply cannot resume and fall back to a new code/QR.
- **QR pairing**: the generator shows a locally generated QR (bundled
  `qrcode-generator`; no external QR service/network call) whose payload is
  `<current origin>/#pair=<CODE>&mode=p2p|relay` using a URL fragment (never a
  query string), with manual code entry/copy/expiry/revoke retained. The mode
  identifies the endpoint that issued the code. A scanning device opens that
  URL with its system camera; the page clears/unpairs any existing Relay/P2P
  session tokens in that tab (preventing two live sessions after a same-tab
  full reload with a QR URL), parses code and mode, switches to the matching
  Relay/P2P UI and endpoint, waits for that endpoint's WebSocket registration,
  then auto-submits `verify-short-code` on the matching endpoint and removes the
  fragment via `history.replaceState` after the attempt. Legacy
  QR links without `mode` fall back to the current UI mode; manual code entry
  always uses the current mode. Same one-time/TTL/attempt rules and error codes
  as manual codes; no in-app camera scanner. Short codes are never logged.
- Explicit `peer-disconnect` (UI Disconnect/Unpair or protocol) revokes both
  sides' session bindings, active/pending codes, resume tokens, and in-flight
  relay transfers immediately with no grace. Socket close is a transient
  disconnect: the server detaches that peer, notifies the remaining peer
  (`sessionRetained: true`), and starts grace only after the last peer is
  disconnected. P2P WebRTC transport `disconnected`/`failed`/`closed` is also
  transient: the client sends `transport-lost`, clears only RTC/channels/UI
  (waiting), keeps session/tokens, and the server marks the session
  transport-waiting and notifies the peer; it is not an explicit unpair.
  Clients close old RTC connections/data channels and discard partial transfers
  on either path, transitioning in-progress incoming/outgoing items to visible
  `Error` states (`Connection closed` P2P, `Session closed` Relay).
  Old/consumed/expired codes and old-session messages remain rejected.
- Known limitation: outer-proxy auth logout does not re-check or close an
  already-established WebSocket; the connection remains until Disconnect,
  socket close, server stop, or explicit revocation (no mid-session TTL).
- Phase 2 identity limitation: proxy logout does not re-check or close an
  already-established authenticated WebSocket (same known limitation as Phase
  1; no mid-session TTL/auth recheck). Header identity is evaluated only at
  the WebSocket handshake; a later handshake without valid headers is
  anonymous (fallback to code/QR). Existing rotating `resumeToken` semantics
  remain unchanged and coherent for both anonymous and header-authenticated
  sessions: within T3 grace/waiting, reconnect and present the token (identity
  headers are not required for token resume; a missing-header reconnect is
  anonymous and sees no account list but can still resume its token, while a
  fresh header-authenticated connection without a token needs click-to-connect
  or code/QR). Explicit Disconnect/Unpair still revokes immediately and never
  auto-reconnects/re-pairs; same-account devices never auto-pair (click-to-
  connect only, plan A).
- `TRUSTED_LAN_DISCOVERY=true` requires `PUBLIC_MODE=false`; any
  `PUBLIC_MODE=true` (or unset, default true) combined with
  `TRUSTED_LAN_DISCOVERY=true` is a fail-closed startup configuration error.
  With both explicit flags, discovery/list broadcasts and `lan-connect` are
  restored; `lan-connect` creates the same server-authorized session before
  signaling. Default public mode rejects `lan-connect` with
  `DISCOVERY_DISABLED`.
  `IDENTITY_MODE=header` cannot be combined with `TRUSTED_LAN_DISCOVERY=true`
  (fail-closed startup configuration error): authenticated connections use
  same-account discovery/click-to-connect only, and anonymous connections in
  header mode always see empty lists exactly like public mode.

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
    },
    "disconnectGraceMs": 300000,
    "identity": {
      "mode": "header",
      "authenticated": true,
      "account": "cup"
    }
}
```

`disconnectGraceMs` reflects `DISCONNECT_GRACE_SECONDS * 1000` (0 when grace is
disabled).

`identity` is evaluated once from the WebSocket upgrade handshake: with
`IDENTITY_MODE=header` and valid proxy token + sane single `Remote-User`,
`authenticated` is true and `account` is that exact string; otherwise (or when
mode is off) `{ mode: "off" | "header", authenticated: false, account: null }`.
Anonymous connections receive no account label, no device/peer metadata, and
no proactive lists.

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
    "identity": { "mode": "header", "authenticated": true, "account": "cup" },
    "accountDiscoveryEnabled": true,
    "pairing": { "codeTtlMs": 120000, "maxAttempts": 5 },
    "disconnectGraceMs": 300000,
    "timestamp": 0
  }
}
```

The ack contains only the connection's own server-random ID and display name;
it never contains other devices' IDs/names, never reveals whether a supplied
ID exists, and never allocates a client-chosen ID. Duplicate/replayed `register`
on the same connection returns `ALREADY_REGISTERED` and does not change its
identity or session.
`identity` mirrors the handshake identity (`authenticated:false, account:null`
when anonymous or mode off). `accountDiscoveryEnabled` is true only for a
header-authenticated connection. In that case the server also sends/broadcasts
account-scoped `device-list`/`client-list` messages (same endpoint, exact
account, self excluded; anonymous connections see none). Per-account device cap
(default 8 online devices per endpoint) rejects additional registration with
`ACCOUNT_LIMIT_REACHED`.

### `generate-short-code`

Payload `{}` (server config controls TTL/attempts; client cannot extend TTL).
Requires registration and no active session; replaces/revokes any earlier pending
code for the connection. If the connection is in a retained waiting session
(peer offline), generating a new code explicitly abandons that session (its
resume tokens are revoked immediately); if both peers are attached it returns
`ALREADY_PAIRED`.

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

Checks/accounting (synchronously, before any claim): registered, unpaired (or
attached to a retained waiting session where the peer is offline — a successful
verification then abandons that waiting session and revokes its tokens; failed
verification preserves the waiting session and its resume tokens), per-connection
window not exceeded, checksum/format, per-submitted-code failure
count below cap, replay tombstone, code exists for same endpoint, not expired,
not self, owner socket still registered/open/unpaired. Wrong/unknown, expired,
already-used, self-pair, and owner-unavailable verifies increment the
per-submitted-code failure counter keyed by the normalized submitted code hash;
reaching the cap removes any active code entry and burns that submitted hash
(subsequent attempts get `MAX_ATTEMPTS_REACHED` until expiry/window). A valid
code presented on the wrong endpoint (active or used) is rejected as
`SHORT_CODE_INVALID` **without** counting a per-code failure or burning the code
(only the per-connection verify window applies), so wrong-mode scans cannot
DoS/burn a valid code. On success the code is consumed atomically, any other
pending codes of both connections are revoked, a session is created, and both
connections receive results (`peer.deviceId` is the peer's server-issued opaque
ID):

- Owner/generator receives:

```json
{
  "type": "pair-established",
  "payload": {
    "sessionId": "random-server-session-id",
    "role": "generator",
    "reason": "short-code",
    "peer": { "deviceId": "owner-peer-server-id", "displayName": "Peer" },
    "resumeToken": "server-issued-one-time-resume-token"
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
    "peer": { "deviceId": "verifier-peer-server-id", "displayName": "Peer" },
    "resumeToken": "server-issued-one-time-resume-token"
  }
}
```

Each side receives only its own resume token (never the peer's). Tokens are
43-character base64url values (32 random bytes); only their SHA-256 hashes are
stored server-side.

Concurrent/replayed attempts receive `SHORT_CODE_USED` (or `SHORT_CODE_INVALID`
after tombstone expiry); expired codes receive `SHORT_CODE_EXPIRED` (counted as
failures for the submitted code hash). Rejections due to attempt limit return
`MAX_ATTEMPTS_REACHED`.

### `revoke-short-code`

Payload `{}` revokes the connection's active pending code (optionally
`{ "shortCode": "..." }` if owned by the same connection). Response
`short-code-revoked` payload `{ "revoked": true }`; no code echoed/logged.

### `resume-session`

```json
{ "type": "resume-session", "payload": { "resumeToken": "server-issued-one-time-resume-token" } }
```

Requires registration and no active session on the new connection. The token
must be a valid 43-character base64url token hash currently bound to a session
on the same endpoint whose member slot is detached (either both peers
disconnected inside T3 grace, or one peer offline while the other remains
connected). On success:

- the presented token hash is consumed and rotated to a new token (one-time);
- grace is cancelled (a peer is attached again);
- the new connection takes over the detached member's server-issued opaque
  `deviceId` and display name (restoring the original server-issued identity);
- the resuming connection receives:

```json
{
  "type": "pair-resumed",
  "payload": {
    "sessionId": "random-server-session-id",
    "role": "generator",
    "reason": "short-code",
    "peer": { "deviceId": "owner-peer-server-id", "displayName": "Peer" },
    "resumeToken": "rotated-server-issued-resume-token",
    "deviceId": "restored-own-server-issued-id",
    "peerConnected": true,
    "disconnectGraceMs": 300000
  }
}
```

- if the other peer is attached, that peer receives:

```json
{
  "type": "peer-resumed",
  "payload": {
    "sessionId": "random-server-session-id",
    "role": "verifier",
    "peer": { "deviceId": "owner-peer-server-id", "displayName": "Peer" }
  }
}
```

- if the other peer is offline, `peerConnected` is `false` and the resuming
  peer waits for `peer-resumed` (no grace timer runs while one peer is
  attached).

Rejections: unregistered → `NOT_REGISTERED`; already paired → `ALREADY_PAIRED`;
malformed/unknown/replayed/wrong-endpoint/cleaned token → `RESUME_TOKEN_INVALID`;
grace elapsed while the session still exists → `RESUME_EXPIRED` (the session is
cleaned); a currently valid token whose member slot is already attached →
`RESUME_ALREADY_ATTACHED` (rejected without consuming the token). Rejection
payloads never include session IDs or peer metadata. On successful resume the
server clears any transport-waiting flag and returns `pair-resumed` /
`peer-resumed` so the peers can renegotiate P2P RTC (offerer role re-offers).
Known limitation: `transport-lost` while both WebSockets stay attached does not
auto-renegotiate RTC; clients show waiting until a WebSocket reconnect/reload
(resume) or explicit `peer-disconnect` occurs. Clients receiving
`RESUME_ALREADY_ATTACHED` keep the token and retry up to 10 times at 500 ms
intervals (the old connection may still be closing during a network blip); if
retries are exhausted the error is surfaced without consuming the token.

Header identity and resume: `resumeToken` remains the proof of session
membership for both anonymous and header-authenticated sessions; identity
headers are not required to resume inside T3 grace/waiting. If a reconnect
handshake lacks valid identity headers it is anonymous (no account list) but
may still present its token; a fresh header-authenticated connection without a
token must click-to-connect (`account-connect`) or use code/QR. Explicit
unpair never auto-resumes.

### `lan-connect` (explicit trusted LAN only)

Payload `{ "to": "discovered-device-id" }`. Rejected with
`DISCOVERY_DISABLED` unless `discoveryEnabled` is true; requires registered,
unpaired sender and unpaired registered target on the same endpoint. Atomically
creates a session (`reason: "trusted-lan"`) and sends `pair-established` to both
(`role: "initiator"` / `"responder"`) with the same `sessionId` and peer info.
Busy/invalid target returns `PAIRING_UNAVAILABLE`.

### `account-connect` (header identity only, Phase 2)

Payload `{ "to": "same-account-device-id" }`. Requires `IDENTITY_MODE=header`
with a trusted handshake identity (`conn.account`); anonymous/untrusted
connections get `IDENTITY_REQUIRED` (no client-supplied `Remote-User` fallback).
Requires registered, unpaired sender and unpaired registered target on the same
endpoint with the **exact same account**; cross-account/wrong/busy/self targets
return `PAIRING_UNAVAILABLE` without revealing whether the ID belongs to
another account. No automatic pairing exists: clicking a same-account device in
the UI sends this message. Atomically creates a session (`reason: "account"`)
and sends `pair-established` to both (`role: "initiator"` / `"responder"`) with
the same `sessionId`, peer info, and each side's own rotating `resumeToken`.
Per-account session cap (`ACCOUNT_MAX_SESSIONS_PER_ENDPOINT`, default 8 per
endpoint) returns `ACCOUNT_LIMIT_REACHED`; the same cap is enforced inside
session creation for other pairing paths (surfaced as `PAIRING_UNAVAILABLE`).
Per-message session authorization (`sessionId`/`from`/`to` checks, forged
rejection, disconnect cleanup) is identical to short-code/LAN sessions.

### `transport-lost`

P2P-only (`/signal`) transient transport notification. Payload:
`{ sessionId, from?, to?, reason? }` with the same session/membership checks as
P2P signaling (`NOT_REGISTERED`, `NOT_PAIRED`, `FORBIDDEN_SESSION`,
`FORBIDDEN_SOURCE`, `FORBIDDEN_TARGET`; wrong endpoint gets `INVALID_FORMAT`).
It does **not** revoke the session or resume tokens and does not start T3 grace
(grace still starts only after both WebSocket peers disconnect). It marks the
session transport-waiting (session messages are rejected with `NOT_PAIRED`
while waiting) and notifies the attached peer with `peer-disconnect` payload
`{ sessionId, from, to, reason, sessionRetained: true, peerConnected: false,
graceUntil: null }`. A later `resume-session` (or explicit `peer-disconnect`)
clears/ends the state. Known limitation: while both WebSockets remain attached,
transport-waiting does not auto-renegotiate RTC; recovery requires a WebSocket
reconnect/reload (resume) or explicit Disconnect/Unpair.

### `peer-disconnect`

Explicit Disconnect/Unpair. Requires an attached session membership (including a
retained waiting session where the peer is already offline); payload must
include matching `sessionId` (and if present, matching `from`/`to`, where `to`
is the paired peer's device ID even if offline). Server forwards
`peer-disconnect` to the peer when it is connected with authoritative
`{ sessionId, from, to, reason, sessionRetained: false, peerConnected: false }`,
then immediately revokes the session: clears both sides' bindings, active
codes, relay transfer maps, and resume tokens. No grace applies.

Transient socket close (not this message) instead detaches only the closed
peer. If the other peer is still connected, the server sends it
`peer-disconnect` with `{ sessionId, from, to, reason: "peer-disconnected",
sessionRetained: true, peerConnected: false, graceUntil: null }` and keeps the
session waiting with no grace timer. If both are now disconnected, the server
starts T3 grace (`DISCONNECT_GRACE_SECONDS`) or cleans up immediately when
grace is 0.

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
  `publicMode:true` in public mode for anonymous connections. Header-authenticated
  connections always receive account-scoped `device-list`
  (`{ devices, discoveryEnabled: false, publicMode, scope: "account",
  accountDiscoveryEnabled: true }`; entries `{ deviceId, displayName, status:
  "online", lastSeenAt }`, self excluded, exact account only). In explicit
  trusted-LAN mode anonymous connections receive the legacy LAN list (all
  registered excluding self); authenticated connections stay account-scoped.
  Account discovery requests are limited to 10/second/connection (`RATE_LIMITED`)
  and presence broadcasts are coalesced (~200 ms).

In explicit trusted-LAN mode (anonymous connections), `device-list` payload:

```json
{ "devices": [{ "deviceId": "...", "displayName": "...", "status": "online", "lastSeenAt": 0 }], "discoveryEnabled": true, "publicMode": false }
```

In header-account mode, authenticated `device-list` payload:

```json
{ "devices": [{ "deviceId": "...", "displayName": "...", "status": "online", "lastSeenAt": 0 }], "discoveryEnabled": false, "publicMode": true, "scope": "account", "accountDiscoveryEnabled": true }
```

No IP/address fields are included. Same-account broadcast/presence updates are
throttled and sent only to open registered connections of the same account on
the same endpoint; cleanup on disconnect and explicit unpair revoke sessions
immediately.

## Relay (`/` or `/ws`) — paired session required

Every message below requires an active session on the relay endpoint, matching
`sessionId`, matching optional `from`/`to`, and (for file lifecycle) sender
ownership of the transfer. Unpaired gets `NOT_PAIRED`; forged source/target/
session get `FORBIDDEN_*` and no forwarding.

### `clients`

Returns `client-list`; public mode/anonymous: `{ "clients": [],
"discoveryEnabled": false, "publicMode": true }`. Header-authenticated
connections receive account-scoped `{ "clients": [{ clientId, name,
connectedAt }], "discoveryEnabled": false, "publicMode": true, "scope":
"account", "accountDiscoveryEnabled": true }` excluding self, exact account
only; broadcasts/cleanup/throttle/rate limits mirror `/signal`. Trusted LAN mode
(anonymous connections) retains the legacy all-registered list excluding self
`{ clientId, name, connectedAt }`.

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
- `pair-established`, `short-code-verified` (pairing participants only, each
  carrying its own `resumeToken`).
- `pair-resumed` (resuming peer only), `peer-resumed` (paired peer only when a
  peer reattaches).
- `offer`, `answer`, `ice-candidate`, `offer-forwarded`, `answer-forwarded`,
  `ice-candidate-forwarded` (paired peer/sender only).
- `peer-disconnect` (paired peer only, including when peer socket closes; see
  `sessionRetained`/`peerConnected`/`graceUntil` fields above).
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
| `RESUME_TOKEN_INVALID` | Malformed/unknown/replayed/wrong-endpoint/cleaned resume token |
| `RESUME_EXPIRED` | Reconnect grace elapsed before resume; session is cleaned |
| `RESUME_ALREADY_ATTACHED` | Valid token presented while its session slot is already attached (not consumed) |
| `PAIRING_UNAVAILABLE` | Target unavailable/busy or session creation failed |
| `DISCOVERY_DISABLED` | `lan-connect` rejected in public mode |
| `IDENTITY_REQUIRED` | `account-connect` attempted without trusted header identity |
| `ACCOUNT_LIMIT_REACHED` | Per-account online-device or active-session cap hit |
| `RATE_LIMITED` | Account discovery request rate limit hit |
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
- Short codes, resume tokens, `PROXY_TOKEN`, and `Remote-User` values are never
  logged or persisted in plaintext; server logs contain only event labels,
  internal connection identifier, and an `authenticated` boolean (no IP, no
  proxy header value, no account string, no code, no token, no peer metadata in
  public mode). Resume tokens are stored server-side as SHA-256 hashes only and
  kept client-side in memory/`sessionStorage` only (never URLs/logs/analytics).
- `DISCONNECT_GRACE_SECONDS` defaults to 300 s (0–3600 s, 0 disables grace).
  Grace cleanup removes the session, its transfers, and its resume tokens;
  active sessions are never expired by T1/T4.
- Header identity (`IDENTITY_MODE=header`, `PROXY_TOKEN`) defaults off; startup
  fails closed if token is missing/empty/shorter than 32 chars/whitespace.
  Only the proxy token + `Remote-User` handshake headers are trusted; IP
  addresses, `X-Forwarded-*`, `Cf-*`, and client-supplied `Remote-*` are never
  used for identity/authorization/rate limiting. Same-account discovery is
  exact-account scoped and never leaks cross-account lists; anonymous untrusted
  connections see empty lists. WS Origin headers are still not validated; use
  outer access control (Caddy + Authelia covering all paths including `/signal`
  and `/ws` for remote exposure) and never expose the backend as an identity
  bypass.
- Standard codes: all message types above are case-sensitive; JSON only.

## Version history

| Version | Notes |
| --- | --- |
| 1.0 | Initial unauthenticated discovery/short-code contract (superseded) |
| 2.0 | Public mode default, atomic one-time code pairing, server-bound sessions, full per-message authorization, explicit trusted-LAN opt-in, cleanup |
| 2.1 | Server-issued registration IDs (client deviceId ignored, no probe/oracle, single registration), fail-closed PUBLIC_MODE/TRUSTED_LAN_DISCOVERY conflict, per-submitted-code failure caps/burn, last-activity relay pruning, partial-transfer disconnect UI cleanup |
| 2.2 | Phase 1 TTL semantics (T1 code-only, T2 no active-session TTL, T3 both-disconnected reconnect grace, T4 transfer-idle-only), one-time rotating resume tokens, `resume-session`/`pair-resumed`/`peer-resumed`, waiting-state notifications, QR `#pair=` fragment pairing with local QR generation |
| 2.3 | Mode-aware QR fragment `#pair=<CODE>&mode=p2p\|relay` with endpoint switch before auto-submit; wrong-endpoint code attempts do not count per-code failures/burn; waiting attached client can verify a new code; `transport-lost` transient P2P transport waiting (no revoke/token loss, T3 only after both WS disconnect); client retry for `RESUME_ALREADY_ATTACHED` |
| 2.4 | QR flow clears existing mode session tokens before auto-resume/pairing (no two live sessions on same-tab reload); failed verification from waiting client preserves waiting session/tokens (abandon only on success or explicit unpair); clarified transport-waiting recovery limitation and resume renegotiation wording |
| 2.5 | Phase 2 opt-in header identity (`IDENTITY_MODE=header` + `PROXY_TOKEN`, `X-FastShare-Proxy-Token`, single sane `Remote-User`), handshake-only fail-closed anonymous fallback, same-account discovery/broadcast/list scoping, click-to-connect `account-connect` (no auto pairing), per-account device/session caps and presence/discovery rate limits, no token/account logging; Phase 1 TTL/grace/resume/QR/public-mode behavior preserved |
