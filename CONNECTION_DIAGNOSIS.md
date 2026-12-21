# FastShare 连接问题诊断

## 问题：Failed to connect to server

### 可能原因和解决方案

#### 1. 信令服务器未运行

**检查方法**:
```bash
# 检查服务器进程
ps aux | grep "node.*server"

# 或者检查端口
lsof -i :8459
```

**解决方法**:
```bash
cd /Users/kifuko/dev/03-toy-softwares/fastshare
npm run server
```

#### 2. 端口被占用

**检查方法**:
```bash
lsof -i :8459
```

**解决方法**:
```bash
# 杀掉占用端口的进程
kill -9 <PID>

# 或者使用其他端口
PORT=8460 npm run server
```

#### 3. 防火墙阻止

**macOS**:
- 系统偏好设置 → 安全性与隐私 → 防火墙
- 允许 Node.js 接受传入连接

#### 4. WebSocket URL 错误

应用按浏览器当前 origin 同源连接信令路径 `/signal`：
1. HTTPS 页面：`wss://<当前主机名>/signal`
2. HTTP 页面：`ws://<当前主机名>/signal`
3. 经可信反代（如 Caddy）终止 TLS 时，由反代把 `/signal` 上的 WebSocket Upgrade 转发到 `http://127.0.0.1:8459`

#### 5. 浏览器限制

某些浏览器可能阻止非 HTTPS 的 WebSocket 连接。

**解决方法**:
- 使用 Chrome/Chromium 浏览器
- 或使用 HTTPS（需要配置 SSL）

## 测试工具

### 1. 使用测试页面

访问：http://localhost:5173/test-ws.html

点击 "Connect" 按钮测试连接。

### 2. 使用命令行测试

```bash
# 运行信令服务器测试
node test-signaling.cjs
```

### 3. 查看日志

```bash
# 查看服务器日志
cat /tmp/server.log

# 查看 Vite 日志
cat /tmp/vite.log
```

## 快速修复步骤

1. **停止所有服务**:
   ```bash
   pkill -f "vite|node.*server"
   ```

2. **清理并重启**:
   ```bash
   cd /Users/kifuko/dev/03-toy-softwares/fastshare
   npm run dev:all
   ```

3. **测试连接**:
   - 打开 http://localhost:5173
   - 查看连接状态指示器
   - 绿色 = 已连接
   - 黄色 = 连接中
   - 红色 = 未连接

## 常见问题

### Q: 看到 "Connecting..." 一直转圈

**A**: 信令服务器可能未运行。执行 `npm run server` 启动。

### Q: 看到 "Disconnected" 红色状态

**A**: 连接失败。检查：
1. 服务器是否运行
2. 端口 8459 是否可用
3. 防火墙设置

### Q: 两个浏览器窗口看不到对方

**A**: 
1. 确保两个窗口都连接到同一个信令服务器
2. 检查连接状态是否为绿色 "Connected"
3. 尝试刷新页面

### Q: 短码连接失败

**A**:
1. 确保短码未过期（10 分钟）
2. 短码区分大小写
3. 确保输入正确的格式（6 位数字或 XXXXXX-YY）

## 联系支持

如果以上方法都不奏效，请提供：
1. 浏览器控制台日志
2. 服务器日志 (`cat /tmp/server.log`)
3. 操作系统版本
4. 浏览器版本

## HTTP 非安全上下文与 HTTPS 反代

- 非 localhost 的 HTTP 页面属于非安全上下文，浏览器不会提供 `crypto.subtle`。FastShare 会显示非阻断提示，并使用本地打包的 `@noble/hashes` 计算相同的 SHA-256 校验和；HTTP 仍可用于文件传输。
- 推荐由可信反向代理（Caddy/Nginx）终止 TLS，并将同源 HTTP 与 WebSocket Upgrade（`/` 和 `/signal`）转发到 `127.0.0.1:8459`。前端依据浏览器 origin 生成 `ws://`/`wss://`，不硬编码内网地址或域名，也不信任客户端自带的 `X-Forwarded-*` 头。
- 容器内健康检查请访问 IPv4 回环 `http://127.0.0.1:8459/`，避免 `localhost` 解析到 `::1` 而服务只监听 IPv4。
