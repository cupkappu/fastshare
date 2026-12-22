# FastShare

A WebRTC-based peer-to-peer file sharing tool with a server-authorized one-time
pairing flow. Public mode is the default: devices are not listed, broadcast, or
addressable by ID until two connections are explicitly paired through a
server-issued, short-lived, single-use code.

## Features

- **Public mode by default**: no device discovery, registration broadcasts, or
  client-list events; strangers cannot learn device names/IDs or interact by ID.
- **One-time pairing codes + QR**: `crypto.randomInt` on the server, stored
  hashed, never logged, explicit short TTL (default 120 s), per-submitted-code
  failure cap plus per-connection sliding verify window, atomic single-use
  claim, replay protection. The pairing panel shows a locally generated QR
  (bundled `qrcode-generator`, no external QR service) encoding
  `<origin>/#pair=<CODE>&mode=p2p|relay` (URL fragment, never query string)
  with manual code entry/copy as fallback. A phone/system camera opens the URL;
  the page clears any existing Relay/P2P session tokens in that tab, switches to
  the encoded mode/endpoint first, waits for that endpoint's WebSocket
  registration, auto-submits the code on the matching endpoint, and removes the
  fragment via `history.replaceState`. Wrong-endpoint code attempts are rejected
  without burning the valid code.
- **Explicit TTL semantics**: T1 code TTL applies only to unpaired one-time
  codes/QR; T2 active paired sessions have **no TTL** and are never expired or
  disconnected by time; T3 `DISCONNECT_GRACE_SECONDS` (default 300 s, 0–3600 s,
  0 disables) starts **only after both peers are disconnected** and keeps the
  session for reconnect; T4 `RELAY_TRANSFER_IDLE_TTL_SECONDS` only prunes idle
  in-progress relay transfers and never deletes a session.
- **Reconnect grace + resume tokens**: short-code/QR sessions issue each peer a
  high-entropy, one-time, server-issued resume token (stored hashed server-side,
  never logged; kept client-side in memory/`sessionStorage`). A disconnected
  peer can reconnect and present its token inside T3 grace (or while the other
  peer stays connected) to reattach without a new code; tokens rotate on every
  successful resume and replay is rejected. Explicit Disconnect/Unpair revokes
  immediately with no grace. Grace expiry cleans the session, transfers, and
  tokens.
- **Same-account discovery + click-to-connect (Phase 2, opt-in)**: when
  `IDENTITY_MODE=header` and a shared `PROXY_TOKEN` are configured behind a
  trusted proxy that injects `Remote-User` + `X-FastShare-Proxy-Token`,
  authenticated connections see only other online devices of the **exact same
  account** on the same endpoint (self excluded, no IP/cross-account data) and
  clicking a device creates a server-bound session immediately (`account-connect`,
  no code). No automatic pairing; explicit Disconnect/Unpair revokes immediately
  and never auto-reconnects. Anonymous/untrusted connections get empty lists
  exactly like public mode and keep using short-code/QR. Default remains off.
- **Connection-bound sessions**: the server binds both actual WebSocket
  connections, validates both parties' session membership on every signaling
  and relay message, and rejects forged sources/targets/sessions.
- **P2P transfers**: WebRTC DataChannels with DTLS; text/image sync and ordered,
  SHA-256-verified file transfer; WebCrypto with bundled `@noble/hashes` fallback
  on non-secure LAN HTTP origins.
- **Relay transfers**: server-routed text and file lifecycle (`file-meta`,
  `file-chunk`, `file-end`, `file-cancel`) authorized per paired session;
  disconnect/unpair/reconnect clears both authorizations, old codes, and
  in-flight transfers.
- **Cleanup on disconnect**: explicit Disconnect/Unpair drops pairing state
  immediately; transient socket loss or P2P WebRTC transport
  `disconnected`/`failed`/`closed` keeps a waiting session (P2P transport loss
  sends `transport-lost`, not `peer-disconnect`) and lets the peer auto-resume
  with its token (or fall back to a fresh code/QR when no token is
  available/valid). The frontend closes old RTC peer connections/data channels
  and discards partial transfers to visible `Error` states on either path.
- **Explicit trusted LAN discovery**: legacy discovery/list/broadcast behavior is
  retained only when both `PUBLIC_MODE=false` and `TRUSTED_LAN_DISCOVERY=true`
  are configured deliberately. LAN pairing still creates a server-authoritative
  session.
- **No IP/proxy-header trust by default**: identity, authorization, and rate
  limits never use socket IPs, `X-Forwarded-*`, `Cf-*`, or client-supplied
  `from`/`to` routing. Only the explicit opt-in `IDENTITY_MODE=header` path
  trusts a single token-verified `Remote-User` handshake header (details below).

## Quick Start

### Prerequisites

- Node.js >= 20.0.0
- npm >= 10.0.0

### Installation

```bash
npm install

# Start development frontend (Vite) + server
npm run dev:all

# Or separately
npm run dev
npm run server
```

Open [http://localhost:5173](http://localhost:5173) in your browser.

### Build / type-check / tests

```bash
npm run type-check
npm run build
npm test
# If port 5173 or 8459 is occupied locally, pick another test web port:
# PLAYWRIGHT_PORT=5273 npm test
```

## Configuration

All configuration is server-side environment variables. Copy `.env.example` or
set them in `docker-compose.yml` (which loopback-binds `127.0.0.1:${PORT:-8459}:8459`
by default, intended behind the reverse proxy). Defaults are fail-closed for
public use.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PUBLIC_MODE` | `true` | Default posture: pairing-code only, no discovery/broadcast. `PUBLIC_MODE=false` alone stays public (fail-closed). |
| `TRUSTED_LAN_DISCOVERY` | `false` | Explicit opt-in for trusted-LAN discovery/list broadcasts and `lan-connect`. Requires `PUBLIC_MODE=false` as well; `PUBLIC_MODE=true` (or unset) + `TRUSTED_LAN_DISCOVERY=true` is a conflict and the server refuses to start. Never enable outside a trusted LAN. |
| `PAIRING_CODE_TTL_SECONDS` | `120` | Explicit short lifetime for one-time codes; clamped to 1–300 s by the server. |
| `PAIRING_CODE_MAX_ATTEMPTS` | `5` | Clamped 1–10. Caps the per-connection sliding verify window and per-submitted-code failures (wrong/expired/used/self/unavailable); reaching the per-code cap invalidates an active code/burns the submitted code hash. |
| `PAIRING_VERIFY_WINDOW_SECONDS` | `60` | Sliding window for per-connection verification attempt limiting; clamped to 10–600 s. |
| `DISCONNECT_GRACE_SECONDS` | `300` | T3 reconnect grace (clamped 0–3600 s; `0` disables grace and cleans up immediately). Starts only after **both** peers are disconnected; active sessions have no TTL; explicit Disconnect/Unpair revokes immediately with no grace. While one peer stays connected the session waits with no grace timer. Grace expiry cleans session, transfers, and resume tokens. |
| `RELAY_TRANSFER_IDLE_TTL_SECONDS` | `300` | T4 optional relay transfer idle TTL (clamped 1–3600 s), measured from last meta/chunk activity, not creation time; only removes idle in-progress transfers, never sessions. |
| `TRANSFER_PRUNE_INTERVAL_MS` | `2000` | Optional housekeeping interval for expired codes/transfer idle pruning (clamped 100–60000 ms). |
| `PORT` / `HOST` | `8459` / `0.0.0.0` | Listening address for HTTP, `/signal`, and relay WebSocket. |
| `IDENTITY_MODE` | `off` | Phase 2 opt-in. `header` enables same-account discovery/connection only for WebSocket handshakes carrying a valid proxy token + sane single `Remote-User`; unset/`off` ignores all identity headers (Phase 1 behavior). Invalid values fail startup. |
| `PROXY_TOKEN` | empty | Shared secret (`>=32` chars, no whitespace) injected by the trusted proxy as `X-FastShare-Proxy-Token`. Required when `IDENTITY_MODE=header`; missing/empty/short fails startup closed. Never logged or committed; generate with e.g. `openssl rand -hex 32`. |
| `ACCOUNT_MAX_DEVICES_PER_ENDPOINT` | `8` | Optional per-account online-device cap per endpoint (clamped 1–64). Registration beyond the cap returns `ACCOUNT_LIMIT_REACHED`. |
| `ACCOUNT_MAX_SESSIONS_PER_ENDPOINT` | `8` | Optional per-account active-session cap per endpoint (clamped 1–64). |

Trusted LAN test configuration (explicit, isolated lab only; both flags are
required and any `PUBLIC_MODE=true` + `TRUSTED_LAN_DISCOVERY=true` combination
refuses startup):

```bash
PUBLIC_MODE=false TRUSTED_LAN_DISCOVERY=true npm run server
```

Same-account header identity configuration (only behind the trusted proxy; the
compose default stays off; never put a real token in git):

```bash
IDENTITY_MODE=header PROXY_TOKEN="$(openssl rand -hex 32)" npm run server
```

When `IDENTITY_MODE=header` and `PROXY_TOKEN` is missing/empty/shorter than 32
chars or contains whitespace, startup fails with a clear error that never
includes the token. `IDENTITY_MODE=header` cannot be combined with
`TRUSTED_LAN_DISCOVERY=true` (fail-closed startup conflict): header mode uses
same-account discovery/click-to-connect, while anonymous connections see empty
lists exactly like public mode. Without a valid token+`Remote-User` handshake
the connection is anonymous (code/QR only, empty lists).

## Plain HTTP, trusted HTTPS, reverse proxy, and outer access control

The Node server serves static files and both WebSocket endpoints on one port
(default `8459`):

- `/signal` — P2P pairing and signaling WebSocket
- `/` or `/ws` — Relay WebSocket (Vite dev proxies `/ws` and `/signal` to `127.0.0.1:8459`)
- `http://127.0.0.1:8459/` — static page and health probe

Plain LAN HTTP remains supported. Browsers do not expose Web Crypto
(`crypto.subtle`) to non-localhost HTTP origins; FastShare detects this, shows a
non-blocking notice, and uses the locally bundled `@noble/hashes` SHA-256
implementation. Its digest is identical to WebCrypto and no checksum
verification is skipped. WebCrypto is preferred on `https://` and
`http://localhost`.

### Two security layers — keep both

1. **Outer access control (deployment edge)**: When exposing FastShare beyond an
   isolated lab, require trusted-user authentication at the reverse proxy for the
   whole origin, covering HTTP, WebSocket upgrades for `/signal`, and `/ws`.
   For example, Caddy with an Authelia auth gate (or equivalent) over the entire
   site. Anonymous public access must stay off. Do not remove, bypass, or weaken
   this layer.
2. **Application pairing (FastShare server)**: The app never assumes the proxy
   authenticated a user and never treats `X-Forwarded-User`, `X-Forwarded-For`,
   `X-Forwarded-Proto`, or any other proxy header as identity. Every connection
   still needs a one-time pairing code to obtain a session.

Outer access control is not a substitute for app pairing, and app pairing is not
a substitute for outer access control.

Example trusted-HTTPS reverse proxy with whole-origin authentication (replace
the placeholder domain; do not copy production credentials into the repo):

```caddyfile
share.example.internal {
  # Whole-origin auth gate, including /signal and /ws upgrades.
  forward_auth 127.0.0.1:9091 {
    uri /api/verify?rd=https://share.example.internal/
  }
  reverse_proxy 127.0.0.1:8459
}
```

The frontend derives `wss://<browser-host>/signal` and relay WebSocket URLs from
its own origin, so no internal hostname or deployment domain is hardcoded. With
Nginx, keep WebSocket upgrade headers (`/` and `/signal`) and do not rely on
client-supplied headers; forwarded headers must be overwritten by the trusted
proxy if used for logging/routing, never for identity:

```nginx
server {
  listen 443 ssl;
  server_name share.example.internal;
  # ssl_certificate ...;

  # Apply trusted-user auth here for ALL locations including /signal and /ws.
  location / {
    auth_request /auth;
    proxy_pass http://127.0.0.1:8459;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
  }
}
```

FastShare ignores client-supplied `X-Forwarded-*` headers for identity/routing.
Keep health checks on IPv4 loopback (`http://127.0.0.1:8459/`), because the
server listens on IPv4 (`0.0.0.0`) while `localhost` can resolve to `::1` in
minimal containers.

`docker-compose.yml` publishes the service on `127.0.0.1:${PORT:-8459}:8459`
only; keep Caddy/Authelia (or equivalent) as the public entrypoint for all
paths. For an isolated trusted-LAN direct-connect lab, explicitly replace the
published port with `0.0.0.0:${PORT:-8459}:8459` in a local compose override
(never in the default production file), or use
`docker-compose.test-p2p.yml`, which deliberately binds all interfaces for the
documented LAN lab flow. Do not enable trusted-LAN discovery or direct LAN
binding on an untrusted network.

### Same-account header identity trust boundary (Phase 2; ops applies Caddy separately)

FastShare never trusts source IP, `X-Forwarded-*`, `Cf-*`, or client-supplied
identity headers. The approved ops contract for `share.kifuko.moe` (staged by
ops, not applied by this branch) is:

- Caddy `forward_auth` covers all paths including `/signal` and `/ws` upgrades
  (Origin stays checked by Caddy). On the share site only, Caddy strips any
  client-supplied `Remote-*`, `Cookie`, `Authorization`, and
  `X-FastShare-Proxy-Token`, then forwards the authenticated exact `Remote-User`
  (currently `cup` only) and injects the shared `X-FastShare-Proxy-Token`.
- FastShare accepts identity only at the WebSocket upgrade handshake, only when
  `IDENTITY_MODE=header`, the single token header matches `PROXY_TOKEN`
  (constant-time digest compare), and there is exactly one sane `Remote-User`
  (`^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$`, exact/case-sensitive). Duplicate,
  multi-value, missing, or malformed headers fail closed to anonymous.
- The backend must not be exposed as an identity bypass: Caddy reaches it over
  the Docker network, while local processes can reach `127.0.0.1:8459`; a
  direct connection without the shared token is anonymous even if it sends
  `Remote-User`.
- Ops apply order (documented, not performed here): deploy the FastShare
  image+env (`IDENTITY_MODE=header`, `PROXY_TOKEN`) first; verify direct
  no-token connections are fail-closed/anonymous and code/QR still works; then
  apply the staged Caddy share-site header changes via graceful admin API
  reload (no restart) and verify spoofed `Remote-User` via the public URL is
  still anonymous and `/signal` + `/ws` handshakes receive `Remote-User` +
  token.

## Usage

### Pairing (both Relay and P2P modes)

1. On device B choose **Generate Short Code**. The server issues a one-time code
   in `XXXXXX-YY` format (cryptographically random) and displays a locally
   generated QR for `<current origin>/#pair=<CODE>&mode=p2p|relay` as the
   primary view, plus the manual code, copy button, TTL countdown (e.g.
   `Expires in: 120s`), and revoke button. `mode` is the current UI mode
   (`p2p` or `relay`) that issued the code.
2. On device A either scan the QR with the system camera (opens the URL; the
   page switches to the encoded mode/endpoint, waits for that endpoint's
   WebSocket registration, reads `#pair=CODE&mode=...`, auto-submits
   `verify-short-code` on the matching endpoint, and removes the fragment with
   `history.replaceState`) or choose **Enter Code** and type the code manually
   (manual entry always uses the current UI mode). Opening a QR link clears any
   existing Relay/P2P session/token in that tab before auto-resume/pairing so a
   same-tab full reload with a QR URL cannot leave two live sessions. There is
   no in-app camera scanner in this phase; the fragment is never sent to the
   server/access logs.
3. The server atomically consumes the code and binds A and B's actual
   WebSocket connections into one session. Both sides receive a `sessionId`,
   peer display metadata, and their own one-time `resumeToken` only after this
   step.
4. Codes are single-use, short-lived (T1), attempt-limited, and never logged.
   The code is invalidated on use, revoke, expiry, owner socket close, or
   explicit disconnect. Expired/used/max-attempts/invalid QR links show a clear
   error and leave manual entry/regenerate available.

### Connection status and reconnect

- A paired session is required before text, files, or signaling can be sent.
  There is no ID-based interaction and no cookie-based auto-pairing.
- Connected state shows **no expiry countdown**: an established session never
  expires by time (T1/T4 do not touch it).
- **Disconnect** (explicit UI/protocol unpair) revokes immediately with no
  grace: both sides' authorization, pending/old codes, resume tokens, and
  in-flight relay transfers are cleared; the frontend closes old RTC
  connections/data channels and clears partial transfers to visible `Error`.
- A **transient** socket close (network loss, tab close/reload) is different:
  the remaining peer is notified that the peer is offline and the session stays
  waiting with no grace timer. When the last peer disconnects, T3 grace starts
  (`DISCONNECT_GRACE_SECONDS`). During waiting/grace no messages are forwarded
  and old-session messages are rejected. A disconnected peer auto-resumes with
  its one-time resume token (in `sessionStorage`) while grace is active (or
  while the other peer stays connected); tokens rotate on success, and
  invalid/replayed/expired tokens are rejected. Without a token (old client or
  cleared storage) the user simply pairs again with a new code/QR. After grace
  expires, session/transfers/tokens are cleaned and a new pairing is required.
- UI: waiting/reconnecting shows peer-offline or reconnect status plus the
  configured grace window; explicit Disconnect remains available immediately.
- Reusing an old/consumed/expired code is rejected; old session messages are
  rejected even after a new session is established.

### Local network / trusted LAN discovery (explicit opt-in only)

When `TRUSTED_LAN_DISCOVERY=true` is set deliberately on an isolated trusted
LAN, the server restores device-list broadcasts and `lan-connect`:
- P2P: discovered devices appear; clicking one asks the server to create a
  server-authorized trusted-LAN session before WebRTC signaling is forwarded.
- Relay: discovered relay clients appear; clicking one uses the same
  server-authorized trusted-LAN session.
- Public mode default never exposes these lists/broadcasts; `lan-connect` is
  rejected with `DISCOVERY_DISABLED`.

### Same-account discovery and click-to-connect (Phase 2, opt-in)

When a connection is header-authenticated, the server groups it by exact
account and shows same-account online devices on the active endpoint (Relay or
P2P), excluding self; the UI shows loading/empty states and keeps the code/QR
panel as fallback. Clicking a device sends `account-connect` and immediately
creates a server-authorized session (`reason: "account"`, normal
`sessionId`/`from`/`to` per-message checks, rotating resume tokens). There is
no automatic pairing. `account-connect` for anonymous/untrusted sockets returns
`IDENTITY_REQUIRED`; cross-account or busy targets return
`PAIRING_UNAVAILABLE`. Per-account device/session caps and discovery rate
limits (`RATE_LIMITED`) apply; present updates are throttled and cleaned up on
disconnect. Explicit Disconnect/Unpair revokes immediately with no grace and
no auto-reconnect. If the WS handshake lacks valid headers the connection is
anonymous (empty lists) and falls back to short-code/QR; token resume inside
T3 grace still works as in Phase 1.

### Sending files, text, and images

- Select a paired device, then choose a file, type in the shared text box, or
  paste images. P2P binary transfers are direct WebRTC DataChannel transfers;
  Relay transfers are forwarded by the server only within the paired session.
- P2P file transfers verify SHA-256 in both directions and report checksum or
  transfer errors visibly. Relay transfers validate sequence, declared size,
  sender ownership, and session membership for every meta/chunk/end/cancel event.

Both `/signal` and `/ws` begin with `hello` (protocol 2, `publicMode`,
`discoveryEnabled`, pairing TTL/attempt config, `disconnectGraceMs`). No
peer/connection metadata is sent before pairing. After `register`,
`register-ack`/`registered` returns only the connection's own display name and
own server-random opaque `deviceId`; client-supplied `deviceId` values are
ignored (no probe/conflict oracle and no pre-registration squatting). A
connection can register only once (`ALREADY_REGISTERED`); mid-session
re-registration cannot change identity.
`hello` and `register-ack`/`registered` also include `identity: { mode,
authenticated, account }` (account is `null` when anonymous) and
`accountDiscoveryEnabled` (ack only). Authenticated connections receive
account-scoped `device-list`/`client-list` (`scope: "account"`, self excluded);
anonymous connections receive the same empty lists as public mode.

- Common: `register`, `generate-short-code`, `verify-short-code`,
  `revoke-short-code`, `resume-session`, `lan-connect` (explicit LAN only),
  `account-connect` (header-authenticated same-account click-to-connect only),
  `transport-lost` (`/signal` only, transient P2P transport waiting),
  `peer-disconnect` (explicit unpair), `heartbeat`.
- Pairing/resume results: `pair-established`/`short-code-verified` each carry
  only that peer's own `resumeToken`; `pair-resumed` carries the rotated token,
  restored server-issued `deviceId`, and `peerConnected`; `peer-resumed` tells
  the other attached peer that its peer reattached.
- P2P (`/signal`): `offer`, `answer`, `ice-candidate`, `discover` (empty in
  public/anonymous mode; account-scoped when header-authenticated); all
  forwarded messages require matching `sessionId`, server-side `from`/`to`, and
  reject forged payloads with `FORBIDDEN_*`/`NOT_PAIRED`.
- Relay (`/ws`): `clients` (empty in public/anonymous mode; account-scoped when
  header-authenticated), `text`, `file-meta`, `file-chunk`, `file-end`,
  `file-cancel`; all require the paired session, matching peer/session, and
  server-authoritative transfer ownership.
- Explicit `peer-disconnect` revokes immediately (no grace); socket close and
  P2P `transport-lost` are transient and retain the session waiting/grace with
  hashed one-time resume tokens. Wrong-endpoint code verifies do not count
  per-code failures/burn the code. Grace expiry cleans session/transfers/tokens.

See `specs/001-webrtc-file-share/contracts/signaling-api.md` for the v2.5
contract and error codes (`IDENTITY_REQUIRED`, `ACCOUNT_LIMIT_REACHED`,
`RATE_LIMITED`, plus all Phase 1 codes).

## Security model

- **Server identity**: each socket gets a server-random opaque ID at
  registration (`peer-<24 hex>`); client-supplied `deviceId` is ignored, not
  stored as an index key, and never yields `DEVICE_ID_IN_USE`. Routing and
  authorization use the socket's paired session; the own server ID is shared
  with the peer only after pairing (or in explicitly enabled LAN lists).
- **Header identity (Phase 2 opt-in)**: `IDENTITY_MODE=header` +
  `PROXY_TOKEN` validates the single `X-FastShare-Proxy-Token` handshake header
  with constant-time SHA-256 digest comparison and requires exactly one sane
  `Remote-User` (`[A-Za-z0-9][A-Za-z0-9._@-]{0,63}`, exact/case-sensitive).
  Anything missing/invalid/duplicate is anonymous fail-closed; the server never
  falls back to client-supplied `Remote-User` and never uses IP or other proxy
  headers. Identity is evaluated only at the WS upgrade; same-account lists are
  exact-account scoped, carry no IP fields, and never leak to anonymous or
  other-account sockets. Caps: 8 online devices / 8 active sessions per account
  per endpoint (tunable); discovery limited to 10 req/s/connection; presence
  broadcasts coalesced (~200 ms). Token and account values are never logged.
- **Pairing code**: generated with `crypto.randomInt`; stored server-side by
  SHA-256 hash only; deleted when consumed/expired/revoked; consumed hashes kept
  only until original expiry to reject replay; never included in logs/errors.
- **Atomic claim**: verification validates expiry, attempt count, and both
  sockets synchronously before consuming and binding. Concurrent verifies yield
  one session; the loser gets `SHORT_CODE_USED`.
- **Attempt limiting**: per-connection sliding-window cap counts every verify
  request (including malformed format). Per-submitted-code failure counting is
  keyed by the normalized submitted code hash and counts wrong/unknown, expired,
  already-used, self-pair, and owner-unavailable attempts across connections;
  reaching the cap removes any active code entry, burns that code hash
  (`MAX_ATTEMPTS_REACHED` until expiry/window), and prevents pairing. Wrong
  guesses for other code hashes do not burn a valid code. No IP needed.
- **Session authorization**: P2P signaling and all relay data/control messages
  require both connections to be paired to the same live session; payload
  `from`/`to`/`sessionId` must match server-known values. The server rewrites
  forwarded `from`/`to` from the authenticated sockets.
- **Cleanup**: explicit `peer-disconnect` clears both session bindings, active
  codes, resume tokens, and relay transfer maps immediately; socket close
  detaches the peer, keeps a waiting/grace session, and starts T3 grace only
  when both peers are disconnected; grace expiry (or grace=0) cleans
  session/transfers/tokens. On either disconnect path the frontend closes old
  RTC/channels/text/file state and transitions in-progress incoming/outgoing
  transfers to a visible `Error` state: P2P may show `File channel closed`
  (channel closed during send/drain) or `Connection closed` (transfer teardown)
  depending on which error surfaces first mid-send, while Relay shows
  `Session closed`. No item remains `transferring`/percentage after disconnect
  or mode switch.
- **Resume tokens**: 32 random bytes (43-char base64url) issued per peer after
  short-code/QR (and trusted-LAN) pairing; only SHA-256 hashes stored
  server-side; one-time rotation on each successful resume; invalidated on
  explicit unpair, grace expiry, and old sessions; never logged or placed in
  URLs/analytics; client keeps them in memory/`sessionStorage` only. Replay,
  wrong-endpoint, malformed, and already-attached presentations are rejected
  without leaking session/peer metadata (`RESUME_TOKEN_INVALID`,
  `RESUME_EXPIRED`, `RESUME_ALREADY_ATTACHED`).
- **QR pairing**: payload is `<origin>/#pair=<CODE>&mode=p2p|relay` (fragment,
  not query); QR is generated locally by the bundled `qrcode-generator` (no
  external network call); short codes stay hashed/single-use/TTL/attempt-limited
  and are never logged. The scanning page switches to the encoded mode/endpoint
  before auto-submitting after registration, and removes the fragment via
  `history.replaceState`. A valid code presented on the wrong endpoint is
  rejected as `SHORT_CODE_INVALID` without counting a per-code failure or
  burning the code (the per-connection verify window still applies), so
  wrong-mode scans cannot DoS a valid code.
- **No IP/proxy dependency**: no `remoteAddress`, `X-Forwarded-*`, or `Cf-*`
  header is used for auth or rate limits; only the explicit header-identity
  path reads the token-verified `Remote-User` handshake header.
- **No code logging**: server and client log only message/event types, never
  code values; tests assert codes absent from server and browser logs.

## Dual-host acceptance checklist (isolated lab + observer C)

Use only isolated local/synthetic data and a private lab. Do not use production
systems, real domains, or devices belonging to others. Do not merge/deploy.
Validate the current PR head (`git rev-parse HEAD` on
`feat/public-mode-pairing-security`); record that SHA with evidence and confirm
it matches the latest PR/CI run documented in `SECURITY_REPORT.md`. Known
limitations to keep in scope while accepting: per-submitted-code failure
counting plus a per-connection sliding verify window (not per-IP banning),
WebSocket Origin is not validated in LAN discovery mode, and the default
production compose file publishes only on `127.0.0.1` behind the reverse proxy.

Prerequisites: three clean browser profiles/devices A, B, and observer C (or
three local browser contexts) pointed at a locally started FastShare server built
from this branch; synthetic text, images, and files only. Record server output to
a local temp file for the no-code-log check.

1. **Public default configuration**
   - Start server without discovery flags (`PUBLIC_MODE=true`,
     `TRUSTED_LAN_DISCOVERY=false`; default).
   - Open Relay and P2P views on A, B, C. Confirm every device/client list is
     empty even after refreshes and registration; C sees no names, IDs, or
     broadcast events.
   - From C's browser console or test client, try `offer`/`answer`/
     `ice-candidate`/`peer-disconnect`/`text`/`file-*` with guessed IDs/session
     and `lan-connect`; confirm `NOT_PAIRED`/`DISCOVERY_DISABLED` and no data
     forwarded to A/B.
2. **One-time code / QR controls**
   - On B generate a code; confirm `XXXXXX-YY`, server TTL shown in UI
     (e.g. `Expires in: 120s`), locally generated QR (no external network
     request), manual code/copy/revoke controls, and that neither code nor
     resume token appears in server or browser console logs or URLs.
   - Open the QR URL `<origin>/#pair=<CODE>&mode=relay|p2p>` on A (simulating a
     camera scan); confirm it switches to the encoded mode/endpoint, auto-submits
     after that endpoint's registration, connects, and removes the fragment;
     test expired/used/invalid/max-attempts links show clear errors and manual
     entry/regenerate still works. Open a P2P code with `mode=relay` repeatedly
     and confirm it is rejected without burning the code, then scan the correct
     `mode=p2p` URL and confirm it pairs.
   - From C submit wrong codes repeatedly; confirm attempt limit
     (`MAX_ATTEMPTS_REACHED`).
   - Expire a code (use isolated test server `PAIRING_CODE_TTL_SECONDS=1` and
     wait); confirm `SHORT_CODE_EXPIRED`. Revoke another; confirm it can no
     longer pair.
   - Have B and C attempt the same valid code concurrently; confirm exactly one
     pair succeeds and the other is `SHORT_CODE_USED`; replay from C is rejected.
   - From C attempt registration with another client's supplied/LAN/local
     device ID (and a real server ID) and verify no error/oracle, no occupancy,
     distinct server-issued IDs, and A/B pairing still works. Verify a
     mid-session `register` is rejected with `ALREADY_REGISTERED`.
   - Confirm wrong, self, expired, and used-code attempts are counted per
     submitted code hash: reaching `PAIRING_CODE_MAX_ATTEMPTS` returns
     `MAX_ATTEMPTS_REACHED` and invalidates/burns that code.
3. **Paired transfers (P2P and Relay)**
   - Pair A and B via the code in P2P mode; confirm both show connected status and
     remote IDs match the server-issued IDs returned in each side's registration
     ack (persisted in localStorage only for display); C remains
     disconnected with empty lists.
   - Exchange bidirectional text and an inline pasted image; confirm remote
     images have identical data URLs/rendered dimensions.
   - Send synthetic files A→B and B→A (e.g. 256 KiB and 192 KiB with non-round
     sizes); confirm downloads match byte length and SHA-256 in both directions.
   - Repeat pairing/text/image/bidirectional file SHA-256 checks in Relay mode.
4. **Forged-message rejection**
   - While A/B are paired, use a raw WebSocket client or test helper to send
     valid-session messages with wrong `from`, wrong `to`, wrong `sessionId`, or
     chunk/end from the non-owner; confirm `FORBIDDEN_SOURCE`,
     `FORBIDDEN_TARGET`, `FORBIDDEN_SESSION`, `FORBIDDEN_TRANSFER`, or
     `INVALID_FORMAT`/`INCOMPLETE_TRANSFER` and no forwarding.
   - Start a relay transfer, disconnect, then retry old `sessionId`/`transferId`;
     confirm `NOT_PAIRED`/`TRANSFER_NOT_FOUND`.
5. **Disconnect/reconnect cleanup**
   - Click Disconnect on A in P2P and Relay mode; confirm both sides show
     Disconnected immediately (no waiting/grace), old RTC peer connections/data
     channels report closed, old codes are consumed/invalid, resume tokens are
     cleared, and partial transfers disappear/fail visibly. Partial in-progress
     transfers on both sides must switch to `Error` (P2P text can be
     `File channel closed` or `Connection closed` depending on the mid-send
     race; Relay is `Session closed`) and no item may remain at a transferring
     percentage after disconnect.
   - Reconnect with a fresh code; confirm the old session is rejected
     (`NOT_PAIRED` or `FORBIDDEN_SESSION`), new text/file transfer works, and the
     old RTC was closed before the new one opened.
   - Transient disconnect test (short `DISCONNECT_GRACE_SECONDS`, e.g. 5 s):
     close/reload one tab; confirm the remaining side shows waiting (no grace
     timer while it stays connected), waits past grace without expiring, and
     the closed side resumes with its stored token (rotated; old token replay
     rejected). Then disconnect both; reconnect within grace succeeds, and after
     grace expires old tokens/sessions are rejected and state is cleaned. With
     `DISCONNECT_GRACE_SECONDS=0`, both-disconnected cleanup is immediate while
     one-peer waiting can still resume.
6. **Trusted LAN discovery (explicit opt-in only)**
   - On a separate isolated server set `PUBLIC_MODE=false
     TRUSTED_LAN_DISCOVERY=true`; confirm lists/broadcasts appear only on that
     server, clicking a discovered device creates a server session, and forged
     source/messages are still rejected.
   - Confirm `PUBLIC_MODE=true`/unset + `TRUSTED_LAN_DISCOVERY=true` refuses to
     start; `PUBLIC_MODE=false` alone stays public; only both explicit flags
     enable LAN discovery. Verify the default public server rejects `lan-connect`
     with `DISCOVERY_DISABLED`.
   - Known limitation: WebSocket upgrades do not validate an Origin allowlist in
     either public or LAN mode; keep trusted-LAN discovery on isolated networks
     and rely on outer access control/TLS rather than Origin headers.
7. **Proxy / HTTP regression**
   - Confirm the default `docker-compose.yml` publishes only
     `127.0.0.1:${PORT:-8459}:8459` (LAN direct access requires an explicit
     isolated override as documented above). Serve the backend behind a local
     trusted TLS proxy (Caddy/Nginx) that terminates TLS and forwards `/` and
     `/signal` upgrades (plus whole-origin auth in real deployments); confirm the
     browser derives `wss://` and completes pairing/transfer.
   - Confirm spoofed `X-Forwarded-Host`/`X-Forwarded-Proto` request headers do not
     alter the app or identity, and LAN HTTP still works with local SHA-256
     fallback (non-secure context notice shown, WebCrypto used on localhost/HTTPS).
8. **Evidence and cleanup**
   - Fill the cleanup checklist in `SECURITY_REPORT.md`; stop local test servers
     and proxies, delete temp certs/keys/profile data/synthetic downloads, and
     confirm nothing was deployed or merged.

## Project Structure

```
fastshare/
├── server/index.js                 # HTTP static + /signal + relay WS, pairing/session auth
├── src/
│   ├── App.tsx                     # Mode switch, pairing/QR URL flow, waiting UI, transfers, shared text
│   ├── components/                 # DeviceList, FileSelector, PairingPanel, QrCode, etc.
│   ├── hooks/
│   │   ├── useP2P.ts               # P2P signaling/pairing/RTC cleanup
│   │   └── useWebSocket.ts         # Relay pairing/session/transfers
│   ├── services/                   # signalClient, wsClient, p2p*, fileTransfer
│   ├── types/                      # Shared message/pairing types
│   └── utils/                      # sha256 fallback, rich text sanitization
├── tests/e2e/                      # Playwright regression + security/browser acceptance
├── specs/001-webrtc-file-share/    # Contract/data model/spec documents
├── .env.example                    # Config example
├── docker-compose*.yml             # Default public mode; explicit LAN opt-in
└── SECURITY_REPORT.md              # Acceptance evidence, limitations, cleanup checklist
```

## Technology Stack

- **Frontend**: React 18 + TypeScript + Vite
- **WebRTC**: native `RTCPeerConnection` + ordered data channels
- **Transport**: Node.js + `ws` (signaling, relay, static server)
- **Hashing**: WebCrypto SHA-256 with `@noble/hashes` fallback
- **Testing**: Playwright (Chromium) with isolated local servers and synthetic data
- **Build**: Vite 6, TypeScript 5.7

## Browser Support

- Chrome (latest)
- Firefox (latest)
- Safari (latest)
- Edge (latest)

Trusted HTTPS is recommended outside loopback/LAN. Plain LAN HTTP remains usable
with the bundled SHA-256 fallback.

## Limitations

- Pairing/session state is in-memory and single-process; running multiple server
  replicas behind a load balancer needs sticky sessions or shared state (out of
  scope for this branch's isolated verification).
- LAN-discovery opt-in trusts the network to expose device metadata; it is
  intentionally disabled by default and should only be enabled on trusted LANs.
- Application-level pairing does not replace edge authentication/TLS; outer
  access control remains required for remote deployments.
- WebRTC connectivity still depends on the network's ICE/STUN path; no TURN
  infrastructure is added here.
- Known limitation: outer-proxy authentication logout does not re-check or
  close an already-established WebSocket; the connection remains until explicit
  Disconnect/Unpair, socket close/network loss, server stop, or explicit
  revocation. Phase 2 header identity is evaluated only at the WS handshake
  (same known limitation; no mid-session TTL/auth recheck). A later handshake
  without valid headers is anonymous and falls back to code/QR; token resume
  inside grace still works, but a fresh authenticated connection without a
  token needs click-to-connect or code/QR.
- Known limitation: header identity requires the trusted proxy to strip
  client-supplied identity/token headers and inject the shared token; never
  expose FastShare directly as an identity bypass. Same-account discovery is
  opt-in and exact-account scoped; no automatic pairing/reconnect after explicit
  unpair.
- Known limitation: after P2P WebRTC transport loss (`transport-lost`) while
  both WebSockets stay attached, the session waits without auto-renegotiating
  RTC; recovery requires a WebSocket reconnect/reload (resume) or explicit
  Disconnect/Unpair.
- Known limitation: WebSocket upgrades do not enforce an Origin allowlist
  (including trusted-LAN discovery mode); browser cross-origin protections plus
  unguessable one-time codes/session auth and outer reverse-proxy
  authentication are relied on. Trusted LAN discovery must only be enabled on
  isolated trusted networks; add proxy/network origin enforcement there if
  needed.
- Rate limiting combines per-submitted-code failure counting (wrong/unknown,
  expired, already-used, self-pair, owner-unavailable; reaching the cap burns
  that submitted hash) with a per-connection sliding verify window; there is no
  IP-based banning by design, so an attacker opening many connections gets
  separate windows and distinct wrong guesses hash to distinct counters. Short
  single-use code TTL and entropy bound guessing, while edge access control
  limits abuse.

## License

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

This project's original work is licensed under [MITNC-1.0](LICENSE) — © 2026 cupkappu.
Third-party template files listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) are excluded and remain under their own terms.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Run `npm run type-check`, `npm run build`, `npm test`
5. Submit a pull request (do not merge/deploy without review)

## Troubleshooting

- Ensure the signaling/relay server is running (`npm run server` or `npm run dev:all`).
- In public mode, empty device lists are expected; pair with a one-time code.
- Short code errors: `SHORT_CODE_INVALID` (wrong/revoked/unknown),
  `SHORT_CODE_EXPIRED` (TTL passed), `SHORT_CODE_USED` (replay/concurrent loser),
  `MAX_ATTEMPTS_REACHED` (attempt limit), `CANNOT_PAIR_SELF`.
- Resume errors: `RESUME_TOKEN_INVALID` (malformed/unknown/replayed/
  wrong-endpoint/cleaned token), `RESUME_EXPIRED` (grace elapsed; session
  cleaned), `RESUME_ALREADY_ATTACHED` (valid token presented while its slot is
  already attached; not consumed). Pair again with a new code/QR after invalid
  or expired resume.
- Same-account errors: `IDENTITY_REQUIRED` (`account-connect` without trusted
  header identity), `ACCOUNT_LIMIT_REACHED` (per-account device/session cap),
  `RATE_LIMITED` (too many discovery requests). With `IDENTITY_MODE=header`,
  missing/invalid proxy token or `Remote-User` at the WS handshake means
  anonymous (empty lists, short-code/QR only); check reverse-proxy header
  stripping/injection and that the WS upgrade carries both headers.
- For connection diagnostics and proxy notes, see `CONNECTION_DIAGNOSIS.md`.
