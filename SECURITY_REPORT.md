# FastShare Public-Mode Pairing & Session Security Report

**Date**: 2026-12-21
**Branch**: `feat/public-mode-pairing-security` (based on `origin/main` at `4ec0746`)
**PR**: https://github.com/cupkappu/fastshare/pull/3 (draft, open; commits `bf6367a` + `f9783c5` + `745c77b` + `367890364d` + `4e39138` + `4d968ddb797c9e4dda0f81bed02cce622c1e9792` + this report-evidence commit as current head)
**Deployment**: none. Not merged. Not deployed. No production systems, real domains, or other devices were touched; all tests used isolated loopback servers, temporary local TLS certs, browser profiles, and synthetic data.

## Phase 2 (2026-12-22): same-account header identity, discovery, click-to-connect

**Branch**: `feat/phase2-header-account` (based on `main` at `60abd77`, Phase 1 merge)
**PR**: https://github.com/cupkappu/fastshare/pull/5 (draft, open; code commit `83c34acfc31dfd24e956bee172a5d6b200bb5167`, followed by a report-only commit on the same branch)
**Deployment**: none. Not merged. Not deployed. No production/Caddy/real-domain/secret changes; ops owns the staged Caddy share-site change and applies it only after review/deploy. All verification used isolated loopback backends, local header-injecting proxies, synthetic data, and local browser contexts.
**Scope**: Phase 2 only on top of Phase 1. Phase 1 TTL/grace/resume/QR, public-mode isolation, server-generated IDs, per-message session authorization, and trusted-LAN behavior remain intact. No in-app camera scanning; no auth-logout WS recheck (known limitation retained).

### Decisions implemented

1. **Env contract**: `IDENTITY_MODE=header` (default off/unset; invalid values fail startup) and `PROXY_TOKEN` (shared secret, >=32 chars, no whitespace). When `IDENTITY_MODE=header` and `PROXY_TOKEN` is missing/empty/short/contains whitespace/control chars, startup fails with a clear error that never contains the token. When off/unset, all identity headers are ignored and behavior is Phase 1 identical. Compose defaults stay `IDENTITY_MODE=off` with `PROXY_TOKEN` placeholder; `.env.example` documents both (no real token committed).
   Header mode cannot be combined with `TRUSTED_LAN_DISCOVERY=true` (fail-closed startup conflict), so anonymous header-mode connections always see empty lists and never receive LAN account/device lists.
2. **Trust check (fail-closed)**: identity is resolved only at the WebSocket HTTP upgrade handshake (`/signal`, `/ws`, `/`) and only when `IDENTITY_MODE=header`; exactly one `X-FastShare-Proxy-Token` header must match `PROXY_TOKEN` using constant-time SHA-256 digest comparison, and exactly one `Remote-User` header must match `^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$` (exact/case-sensitive, no duplicate/multi-value/ambiguous/whitespace/control headers). Missing/invalid/duplicate => anonymous (no device list, no account group, no `account-connect`; code/QR still allowed); never falls back to client `Remote-User`, source IP, `X-Forwarded-*`, or `Cf-*`. Token and `Remote-User`/account values are never logged (only internal connection ID + `authenticated` boolean).
3. **Same-account discovery/broadcast**: authenticated connections are grouped by exact account per endpoint; server-generated `peer-...` device IDs and display names only; `device-list`/`client-list` return online registered same-account connections excluding self (`scope: "account"`, `accountDiscoveryEnabled: true`; no IP/address fields); presence updates are broadcast only to same-account connections, coalesced/throttled (~200 ms), and cleaned on disconnect. Anonymous/untrusted connections see empty lists exactly like public mode (no proactive list messages). Per-account caps per endpoint: 8 online devices and 8 active sessions (optional env tuning clamped 1–64); account discovery requests limited to 10/second/connection (`RATE_LIMITED`).
4. **Click-to-connect (plan A)**: new `account-connect` message requires trusted account identity + registered/unpaired same-account target on the same endpoint; cross-account/busy/self/unknown targets return `PAIRING_UNAVAILABLE` without leaking existence; anonymous/untrusted returns `IDENTITY_REQUIRED`. Creates a normal server-bound session (`reason: "account"`) and sends `pair-established` to both with distinct rotating resume tokens; per-message session auth (`sessionId`/`from`/`to`, forged rejection, disconnect cleanup) unchanged. No automatic pairing; explicit Disconnect/Unpair revokes immediately (no grace) and never auto-reconnects.
5. **Protocol/UI**: `hello` and `register-ack`/`registered` include `identity: { mode, authenticated, account }` and ack includes `accountDiscoveryEnabled`; no unauthenticated leaks. UI adds same-account device lists with empty/loading states, self excluded, click-to-connect in Relay and P2P, signed-in account notice, and anonymous/untrusted code/QR fallback notice; existing manual/short-code/QR/LAN flows preserved; Phase 1 UI/behavior intact when mode off.
6. **Phase 1 coherence**: code TTL/T2/T3/T4 semantics unchanged; resume tokens remain proof for both anonymous and header-authenticated sessions inside grace/waiting (headers not required for token resume; missing-header reconnect is anonymous with empty lists but can still resume its token). A fresh authenticated connection without a token uses click-to-connect or code/QR. Explicit unpair invalidates tokens immediately.
7. **Docs/config**: updated `.env.example`, `docker-compose.yml`, `docker-compose.dev.yml`, `docker-compose.test-p2p.yml`, `README.md`, `SECURITY_REPORT.md`, `specs/001-webrtc-file-share/contracts/signaling-api.md` (v2.5), `specs/001-webrtc-file-share/spec.md`.

### Security analysis / threat matrix

- **Spoofed `Remote-User` via public URL**: Caddy ops plan strips client `Remote-*`/`Cookie`/`Authorization`/`X-FastShare-Proxy-Token` before injecting; FastShare additionally requires the shared token matching `PROXY_TOKEN`, so a spoofed `Remote-User` alone (or wrong/missing/short token) is anonymous. Tests exercise missing/wrong/short token, missing/empty/malformed/too-long/non-ASCII/multi-value/duplicate `Remote-User`, duplicate token, and spoofed `X-Forwarded-*`/`Cf-*`; all anonymous.
- **Direct backend access**: token requirement defeats `Remote-User` spoofing from local processes/containers reaching `127.0.0.1:8459`; no source-IP trust. Tests connect directly without token and confirm anonymous/fail-closed.
- **Mode off**: all identity headers ignored even with valid-looking token/user (Phase 1 behavior); tests cover `/signal` and `/ws` plus `account-connect` -> `IDENTITY_REQUIRED`.
- **Cross-account isolation**: exact account (case-sensitive) scoping in list generation, broadcast loops, target lookup, and session caps; tests use distinct test accounts and verify no device IDs/names/list messages leak across accounts or to anonymous sockets; cross-account `account-connect` -> `PAIRING_UNAVAILABLE`.
- **WS handshake identity**: identity captured once from upgrade headers; missing header on later handshake => anonymous and fallback code/QR; headers are never trusted from message payloads; token resume works as documented.
- **Click-to-connect auth**: session still server-bound, per-message forged `sessionId`/`from`/`to` rejected (`FORBIDDEN_*`/`NOT_PAIRED`), old session rejected after unpair; explicit unpair revokes tokens immediately (replay -> `RESUME_TOKEN_INVALID`) and no auto-reconnect was observed.
- **Caps/rate limits/cleanup**: device cap enforces `ACCOUNT_LIMIT_REACHED` and frees capacity on disconnect; session cap blocks `account-connect` (`ACCOUNT_LIMIT_REACHED`) and other session creation (`PAIRING_UNAVAILABLE`) and frees on unpair; discovery requests beyond 10/s -> `RATE_LIMITED`; disconnect removes device from lists and broadcasts updated list; presence broadcasts throttled.
- **Logging/secrets**: server logs never contain `PROXY_TOKEN`, `Remote-User`/account strings, short codes, or resume tokens (asserted across protocol/browser test logs); startup config errors never echo the token; tests/browser logs don't leak account/token; synthetic tokens only in tests.
- **Origin/CORS**: unchanged; server still relies on outer proxy/Origin checks (no new CORS/origin assumptions). No auth-logout WS recheck added (known limitation).

### Verification

- Local full Playwright suite (CI-style env, workers=1, retries=0): **63 passed (3.3m)** in `tests/e2e` (54 existing + 7 new protocol + 2 new browser tests), `exit=0`; artifacts gitignored.
- New tests: `tests/e2e/phase2-header-identity.spec.ts` (7 protocol/security tests, 9/9 combined Phase 2 targeted run 18.4s) and `tests/e2e/phase2-header-browser.spec.ts` (2 browser tests through local header-injecting reverse proxies, Relay + P2P WebRTC); targeted public-browser regression 2/2 PASS.
- Type-check (`tsc --noEmit`) PASS; build (`tsc && vite build`) PASS; `node --check server/index.js` PASS; `docker compose -f docker-compose.yml|dev|test-p2p config` PASS (IDENTITY_MODE off, PROXY_TOKEN empty, main compose host_ip 127.0.0.1); smoke `node test-signaling.cjs` against local server PASS (no code in log); **remote GitHub Actions CI run `50987404121` (`83c34ac`): build PASS, test PASS (conclusion success); docker job skipped by workflow (only runs on main/develop).** The report-only commit on the same branch triggers the same workflow (no runtime changes).

### Deployment / ops notes (not performed)

1. FastShare image + env first: set `IDENTITY_MODE=header` and `PROXY_TOKEN` (>=32 chars, generated/stored only in runtime env; never logs/committed); deploy image. Default compose remains `IDENTITY_MODE=off` unless explicitly enabled.
2. Verify directly (no proxy headers/token) that connections are anonymous/fail-closed: hello shows `identity.mode=header, authenticated=false`, lists empty, `account-connect` -> `IDENTITY_REQUIRED`, short-code/QR still works.
3. Then ops applies the staged Caddy share-site change via graceful admin API reload (no restart): strip client `Remote-*`/`Cookie`/`Authorization`/`X-FastShare-Proxy-Token`, forward exact `Remote-User` (currently `cup` only) and inject `X-FastShare-Proxy-Token` on all paths incl `/ws` and `/signal`; verify spoofed `Remote-User` via public URL is still anonymous, WS handshakes carry headers, Origin checks unchanged.
4. Rollback: revert FastShare env/image or Caddy share-site block independently; mode off restores Phase 1 behavior.

### Limitations (Phase 2)

- Proxy logout does not re-check/close established WS (Phase 1 known limitation retained); no mid-session TTL/auth recheck.
- Header identity relies on the proxy stripping/injecting headers correctly and on protecting `PROXY_TOKEN`; direct backend token leaks would compromise identity (not session auth).
- Token resume works across missing-header reconnects (anonymous) by Phase 1 design; account lists remain hidden from that anonymous socket. Fresh header-authenticated connection without token must click-to-connect or use code/QR.
- Same-account discovery is opt-in and exact-account scoped per endpoint; no auto pairing/reconnect; caps default 8 devices/8 sessions per account per endpoint; state remains in-memory/single-process.
- No in-app camera scanner (Phase 1 limitation); trusted-LAN Origin limitation unchanged.

### Cleanup checklist (Phase 2)

- [x] Local test backends/proxies stopped; temporary `/tmp/fastshare-phase2-*` logs removed; no listeners left on test ports (5273/8459 verified free); no production/Caddy/secrets touched.
- [x] Type-check/build/smoke/compose config + full Playwright suite (63/63, 3.3m) + CI run `50987404121` recorded green.
- [x] PR opened (draft https://github.com/cupkappu/fastshare/pull/5, not merged/deployed), head/PR URL recorded here and in final report.
- [x] No proxy token, account, short code, or resume token persisted in server/browser logs or repo; tests assert absence; synthetic tokens only in test sources.

## Phase 1 (2026-12-22): TTL semantics, reconnect grace, resume tokens, QR pairing

**Branch**: `feat/phase1-ttl-qr` (based on `main` at `d3b6643`)
**PR**: https://github.com/cupkappu/fastshare/pull/4 (draft, open; code commit `7c77d792bd1ad0323f6201cd535eb8d7045407e8`, test-timing/report commit `ec3358457a71e578f71a3461f9a6f79c130e6b49`, review-blocker fix commit `8396b4eaf02e53c20e2ae22162ff29f95f55b291`, second-round follow-up commit `2602264ef19efd2beae155c3d630882f3b6cd3c5`, followed by a report-only commit on the same branch)
**Deployment**: none. Not merged. Not deployed. No production/Caddy changes, real domains, devices, or secrets used; all verification used isolated loopback servers, synthetic data, and local browser contexts.
**Scope**: Phase 1 only. No header identity, account discovery, or Caddy changes (Phase 2). Public-mode isolation, server-generated IDs, no IP/proxy trust, and all existing pairing/session authorization invariants are preserved.

### Decisions implemented

1. **T1 `PAIRING_CODE_TTL_SECONDS`**: default 120 s (clamped 1–300 s); only governs unpaired one-time codes/QR. Attempt limits, atomic consumption, revocation, and replay behavior unchanged.
2. **T2 active session**: no TTL. An established paired session is never expired or disconnected by time; only explicit Disconnect/Unpair, socket close/network loss, server stop, or explicit revocation ends it.
3. **T3 `DISCONNECT_GRACE_SECONDS`**: default 300 s (clamped 0–3600 s; `0` disables grace). Grace starts **only after both peers are disconnected** (last peer disconnect). While one peer remains connected, the session stays waiting with no grace timer and the remaining peer is notified (`peer-disconnect` with `sessionRetained: true`, `peerConnected: false`, `graceUntil: null`). If the remaining peer's socket closes, grace starts; explicit Disconnect/Unpair revokes immediately with no grace. During waiting/grace no messages are forwarded and old-session messages are rejected (`NOT_PAIRED`). Grace expiry cleans session/transfers/tokens and requires a new pairing/code/QR.
4. **T4 `RELAY_TRANSFER_IDLE_TTL_SECONDS`**: default 300 s unchanged; only prunes idle in-progress relay transfers by last activity, never deletes sessions.
5. **Resume tokens**: short-code/QR (and trusted-LAN) paired sessions issue each peer its own 32-byte random base64url token (43 chars); server stores SHA-256 hashes only in a token index and never logs plaintext. Client keeps token in memory/`sessionStorage` only (never URLs/logs/analytics). Within T3 grace (or while the session waits for the offline peer), the disconnected peer reconnects, registers, and sends `resume-session` with its token; server consumes/rotates the token, cancels grace, restores the original server-issued `deviceId`/display name to the new connection, returns `pair-resumed` (with rotated token, role, `peerConnected`) and notifies the attached peer with `peer-resumed`. Replayed/invalid/wrong-endpoint/cleaned tokens are rejected (`RESUME_TOKEN_INVALID`); grace-elapsed sessions return `RESUME_EXPIRED` (or `RESUME_TOKEN_INVALID` after cleanup); a valid token presented while its slot is already attached returns `RESUME_ALREADY_ATTACHED` without consuming it. Rejection payloads contain no session/peer metadata. Tokens are invalidated on explicit unpair, grace expiry, and old sessions. Old clients without a token cannot resume and fall back to a new code/QR. Generating a new code from a retained waiting session explicitly abandons that session and revokes its tokens.
6. **QR pairing**: pairing UI shows a locally generated QR (bundled `qrcode-generator`, MIT; no external QR service/network call) as primary plus manual code, copy, TTL countdown, revoke, and expired-regenerate controls. QR payload is `<current origin>/#pair=<CODE>` using a URL fragment (not query string). A second device opens that URL via system camera/scanner (no in-app camera scanner); after WebSocket registration the page reads `#pair=CODE`, auto-submits `verify-short-code`, removes the fragment via `history.replaceState`, and shows clear mapped errors for expired/used/invalid/max-attempts while keeping manual entry/regenerate available. Same one-time/TTL/attempt/hash rules as manual codes; short codes are never logged.
7. **Auth logout limitation**: existing WebSocket connections are not re-checked or closed on outer-proxy auth logout; accepted known limitation for Phase 1 (documented in README and this report; no mid-session TTL/auth recheck added).
8. **Account policy**: unchanged. No header mode, account discovery, header trust, or Caddy changes.
9. **UI/TTL**: connected state shows no expiry countdown; code countdown appears only before pairing; waiting/reconnecting shows peer-offline/reconnect status plus the configured grace window; explicit Disconnect remains available; P2P/Relay partial transfers still transition to visible `Error` states on explicit or transient disconnect; explicit Disconnect clears both sides immediately.
10. **Config/docs/contract/tests**: added `DISCONNECT_GRACE_SECONDS` to `.env.example` and all compose files; updated `README.md`, `SECURITY_REPORT.md`, `specs/001-webrtc-file-share/contracts/signaling-api.md` (v2.4), `specs/001-webrtc-file-share/spec.md`, `THIRD_PARTY_NOTICES.md`; added protocol and browser tests (see below).

### Independent review blocker fixes (PR #4)

Two blocking findings from independent review of head `ec335845` were fixed on the same branch:

1. **P2P QR pairing failed / burned codes on wrong endpoint**
   - QR payload is now mode-aware: `<current origin>/#pair=<CODE>&mode=p2p|relay` (fragment, never query). `PairingPanel` receives the active mode; the scanning page parses both code and mode, switches the UI to the encoded Relay/P2P mode, waits for that endpoint's WebSocket registration, then auto-submits `verify-short-code` on the matching endpoint before removing the fragment via `history.replaceState`. Legacy links without `mode` fall back to the current mode; manual entry always uses the current mode.
   - Server `verify-short-code`: a valid code presented on the wrong endpoint (active or used) is rejected as `SHORT_CODE_INVALID` **without** incrementing the per-submitted-code failure counter or burning the code (the per-connection verify window still applies). This prevents repeated wrong-mode scans from causing `MAX_ATTEMPTS_REACHED` DoS. Tests verify 5 wrong-endpoint attempts do not burn the code, then the correct endpoint pairs; wrong-endpoint used replay returns invalid while same-endpoint replay returns `SHORT_CODE_USED`.
   - Old-client waiting fallback: a connection still attached to a retained waiting session (peer offline, e.g. old client without resume token) may verify a new code; the server abandons the waiting session (revokes its tokens) and establishes the new session. Tested.
   - Browser tests: P2P first-scan QR switches Relay default page to P2P, auto-submits on `/signal`, connects over WebRTC, and syncs text; repeated `mode=relay` scans of a valid P2P code do not burn it and the correct `mode=p2p` scan still pairs. Relay QR tests updated for `&mode=relay`.

2. **P2P WebRTC transport `disconnected`/`failed`/`closed` was treated as explicit unpair**
   - Client `useP2P` no longer sends `peer-disconnect` or clears the session/resume token on transport state loss. It clears RTC/channels/partial transfers, shows waiting, and sends a new `/signal` message `transport-lost` (`{ sessionId, from?, to?, reason? }`). Offer-handling/offer-creation failures also use `transport-lost` waiting instead of revoking.
   - Server `transport-lost` validates P2P endpoint/membership/session/from/to (`INVALID_FORMAT` on non-`/signal`, `NOT_PAIRED`/`FORBIDDEN_*` on bad input), marks `session.transportWaiting = true`, notifies the attached peer with `peer-disconnect` `{ sessionRetained: true, peerConnected: false, graceUntil: null, reason }`, keeps the session and resume tokens, and rejects session messages with `NOT_PAIRED` while waiting. T3 grace still starts only after **both** WebSocket peers disconnect. Successful `resume-session` clears `transportWaiting` so RTC renegotiation proceeds; explicit `peer-disconnect` still revokes immediately and kills tokens.
   - Browser tests force `connectionstatechange` to `disconnected` and `failed` via the probe: both sides show waiting, tokens remain unchanged, reload/resume renegotiates WebRTC, both-WS-disconnect grace resume works, and explicit Disconnect still clears immediately. Protocol tests cover `transport-lost` validation, no revocation/token loss across grace, resume clearing waiting, and explicit unpair immediate revoke.

Non-blocking review notes:
- Old client without token on a waiting session verifying a new code returned `ALREADY_PAIRED`: fixed (waiting session is abandoned on successful new-code verification) and tested in protocol spec.
- Client did not retry `RESUME_ALREADY_ATTACHED` on network-blip reconnect: fixed in both hooks (keep token, retry up to 10 times at 500 ms intervals; error surfaced only if exhausted). Browser test opens a second connection with the still-attached token, closes the original, and verifies the retry reattaches/rotates the token without clearing it.

### Second-round review follow-ups (non-blocking)

- **Same-tab QR reload could leave two live sessions**: before QR auto-submit, `App` now clears/unpairs any existing session/token in **both** Relay and P2P hooks (explicit `unpair`/`disconnect`) so hooks cannot auto-resume an old mode session alongside the new QR pairing. Browser test covers Relay→P2P QR and P2P→Relay QR full-page reloads: existing-mode token removed, no `pair-resumed` on the new page, previous peer not connected, new pair connected and text-synced.
- **Waiting client wrong code abandoned waiting session too early**: `verify-short-code` now records a waiting membership but only calls `endSession` on successful verification (or explicit `peer-disconnect`). Failed verification (wrong/unknown/expired/used/attempt-limit/etc.) preserves the waiting session and resume tokens. Protocol test covers wrong code from waiting client, old owner resumes with token, signaling works again, and the waiting client's own token still resumes.
- **Stale docs/limitations**: `.env.example` QR payload now includes `&mode=p2p|relay`; README/contract/spec updated for QR session clearing, waiting-failure preservation, resume-after-transport wording, and the known limitation that `transport-lost` while both WebSockets stay attached does not auto-renegotiate RTC (requires WebSocket reconnect/reload/resume or explicit Disconnect/Unpair). Contract bumped to v2.4; build hash updated below.
- **Secure-context HTTPS flake triage**: unchanged `secure-context-e2e.spec.ts` HTTPS test was re-run standalone twice after this round's changes: **1 passed (12.4s)** and **1 passed (10.2s)**; full 54-test suite also passed including all 3 secure-context environments. No unrelated test was modified. The prior 51/52 intermittent failure is consistent with the existing HTTPS proxy/TLS timing path (no shared code path changed in this round beyond normal pairing/transport handling), not a reproducible regression.

### Verification evidence (Phase 1)

| Check | Command | Result |
| --- | --- | --- |
| Type check | `npm run type-check` | PASS (`tsc --noEmit`) |
| Build | `npm run build` | PASS — `dist/index.html`, `dist/assets/index-BuR7N_St.css`, `dist/assets/index-DEFf2jKd.js` (247.39 kB / 77.49 kB gzip) |
| Protocol/security (existing + Phase 1) | `CI=true PLAYWRIGHT_PORT=5373 npx playwright test tests/e2e/protocol-security.spec.ts tests/e2e/phase1-ttl-qr-protocol.spec.ts --workers=1 --retries=0` | PASS — 16/16 (8 existing protocol-security + 8 Phase 1; part of full suite; Phase 1 protocol spec also passed standalone 8/8 in 20.4s) |
| Full Playwright suite | `CI=true PLAYWRIGHT_PORT=5373 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npx playwright test --workers=1 --retries=0 --reporter=line` | **54 passed (2.7m)** with zero retries after second-round follow-ups (36 existing + 8 Phase 1 protocol + 10 Phase 1 browser) |
| Compose config | `docker compose -f docker-compose.yml config` (+ dev/test-p2p) | PASS — all three compose configs render `DISCONNECT_GRACE_SECONDS=300`; main compose remains loopback-only `host_ip: 127.0.0.1`, published `8459` |
| Remote GitHub Actions CI | run `50982167031` (PR #4, second-round follow-up commit `2602264ef1`): `build` + `test` jobs on Ubuntu/Node 20 | **build PASS (18s), test PASS (2m43s; 54 passed in 2.2m)**; `docker` job skipped by workflow (push-only). Earlier runs `50971740895`, `50972346671`, and `50976134860` also passed build+test. Final branch head is a report-only follow-up and triggers the same workflow. |

Phase 1 coverage (automated):
- `tests/e2e/phase1-ttl-qr-protocol.spec.ts` (8 tests): config bounds; T1/T4 do not expire active sessions; one-peer disconnect waiting past grace; both-disconnect T3 grace; valid resume with token rotation; replay/wrong-endpoint rejection; `RESUME_ALREADY_ATTACHED` non-consumption; grace expiry cleanup of session/transfers/tokens; explicit unpair immediate revoke (including while peer offline); new-code abandonment of waiting session; grace=0; invalid token metadata isolation; wrong-endpoint attempts do not burn codes (active/used); waiting attached client verifies a new code (success abandons; failure preserves waiting session/tokens); `transport-lost` validation/waiting/no-revoke/resume-clear/explicit-unpair; no short code/resume token in server logs.
- `tests/e2e/phase1-ttl-qr-browser.spec.ts` (10 tests): QR payload `origin/#pair=CODE&mode=p2p|relay`, local-only QR (no external requests), auto-submit after registration on matching endpoint, `history.replaceState` fragment removal, manual fallback, expired/used/invalid/max-attempts clear UI; P2P first-scan QR switches mode/endpoint and connects, repeated wrong-mode scans do not burn the code; same-tab full reload with QR URL clears existing other-mode session/tokens before pairing (no two live sessions, both directions); connected UI has no expiry countdown; active session survives short T1/T4; one-peer waiting past grace with partial relay transfer error cleanup; resume with rotated token and replay rejection; both-reload grace resume; grace expiry cleanup + old-token rejection; P2P reload resume with WebRTC text sync; P2P transport `disconnected`/`failed` waiting without token loss, reload/grace resume, explicit Disconnect clear; `RESUME_ALREADY_ATTACHED` client retry; grace=0 behavior; no short code/token in browser or server logs.
- Existing 36 tests (`basic`, `protocol-security`, `public-browser-e2e`, `secure-context-e2e`, `shared-textbox-*`) remain green.

### Known limitations (Phase 1)

- Outer-proxy authentication logout does not re-check or close an already-established WebSocket; the connection remains until explicit Disconnect/Unpair, socket close/network loss, server stop, or explicit revocation. This is accepted for Phase 1 (no mid-session TTL/auth recheck).
- QR scanning uses the device's system camera/scanner; no in-app camera scanner this round.
- Grace deadline is only knowable server-side once both peers are disconnected; clients show peer-offline/reconnect status with the configured grace window and receive explicit expiry/invalid feedback on resume attempt.
- P2P `transport-lost` while both WebSockets remain attached leaves the session waiting without automatic RTC renegotiation; recovery requires a WebSocket reconnect/reload (resume) or explicit Disconnect/Unpair.
- Opening a QR link clears existing Relay/P2P session tokens in that tab before pairing; an old server-side waiting session whose peer stays attached is not explicitly revoked by the new page and relies on the old peer disconnecting or T3 expiry.
- State remains in-memory/single-process (same as before); no external storage added.

### Cleanup checklist (Phase 1)

- [x] Local test backends stopped; no test listeners left on test ports (5373/8459 verified free); temporary `/tmp/fastshare-*` logs and generated Playwright artifacts removed after verification.
- [x] Local verification after second-round follow-ups: browser spec 10/10 passed; Phase 1 protocol spec 8/8 passed (20.4s); full 54-test suite passed 54/54 (2.7m); secure-context HTTPS subset passed 2/2 (12.4s, 10.2s); type-check/build/smoke PASS.
- [x] No production systems, real domains, external devices, credentials, Caddy config, or deployment changes; no merge/deploy performed.
- [x] No short codes or resume tokens persisted in server logs, repo files, URLs, or analytics; tests assert absence from server and browser logs and URLs.
- [x] Changes confined to the feature branch `feat/phase1-ttl-qr`; PR opened for review only.

## 1. What changed

- **Server (`server/index.js`)**
  - Public mode is the default: no discovery/device broadcasts/client-list leaks, no peer metadata in registration responses, `discover`/`clients` return empty lists, and ID-based interaction is rejected (`NOT_PAIRED`).
  - Registration assigns a server-random opaque `deviceId` (`peer-<24 hex>`) once per connection; client-supplied `deviceId` is ignored (no index, no `DEVICE_ID_IN_USE` probe oracle, no pre-registration squatting), and a repeated mid-session `register` returns `ALREADY_REGISTERED` without changing identity/session. Local device IDs are accepted from the registration ack only for UI/display; routing/session auth stays server-side.
  - One-time pairing codes generated with `crypto.randomInt`, short explicit TTL (`PAIRING_CODE_TTL_SECONDS`, default 120 s, 1–300 s), per-submitted-code failure cap plus per-connection sliding verify window (`PAIRING_CODE_MAX_ATTEMPTS`, `PAIRING_VERIFY_WINDOW_SECONDS`), SHA-256-hash-only code storage, atomic consumption, replay tombstone hashes, revoke/expiry/self-pair rejections. Per-submitted-code failure counting is enforced: wrong/unknown, expired, already-used, self-pair, and owner-unavailable attempts increment a hash-keyed counter; hitting the cap deletes any active matching code entry and burns that submitted hash (`MAX_ATTEMPTS_REACHED`) without unrelated guesses invalidating another valid code. Short code values are never logged or persisted in plaintext.
  - Successful pairing binds both actual WebSocket connections in a server-side session. `from`/`to`/`sessionId` are server-authoritative; every P2P signaling (`offer`/`answer`/`ice-candidate`/`peer-disconnect`) and every Relay message (`text`, `file-meta`, `file-chunk`, `file-end`, `file-cancel`, `peer-disconnect`) checks paired-session membership on both sides. Forged sources/targets/sessions return `FORBIDDEN_SOURCE` / `FORBIDDEN_TARGET` / `FORBIDDEN_SESSION` and are not forwarded.
  - Relay file lifecycle enforces unique transfer IDs per session, sender ownership, sequential chunks, declared total/bytes limits, complete end conditions, optional SHA-256 declaration agreement, transfer clearing on cancel/disconnect/close, and idle pruning by last meta/chunk activity (`RELAY_TRANSFER_IDLE_TTL_SECONDS`, default 300 s; `TRANSFER_PRUNE_INTERVAL_MS`, default 2000 ms), not creation time, so >5-minute active transfers survive.
  - `peer-disconnect`, socket close, pairing/reconnect clear both sides' sessions, active codes, and in-flight transfer maps.
  - Explicit-only trusted LAN discovery requires BOTH `TRUSTED_LAN_DISCOVERY=true` and `PUBLIC_MODE=false`; `PUBLIC_MODE=true`/unset + discovery=true is a fail-closed startup configuration error, and `PUBLIC_MODE=false` alone stays public. With both explicit flags, list broadcasts and `lan-connect` are restored, still creating server-authorized sessions. Default public mode rejects `lan-connect` with `DISCOVERY_DISABLED`. WebSocket Origin headers are not used for trust (documented limitation).
  - No socket IP, `remoteAddress`, `X-Forwarded-*`, or proxy header is used for identity, authorization, or rate limits. No short-code logging; logs contain only event labels and internal connection IDs.
  - Bounded WebSocket payload (2 MiB), relay text/chunk/file limits.
- **Frontend (`src/`)**
  - `signalClient`/`wsClient`: `hello` protocol v2 config, pairing-code requests, `pair-established`/`short-code-verified`, session-scoped signaling/relay sends, connection-state callbacks, timeouts.
  - `useP2P`: pairing session refs, TTL/config state, LAN explicit connect via `lan-connect`, session-membership checks on incoming offer/answer/ICE, old RTC/channels/text/file cleanup on disconnect, peer-disconnect, socket close, and RTC failure; no auto-pairing by cookie/ID.
  - `useWebSocket`: Relay pairing UI state, session-scoped text sending, peer disconnect/unpair cleanup, LAN explicit pairing, file-transfer session binding/reset.
  - `fileTransfer`: payload-unwrapped incoming messages, session/peer checks, sequential chunk validation, completeness checks, optional SHA-256 verification (computed by sender, verified by receiver, `CHECKSUM_MISMATCH` on failure), cancellation cleanup.
  - `App`/`PairingPanel`: public-mode banner, explicit TTL/attempt hints and live countdown, pairing panel in both Relay and P2P modes, connected-peer status, disconnect/unpair on both modes; mode switch unpairs the previous mode. `transfer-failed` handling plus `p2pFileTransfer.close()` now transitions in-progress incoming/outgoing P2P transfers to visible `Error` (mid-send P2P can surface `File channel closed` or `Connection closed` depending on which error wins; Relay session clear shows `Session closed`), so no receiver/sender item remains at a transferring percentage after disconnect.
- **Docs/config/tests**
  - Updated `README.md` (public default, server-issued IDs, config conflict table, per-submitted-code failure/per-connection window semantics, idle last-activity knobs, security layers: outer proxy auth including `/signal` and `/ws` vs application pairing, no proxy-header identity, dual-host A/B/C acceptance checklist, Origin limitation, loopback-only default compose binding, cleanup), `CONNECTION_DIAGNOSIS.md`, `specs/001-webrtc-file-share/contracts/signaling-api.md` v2.1, `specs/.../spec.md` status note, historical test-report note, `.env.example`, `docker-compose*.yml` (conflict/trusted-LAN/outer-auth comments, relay idle/prune env forwarding, loopback default port binding), `public/test-ws.html`, `test-signaling.cjs` (server-issued IDs in signaling/rejection/disconnect; never prints/logs code), Playwright config (configurable test web port + optional local Chromium executable override).
  - Added/extended `tests/e2e/protocol-security.spec.ts` (8 raw A/B/C protocol tests: no-leak, registration ID probe/squatting/impersonation/single-register, pairing controls, per-submitted-code failures/burn, forged messaging/file lifecycle/cleanup, config fail-closed, relay last-activity pruning, explicit LAN) and `tests/e2e/public-browser-e2e.spec.ts` (2 browser A/B/C acceptance tests with text/image/files/screenshots plus partial-transfer disconnect assertions in P2P and Relay).
  - Updated existing Relay two-client clear test to pair and assert both clients clear text/char count (no longer a hollow no-device skip); existing P2P/shared/basic regressions preserved; secure-context HTTP/HTTPS/SHA regressions updated to wait for/read server-issued IDs and preserved with explicit `TRUSTED_LAN_DISCOVERY=true` server env.

## 2. Verification evidence

Local environment: macOS arm64, Node v26.5.0, npm 11.17.0. Local Chromium: system `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` (version 159.0.8154.108) passed via `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`; the local Playwright browser cache did not match package 1.58.2 and the browser download timed out. CI leaves this variable unset and runs `npx playwright install --with-deps chromium` per `.github/workflows/ci.yml`. Port 5173 was already occupied by an unrelated local project, so local runs used `PLAYWRIGHT_PORT=5273`; no unrelated process was killed.

| Check | Command | Result |
| --- | --- | --- |
| Server syntax | `node --check server/index.js` | PASS |
| Type check | `npm run type-check` (`tsc --noEmit`) | PASS |
| Build | `npm run build` (`tsc && vite build`) | PASS — `dist/index.html`, CSS, JS (`dist/assets/index-BHSvIzsf.js`, 215.70 kB / 66.10 kB gzip) |
| Full Playwright suite (CI-style env, workers=1, retries=0) | `CI=true PLAYWRIGHT_PORT=5273 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npx playwright test --workers=1 --retries=0 --reporter=line,html` | **36 passed (1.4m)** with zero retries; `test-results/.last-run.json` status `passed`, failedTests `[]`; HTML report `playwright-report/index.html` with **38 PNG attachments (4.5 MB)** |
| Protocol/security A/B/C | `tests/e2e/protocol-security.spec.ts` (8 tests, serial) | PASS (16.0s standalone, retries=0; also part of 36) |
| Browser public A/B/C | `tests/e2e/public-browser-e2e.spec.ts` (2 tests, serial) | PASS (18.8s standalone, retries=0; P2P and Relay flows; screenshots + annotations including partial-transfer disconnect) |
| Secure-context / HTTP / HTTPS+wss regression | `tests/e2e/secure-context-e2e.spec.ts` (3 envs, explicit LAN flag) | PASS (20.8s standalone, retries=0; 3/3); updated to wait for server-issued IDs before security/list assertions, no flake |
| Shared/basic regressions | `basic.spec.ts` (7), `shared-textbox-relay.spec.ts` (7), `shared-textbox-p2p.spec.ts` (9) | PASS as part of 36; relay clear test now pairs and asserts both sides clear text/count |
| Signaling/relay smoke script | `PORT=8459 HOST=127.0.0.1 node server/index.js` + `node test-signaling.cjs` | PASS — public default, empty discovery, code generated (format/TTL OK, value not logged), unpaired rejected `NOT_PAIRED`, server-issued IDs assert client IDs ignored, pairing bound session, forged source `FORBIDDEN_SOURCE`, disconnect observed; server log scanned for `[A-Z2-7]{6}-[A-Z2-7]{2}` → none |
| Second-round docs/config verification | `node --check server/index.js`; `npm run type-check`; `npm run build`; `docker compose -f docker-compose.yml config` (+ dev/test-p2p); `node test-signaling.cjs`; `npx playwright test tests/e2e/protocol-security.spec.ts tests/e2e/public-browser-e2e.spec.ts --workers=1 --retries=0` | PASS — syntax/type-check/build green; all three compose configs render `RELAY_TRANSFER_IDLE_TTL_SECONDS=300`/`TRANSFER_PRUNE_INTERVAL_MS=2000`, main compose `host_ip: 127.0.0.1` published 8459; smoke PASS with no code in server log; 10/10 relevant Playwright tests PASS (28.6s, zero retries). |
| Remote GitHub Actions CI (PR #3) | `build` job (`npm ci`, `npm run type-check`, `npm run build`) + `test` job (`npm test`, Ubuntu/Node 20, parsed Chromium) | **run 50734756556 (`367890364d`): build PASS (19s), test PASS (2m21s); run 50735258700 (`4e39138`): build PASS (19s), test PASS (1m55s); run 50740498773 (`4d968dd`): build PASS (20s), test PASS (1m49s).** `docker` job skipped by workflow (only runs on main/develop); this report-only commit triggers the same workflow on the final head (no code/runtime changes). |

Test count breakdown: 7 basic + 8 protocol-security + 2 public-browser + 3 secure-context + 9 shared-p2p + 7 shared-relay = **36**.

### Coverage matrix

| Requirement | Evidence |
| --- | --- |
| Public mode default; queries/broadcasts/registration responses leak no device metadata; no ID interaction | `protocol-security` test 1: A/B/C on `/signal` and `/ws`; hello flags, register ack excludes peer IDs/names, zero broadcasts, `discover`/`clients` empty, unpaired offer/answer/ICE/text/file-meta/chunk/end/peer-disconnect → `NOT_PAIRED`, `lan-connect` → `DISCOVERY_DISABLED`. Browser tests assert C sees 0 device/client items, no peer names/IDs/events in C's observed WebSocket messages before/after A/B pair. |
| Server-assigned registration IDs; no probing/squatting/impersonation | `protocol-security` test 2 (`server-assigned-device-ids`): C sends register with known client/supplied IDs and another device's real server ID → ack is own random `peer-<24 hex>`, distinct from supplied/other IDs, no `DEVICE_ID_IN_USE` oracle, no occupancy; A/B register and pair normally; mid-session re-register returns `ALREADY_REGISTERED` and identity/session unchanged. Browser/localStorage IDs only read from ack; secure-context waits for `/^peer-[0-9a-f]{24}$/` before asserting. |
| One-time code server-random, explicit short TTL, attempt limit, revoke, atomic concurrent reuse/replay, expiry | `protocol-security` test 3: format `XXXXXX-YY`, TTL 120000 ms explicit, `CANNOT_PAIR_SELF`, replace/revoke invalidates old codes, per-connection window (3 attempts) → `MAX_ATTEMPTS_REACHED`; two connections race same code → exactly 1 `short-code-verified`, loser `SHORT_CODE_USED`; replay `SHORT_CODE_USED`; short-TTL backend (1000 ms, max attempts=3) → two expired probes return `SHORT_CODE_EXPIRED` (fresh code then re-pairs); fresh code re-pairs with new session. Generated codes absent from server logs (afterAll assertion). |
| Per-submitted-code failure cap and burn semantics | `protocol-security` test 4 (`per-code-failure-limits`), max attempts=3: wrong/unknown sequence `SHORT_CODE_INVALID, SHORT_CODE_INVALID, MAX_ATTEMPTS_REACHED, MAX_ATTEMPTS_REACHED`; used-replay sequence `SHORT_CODE_USED, SHORT_CODE_USED, MAX_ATTEMPTS_REACHED, MAX_ATTEMPTS_REACHED`; expired sequence `SHORT_CODE_EXPIRED, SHORT_CODE_EXPIRED, MAX_ATTEMPTS_REACHED, MAX_ATTEMPTS_REACHED`; self-verification reaches `MAX_ATTEMPTS_REACHED` and subsequent valid verifier is denied. Attempts accumulate per submitted-code hash across connections; reaching `PAIRING_CODE_MAX_ATTEMPTS` removes/invalidates an active matching entry and burns the submitted hash; wrong guesses for unrelated code hashes do not invalidate an otherwise valid code; fresh code pairs. |
| Config fail-closed: PUBLIC_MODE vs trusted LAN, PUBLIC_MODE=false alone | `protocol-security` test 6 (`config-fail-closed`): backend with `PUBLIC_MODE=true`/unset + `TRUSTED_LAN_DISCOVERY=true` exits non-zero with config error and never listens; `PUBLIC_MODE=false` alone stays public (`discoveryEnabled=false`, `lan-connect` rejected); only both explicit flags enable discovery. Docs/config/Compose comments updated to same rule. |
| Relay idle pruning uses last activity, not creation time | `protocol-security` test 7 (`relay-idle-last-activity`): short idle TTL/prune interval, active transfer sends later chunks over TTL and survives (non-zero chunk kept); stale transfer with no activity pruned → `TRANSFER_NOT_FOUND`. Server tracks `lastActivityAt` updated on meta/chunk/sender lookup; prune compares `lastActivityAt`. |
| Bind both actual connections; prevent forged sources | `protocol-security` test 5: pair A/B; session ownership checked; wrong session `FORBIDDEN_SESSION`; wrong from `FORBIDDEN_SOURCE`; wrong to `FORBIDDEN_TARGET`; unpaired C real-session message `NOT_PAIRED`; no forwarding. LAN test same for `lan-connect` sessions. |
| P2P signaling and Relay text/file full lifecycle + control authorization | `protocol-security` test 5: offer/answer/ICE/peer-disconnect authorized; Relay text and bidirectional file transfers verified (SHA-256 equal); out-of-order chunk `INVALID_FORMAT`; non-owner chunk `FORBIDDEN_TRANSFER`; premature end `INCOMPLETE_TRANSFER`; cancel forwarded and removes transfer; post-cancel `TRANSFER_NOT_FOUND`. Browser tests additionally verify Relay sender SHA-256 declaration + receiver verification (`sha256Match: true`) and downloads byte/hash equality. |
| Disconnect/unpair/reconnect cleans both authorizations, old codes, transfers; frontend closes old RTC; partial transfer UI cleared | Browser public tests P2P and Relay: after Disconnect both sides disappear, channels `closed`, PCs `closed`; partial incoming P2P and Relay transfers are forced by dropping chunk frames, receiver item first shows non-zero percent/transferring, then after Disconnect becomes `Error` (P2P may show `File channel closed` or `Connection closed` depending on the mid-send race; Relay `Session closed`) with no transferring items remaining; sender P2P also Error; screenshots/annotations `p2p-partial-transfer-disconnect`, `relay-partial-transfer-disconnect`. Protocol test 5 also verifies old session/transfer/code cleanup and abrupt close. |
| No short-code logging | Server logger emits event labels/connection ID only; no code in logs/errors; UI/client logs message types only; probes redact short-code payloads; tests assert generated codes absent from server stdout/stderr and browser console; smoke script never prints code. |
| No IP/proxy-header trust | Server never reads `remoteAddress` or `X-Forwarded-*`; `secure-context` HTTPS proxy test probes spoofed `X-Forwarded-Host`/`X-Forwarded-Proto` and verifies app response unaffected; all identity/rate limiting keyed by connection/session. |
| Explicit-only trusted LAN discovery + original regression | `protocol-security` test 8: default public rejects `lan-connect`; LAN backend (explicit both flags) lists/broadcasts devices and clients (no IP fields), `lan-connect` creates session, forged messages rejected, disconnect/reconnect cleanup; original `secure-context-e2e.spec.ts` regression (LAN HTTP non-secure SHA fallback, localhost WebCrypto, trusted HTTPS + wss proxy with 101 upgrade probe and spoofed forwarded request) passes with explicit server env and updated server-ID/register readiness assertions. |
| A/B/C both modes, bidirectional file hashes, text/images, proxy wss + HTTP regression | Browser public tests A/B/C: P2P and Relay no-leak checks, short-code UI pairing, bidirectional text, inline pasted image equality, bidirectional files verified by downloaded bytes + SHA-256 (`file-transfer-*` annotations), disconnect/reconnect and partial-transfer cleanup; secure-context tests cover HTTP non-secure, localhost HTTP, trusted HTTPS+wss proxy. |
| UI/docs/config examples/dual-host steps/automated tests | Public-mode + TTL/attempt banner; live expiry countdown; pairing panel in both modes; incoming/outgoing partial transfers show Error on disconnect with accurate P2P error wording; `README.md` config table/conflict rule/per-submitted-code semantics/reverse proxy + Authelia guidance (outer access control vs app pairing)/Origin known limitation/loopback-only compose default/dual-host A/B/C checklist; `.env.example`; Compose env defaults/comments including relay idle/prune forwarding; contract v2.1; new/updated Playwright + smoke specs. |
| Build and CI | `npm run type-check` + `npm run build` PASS; full suite replicated with `CI=true` workers=1 retries=0 PASS (36/36); remote GitHub Actions runs `50734756556` (`367890364d`), `50735258700` (`4e39138`), and `50740498773` (`4d968dd`) all PASS for build + test. |

### Machine-readable test annotations (pushed by the specs)

- `protocol-security.spec.ts`: `public-mode-no-leak`, `server-assigned-device-ids`, `pairing-code-controls`, `per-code-failure-limits`, `session-authorization`, `config-fail-closed`, `relay-idle-last-activity`, `trusted-lan-discovery`.
- `public-browser-e2e.spec.ts`: `p2p-pairing`, `p2p-partial-transfer-disconnect`, `p2p-disconnect-reconnect`, `relay-pairing`, `relay-partial-transfer-disconnect`, `relay-disconnect-reconnect`, `image-sync-public-p2p`, `image-sync-public-relay`, `file-transfer-<fileName>` (4 files), plus 38 attached screenshots in report across all specs.
- `secure-context-e2e.spec.ts` (existing, preserved): `security-<env>`, `connection-<env>`, `image-sync-<env>`, `file-transfer-<fileName>`, `checksum-mismatch-<fileName>`, `https-proxy-upgrade`.

## 3. Screenshot manifest (preserved in Playwright HTML report)

Kept locally: `playwright-report/index.html` and 38 PNGs under `playwright-report/data/` (ignored by git, not deleted). The screenshots contain only local synthetic UI/test data; codes shown in the code-display captures are consumed/expired short-lived test codes and are not logged anywhere.

**Public browser acceptance (`public-browser-e2e.spec.ts`)**
1. `public-p2p-C-no-devices.png` — observer C in public P2P: scattered/disconnected, 0 devices.
2. `public-p2p-code-display.png` — B showing one-time code, TTL 120s hint/countdown, max 5 attempts.
3. `public-p2p-connected-A.png` — A connected to B via code, status/remote ID, empty discovery list.
4. `public-p2p-connected-B.png` — B connected to A, symmetric state.
5. `public-p2p-image-synced.png` — inline pasted synthetic image synchronized to remote, identical data URL.
6. `public-p2p-files-complete.png` — both directions of P2P files complete (downloads SHA-256 verified).
7. `public-p2p-disconnected.png` — A/B after Disconnect: disconnected, shared text disabled, old channels/PCs closed.
8. `public-p2p-reconnected.png` — new one-time code reconnected; new channels open, text and file hash verified.
9. `public-p2p-partial-transferring.png` — receiver showing in-progress partial P2P item at non-zero transferring percentage before disconnect.
10. `public-p2p-partial-disconnect.png` — same item after Disconnect shows `Error` (`Connection closed`), no percentage/transferring remains.
11. `public-relay-code-display.png` — Relay mode one-time code display/public notice.
12. `public-relay-connected-A.png` — Relay A paired with B (no client-list leak).
13. `public-relay-connected-B.png` — Relay B paired with A.
14. `public-relay-image-synced.png` — Relay inline image synced identically.
15. `public-relay-files-complete.png` — bidirectional Relay files complete (download SHA-256 + receiver event `sha256Match`).
16. `public-relay-disconnected.png` — Relay disconnect cleared both sides.
17. `public-relay-reconnected.png` — Relay re-pair with fresh code; text + file hash verified.
18. `public-relay-partial-transferring.png` — receiver showing partial Relay item transferring before disconnect.
19. `public-relay-partial-disconnect.png` — partial Relay item after Disconnect shows `Error` (`Session closed`), no percentage/transferring remains.

**Preserved explicit-LAN/HTTP/HTTPS regression (`secure-context-e2e.spec.ts`, env labels `lan-http`, `localhost`, `https`)**
20. `lan-http-insecure-notice.png` — non-secure HTTP notice + local SHA-256 fallback active.
21. `lan-http-discovery-connected.png` — explicit trusted-LAN discovery session connected.
22. `lan-http-discovery-image-synced.png` — image sync with local SHA fallback.
23. `lan-http-tampered.bin-checksum-error.png` — tampered P2P file rejected with visible checksum error.
24. `lan-http-after-disconnect.png` — disconnect cleanup in LAN HTTP env.
25. `lan-http-after-reconnect.png` — reconnect via explicit LAN discovery path.
26. `lan-http-short-code-connected.png` — short-code path under LAN HTTP non-secure origin.
27. `localhost-discovery-connected.png` — localhost WebCrypto control.
28. `localhost-discovery-image-synced.png` — image sync under WebCrypto.
29. `localhost-tampered.bin-checksum-error.png` — tamper rejection under WebCrypto.
30. `localhost-after-disconnect.png`
31. `localhost-after-reconnect.png`
32. `localhost-short-code-connected.png`
33. `https-discovery-connected.png` — trusted HTTPS + wss proxy connected.
34. `https-discovery-image-synced.png`
35. `https-tampered.bin-checksum-error.png`
36. `https-after-disconnect.png`
37. `https-after-reconnect.png`
38. `https-short-code-connected.png`

## 4. Dual-host acceptance steps

Detailed manual steps are in `README.md` → “Dual-host acceptance checklist (isolated lab + observer C)”. Summary: validate the current PR head on `feat/public-mode-pairing-security` (record `git rev-parse HEAD`; latest commits/CI in this report); use three clean profiles/devices A, B, C; verify public-default empty lists/no metadata/no ID interaction; attempt registration with known/supplied/real server IDs and confirm no oracle/squatting plus `ALREADY_REGISTERED` on mid-session re-register; verify conflicting `PUBLIC_MODE=true` + `TRUSTED_LAN_DISCOVERY=true` refuses startup while explicit both flags enables isolated discovery; exercise code TTL/per-submitted-code wrong/self/used/expired failure caps/burn/concurrent/replay controls; pair A/B and perform bidirectional text/image/file SHA-256 checks in both P2P and Relay; inject forged session/source/target/chunk messages and confirm rejection; disconnect during in-progress P2P and Relay transfers and confirm partial items become visible `Error` (P2P may be `File channel closed` or `Connection closed`; Relay `Session closed`) with no transferring percentage and old RTC/codes/transfers cleaned; reconnect with fresh codes; confirm default compose binds loopback only (LAN direct requires an explicit isolated override) and LAN-mode WS Origin is known-unvalidated; validate local trusted TLS proxy `wss` + HTTP fallback regression with spoofed proxy headers; then execute the cleanup checklist. Use synthetic data only, never production/real domains/other devices, and never merge/deploy as part of acceptance.

## 5. Limitations

- Pairing/session/transfer state is in-memory and single-process; multiple replicas need sticky sessions or shared storage (out of scope; no external state added).
- Explicit trusted-LAN discovery intentionally exposes device display names/IDs to peers on that LAN; it must be kept off on untrusted networks. Outer authentication/TLS is still required for remote exposure and is separate from app pairing.
- Relay text/files are authorized and size/sequence/SHA-256 checked at the app layer; over plain HTTP `ws://` transport is not encrypted (same as pre-existing plain-LAN support). Use trusted HTTPS/wss for confidentiality.
- No IP-based banning by design; rate limiting combines per-submitted-code failure counting (wrong/unknown, expired, already-used, self-pair, owner-unavailable; reaching the cap deletes an active matching entry and burns that submitted hash) with a per-connection sliding verification window. An attacker opening many connections gets separate per-connection windows and distinct wrong guesses hash to distinct counters; code entropy (30 random bits + checksum, short TTL, single use) plus outer edge access control bound abuse.
- Known limitation: WebSocket upgrades do not validate a WS Origin allowlist, including in explicit trusted-LAN discovery mode; cross-origin browser protections, unguessable one-time codes/session auth, and outer access control/TLS (covering `/signal`, `/ws`, and HTTP) are relied on. Trusted-LAN discovery must stay on isolated networks; no proxy header is ever trusted as identity.
- Local Chromium executable override was needed only because this workstation's Playwright browser cache did not match package 1.58.2; CI's `npx playwright install --with-deps chromium` uses bundled browsers. Node 26 was used locally; CI uses Node 20 per workflow and package `engines >=20`.
- Existing historical `shared-textbox-test-report.md` is retained as a pre-public-mode historical document with a note pointing here; current results are this report and HTML artifacts.

## 6. Cleanup checklist

- [x] Local test backends/proxies stopped: Playwright `beforeAll`/`afterAll` child servers and TLS proxy closed; no listeners left from this branch on test ports (verified after run).
- [x] Temporary `/tmp/ms-playwright` symlink dir removed; `/tmp/fastshare-smoke-server.log`, `/tmp/fastshare-build.log`, and temporary `.tmp-smoke.mjs` removed.
- [x] No unrelated local process killed (existing port-5173 process untouched; used `PLAYWRIGHT_PORT=5273`).
- [x] No short codes persisted in server logs, repo files, test annotations, or report; test code values were ephemeral in-memory and redacted from probe payloads.
- [x] No production systems, real domains, external devices, credentials, or deployment configuration changed; no merge/deploy performed.
- [x] Generated build output (`dist/`) and Playwright artifacts (`playwright-report/`, `test-results/`) remain gitignored local-only artifacts; screenshots/report preserved locally per task.
- [x] Git changes confined to the independent feature branch; PR opened for review only, not merged.

## 7. Outstanding

- PR review/merge/deployment intentionally not performed (per task/instruction). All review blockers from dispatch `ctx_68eea8848670` were addressed in `367890364d` with local and CI evidence; the second-round docs/config cleanup (accurate CI/coverage/limitations, compose relay env forwarding, loopback-only default binding) is on the same draft PR with no runtime logic changes. The coordination/outer-access-control policy for any real deployment (trusted users only, whole-site proxy auth including `/signal` and `/ws`, no anonymous public access, no proxy-header identity) is documented in README; no deployment was touched.
