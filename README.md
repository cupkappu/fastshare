# FastShare

A WebRTC-based peer-to-peer file sharing tool with a server-authorized one-time
pairing flow. Public mode is the default: devices are not listed, broadcast, or
addressable by ID until two connections are explicitly paired through a
server-issued, short-lived, single-use code.

## Features

- **Public mode by default**: no device discovery, registration broadcasts, or
  client-list events; strangers cannot learn device names/IDs or interact by ID.
- **One-time pairing codes**: `crypto.randomInt` on the server, stored hashed,
  never logged, explicit short TTL (default 120 s), per-submitted-code failure
  cap plus per-connection sliding verify window, atomic single-use claim,
  replay protection.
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
- **Cleanup on disconnect**: both clients and the server drop pairing state; the
  frontend closes old RTC peer connections/data channels and discards partial
  transfers; reconnecting requires a fresh one-time code.
- **Explicit trusted LAN discovery**: legacy discovery/list/broadcast behavior is
  retained only when both `PUBLIC_MODE=false` and `TRUSTED_LAN_DISCOVERY=true`
  are configured deliberately. LAN pairing still creates a server-authoritative
  session.
- **No IP/proxy-header trust**: identity, authorization, and rate limits never
  use socket IPs, `X-Forwarded-*`, or client-supplied `from`/`to` routing.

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
| `RELAY_TRANSFER_IDLE_TTL_SECONDS` | `300` | Optional relay transfer idle TTL (clamped 1–3600 s), measured from last meta/chunk activity, not creation time. |
| `TRANSFER_PRUNE_INTERVAL_MS` | `2000` | Optional housekeeping interval for expired codes/transfer idle pruning (clamped 100–60000 ms). |
| `PORT` / `HOST` | `8459` / `0.0.0.0` | Listening address for HTTP, `/signal`, and relay WebSocket. |

Trusted LAN test configuration (explicit, isolated lab only; both flags are
required and any `PUBLIC_MODE=true` + `TRUSTED_LAN_DISCOVERY=true` combination
refuses startup):

```bash
PUBLIC_MODE=false TRUSTED_LAN_DISCOVERY=true npm run server
```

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

## Usage

### Pairing (both Relay and P2P modes)

1. On device B choose **Generate Short Code**. The server issues a one-time code
   in `XXXXXX-YY` format (cryptographically random) and displays its short TTL
   countdown, e.g. `Expires in: 120s`.
2. On device A choose **Enter Code**, enter the displayed code, and connect.
3. The server atomically consumes the code and binds A and B's actual
   WebSocket connections into one session. Both sides receive a `sessionId` and
   peer display metadata only after this step.
4. Codes are single-use, short-lived, attempt-limited, and never logged. The
   code is invalidated on use, revoke, disconnect, or owner socket close.

### Connection status and reconnect

- A paired session is required before text, files, or signaling can be sent.
  There is no ID-based interaction and no cookie-based auto-pairing.
- Click **Disconnect** (or close/reload a tab) to unpair. The server clears both
  parties' authorization, pending/old codes, and in-flight relay transfers; the
  frontend closes old RTC connections/data channels and clears partial transfers.
- To reconnect, generate a new one-time code. Reusing an old/consumed/expired
  code is rejected; old session messages are rejected even after a new session
  is established.

### Local network / trusted LAN discovery (explicit opt-in only)

When `TRUSTED_LAN_DISCOVERY=true` is set deliberately on an isolated trusted
LAN, the server restores device-list broadcasts and `lan-connect`:
- P2P: discovered devices appear; clicking one asks the server to create a
  server-authorized trusted-LAN session before WebRTC signaling is forwarded.
- Relay: discovered relay clients appear; clicking one uses the same
  server-authorized trusted-LAN session.
- Public mode default never exposes these lists/broadcasts; `lan-connect` is
  rejected with `DISCOVERY_DISABLED`.

### Sending files, text, and images

- Select a paired device, then choose a file, type in the shared text box, or
  paste images. P2P binary transfers are direct WebRTC DataChannel transfers;
  Relay transfers are forwarded by the server only within the paired session.
- P2P file transfers verify SHA-256 in both directions and report checksum or
  transfer errors visibly. Relay transfers validate sequence, declared size,
  sender ownership, and session membership for every meta/chunk/end/cancel event.

Both `/signal` and `/ws` begin with `hello` (protocol 2, `publicMode`,
`discoveryEnabled`, pairing TTL/attempt config). No peer/connection metadata is
sent before pairing. After `register`, `register-ack`/`registered` returns only
the connection's own display name and own server-random opaque `deviceId`;
client-supplied `deviceId` values are ignored (no probe/conflict oracle and no
pre-registration squatting). A connection can register only once
(`ALREADY_REGISTERED`); mid-session re-registration cannot change identity.

- Common: `register`, `generate-short-code`, `verify-short-code`,
  `revoke-short-code`, `lan-connect` (explicit LAN only), `peer-disconnect`,
  `heartbeat`.
- P2P (`/signal`): `offer`, `answer`, `ice-candidate`, `discover` (empty in
  public mode); all forwarded messages require matching `sessionId`, server-side
  `from`/`to`, and reject forged payloads with `FORBIDDEN_*`/`NOT_PAIRED`.
- Relay (`/ws`): `clients` (empty in public mode), `text`, `file-meta`,
  `file-chunk`, `file-end`, `file-cancel`; all require the paired session,
  matching peer/session, and server-authoritative transfer ownership.
- `disconnect`, socket close, and reconnect clear both sides' sessions, active
  codes, and in-flight transfers.

See `specs/001-webrtc-file-share/contracts/signaling-api.md` for the v2 contract
and error codes.

## Security model

- **Server identity**: each socket gets a server-random opaque ID at
  registration (`peer-<24 hex>`); client-supplied `deviceId` is ignored, not
  stored as an index key, and never yields `DEVICE_ID_IN_USE`. Routing and
  authorization use the socket's paired session; the own server ID is shared
  with the peer only after pairing (or in explicitly enabled LAN lists).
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
- **Cleanup**: `peer-disconnect`, socket close, and frontend transport failure
  clear both session bindings, active codes, relay transfer maps, and close old
  RTC/channels/text/file state. In-progress incoming and outgoing transfers are
  transitioned to a visible `Error` state: P2P may show `File channel closed`
  (channel closed during send/drain) or `Connection closed` (transfer teardown)
  depending on which error surfaces first mid-send, while Relay shows
  `Session closed`. No item remains `transferring`/percentage after disconnect
  or mode switch.
- **No IP/proxy dependency**: no `remoteAddress`, `X-Forwarded-*`, or proxy
  header is used for auth or rate limits.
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
2. **One-time code controls**
   - On B generate a code; confirm `XXXXXX-YY`, server TTL shown in UI
     (e.g. `Expires in: 120s`), and the code does not appear in server or browser
     console logs.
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
     Disconnected, old RTC peer connections/data channels report closed, old
     codes are consumed/invalid, and partial transfers disappear/fail visibly.
     Partial in-progress transfers on both sides must switch to `Error` (P2P
     text can be `File channel closed` or `Connection closed` depending on the
     mid-send race; Relay is `Session closed`) and no item may remain at a
     transferring percentage after disconnect.
   - Reconnect with a fresh code; confirm the old session is rejected
     (`NOT_PAIRED` or `FORBIDDEN_SESSION`), new text/file transfer works, and the
     old RTC was closed before the new one opened.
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
│   ├── App.tsx                     # Mode switch, pairing UI, transfer list, shared text
│   ├── components/                 # DeviceList, FileSelector, PairingPanel, etc.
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
- For connection diagnostics and proxy notes, see `CONNECTION_DIAGNOSIS.md`.
