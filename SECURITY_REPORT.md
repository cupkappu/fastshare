# FastShare Public-Mode Pairing & Session Security Report

**Date**: 2026-12-21
**Branch**: `feat/public-mode-pairing-security` (based on `origin/main` at `4ec0746`)
**PR**: https://github.com/cupkappu/fastshare/pull/3 (draft, open; commits `bf6367a` + `f9783c5`)
**Deployment**: none. Not merged. Not deployed. No production systems, real domains, or other devices were touched; all tests used isolated loopback servers, temporary local TLS certs, browser profiles, and synthetic data.

## 1. What changed

- **Server (`server/index.js`)**
  - Public mode is the default: no discovery/device broadcasts/client-list leaks, no peer metadata in registration responses, `discover`/`clients` return empty lists, and ID-based interaction is rejected (`NOT_PAIRED`).
  - One-time pairing codes generated with `crypto.randomInt`, short explicit TTL (`PAIRING_CODE_TTL_SECONDS`, default 120 s, 1–300 s), per-code and per-connection attempt limits (`PAIRING_CODE_MAX_ATTEMPTS`), sliding verify window, SHA-256-hash-only code storage, atomic consumption, replay tombstone hashes, revoke/expiry/self-pair rejections. Short code values are never logged or persisted in plaintext.
  - Successful pairing binds both actual WebSocket connections in a server-side session. `from`/`to`/`sessionId` are server-authoritative; every P2P signaling (`offer`/`answer`/`ice-candidate`/`peer-disconnect`) and every Relay message (`text`, `file-meta`, `file-chunk`, `file-end`, `file-cancel`, `peer-disconnect`) checks paired-session membership on both sides. Forged sources/targets/sessions return `FORBIDDEN_SOURCE` / `FORBIDDEN_TARGET` / `FORBIDDEN_SESSION` and are not forwarded.
  - Relay file lifecycle enforces unique transfer IDs per session, sender ownership, sequential chunks, declared total/bytes limits, complete end conditions, optional SHA-256 declaration agreement, and transfer clearing on cancel/disconnect/close.
  - `peer-disconnect`, socket close, pairing/reconnect clear both sides' sessions, active codes, and in-flight transfer maps.
  - Explicit-only trusted LAN discovery (`TRUSTED_LAN_DISCOVERY=true`; `PUBLIC_MODE=false` alone fails closed) restores list broadcasts and `lan-connect`, still creating server-authorized sessions. Default public mode rejects `lan-connect` with `DISCOVERY_DISABLED`.
  - No socket IP, `remoteAddress`, `X-Forwarded-*`, or proxy header is used for identity, authorization, or rate limits. No short-code logging; logs contain only event labels and internal connection IDs.
  - Bounded WebSocket payload (2 MiB), relay text/chunk/file limits, idle transfer pruning.
- **Frontend (`src/`)**
  - `signalClient`/`wsClient`: `hello` protocol v2 config, pairing-code requests, `pair-established`/`short-code-verified`, session-scoped signaling/relay sends, connection-state callbacks, timeouts.
  - `useP2P`: pairing session refs, TTL/config state, LAN explicit connect via `lan-connect`, session-membership checks on incoming offer/answer/ICE, old RTC/channels/text/file cleanup on disconnect, peer-disconnect, socket close, and RTC failure; no auto-pairing by cookie/ID.
  - `useWebSocket`: Relay pairing UI state, session-scoped text sending, peer disconnect/unpair cleanup, LAN explicit pairing, file-transfer session binding/reset.
  - `fileTransfer`: payload-unwrapped incoming messages, session/peer checks, sequential chunk validation, completeness checks, optional SHA-256 verification (computed by sender, verified by receiver, `CHECKSUM_MISMATCH` on failure), cancellation cleanup.
  - `App`/`PairingPanel`: public-mode banner, explicit TTL/attempt hints and live countdown, pairing panel in both Relay and P2P modes, connected-peer status, disconnect/unpair on both modes; mode switch unpairs the previous mode.
- **Docs/config/tests**
  - Updated `README.md` (public default, security layers: outer proxy auth including `/signal` and `/ws` vs application pairing, no proxy-header identity, config table, dual-host A/B/C acceptance checklist, limitations, cleanup), `CONNECTION_DIAGNOSIS.md`, `specs/001-webrtc-file-share/contracts/signaling-api.md` v2, `specs/.../spec.md` status note, historical test-report note, `.env.example`, `docker-compose*.yml`, `public/test-ws.html`, `test-signaling.cjs`, Playwright config (configurable test web port + optional local Chromium executable override).
  - Added `tests/e2e/protocol-security.spec.ts` (raw A/B/C protocol tests) and `tests/e2e/public-browser-e2e.spec.ts` (browser A/B/C acceptance with text/image/files/screenshots).
  - Updated existing Relay two-client test to pair via one-time code and assert public-mode empty device lists; existing P2P/shared/basic regressions preserved; existing secure-context HTTP/HTTPS/SHA regressions preserved with explicit `TRUSTED_LAN_DISCOVERY=true` server env.

## 2. Verification evidence

Local environment: macOS arm64, Node v26.5.0, npm 11.17.0. Local Chromium: system `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` (version 159.0.8154.108) passed via `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`; the local Playwright browser cache did not match package 1.58.2 and the browser download timed out. CI leaves this variable unset and runs `npx playwright install --with-deps chromium` per `.github/workflows/ci.yml`. Port 5173 was already occupied by an unrelated local project, so local runs used `PLAYWRIGHT_PORT=5273`; no unrelated process was killed.

| Check | Command | Result |
| --- | --- | --- |
| Server syntax | `node --check server/index.js` | PASS |
| Type check | `npm run type-check` (`tsc --noEmit`) | PASS |
| Build | `npm run build` (`tsc && vite build`) | PASS — `dist/index.html`, CSS, JS (`dist/assets/index-DJlHnIAj.js`, 214.82 kB / 65.99 kB gzip) |
| Full Playwright suite (CI-style env, workers=1) | `CI=true PLAYWRIGHT_PORT=5273 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npx playwright test --workers=1 --reporter=line,html` | **32 passed (1.5m)**; `test-results/.last-run.json` status `passed`, failedTests `[]`; HTML report `playwright-report/index.html` with 34 PNG attachments (4.1 MB) |
| Protocol/security A/B/C | `tests/e2e/protocol-security.spec.ts` (4 tests, serial) | PASS (8.0s standalone; also part of 32) |
| Browser public A/B/C | `tests/e2e/public-browser-e2e.spec.ts` (2 tests, serial) | PASS (P2P and Relay flows; screenshots + annotations) |
| Secure-context / HTTP / HTTPS+wss regression | `tests/e2e/secure-context-e2e.spec.ts` (3 envs, explicit LAN flag) | PASS (54.1s standalone; 3/3) |
| Shared/basic regressions | `basic.spec.ts` (7), `shared-textbox-relay.spec.ts` (7), `shared-textbox-p2p.spec.ts` (9) | PASS as part of 32 |
| Signaling/relay smoke script | `PORT=8459 HOST=127.0.0.1 node server/index.js` + `node test-signaling.cjs` | PASS — public default, empty discovery, code generated (format/TTL OK, value not logged), unpaired rejected `NOT_PAIRED`, pairing bound session, forged source `FORBIDDEN_SOURCE`, disconnect observed; server log scanned for `[A-Z2-7]{6}-[A-Z2-7]{2}` → none |
| Remote GitHub Actions CI (PR #3, run 50726317152) | `build` job (`npm ci`, `npm run type-check`, `npm run build`) + `test` job (`npm test`, Ubuntu/Node 20, parsed Chromium) | **build PASS (18s), test PASS (1m37s)**; `docker` job skipped by workflow because it only runs on pushes to main/develop. First CI run caught a missing `dist` build in protocol-security's readiness probe; fixed in `f9783c5` by building in `beforeAll` (reproduced locally with `dist` deleted: protocol 4 passed), rerun green. |

Test count breakdown: 7 basic + 4 protocol-security + 2 public-browser + 3 secure-context + 9 shared-p2p + 7 shared-relay = 32.

### Coverage matrix

| Requirement | Evidence |
| --- | --- |
| Public mode default; queries/broadcasts/registration responses leak no device metadata; no ID interaction | `protocol-security` test 1: A/B/C on `/signal` and `/ws`; hello flags, register ack excludes peer IDs/names, zero broadcasts, `discover`/`clients` empty, unpaired offer/answer/ICE/text/file-meta/chunk/end/peer-disconnect → `NOT_PAIRED`, `lan-connect` → `DISCOVERY_DISABLED`. Browser tests assert C sees 0 device/client items, no peer names/IDs/events in C's observed WebSocket messages before/after A/B pair. |
| One-time code server-random, explicit short TTL, attempt limit, revoke, atomic concurrent reuse/replay, expiry | `protocol-security` test 2: format `XXXXXX-YY`, TTL 120000 ms explicit, `CANNOT_PAIR_SELF`, replace/revoke invalidates old codes, per-connection limit 3 → `MAX_ATTEMPTS_REACHED`; two connections race same code → exactly 1 `short-code-verified`, loser `SHORT_CODE_USED`; replay `SHORT_CODE_USED`; short-TTL backend (1000 ms) → `SHORT_CODE_EXPIRED` then `SHORT_CODE_INVALID`; fresh code re-pairs with new session. Generated codes absent from server logs (afterAll assertion). |
| Bind both actual connections; prevent forged sources | `protocol-security` test 3: pair A/B; session ownership checked; wrong session `FORBIDDEN_SESSION`; wrong from `FORBIDDEN_SOURCE`; wrong to `FORBIDDEN_TARGET`; unpaired C real-session message `NOT_PAIRED`; no forwarding. LAN test same for `lan-connect` sessions. |
| P2P signaling and Relay text/file full lifecycle + control authorization | `protocol-security` test 3: offer/answer/ICE/peer-disconnect authorized; Relay text and bidirectional file transfers verified (SHA-256 equal); out-of-order chunk `INVALID_FORMAT`; non-owner chunk `FORBIDDEN_TRANSFER`; premature end `INCOMPLETE_TRANSFER`; cancel forwarded and removes transfer; post-cancel `TRANSFER_NOT_FOUND`. Browser tests additionally verify Relay sender SHA-256 declaration + receiver verification (`sha256Match: true`) and downloads byte/hash equality. |
| Disconnect/unpair/reconnect cleans both authorizations, old codes, transfers; frontend closes old RTC | `protocol-security` test 3: peer-disconnect clears both; old session `NOT_PAIRED`/`FORBIDDEN_SESSION` after reconnect; old transfer `TRANSFER_NOT_FOUND`; replay old code `SHORT_CODE_USED`; abrupt socket close notifies peer `peer-disconnected` and clears; owner close clears pending code (`SHORT_CODE_INVALID`). Browser tests: after Disconnect both sides disappear, channels `closed`, PCs `closed`; reconnected flow shows old PCs closed + new connected PC/open control/file/text channels; pending/in-flight state cleared; Relay session cleared and re-paired with new code. |
| No short-code logging | Server logger emits event labels/connection ID only; no code in logs/errors; UI/client logs message types only; probes redact short-code payloads; tests assert generated codes absent from server stdout/stderr and browser console; smoke script never prints code. |
| No IP/proxy-header trust | Server never reads `remoteAddress` or `X-Forwarded-*`; `secure-context` HTTPS proxy test probes spoofed `X-Forwarded-Host`/`X-Forwarded-Proto` and verifies app response unaffected; all identity/rate limiting keyed by connection/session. |
| Explicit-only trusted LAN discovery + original regression | `protocol-security` test 4: default public rejects `lan-connect`; LAN backend (explicit flag) lists/broadcasts devices and clients (no IP fields), `lan-connect` creates session, forged messages rejected, disconnect/reconnect cleanup; original `secure-context-e2e.spec.ts` regression (LAN HTTP non-secure SHA fallback, localhost WebCrypto, trusted HTTPS + wss proxy with 101 upgrade probe and spoofed forwarded request) passes with explicit server env. |
| A/B/C both modes, bidirectional file hashes, text/images, proxy wss + HTTP regression | Browser public tests A/B/C: P2P and Relay no-leak checks, short-code UI pairing, bidirectional text, inline pasted image equality, bidirectional files verified by downloaded bytes + SHA-256 (`file-transfer-*` annotations), disconnect/reconnect; secure-context tests cover HTTP non-secure, localhost HTTP, trusted HTTPS+wss proxy. |
| UI/docs/config examples/dual-host steps/automated tests | Public-mode + TTL/attempt banner; live expiry countdown; pairing panel in both modes; `README.md` config table/reverse proxy + Authelia guidance (outer access control vs app pairing), dual-host A/B/C checklist; `.env.example`; Compose env defaults; contract v2; new/updated Playwright specs. |
| Build and CI | `npm run type-check` + `npm run build` PASS; full suite replicated with `CI=true` workers=1 PASS (32/32); remote GitHub Actions build + test jobs PASS (run 50726317152); `.github/workflows/ci.yml` untouched and uses same `npm ci`, type-check, build, Playwright install/test steps. |

### Machine-readable test annotations (pushed by the specs)

- `protocol-security.spec.ts`: `public-mode-no-leak`, `pairing-code-controls`, `session-authorization`, `trusted-lan-discovery`.
- `public-browser-e2e.spec.ts`: `p2p-pairing`, `p2p-disconnect-reconnect`, `relay-pairing`, `relay-disconnect-reconnect`, `image-sync-public-p2p`, `image-sync-public-relay`, `file-transfer-<fileName>` (4 files), plus 34 attached screenshots.
- `secure-context-e2e.spec.ts` (existing, preserved): `security-<env>`, `connection-<env>`, `image-sync-<env>`, `file-transfer-<fileName>`, `checksum-mismatch-<fileName>`, `https-proxy-upgrade`.

## 3. Screenshot manifest (preserved in Playwright HTML report)

Kept locally: `playwright-report/index.html` and 34 PNGs under `playwright-report/data/` (ignored by git, not deleted). The screenshots contain only local synthetic UI/test data; codes shown in the two code-display captures are consumed/expired short-lived test codes and are not logged anywhere.

**Public browser acceptance (`public-browser-e2e.spec.ts`)**
1. `public-p2p-C-no-devices.png` — observer C in public P2P: scattered/disconnected, 0 devices.
2. `public-p2p-code-display.png` — B showing one-time code, TTL 120s hint/countdown, max 5 attempts.
3. `public-p2p-connected-A.png` — A connected to B via code, status/remote ID, empty discovery list.
4. `public-p2p-connected-B.png` — B connected to A, symmetric state.
5. `public-p2p-image-synced.png` — inline pasted synthetic image synchronized to remote, identical data URL.
6. `public-p2p-files-complete.png` — both directions of P2P files complete (downloads SHA-256 verified).
7. `public-p2p-disconnected.png` — A/B after Disconnect: disconnected, shared text disabled, old channels/PCs closed.
8. `public-p2p-reconnected.png` — new one-time code reconnected; new channels open, text and file hash verified.
9. `public-relay-code-display.png` — Relay mode one-time code display/public notice.
10. `public-relay-connected-A.png` — Relay A paired with B (no client-list leak).
11. `public-relay-connected-B.png` — Relay B paired with A.
12. `public-relay-image-synced.png` — Relay inline image synced identically.
13. `public-relay-files-complete.png` — bidirectional Relay files complete (download SHA-256 + receiver event `sha256Match`).
14. `public-relay-disconnected.png` — Relay disconnect cleared both sides.
15. `public-relay-reconnected.png` — Relay re-pair with fresh code; text + file hash verified.

**Preserved explicit-LAN/HTTP/HTTPS regression (`secure-context-e2e.spec.ts`, env labels `lan-http`, `localhost`, `https`)**
16. `lan-http-insecure-notice.png` — non-secure HTTP notice + local SHA-256 fallback active.
17. `lan-http-discovery-connected.png` — explicit trusted-LAN discovery session connected.
18. `lan-http-discovery-image-synced.png` — image sync with local SHA fallback.
19. `lan-http-tampered.bin-checksum-error.png` — tampered P2P file rejected with visible checksum error.
20. `lan-http-after-disconnect.png` — disconnect cleanup in LAN HTTP env.
21. `lan-http-after-reconnect.png` — reconnect via explicit LAN discovery path.
22. `lan-http-short-code-connected.png` — short-code path under LAN HTTP non-secure origin.
23. `localhost-discovery-connected.png` — localhost WebCrypto control.
24. `localhost-discovery-image-synced.png` — image sync under WebCrypto.
25. `localhost-tampered.bin-checksum-error.png` — tamper rejection under WebCrypto.
26. `localhost-after-disconnect.png`
27. `localhost-after-reconnect.png`
28. `localhost-short-code-connected.png`
29. `https-discovery-connected.png` — trusted HTTPS + wss proxy connected.
30. `https-discovery-image-synced.png`
31. `https-tampered.bin-checksum-error.png`
32. `https-after-disconnect.png`
33. `https-after-reconnect.png`
34. `https-short-code-connected.png`

## 4. Dual-host acceptance steps

Detailed manual steps are in `README.md` → “Dual-host acceptance checklist (isolated lab + observer C)”. Summary: run an isolated local server on this branch; use three clean profiles/devices A, B, C; verify public-default empty lists/no metadata/no ID interaction; exercise code TTL/attempt/expiry/concurrent/replay controls; pair A/B and perform bidirectional text/image/file SHA-256 checks in both P2P and Relay; inject forged session/source/target/chunk messages and confirm rejection; disconnect/reconnect and confirm old RTC/codes/transfers cleaned; separately boot an explicit `PUBLIC_MODE=false TRUSTED_LAN_DISCOVERY=true` lab server to verify discovery-only opt-in; validate local trusted TLS proxy `wss` + HTTP fallback regression with spoofed proxy headers; then execute the cleanup checklist. Use synthetic data only, never production/real domains/other devices, and never merge/deploy as part of acceptance.

## 5. Limitations

- Pairing/session/transfer state is in-memory and single-process; multiple replicas need sticky sessions or shared storage (out of scope; no external state added).
- No IP-based banning by design; attempt limits are per connection and per code. An attacker opening many connections gets independent windows; code entropy (30 random bits + checksum, short TTL, single use) plus outer edge access control bound abuse.
- Explicit trusted-LAN discovery intentionally exposes device display names/IDs to peers on that LAN; it must be kept off on untrusted networks. Outer authentication/TLS is still required for remote exposure and is separate from app pairing.
- Relay text/files are authorized and size/sequence/SHA-256 checked at the app layer; over plain HTTP `ws://` transport is not encrypted (same as pre-existing plain-LAN support). Use trusted HTTPS/wss for confidentiality.
- WebRTC file transfers still depend on STUN/ICE connectivity; no TURN added.
- Local Chromium executable override was needed only because this workstation's Playwright browser cache did not match package 1.58.2; CI's `npx playwright install --with-deps chromium` uses bundled browsers. Node 26 was used locally; CI uses Node 20 per workflow and package `engines >=20`.
- Existing historical `shared-textbox-test-report.md` is retained as a pre-public-mode historical document with a note pointing here; current results are this report and HTML artifacts.

## 6. Cleanup checklist

- [x] Local test backends/proxies stopped: Playwright `beforeAll`/`afterAll` child servers and TLS proxy closed; no listeners left from this branch on test ports (verified after run).
- [x] Temporary TLS cert directory removed by `secure-context-e2e.spec.ts` `afterAll`.
- [x] Temporary `/tmp/ms-playwright` symlink dir removed; `/tmp/fastshare-smoke-server.log` and temporary `.tmp-smoke.mjs` removed.
- [x] No unrelated local process killed (existing port-5173 process untouched; used `PLAYWRIGHT_PORT=5273`).
- [x] No short codes persisted in server logs, repo files, test annotations, or report; test code values were ephemeral in-memory and redacted from probe payloads.
- [x] No production systems, real domains, external devices, credentials, or deployment configuration changed; no merge/deploy performed.
- [x] Generated build output (`dist/`) and Playwright artifacts (`playwright-report/`, `test-results/`) remain gitignored local-only artifacts; screenshots/report preserved locally per task.
- [x] Git changes confined to the independent feature branch; PR opened for review only, not merged.

## 7. Outstanding

- PR review/merge/deployment intentionally not performed (per task/instruction). The coordination/outer-access-control policy for any real deployment (trusted users only, whole-site proxy auth including `/signal` and `/ws`, no anonymous public access, no proxy-header identity) is documented in README; no deployment was touched.
