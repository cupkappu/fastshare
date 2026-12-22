# Feature Specification: WebRTC 文件共享工具

**Feature Branch**: `001-webrtc-file-share`
**Created**: 2026 年 3 月 19 日
**Status**: Draft
**Input**: 用户描述：一个支持本地 webrtc 和远程连入的类似 localsend 的软件，支持不在一个 wifi 的时候通过输入短码自动连接，而短码存储在 cookie 里面，默认连入

> **Status note (v2 security hardening + Phase 1 TTL/QR/resume + Phase 2 same-account header identity)**: The original discovery/cookie auto-connect draft below is superseded by `contracts/signaling-api.md` v2.5 and `README.md`: public mode is the default (no discovery/broadcast/ID interaction); pairing uses server-issued one-time codes with short TTL (T1, codes/QR only), attempt limits, and connection-bound sessions; active sessions have no TTL (T2); reconnect grace (T3, `DISCONNECT_GRACE_SECONDS`) starts only after both peers disconnect and is paired with hashed one-time rotating resume tokens (`resume-session`/`pair-resumed`/`peer-resumed`); relay transfer idle TTL (T4) only prunes idle transfers; QR pairing uses the local `#pair=<CODE>&mode=p2p|relay` fragment (scanner switches to the encoded endpoint before auto-submit; wrong-endpoint attempts do not burn codes) with manual fallback; QR flow clears existing mode session tokens before auto-resume/pairing; failed verification from a waiting client preserves its waiting session/tokens (abandoned only on success or explicit unpair); transient P2P transport loss uses `transport-lost` waiting without revoking session/tokens; cookie auto-reconnect is removed; trusted LAN discovery is explicit opt-in only. Phase 2 adds opt-in `IDENTITY_MODE=header` + `PROXY_TOKEN` (`X-FastShare-Proxy-Token` + single sane `Remote-User` at the WebSocket handshake only): authenticated connections are grouped by exact account, see only same-account online devices (self excluded), and click-to-connect via `account-connect` (no automatic pairing); anonymous/untrusted connections fail closed (empty lists, code/QR only). Per-account device/session caps and discovery/presence rate limits apply; explicit unpair revokes immediately; Phase 1 TTL/grace/resume/QR/public-mode behavior is preserved. Caddy changes remain ops-staged (not applied here); no production/Caddy/real-domain/secret changes are committed.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 局域网内设备发现与文件传输 (Priority: P1)

用户在同一个 WiFi 网络下打开应用，应用自动发现周围的其他设备，用户可以选择设备并发送文件。

**Why this priority**: 这是核心功能，提供类似 LocalSend 的基础局域网文件传输能力，是 MVP 的必要条件。

**Independent Test**: 两台设备连接同一 WiFi，打开应用后可互相看到，选择文件后能成功传输到对方设备。

**Acceptance Scenarios**:

1. **Given** 两台设备在同一 WiFi 网络下，**When** 用户打开应用，**Then** 应用自动显示可用的接收设备列表
2. **Given** 用户已选择接收设备，**When** 用户选择文件并点击发送，**Then** 文件成功传输到接收设备
3. **Given** 接收设备收到文件传输请求，**When** 用户确认接收，**Then** 文件保存到接收设备的默认下载目录

---

### User Story 2 - 远程设备通过短码连接 (Priority: P2)

当设备不在同一 WiFi 网络时，发送方可以通过输入短码来连接到远程接收设备，短码存储在发送方设备的浏览器 cookie 中，下次自动连接。

**Why this priority**: 这是区别于 LocalSend 的核心差异化功能，解决跨网络文件传输的痛点，无需依赖第三方服务器中转。

**Independent Test**: 两台设备在不同网络环境下，发送方输入接收方提供的短码后建立连接，成功传输文件；关闭页面后重新打开，自动连接之前保存的设备。

**Acceptance Scenarios**:

1. **Given** 两台设备在不同网络下，**When** 接收方生成并展示短码，发送方输入该短码，**Then** 两台设备成功建立 WebRTC 连接
2. **Given** 用户已通过短码连接过某设备，**When** 用户再次打开应用，**Then** 应用自动从 cookie 读取短码并尝试连接该设备
3. **Given** cookie 中存在多个短码记录，**When** 应用启动，**Then** 自动尝试连接最近一次使用的设备

---

### User Story 3 - 短码生成与管理 (Priority: P3)

接收方设备可以生成一个短码供其他设备连接，短码有时效性，可以手动刷新或撤销。

**Why this priority**: 提供安全的远程连接机制，确保只有获得短码的设备才能连接，保护用户隐私。

**Independent Test**: 接收方生成短码后，其他设备可使用该短码连接；短码过期或撤销后，无法再建立新连接。

**Acceptance Scenarios**:

1. **Given** 用户作为接收方，**When** 用户点击生成短码，**Then** 显示一个易读的短码（如 6 位数字或字母组合）
2. **Given** 短码已生成，**When** 短码超过有效期，**Then** 短码自动失效，新连接请求被拒绝
3. **Given** 短码有效期内，**When** 用户手动撤销短码，**Then** 短码立即失效，已建立的连接不受影响

---

### Edge Cases

- 当短码输入错误时，系统提示"无效短码"并允许用户重新输入
- 当 WebRTC 连接失败时（如防火墙阻挡），系统提示连接失败并提供重试选项
- 当文件传输过程中网络中断，系统支持断点续传或提示传输失败
- 当 cookie 被清除后，系统不再自动连接之前的设备，用户需要重新输入短码
- 当多个设备同时使用同一短码尝试连接时，接收方可以看到所有请求并选择接受哪些连接
- 当设备处于休眠状态时，重新唤醒后自动尝试恢复之前的连接

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: 系统必须支持在局域网内自动发现其他可用设备
- **FR-002**: 系统必须支持通过 WebRTC 建立点对点连接进行文件传输
- **FR-003**: 系统必须支持接收方生成用于远程连接的短码
- **FR-004**: 系统必须支持发送方通过输入短码连接到远程设备
- **FR-005**: 系统必须将用户输入过的短码存储在浏览器 cookie 中
- **FR-006**: 系统必须在启动时自动从 cookie 读取短码并尝试连接
- **FR-007**: 用户必须能够选择要传输的文件（支持单文件和多文件）
- **FR-008**: 接收方必须能够确认或拒绝收到的文件传输请求
- **FR-009**: 系统必须显示文件传输进度
- **FR-010**: 短码必须具有时效性，过期后自动失效
- **FR-011**: 用户必须能够手动刷新或撤销已生成的短码
- **FR-012**: 系统必须支持在连接失败时提供清晰的错误提示

### Key Entities

- **设备**: 代表一个运行该应用的客户端，具有唯一标识符和连接状态
- **短码**: 用于远程设备连接的临时凭证，包含码值、有效期、生成时间、使用状态
- **文件传输会话**: 代表一次文件传输过程，包含发送方、接收方、文件列表、传输状态、进度信息
- **连接**: 代表两个设备之间的 WebRTC 连接，包含连接状态、建立时间、最后活动时间

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 用户在局域网内打开应用后 3 秒内看到可用设备列表
- **SC-002**: 文件传输速度达到本地网络带宽的 80% 以上
- **SC-003**: 95% 的用户能够在首次使用时成功通过短码建立远程连接
- **SC-004**: 用户在清除 cookie 前，每次打开应用都能自动连接到之前保存的设备（成功率 90% 以上）
- **SC-005**: 短码长度不超过 8 个字符，用户可在 10 秒内完成输入
- **SC-006**: 文件传输过程中网络中断后，80% 的情况下支持断点续传
