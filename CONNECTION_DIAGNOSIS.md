# FastShare 连接问题诊断

## 连接失败 / 一直 Connecting

### 1. 信令与中转服务器未运行

应用在同一个端口（默认 `8459`）提供静态页面、P2P 信令 `/signal` 和 Relay `/ws`（或根路径 `/`）。

```bash
# 检查服务器进程
ps aux | grep "node.*server"

# 检查端口
lsof -i :8459

# 启动
npm run server
# 或同时启动 Vite + 服务器
npm run dev:all
```

### 2. 端口被占用

```bash
lsof -i :8459
# 换端口启动（Vite 代理默认指向 127.0.0.1:8459，若换端口需同步调整 vite.config.js）
PORT=8460 npm run server
```

本地 Playwright 测试若遇到 `5173` 或 `8459` 被其他程序占用，可指定测试 Web 端口：
`PLAYWRIGHT_PORT=5273 npm test`（不要终止不属于本项目的进程）。

### 3. 防火墙 / 局域网访问

- macOS：系统设置 → 网络 → 防火墙，允许 Node.js 接受连接。
- 仅在可信局域网需要旧式设备发现时，显式同时设置 `PUBLIC_MODE=false TRUSTED_LAN_DISCOVERY=true`；该模式下设备列表才会出现。`PUBLIC_MODE=true`（或未设置）与 `TRUSTED_LAN_DISCOVERY=true` 同时存在视为配置冲突，服务端拒绝启动（fail-closed）；仅 `PUBLIC_MODE=false` 仍保持公网模式。公网/默认模式下列表为空是预期行为，必须使用一次性配对码。WS Upgrade 目前不校验 Origin，可信 LAN 发现只能在隔离可信网络使用并依赖外层访问控制。

### 4. WebSocket URL 与可信反代

- 前端按浏览器当前 origin 同源连接：HTTPS 页面使用 `wss://<当前主机>/signal`，HTTP 页面使用 `ws://<当前主机>/signal`；Relay 在开发端口 5173 使用 `/ws`，生产服务使用根路径 `/`。
- 可信反代（Caddy/Nginx）终止 TLS 时，必须同时转发 HTTP 与 `/signal`、`/ws` 的 WebSocket Upgrade 到 `http://127.0.0.1:8459`。
- 对公网/非可信网络部署时，外层必须保留整站访问控制（例如 Caddy + Authelia 覆盖整站，包括 `/signal` 和 `/ws`，仅受信用户），不能开放匿名公网访问。外层访问控制与应用内一次性配对码是两层独立防线：不得移除/绕过外层，也不能把 `X-Forwarded-User`、`X-Forwarded-For`、`X-Forwarded-Proto` 等代理头当作身份。FastShare 服务端不依赖 IP 或任何代理头做授权/限速。
- 默认 `docker-compose.yml` 仅发布 `127.0.0.1:${PORT:-8459}:8459`（供上述反代使用）；隔离可信 LAN 直连需用本地 compose override 显式改为 `0.0.0.0:${PORT:-8459}:8459`，或使用按要求仅用于 LAN 实验的 `docker-compose.test-p2p.yml`。WS Upgrade（包括显式 trusted LAN 模式）不校验 Origin，是已知限制。

### 5. 非安全 HTTP 上下文

- 非 localhost 的 HTTP 页面不是安全上下文，浏览器不提供 `crypto.subtle`。FastShare 会显示非阻断提示，并使用本地打包的 `@noble/hashes` 计算相同 SHA-256 校验和；文件传输与校验仍完整执行。
- `http://localhost` 与 HTTPS 使用 WebCrypto。建议生产经可信 HTTPS 反代访问。
- 容器健康检查请访问 IPv4 回环 `http://127.0.0.1:8459/`，避免 `localhost` 解析到 `::1`。

## 配对码与配对流程

### 公网模式（默认）

- 默认 `PUBLIC_MODE=true`、`TRUSTED_LAN_DISCOVERY=false`：不广播、不列出设备/客户端、注册响应不含其他设备元数据，且不能凭 deviceId/clientId 直接发消息或建立会话。
- 服务端在注册时分配不可猜测的随机 `deviceId`（`peer-<随机>`），忽略客户端提交的 `deviceId`；不返回 `DEVICE_ID_IN_USE`，不能被未配对连接用于探测已知 ID 或抢占占位。同一连接只能注册一次，会话中再次注册返回 `ALREADY_REGISTERED`，不会切换身份或破坏现有会话。
- 双方必须通过服务端一次性配对码配对：
  - 配对码由服务端 `crypto.randomInt` 生成，格式 `XXXXXX-YY`。
  - 服务端默认 TTL 120 秒（`PAIRING_CODE_TTL_SECONDS`，限制 1–300 秒），UI 明确显示剩余有效秒数。
  - 每连接滑动窗口上限统计所有验证请求；每码失败上限（默认 5，`PAIRING_CODE_MAX_ATTEMPTS`）按提交码哈希累计错误/不存在、过期、已用、验证自己、对方不可用等失败，达到上限立即作废旧码并烧毁该提交码哈希（有效期内返回 `MAX_ATTEMPTS_REACHED`）；针对其他错误码的猜测不会作废有效码。
  - 只存 SHA-256 哈希，服务端/前端都不记录短码；一次消费后写入短期已用哈希防止并发/重放。
  - 配对成功后会话绑定双方实际 WebSocket 连接，后续 `offer`/`answer`/`ice-candidate`/文本/文件各阶段都校验会话归属与来源。
  - 配对码仅在成功消费时删除活动项，并发第二个请求得到 `SHORT_CODE_USED`；断开、关闭、重连或超时清理双方会话、旧活动码、已用哈希及在途 Relay 传输。

### 常见错误码

| 错误码 | 原因/处理 |
| --- | --- |
| `INVALID_FORMAT` | 消息格式/字段范围不合法 |
| `NOT_REGISTERED` | 当前连接尚未发送 `register` |
| `NOT_PAIRED` | 未配对或配对已失效/断开；需要新的配对码 |
| `SHORT_CODE_INVALID` | 配对码错误、已撤销或已过期清理 |
| `SHORT_CODE_EXPIRED` | 超过明确 TTL，重新生成新码 |
| `SHORT_CODE_USED` | 已被消费/并发竞争失败/重放 |
| `MAX_ATTEMPTS_REACHED` | 超过每连接/每码尝试上限（该码已作废/提交码哈希已烧毁，稍后或重新生成配对） |
| `CANNOT_PAIR_SELF` | 不能验证自己生成的配对码 |
| `ALREADY_PAIRED` | 当前连接已有会话，先断开再生成新码 |
| `FORBIDDEN_SOURCE` / `FORBIDDEN_TARGET` / `FORBIDDEN_SESSION` | 伪造来源/目标或会话归属不匹配，消息不会转发 |
| `DISCOVERY_DISABLED` | 公网默认模式禁用 `lan-connect`/发现；仅在可信 LAN 显式启用 |
| `PAIRING_UNAVAILABLE` | 目标不可配对/忙 |
| `TRANSFER_NOT_FOUND` / `FORBIDDEN_TRANSFER` / `INCOMPLETE_TRANSFER` | Relay 文件生命周期越权、乱序、不完整或已清理 |
| `ALREADY_REGISTERED` | 同一连接重复注册；身份由服务端固定分配，不能中途更换 |

### 常见问题

**Q: 两个浏览器窗口看不到对方？**
A: 这是公网默认模式的安全预期（不广播设备）。请使用 "Generate Short Code" / "Enter Code" 配对；若确需可信 LAN 发现，仅在隔离可信网络显式设置 `PUBLIC_MODE=false TRUSTED_LAN_DISCOVERY=true`。

**Q: 能看到配对码但输入后连接失败？**
A: 检查是否超过 TTL（UI 倒计时）、是否输错被限尝试、是否在另一个窗口已先验证（一次性码并发只允许一个成功）、是否已点击 Revoke/断开。生成新码后重试。

**Q: 断开后重连发现旧码/旧会话不能用？**
A: 预期行为：服务端与前端都会清理双方授权、旧码、在途 Relay 传输并关闭旧 RTC/DataChannel；重连请生成新的配对码。断线时接收端/发送端进行中的 P2P 和 Relay 传输都会明确显示为 Error（不再停留在 transferring 百分比）。

**Q: 切换 Relay/P2P 模式后为什么要重新配对？**
A: 切换模式会解除当前模式会话并清理其授权/传输，避免跨端点残留授权；这是预期的安全清理。

## 测试与日志

```bash
# 协议/安全三端 A/B/C 测试（隔离本机合成数据）
PLAYWRIGHT_PORT=5273 npx playwright test tests/e2e/protocol-security.spec.ts
# 浏览器双模式验收（截图/哈希证据）
PLAYWRIGHT_PORT=5273 npx playwright test tests/e2e/public-browser-e2e.spec.ts
# 原有回归（HTTP/HTTPS 代理、wss、SHA 回退、LAN 显式启用）
PLAYWRIGHT_PORT=5273 npx playwright test tests/e2e/secure-context-e2e.spec.ts
# 信令/中转冒烟测试（不打印短码）
node test-signaling.cjs
```

- 服务端日志只记录事件类型/内部连接编号，不记录短码、不依赖 IP/代理头。测试断言生成过的所有短码均不出现在服务端输出与浏览器日志中。
- Relay 传输空闲清理按最后 meta/chunk 活动时间计算（不是创建时间），>5 分钟活跃的传输不会被误清；新增 `RELAY_TRANSFER_IDLE_TTL_SECONDS` 与 `TRANSFER_PRUNE_INTERVAL_MS` 可调。
- 公网/默认模式配置冲突（`PUBLIC_MODE=true` + `TRUSTED_LAN_DISCOVERY=true`）时服务端拒绝启动并只报告配置错误，不进入监听。
- 测试只使用本机 `127.0.0.1`/临时端口、本地测试证书（`openssl` 临时生成）和合成数据，不访问真实域名、生产系统或其他设备。

## 联系支持 / 证据清单

汇报问题时请提供：
1. 脱敏后的浏览器控制台日志（不要包含配对码）
2. 服务端日志（`cat /tmp/server.log` 或终端输出，确认无短码）
3. 操作系统、浏览器版本、运行模式（公网默认 / 显式可信 LAN）
4. 复现步骤与是否经过可信反代（不要提供生产凭据或真实域名）
