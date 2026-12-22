/**
 * FastShare server: static files, P2P signaling (/signal), and relay (/ws, /).
 *
 * Security posture (public mode is the default):
 * - Connections are bound to server-generated identities; client-supplied IDs
 *   are display metadata only and are never used for routing or authorization.
 * - Pairing happens exclusively through server-generated, cryptographically
 *   random, one-time codes with a short TTL, attempt limits, and atomic claim.
 * - Every signaling and relay message is authorized against the paired session
 *   on both sides. Forged payload sources/targets are rejected.
 * - Discovery, device broadcasts, and device-list responses are disabled unless
 *   TRUSTED_LAN_DISCOVERY=true is explicitly configured by the operator, or the
 *   connection was authenticated via explicit IDENTITY_MODE=header trusted
 *   proxy headers (same-account scoped lists only).
 * - No IP address or proxy header is used for identity, authorization, or
 *   rate limiting except the explicit opt-in IDENTITY_MODE=header path, which
 *   requires a valid shared proxy token and sane Remote-User header at the
 *   WebSocket handshake. All other proxy headers are ignored. Short codes are
 *   never logged or persisted.
 */
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { join, extname, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PORT = process.env.PORT || 8459;
const HOST = process.env.HOST || '0.0.0.0';
const DIST_DIR = join(__dirname, '..', 'dist');
const MAX_WS_PAYLOAD = 2 * 1024 * 1024;
const MAX_RELAY_FILE_SIZE = 512 * 1024 * 1024;
const MAX_RELAY_CHUNK_BASE64 = 200 * 1024;
const MAX_RELAY_CHUNK_BYTES = 128 * 1024;
const MAX_RELAY_TEXT_BYTES = 1_500_000;
const DEFAULT_TRANSFER_IDLE_TTL_MS = 5 * 60 * 1000;
const MAX_TRANSFERS_PER_SESSION = 16;
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CODE_PATTERN = /^[A-Z2-7]{6}-[A-Z2-7]{2}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const TRANSFER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const RESUME_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const IDENTITY_MODES = new Set(['off', 'header']);
const IDENTITY_HEADER_USER = 'remote-user';
const IDENTITY_HEADER_TOKEN = 'x-fastshare-proxy-token';
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
const MIN_PROXY_TOKEN_LENGTH = 32;
const MAX_ACCOUNT_DEVICES_PER_ENDPOINT = 8;
const MAX_ACCOUNT_SESSIONS_PER_ENDPOINT = 8;
const ACCOUNT_DISCOVERY_WINDOW_MS = 1000;
const ACCOUNT_DISCOVERY_MAX_REQUESTS = 10;
const ACCOUNT_PRESENCE_BROADCAST_INTERVAL_MS = 200;

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

const logger = {
  info: (msg, data) => console.log(`[INFO] ${new Date().toISOString()} ${msg}`, data || ''),
  warn: (msg, data) => console.warn(`[WARN] ${msg}`, data || ''),
  error: (msg, data) => console.error(`[ERROR] ${msg}`, data || ''),
};

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

function parseBoundedInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

export function loadConfig(env = process.env) {
  const trustedLanRequested = parseBoolean(env.TRUSTED_LAN_DISCOVERY, false);
  const publicModeRequested = parseBoolean(env.PUBLIC_MODE, true);
  if (trustedLanRequested && publicModeRequested) {
    throw new Error(
      'Conflicting configuration: PUBLIC_MODE=true (or default) cannot be combined with TRUSTED_LAN_DISCOVERY=true; set PUBLIC_MODE=false explicitly to opt into trusted LAN discovery'
    );
  }
  // Fail closed: trusted LAN discovery requires both explicit opt-ins
  // (TRUSTED_LAN_DISCOVERY=true and PUBLIC_MODE=false).
  const discoveryEnabled = trustedLanRequested && publicModeRequested === false;
  const publicMode = !discoveryEnabled;
  const rawIdentityMode = String(env.IDENTITY_MODE ?? '').trim().toLowerCase();
  if (rawIdentityMode && !IDENTITY_MODES.has(rawIdentityMode)) {
    throw new Error('Invalid IDENTITY_MODE: expected "header" or unset/off');
  }
  const identityMode = rawIdentityMode === 'header' ? 'header' : 'off';
  if (identityMode === 'header' && trustedLanRequested) {
    throw new Error(
      'Conflicting configuration: IDENTITY_MODE=header cannot be combined with TRUSTED_LAN_DISCOVERY=true; authenticated connections use same-account discovery and anonymous connections stay fail-closed'
    );
  }
  let proxyToken = null;
  if (identityMode === 'header') {
    const rawToken = env.PROXY_TOKEN;
    if (typeof rawToken !== 'string' || rawToken.length === 0) {
      throw new Error('IDENTITY_MODE=header requires PROXY_TOKEN to be set');
    }
    if (/[\s\u0000-\u001f\u007f]/.test(rawToken)) {
      throw new Error(
        'IDENTITY_MODE=header requires PROXY_TOKEN without whitespace or control characters'
      );
    }
    if (rawToken.length < MIN_PROXY_TOKEN_LENGTH) {
      throw new Error(
        `IDENTITY_MODE=header requires PROXY_TOKEN of at least ${MIN_PROXY_TOKEN_LENGTH} characters`
      );
    }
    proxyToken = rawToken;
  }
  const pairingTtlSeconds = parseBoundedInt(env.PAIRING_CODE_TTL_SECONDS, 120, 1, 300);
  const maxAttempts = parseBoundedInt(env.PAIRING_CODE_MAX_ATTEMPTS, 5, 1, 10);
  const verifyWindowSeconds = parseBoundedInt(env.PAIRING_VERIFY_WINDOW_SECONDS, 60, 10, 600);
  const transferIdleTtlSeconds = parseBoundedInt(env.RELAY_TRANSFER_IDLE_TTL_SECONDS, 300, 1, 3600);
  const disconnectGraceSeconds = parseBoundedInt(env.DISCONNECT_GRACE_SECONDS, 300, 0, 3600);
  const pruneIntervalMs = parseBoundedInt(env.TRANSFER_PRUNE_INTERVAL_MS, 2000, 100, 60000);
  return {
    publicMode,
    discoveryEnabled,
    publicModeRequested,
    identityMode,
    proxyToken,
    pairing: {
      codeTtlMs: pairingTtlSeconds * 1000,
      maxAttempts,
      verifyWindowMs: verifyWindowSeconds * 1000,
    },
    relayTransferIdleTtlMs: transferIdleTtlSeconds * 1000,
    disconnectGraceMs: disconnectGraceSeconds * 1000,
    pruneIntervalMs,
    accountLimits: {
      maxDevicesPerEndpoint: parseBoundedInt(
        env.ACCOUNT_MAX_DEVICES_PER_ENDPOINT,
        MAX_ACCOUNT_DEVICES_PER_ENDPOINT,
        1,
        64
      ),
      maxSessionsPerEndpoint: parseBoundedInt(
        env.ACCOUNT_MAX_SESSIONS_PER_ENDPOINT,
        MAX_ACCOUNT_SESSIONS_PER_ENDPOINT,
        1,
        64
      ),
      discoveryWindowMs: ACCOUNT_DISCOVERY_WINDOW_MS,
      discoveryMaxRequests: ACCOUNT_DISCOVERY_MAX_REQUESTS,
      presenceBroadcastIntervalMs: ACCOUNT_PRESENCE_BROADCAST_INTERVAL_MS,
    },
  };
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function generateServerDeviceId() {
  return `peer-${crypto.randomBytes(12).toString('hex')}`;
}

function timingSafeEqualSecret(provided, expected) {
  if (
    typeof provided !== 'string' ||
    typeof expected !== 'string' ||
    provided.length === 0 ||
    expected.length === 0
  ) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function getSingleHeaderValue(request, headerNameLower) {
  const rawHeaders = request?.rawHeaders;
  if (!Array.isArray(rawHeaders)) {
    return null;
  }
  let value = null;
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === headerNameLower) {
      count += 1;
      if (count > 1) {
        return null;
      }
      value = String(rawHeaders[i + 1]);
    }
  }
  return count === 1 ? value : null;
}

function generateShortCodeValue() {
  let data = '';
  for (let i = 0; i < 6; i += 1) {
    data += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  }
  return `${data}-${shortCodeChecksum(data)}`;
}

function shortCodeChecksum(data) {
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    sum += data.charCodeAt(i);
  }
  return `${CODE_ALPHABET[sum % 26]}${CODE_ALPHABET[(sum * 3) % 26]}`;
}

function normalizeShortCode(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  let code = raw.trim().toUpperCase();
  if (/^[A-Z2-7]{8}$/.test(code)) {
    code = `${code.slice(0, 6)}-${code.slice(6)}`;
  }
  if (!CODE_PATTERN.test(code)) {
    return null;
  }
  if (shortCodeChecksum(code.slice(0, 6)) !== code.slice(7)) {
    return null;
  }
  return code;
}

function sanitizeDisplayName(value) {
  if (typeof value !== 'string') {
    return 'Unknown Device';
  }
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return cleaned || 'Unknown Device';
}

function sanitizeFileName(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > 255) {
    return null;
  }
  return cleaned;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidBase64Chunk(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RELAY_CHUNK_BASE64) {
    return false;
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return false;
  }
  return true;
}

export class FileTransferServer {
  constructor(options = {}) {
    this.config = options.config || loadConfig();
    this.publicMode = this.config.publicMode;
    this.discoveryEnabled = this.config.discoveryEnabled;
    this.identityMode = this.config.identityMode === 'header' ? 'header' : 'off';
    this.proxyToken =
      this.identityMode === 'header' && typeof this.config.proxyToken === 'string'
        ? this.config.proxyToken
        : null;
    if (
      this.identityMode === 'header' &&
      (typeof this.proxyToken !== 'string' || this.proxyToken.length < MIN_PROXY_TOKEN_LENGTH)
    ) {
      throw new Error('IDENTITY_MODE=header requires a valid PROXY_TOKEN');
    }
    this.accountLimits = {
      maxDevicesPerEndpoint: MAX_ACCOUNT_DEVICES_PER_ENDPOINT,
      maxSessionsPerEndpoint: MAX_ACCOUNT_SESSIONS_PER_ENDPOINT,
      discoveryWindowMs: ACCOUNT_DISCOVERY_WINDOW_MS,
      discoveryMaxRequests: ACCOUNT_DISCOVERY_MAX_REQUESTS,
      presenceBroadcastIntervalMs: ACCOUNT_PRESENCE_BROADCAST_INTERVAL_MS,
      ...(this.config.accountLimits || {}),
    };
    this.pairing = this.config.pairing;
    this.transferIdleTtlMs =
      this.config.relayTransferIdleTtlMs ?? DEFAULT_TRANSFER_IDLE_TTL_MS;
    this.disconnectGraceMs = this.config.disconnectGraceMs ?? 300000;
    this.pruneIntervalMs = this.config.pruneIntervalMs ?? 2000;
    this.server = createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    this.connections = new Map();
    this.signalConnections = new Set();
    this.relayConnections = new Set();
    this.deviceIndexes = { signal: new Map(), relay: new Map() };
    this.codesByHash = new Map();
    this.usedCodeHashes = new Map();
    this.failedCodeAttempts = new Map();
    this.sessions = new Map();
    this.resumeTokens = new Map();
    this.accountBroadcastTimers = new Map();
    this.accountLastBroadcastAt = new Map();

    this.server.on('upgrade', (request, socket, head) => {
      let url;
      try {
        url = new URL(request.url || '/', 'http://localhost');
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname === '/ws' || url.pathname === '/' || url.pathname === '/signal') {
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.wss.emit('connection', ws, request, url.pathname);
        });
      } else {
        socket.destroy();
      }
    });

    this.pruneTimer = setInterval(() => this.pruneExpired(), this.pruneIntervalMs);
    this.pruneTimer.unref?.();
    if (!this.config.publicModeRequested && !this.discoveryEnabled) {
      logger.warn(
        'PUBLIC_MODE=false was ignored without TRUSTED_LAN_DISCOVERY=true; remaining in public mode'
      );
    }
  }

  identityPayload(conn) {
    const authenticated = Boolean(conn?.account) && this.identityMode === 'header';
    return {
      mode: this.identityMode,
      authenticated,
      account: authenticated ? conn.account : null,
    };
  }

  resolveRequestIdentity(request) {
    if (this.identityMode !== 'header' || !this.proxyToken) {
      return null;
    }
    const providedToken = getSingleHeaderValue(request, IDENTITY_HEADER_TOKEN);
    if (!timingSafeEqualSecret(providedToken, this.proxyToken)) {
      return null;
    }
    const remoteUser = getSingleHeaderValue(request, IDENTITY_HEADER_USER);
    if (typeof remoteUser !== 'string' || !ACCOUNT_PATTERN.test(remoteUser)) {
      return null;
    }
    return remoteUser;
  }

  configPayload(conn = null) {
    return {
      protocol: 2,
      publicMode: this.publicMode,
      discoveryEnabled: this.discoveryEnabled,
      pairing: {
        codeTtlMs: this.pairing.codeTtlMs,
        maxAttempts: this.pairing.maxAttempts,
        verifyWindowMs: this.pairing.verifyWindowMs,
      },
      disconnectGraceMs: this.disconnectGraceMs,
      identity: this.identityPayload(conn),
    };
  }

  async handleHttp(req, res) {
    let pathname = (req.url || '/').split('?')[0];
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (pathname === '/' || !extname(pathname)) {
      pathname = '/index.html';
    }
    if (pathname.includes('\0')) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const distRoot = resolve(DIST_DIR);
    const filePath = resolve(distRoot, `.${pathname}`);
    if (filePath !== distRoot && !filePath.startsWith(`${distRoot}${sep}`)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    try {
      const content = await readFile(filePath);
      const ext = extname(filePath);
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
      });
      res.end(content);
    } catch (err) {
      if (err.code === 'ENOENT') {
        try {
          const content = await readFile(join(DIST_DIR, 'index.html'));
          res.writeHead(200, {
            'Content-Type': 'text/html',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            Pragma: 'no-cache',
            Expires: '0',
          });
          res.end(content);
        } catch {
          res.writeHead(404);
          res.end('Not Found');
        }
      } else {
        res.writeHead(500);
        res.end('Server Error');
      }
    }
  }

  setupWebSocket() {
    if (this._wsSetup) {
      return;
    }
    this._wsSetup = true;
    this.wss.on('connection', (ws, request, pathname) => {
      const endpoint = pathname === '/signal' ? 'signal' : 'relay';
      const account = this.resolveRequestIdentity(request);
      this.handleConnection(ws, endpoint, account);
    });
  }

  handleConnection(ws, endpoint, account = null) {
    const conn = {
      id: crypto.randomBytes(8).toString('hex'),
      ws,
      endpoint,
      account: this.identityMode === 'header' ? account : null,
      registered: false,
      deviceId: null,
      displayName: 'Unknown Device',
      capabilities: [],
      connectedAt: Date.now(),
      session: null,
      peer: null,
      activeCodeHash: null,
      verifyAttempts: [],
      discoveryRequestTimes: [],
    };
    this.connections.set(conn.id, conn);
    if (endpoint === 'signal') {
      this.signalConnections.add(conn);
    } else {
      this.relayConnections.add(conn);
    }
    logger.info('WebSocket connected', {
      endpoint,
      connection: conn.id,
      authenticated: Boolean(conn.account),
    });

    this.send(ws, { type: 'hello', payload: this.configPayload(conn) });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.sendError(conn, 'INVALID_FORMAT', 'Binary messages are not supported');
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        this.sendError(conn, 'INVALID_FORMAT', 'Failed to parse message');
        return;
      }
      if (!isPlainObject(message) || typeof message.type !== 'string') {
        this.sendError(conn, 'INVALID_FORMAT', 'Message type required');
        return;
      }
      try {
        this.handleMessage(conn, message);
      } catch (error) {
        logger.error('Message handler failed', { connection: conn.id, error: error?.message });
        this.sendError(conn, 'SERVER_ERROR', 'Internal server error', message.type);
      }
    });

    ws.on('close', () => {
      logger.info('WebSocket disconnected', { endpoint, connection: conn.id });
      this.cleanupConnection(conn);
    });

    ws.on('error', () => {
      logger.warn('WebSocket error', { endpoint, connection: conn.id });
    });
  }

  handleMessage(conn, message) {
    const type = message.type;
    const payload = isPlainObject(message.payload) ? message.payload : {};
    switch (type) {
      case 'register':
        this.handleRegister(conn, payload);
        return;
      case 'heartbeat':
        this.send(conn.ws, {
          type: 'heartbeat-ack',
          payload: { timestamp: Date.now() },
        });
        return;
      case 'generate-short-code':
        this.handleGenerateShortCode(conn);
        return;
      case 'verify-short-code':
        this.handleVerifyShortCode(conn, payload);
        return;
      case 'revoke-short-code':
        this.handleRevokeShortCode(conn, payload);
        return;
      case 'resume-session':
        this.handleResumeSession(conn, payload);
        return;
      case 'lan-connect':
        this.handleLanConnect(conn, payload);
        return;
      case 'account-connect':
        this.handleAccountConnect(conn, payload);
        return;
      case 'peer-disconnect':
        this.handlePeerDisconnect(conn, payload);
        return;
      case 'transport-lost':
        this.handleTransportLost(conn, payload);
        return;
      case 'discover':
        if (conn.endpoint !== 'signal') {
          this.sendError(conn, 'INVALID_FORMAT', 'discover is only valid on /signal', type);
          return;
        }
        this.handleDiscover(conn);
        return;
      case 'clients':
        if (conn.endpoint !== 'relay') {
          this.sendError(conn, 'INVALID_FORMAT', 'clients is only valid on relay', type);
          return;
        }
        this.handleGetClients(conn);
        return;
      case 'offer':
        this.handleP2POffer(conn, payload);
        return;
      case 'answer':
        this.handleP2PAnswer(conn, payload);
        return;
      case 'ice-candidate':
        this.handleP2PIceCandidate(conn, payload);
        return;
      case 'text':
        this.handleRelayText(conn, payload);
        return;
      case 'file-meta':
        this.handleRelayFileMeta(conn, payload);
        return;
      case 'file-chunk':
        this.handleRelayFileChunk(conn, payload);
        return;
      case 'file-end':
        this.handleRelayFileEnd(conn, payload);
        return;
      case 'file-cancel':
        this.handleRelayFileCancel(conn, payload);
        return;
      default:
        this.sendError(conn, 'INVALID_FORMAT', 'Unknown message type', type);
    }
  }

  handleRegister(conn, payload) {
    if (conn.registered) {
      this.sendError(conn, 'ALREADY_REGISTERED', 'Connection is already registered', 'register');
      return;
    }
    if (
      conn.account &&
      this.countAccountDevices(conn.account, conn.endpoint) >=
        this.accountLimits.maxDevicesPerEndpoint
    ) {
      this.sendError(
        conn,
        'ACCOUNT_LIMIT_REACHED',
        'Too many online devices for this account',
        'register'
      );
      return;
    }
    const rawName =
      payload.displayName ??
      payload.name ??
      `${payload.browser || 'Unknown'} (${payload.os || 'Unknown'})`;
    const displayName = sanitizeDisplayName(rawName);

    // Client-supplied device IDs are ignored: an unpaired connection must not
    // be able to probe IDs, claim/squat an ID, or block a real device's
    // registration. Every connection gets a server-random opaque ID.
    const deviceId = generateServerDeviceId();
    conn.registered = true;
    conn.displayName = displayName;
    conn.deviceId = deviceId;
    conn.capabilities = Array.isArray(payload.capabilities)
      ? payload.capabilities.filter((item) => typeof item === 'string').slice(0, 8)
      : [];
    if (this.discoveryEnabled) {
      this.deviceIndexes[conn.endpoint].set(deviceId, conn);
    }

    this.send(conn.ws, {
      type: conn.endpoint === 'signal' ? 'register-ack' : 'registered',
      payload: {
        name: conn.displayName,
        deviceId: conn.deviceId,
        publicMode: this.publicMode,
        discoveryEnabled: this.discoveryEnabled,
        identity: this.identityPayload(conn),
        accountDiscoveryEnabled: Boolean(conn.account),
        pairing: {
          codeTtlMs: this.pairing.codeTtlMs,
          maxAttempts: this.pairing.maxAttempts,
        },
        disconnectGraceMs: this.disconnectGraceMs,
        timestamp: Date.now(),
      },
    });
    logger.info('Connection registered', {
      endpoint: conn.endpoint,
      connection: conn.id,
      publicMode: this.publicMode,
      discoveryEnabled: this.discoveryEnabled,
      authenticated: Boolean(conn.account),
    });
    if (this.discoveryEnabled) {
      this.broadcastList(conn.endpoint);
    }
    if (conn.account) {
      this.scheduleAccountBroadcast(conn.endpoint, conn.account);
    }
  }

  countAccountDevices(account, endpoint) {
    const connections = endpoint === 'signal' ? this.signalConnections : this.relayConnections;
    let count = 0;
    for (const conn of connections) {
      if (conn.account === account && conn.registered && conn.ws.readyState === WebSocket.OPEN) {
        count += 1;
      }
    }
    return count;
  }

  accountAtSessionCap(account, endpoint) {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.closed || session.endpoint !== endpoint) {
        continue;
      }
      if (session.a?.account === account || session.b?.account === account) {
        count += 1;
      }
    }
    return count >= this.accountLimits.maxSessionsPerEndpoint;
  }

  buildAccountList(endpoint, excludeConn) {
    const account = excludeConn?.account;
    if (!account) {
      return null;
    }
    if (endpoint === 'signal') {
      const devices = [];
      for (const candidate of this.signalConnections) {
        if (
          candidate !== excludeConn &&
          candidate.account === account &&
          candidate.registered &&
          candidate.ws.readyState === WebSocket.OPEN
        ) {
          devices.push({
            deviceId: candidate.deviceId,
            displayName: candidate.displayName,
            status: 'online',
            lastSeenAt: candidate.connectedAt,
          });
        }
      }
      return {
        type: 'device-list',
        payload: {
          devices,
          discoveryEnabled: false,
          publicMode: this.publicMode,
          scope: 'account',
          accountDiscoveryEnabled: true,
        },
      };
    }
    const clients = [];
    for (const candidate of this.relayConnections) {
      if (
        candidate !== excludeConn &&
        candidate.account === account &&
        candidate.registered &&
        candidate.ws.readyState === WebSocket.OPEN
      ) {
        clients.push({
          clientId: candidate.deviceId,
          name: candidate.displayName,
          connectedAt: candidate.connectedAt,
        });
      }
    }
    return {
      type: 'client-list',
      payload: {
        clients,
        discoveryEnabled: false,
        publicMode: this.publicMode,
        scope: 'account',
        accountDiscoveryEnabled: true,
      },
    };
  }

  buildList(endpoint, excludeConn) {
    if (endpoint === 'signal') {
      const devices = [];
      for (const candidate of this.signalConnections) {
        if (
          candidate !== excludeConn &&
          candidate.registered &&
          candidate.ws.readyState === WebSocket.OPEN
        ) {
          devices.push({
            deviceId: candidate.deviceId,
            displayName: candidate.displayName,
            status: 'online',
            lastSeenAt: candidate.connectedAt,
          });
        }
      }
      return { type: 'device-list', payload: { devices, discoveryEnabled: true, publicMode: false } };
    }
    const clients = [];
    for (const candidate of this.relayConnections) {
      if (
        candidate !== excludeConn &&
        candidate.registered &&
        candidate.ws.readyState === WebSocket.OPEN
      ) {
        clients.push({
          clientId: candidate.deviceId,
          name: candidate.displayName,
          connectedAt: candidate.connectedAt,
        });
      }
    }
    return { type: 'client-list', payload: { clients, discoveryEnabled: true, publicMode: false } };
  }

  allowAccountDiscoveryRequest(conn, originalType) {
    const now = Date.now();
    const windowStart = now - this.accountLimits.discoveryWindowMs;
    conn.discoveryRequestTimes = (conn.discoveryRequestTimes || []).filter(
      (at) => at > windowStart
    );
    if (conn.discoveryRequestTimes.length >= this.accountLimits.discoveryMaxRequests) {
      this.sendError(conn, 'RATE_LIMITED', 'Too many discovery requests', originalType);
      return false;
    }
    conn.discoveryRequestTimes.push(now);
    return true;
  }

  handleDiscover(conn) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before discovering devices', 'discover');
      return;
    }
    if (conn.account) {
      if (!this.allowAccountDiscoveryRequest(conn, 'discover')) {
        return;
      }
      this.send(conn.ws, this.buildAccountList('signal', conn));
      return;
    }
    if (!this.discoveryEnabled) {
      this.send(conn.ws, {
        type: 'device-list',
        payload: { devices: [], discoveryEnabled: false, publicMode: true },
      });
      return;
    }
    this.send(conn.ws, this.buildList('signal', conn));
  }

  handleGetClients(conn) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before requesting clients', 'clients');
      return;
    }
    if (conn.account) {
      if (!this.allowAccountDiscoveryRequest(conn, 'clients')) {
        return;
      }
      this.send(conn.ws, this.buildAccountList('relay', conn));
      return;
    }
    if (!this.discoveryEnabled) {
      this.send(conn.ws, {
        type: 'client-list',
        payload: { clients: [], discoveryEnabled: false, publicMode: true },
      });
      return;
    }
    this.send(conn.ws, this.buildList('relay', conn));
  }

  scheduleAccountBroadcast(endpoint, account) {
    if (!account) {
      return;
    }
    const key = `${endpoint}:${account}`;
    if (this.accountBroadcastTimers.has(key)) {
      return;
    }
    const now = Date.now();
    const last = this.accountLastBroadcastAt.get(key) ?? 0;
    const delay = Math.max(0, this.accountLimits.presenceBroadcastIntervalMs - (now - last));
    if (delay === 0) {
      this.accountLastBroadcastAt.set(key, now);
      this.broadcastAccountList(endpoint, account);
      return;
    }
    const timer = setTimeout(() => {
      this.accountBroadcastTimers.delete(key);
      this.accountLastBroadcastAt.set(key, Date.now());
      this.broadcastAccountList(endpoint, account);
    }, delay);
    timer.unref?.();
    this.accountBroadcastTimers.set(key, timer);
  }

  broadcastAccountList(endpoint, account) {
    const connections = endpoint === 'signal' ? this.signalConnections : this.relayConnections;
    for (const conn of connections) {
      if (
        conn.account === account &&
        conn.registered &&
        conn.ws.readyState === WebSocket.OPEN
      ) {
        this.send(conn.ws, this.buildAccountList(endpoint, conn));
      }
    }
  }

  broadcastList(endpoint) {
    if (!this.discoveryEnabled) {
      return;
    }
    const connections = endpoint === 'signal' ? this.signalConnections : this.relayConnections;
    for (const conn of connections) {
      // Authenticated connections are always scoped to their own account; LAN
      // discovery lists must never leak cross-account devices.
      if (!conn.account && conn.registered && conn.ws.readyState === WebSocket.OPEN) {
        this.send(conn.ws, this.buildList(endpoint, conn));
      }
    }
  }

  revokeActiveCodeFor(conn) {
    if (!conn.activeCodeHash) {
      return;
    }
    const entry = this.codesByHash.get(conn.activeCodeHash);
    if (entry && entry.owner === conn) {
      this.codesByHash.delete(conn.activeCodeHash);
    }
    conn.activeCodeHash = null;
  }

  handleGenerateShortCode(conn) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before generating a code', 'generate-short-code');
      return;
    }
    if (conn.session) {
      const membership = this.getAttachedMembership(conn);
      if (!membership || this.isMemberAttached(membership.session, membership.otherSlot)) {
        this.sendError(conn, 'ALREADY_PAIRED', 'Disconnect before generating a new code', 'generate-short-code');
        return;
      }
      // Generating a new code from a retained waiting session is an explicit
      // abandon/unpair of that session (revokes its resume tokens immediately).
      this.endSession(membership.session, 'new-pairing', { notify: false });
    }
    this.revokeActiveCodeFor(conn);

    const now = Date.now();
    let code = null;
    let hash = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = generateShortCodeValue();
      const candidateHash = sha256Hex(candidate);
      if (
        this.codesByHash.has(candidateHash) ||
        this.usedCodeHashes.has(candidateHash) ||
        this.failedCodeAttempts.has(candidateHash)
      ) {
        continue;
      }
      code = candidate;
      hash = candidateHash;
      break;
    }
    if (!code || !hash) {
      this.sendError(conn, 'SERVER_ERROR', 'Could not allocate a pairing code', 'generate-short-code');
      return;
    }

    const expiresAt = now + this.pairing.codeTtlMs;
    const entry = {
      hash,
      owner: conn,
      endpoint: conn.endpoint,
      createdAt: now,
      expiresAt,
    };
    this.codesByHash.set(hash, entry);
    conn.activeCodeHash = hash;

    this.send(conn.ws, {
      type: 'short-code-generated',
      payload: {
        shortCode: code,
        expiresAt,
        ttlMs: this.pairing.codeTtlMs,
        maxAttempts: this.pairing.maxAttempts,
      },
    });
    logger.info('One-time pairing code issued', { endpoint: conn.endpoint });
  }

  getCodeFailureRecord(hash, now) {
    const record = this.failedCodeAttempts.get(hash);
    if (!record) {
      return null;
    }
    if (record.expiresAt <= now) {
      this.failedCodeAttempts.delete(hash);
      return null;
    }
    return record;
  }

  recordCodeFailure(hash, burnUntil, now) {
    let record = this.getCodeFailureRecord(hash, now);
    if (!record) {
      record = {
        failures: 0,
        expiresAt: now + this.pairing.verifyWindowMs,
        burned: false,
      };
      this.failedCodeAttempts.set(hash, record);
    }
    record.failures += 1;
    if (burnUntil && burnUntil > record.expiresAt) {
      record.expiresAt = burnUntil;
    }
    if (record.failures >= this.pairing.maxAttempts) {
      record.burned = true;
    }
    return record;
  }

  failCodeVerification(conn, entry, hash, burnUntil, now, code, message) {
    const record = this.recordCodeFailure(hash, burnUntil, now);
    if (record.burned) {
      if (entry) {
        this.removeCodeEntry(entry);
      }
      this.sendError(
        conn,
        'MAX_ATTEMPTS_REACHED',
        'Max verification attempts reached',
        'verify-short-code'
      );
      return true;
    }
    this.sendError(conn, code, message, 'verify-short-code');
    return false;
  }

  handleVerifyShortCode(conn, payload) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before verifying a code', 'verify-short-code');
      return;
    }
    let waitingMembership = null;
    if (conn.session) {
      const membership = this.getAttachedMembership(conn);
      if (!membership || this.isMemberAttached(membership.session, membership.otherSlot)) {
        this.sendError(conn, 'ALREADY_PAIRED', 'Already paired', 'verify-short-code');
        return;
      }
      // A client still attached to a retained waiting session (e.g. an old
      // client without a resume token) may verify a new code, but the waiting
      // session is only abandoned after verification succeeds (or explicit
      // peer-disconnect); failed attempts keep the waiting session/tokens.
      waitingMembership = membership;
    }

    const now = Date.now();
    const windowStart = now - this.pairing.verifyWindowMs;
    conn.verifyAttempts = conn.verifyAttempts.filter((at) => at > windowStart);
    if (conn.verifyAttempts.length >= this.pairing.maxAttempts) {
      this.sendError(
        conn,
        'MAX_ATTEMPTS_REACHED',
        'Too many verification attempts; wait before retrying',
        'verify-short-code'
      );
      return;
    }
    conn.verifyAttempts.push(now);

    const code = normalizeShortCode(payload.shortCode);
    if (!code) {
      this.sendError(conn, 'SHORT_CODE_INVALID', 'Short code not found', 'verify-short-code');
      return;
    }
    const hash = sha256Hex(code);

    const existingFailure = this.getCodeFailureRecord(hash, now);
    if (existingFailure?.burned) {
      this.sendError(
        conn,
        'MAX_ATTEMPTS_REACHED',
        'Max verification attempts reached',
        'verify-short-code'
      );
      return;
    }

    const usedRecord = this.usedCodeHashes.get(hash);
    if (usedRecord !== undefined) {
      if (usedRecord.expiresAt > now) {
        if (usedRecord.endpoint !== conn.endpoint) {
          // Wrong endpoint: reject like an unknown code without counting a
          // per-code failure or burning a code from the other endpoint.
          this.sendError(conn, 'SHORT_CODE_INVALID', 'Short code not found', 'verify-short-code');
          return;
        }
        this.failCodeVerification(
          conn,
          null,
          hash,
          usedRecord.expiresAt,
          now,
          'SHORT_CODE_USED',
          'Short code has already been used'
        );
        return;
      }
      this.usedCodeHashes.delete(hash);
    }

    const entry = this.codesByHash.get(hash);
    if (!entry) {
      this.failCodeVerification(
        conn,
        null,
        hash,
        now + this.pairing.verifyWindowMs,
        now,
        'SHORT_CODE_INVALID',
        'Short code not found'
      );
      return;
    }
    if (entry.endpoint !== conn.endpoint) {
      // Valid code presented on the wrong endpoint (e.g. a QR scanned in the
      // wrong mode): reject without recording a per-code failure so repeated
      // wrong-endpoint attempts cannot burn/DoS the valid code. The
      // per-connection verify window above still applies.
      this.sendError(conn, 'SHORT_CODE_INVALID', 'Short code not found', 'verify-short-code');
      return;
    }

    if (now >= entry.expiresAt) {
      this.failCodeVerification(
        conn,
        entry,
        hash,
        now + this.pairing.verifyWindowMs,
        now,
        'SHORT_CODE_EXPIRED',
        'Short code has expired'
      );
      return;
    }
    if (entry.owner === conn) {
      this.failCodeVerification(
        conn,
        entry,
        hash,
        entry.expiresAt,
        now,
        'CANNOT_PAIR_SELF',
        'Cannot pair with your own code'
      );
      return;
    }
    if (
      !entry.owner.registered ||
      entry.owner.ws.readyState !== WebSocket.OPEN ||
      entry.owner.session ||
      entry.owner.endpoint !== conn.endpoint
    ) {
      this.failCodeVerification(
        conn,
        entry,
        hash,
        entry.expiresAt,
        now,
        'SHORT_CODE_INVALID',
        'Short code not found'
      );
      return;
    }

    // Atomic one-time claim: consume the code and bind both authenticated sockets
    // before any further message can be processed. A retained waiting session
    // is abandoned only now, after all verification checks passed.
    if (waitingMembership && !waitingMembership.session.closed) {
      this.endSession(waitingMembership.session, 'new-pairing', { notify: false });
    }
    this.removeCodeEntry(entry);
    this.usedCodeHashes.set(hash, { expiresAt: entry.expiresAt, endpoint: entry.endpoint });

    const created = this.createSession(entry.owner, conn, 'short-code', conn.endpoint, {
      a: 'generator',
      b: 'verifier',
    });
    if (!created) {
      this.sendError(conn, 'PAIRING_UNAVAILABLE', 'Unable to establish pairing', 'verify-short-code');
      return;
    }
    const { session, tokens } = created;

    this.sendPairEstablished(session, entry.owner, 'generator', tokens.a);
    this.send(conn.ws, {
      type: 'short-code-verified',
      payload: {
        sessionId: session.id,
        role: 'verifier',
        reason: session.reason,
        peer: this.peerInfo(entry.owner),
        resumeToken: tokens.b,
      },
    });
    logger.info('Pairing established', {
      endpoint: session.endpoint,
      reason: 'short-code',
    });
  }

  handleRevokeShortCode(conn, payload) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before revoking a code', 'revoke-short-code');
      return;
    }
    let revoked = false;
    if (conn.activeCodeHash) {
      this.revokeActiveCodeFor(conn);
      revoked = true;
    }
    if (typeof payload.shortCode === 'string') {
      const code = normalizeShortCode(payload.shortCode);
      if (code) {
        const hash = sha256Hex(code);
        const entry = this.codesByHash.get(hash);
        if (entry && entry.owner === conn) {
          this.removeCodeEntry(entry);
          revoked = true;
        }
      }
    }
    if (!revoked) {
      this.sendError(conn, 'SHORT_CODE_INVALID', 'No active code for this connection', 'revoke-short-code');
      return;
    }
    this.send(conn.ws, { type: 'short-code-revoked', payload: { revoked: true } });
    logger.info('One-time pairing code revoked', { endpoint: conn.endpoint });
  }

  handleLanConnect(conn, payload) {
    if (!this.discoveryEnabled) {
      this.sendError(conn, 'DISCOVERY_DISABLED', 'Trusted LAN discovery is disabled', 'lan-connect');
      return;
    }
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before connecting', 'lan-connect');
      return;
    }
    if (conn.session) {
      this.sendError(conn, 'ALREADY_PAIRED', 'Already paired; disconnect first', 'lan-connect');
      return;
    }
    const to = payload.to;
    if (typeof to !== 'string' || !DEVICE_ID_PATTERN.test(to)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Target device required', 'lan-connect');
      return;
    }
    const target = this.deviceIndexes[conn.endpoint].get(to);
    if (
      !target ||
      target === conn ||
      !target.registered ||
      target.endpoint !== conn.endpoint ||
      target.ws.readyState !== WebSocket.OPEN
    ) {
      this.sendError(conn, 'PAIRING_UNAVAILABLE', 'Unable to connect to target', 'lan-connect');
      return;
    }
    if (target.session) {
      this.sendError(conn, 'PAIRING_UNAVAILABLE', 'Unable to connect to target', 'lan-connect');
      return;
    }
    const created = this.createSession(conn, target, 'trusted-lan', conn.endpoint, {
      a: 'initiator',
      b: 'responder',
    });
    if (!created) {
      this.sendError(conn, 'PAIRING_UNAVAILABLE', 'Unable to establish pairing', 'lan-connect');
      return;
    }
    const { session, tokens } = created;
    this.sendPairEstablished(session, conn, 'initiator', tokens.a);
    this.sendPairEstablished(session, target, 'responder', tokens.b);
    logger.info('Pairing established', {
      endpoint: session.endpoint,
      reason: 'trusted-lan',
    });
  }

  handleAccountConnect(conn, payload) {
    if (this.identityMode !== 'header' || !conn.account) {
      this.sendError(
        conn,
        'IDENTITY_REQUIRED',
        'Trusted account identity required',
        'account-connect'
      );
      return;
    }
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before connecting', 'account-connect');
      return;
    }
    if (conn.session) {
      this.sendError(conn, 'ALREADY_PAIRED', 'Already paired; disconnect first', 'account-connect');
      return;
    }
    const to = payload.to;
    if (typeof to !== 'string' || !DEVICE_ID_PATTERN.test(to)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Target device required', 'account-connect');
      return;
    }
    const connections = conn.endpoint === 'signal' ? this.signalConnections : this.relayConnections;
    let target = null;
    for (const candidate of connections) {
      if (candidate.deviceId === to && candidate.account === conn.account) {
        target = candidate;
        break;
      }
    }
    if (
      !target ||
      target === conn ||
      !target.registered ||
      target.endpoint !== conn.endpoint ||
      target.ws.readyState !== WebSocket.OPEN ||
      target.session
    ) {
      this.sendError(conn, 'PAIRING_UNAVAILABLE', 'Unable to connect to target', 'account-connect');
      return;
    }
    if (this.accountAtSessionCap(conn.account, conn.endpoint)) {
      this.sendError(
        conn,
        'ACCOUNT_LIMIT_REACHED',
        'Too many active sessions for this account',
        'account-connect'
      );
      return;
    }
    const created = this.createSession(conn, target, 'account', conn.endpoint, {
      a: 'initiator',
      b: 'responder',
    });
    if (!created) {
      this.sendError(conn, 'PAIRING_UNAVAILABLE', 'Unable to establish pairing', 'account-connect');
      return;
    }
    const { session, tokens } = created;
    this.sendPairEstablished(session, conn, 'initiator', tokens.a);
    this.sendPairEstablished(session, target, 'responder', tokens.b);
    logger.info('Pairing established', {
      endpoint: session.endpoint,
      reason: 'account',
    });
  }

  requireSession(conn, payload, originalType) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register first', originalType);
      return null;
    }
    const session = conn.session;
    if (
      !session ||
      session.closed ||
      session.transportWaiting ||
      !conn.peer ||
      conn.peer.session !== session ||
      conn.peer.ws.readyState !== WebSocket.OPEN
    ) {
      this.sendError(conn, 'NOT_PAIRED', 'Pairing required', originalType);
      return null;
    }
    if (!isPlainObject(payload)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid payload', originalType);
      return null;
    }
    if (payload.sessionId !== session.id) {
      this.sendError(conn, 'FORBIDDEN_SESSION', 'Message does not belong to this session', originalType);
      return null;
    }
    if (payload.from !== undefined && payload.from !== conn.deviceId) {
      this.sendError(conn, 'FORBIDDEN_SOURCE', 'Message source does not match connection', originalType);
      return null;
    }
    if (payload.to !== undefined && payload.to !== conn.peer.deviceId) {
      this.sendError(conn, 'FORBIDDEN_TARGET', 'Message target is not your paired peer', originalType);
      return null;
    }
    return session;
  }

  handlePeerDisconnect(conn, payload) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register first', 'peer-disconnect');
      return;
    }
    const membership = this.getAttachedMembership(conn);
    if (!membership) {
      this.sendError(conn, 'NOT_PAIRED', 'Pairing required', 'peer-disconnect');
      return;
    }
    const { session, otherSlot } = membership;
    if (!isPlainObject(payload)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid payload', 'peer-disconnect');
      return;
    }
    if (payload.sessionId !== session.id) {
      this.sendError(conn, 'FORBIDDEN_SESSION', 'Message does not belong to this session', 'peer-disconnect');
      return;
    }
    if (payload.from !== undefined && payload.from !== conn.deviceId) {
      this.sendError(conn, 'FORBIDDEN_SOURCE', 'Message source does not match connection', 'peer-disconnect');
      return;
    }
    const peer = session[otherSlot];
    if (payload.to !== undefined && payload.to !== peer.deviceId) {
      this.sendError(conn, 'FORBIDDEN_TARGET', 'Message target is not your paired peer', 'peer-disconnect');
      return;
    }
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64)
        : 'local-disconnect';
    // Explicit Disconnect/Unpair revokes immediately, with no reconnect grace,
    // even when the peer is already offline (waiting state).
    if (this.isMemberAttached(session, otherSlot)) {
      this.send(peer.ws, {
        type: 'peer-disconnect',
        payload: {
          sessionId: session.id,
          from: conn.deviceId,
          to: peer.deviceId,
          reason,
          sessionRetained: false,
          peerConnected: false,
        },
      });
    }
    this.endSession(session, reason, { notify: false });
  }

  handleTransportLost(conn, payload) {
    if (conn.endpoint !== 'signal') {
      this.sendError(conn, 'INVALID_FORMAT', 'transport-lost is only valid on /signal', 'transport-lost');
      return;
    }
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register first', 'transport-lost');
      return;
    }
    const membership = this.getAttachedMembership(conn);
    if (!membership) {
      this.sendError(conn, 'NOT_PAIRED', 'Pairing required', 'transport-lost');
      return;
    }
    const { session, otherSlot } = membership;
    if (!isPlainObject(payload)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid payload', 'transport-lost');
      return;
    }
    if (payload.sessionId !== session.id) {
      this.sendError(conn, 'FORBIDDEN_SESSION', 'Message does not belong to this session', 'transport-lost');
      return;
    }
    if (payload.from !== undefined && payload.from !== conn.deviceId) {
      this.sendError(conn, 'FORBIDDEN_SOURCE', 'Message source does not match connection', 'transport-lost');
      return;
    }
    const peer = session[otherSlot];
    if (payload.to !== undefined && payload.to !== peer.deviceId) {
      this.sendError(conn, 'FORBIDDEN_TARGET', 'Message target is not your paired peer', 'transport-lost');
      return;
    }
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64)
        : 'transport-disconnected';
    // Transient P2P transport loss: keep the session and resume tokens, mark
    // the session waiting (no forwarding), and notify the peer. T3 grace still
    // starts only after BOTH WebSocket peers disconnect.
    session.transportWaiting = true;
    if (this.isMemberAttached(session, otherSlot)) {
      this.send(peer.ws, {
        type: 'peer-disconnect',
        payload: {
          sessionId: session.id,
          from: conn.deviceId,
          to: peer.deviceId,
          reason,
          sessionRetained: true,
          peerConnected: false,
          graceUntil: null,
        },
      });
    }
    logger.info('P2P transport waiting', { endpoint: session.endpoint });
  }

  handleP2POffer(conn, payload) {
    if (conn.endpoint !== 'signal') {
      this.sendError(conn, 'INVALID_FORMAT', 'offer is only valid on /signal', 'offer');
      return;
    }
    const session = this.requireSession(conn, payload, 'offer');
    if (!session) {
      return;
    }
    if (!isPlainObject(payload.sdp) || typeof payload.sdp.sdp !== 'string') {
      this.sendError(conn, 'INVALID_FORMAT', 'sdp required', 'offer');
      return;
    }
    const peer = conn.peer;
    this.send(peer.ws, {
      type: 'offer',
      payload: {
        sessionId: session.id,
        from: conn.deviceId,
        fromName: conn.displayName,
        to: peer.deviceId,
        sdp: payload.sdp,
      },
    });
    this.send(conn.ws, {
      type: 'offer-forwarded',
      payload: { sessionId: session.id, from: conn.deviceId, to: peer.deviceId },
    });
  }

  handleP2PAnswer(conn, payload) {
    if (conn.endpoint !== 'signal') {
      this.sendError(conn, 'INVALID_FORMAT', 'answer is only valid on /signal', 'answer');
      return;
    }
    const session = this.requireSession(conn, payload, 'answer');
    if (!session) {
      return;
    }
    if (!isPlainObject(payload.sdp) || typeof payload.sdp.sdp !== 'string') {
      this.sendError(conn, 'INVALID_FORMAT', 'sdp required', 'answer');
      return;
    }
    const peer = conn.peer;
    this.send(peer.ws, {
      type: 'answer',
      payload: {
        sessionId: session.id,
        from: conn.deviceId,
        fromName: conn.displayName,
        to: peer.deviceId,
        sdp: payload.sdp,
      },
    });
    this.send(conn.ws, {
      type: 'answer-forwarded',
      payload: { sessionId: session.id, from: conn.deviceId, to: peer.deviceId },
    });
  }

  handleP2PIceCandidate(conn, payload) {
    if (conn.endpoint !== 'signal') {
      this.sendError(conn, 'INVALID_FORMAT', 'ice-candidate is only valid on /signal', 'ice-candidate');
      return;
    }
    const session = this.requireSession(conn, payload, 'ice-candidate');
    if (!session) {
      return;
    }
    if (!isPlainObject(payload.candidate)) {
      this.sendError(conn, 'INVALID_FORMAT', 'candidate required', 'ice-candidate');
      return;
    }
    const peer = conn.peer;
    this.send(peer.ws, {
      type: 'ice-candidate',
      payload: {
        sessionId: session.id,
        from: conn.deviceId,
        to: peer.deviceId,
        candidate: payload.candidate,
      },
    });
    this.send(conn.ws, {
      type: 'ice-candidate-forwarded',
      payload: { sessionId: session.id, from: conn.deviceId, to: peer.deviceId },
    });
  }

  handleRelayText(conn, payload) {
    if (conn.endpoint !== 'relay') {
      this.sendError(conn, 'INVALID_FORMAT', 'text is only valid on relay', 'text');
      return;
    }
    const session = this.requireSession(conn, payload, 'text');
    if (!session) {
      return;
    }
    if (
      typeof payload.text !== 'string' ||
      Buffer.byteLength(payload.text, 'utf8') > MAX_RELAY_TEXT_BYTES
    ) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid text payload', 'text');
      return;
    }
    const peer = conn.peer;
    this.send(peer.ws, {
      type: 'text',
      payload: {
        sessionId: session.id,
        from: conn.deviceId,
        fromName: conn.displayName,
        text: payload.text,
      },
    });
  }

  handleRelayFileMeta(conn, payload) {
    if (conn.endpoint !== 'relay') {
      this.sendError(conn, 'INVALID_FORMAT', 'file-meta is only valid on relay', 'file-meta');
      return;
    }
    const session = this.requireSession(conn, payload, 'file-meta');
    if (!session) {
      return;
    }
    const { transferId, fileSize } = payload;
    if (typeof transferId !== 'string' || !TRANSFER_ID_PATTERN.test(transferId)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid transferId', 'file-meta');
      return;
    }
    if (session.transfers.has(transferId)) {
      this.sendError(conn, 'TRANSFER_EXISTS', 'Transfer already exists', 'file-meta');
      return;
    }
    if (session.transfers.size >= MAX_TRANSFERS_PER_SESSION) {
      this.sendError(conn, 'TOO_MANY_TRANSFERS', 'Too many active transfers', 'file-meta');
      return;
    }
    const fileName = sanitizeFileName(payload.fileName);
    if (
      !fileName ||
      !Number.isSafeInteger(fileSize) ||
      fileSize < 0 ||
      fileSize > MAX_RELAY_FILE_SIZE
    ) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid file metadata', 'file-meta');
      return;
    }
    const fileType =
      typeof payload.fileType === 'string' && payload.fileType.length > 0
        ? payload.fileType.slice(0, 128)
        : 'application/octet-stream';
    let sha256 = null;
    if (payload.sha256 !== undefined) {
      if (typeof payload.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(payload.sha256)) {
        this.sendError(conn, 'INVALID_FORMAT', 'Invalid sha256', 'file-meta');
        return;
      }
      sha256 = payload.sha256.toLowerCase();
    }

    const peer = conn.peer;
    const transfer = {
      transferId,
      from: conn,
      to: peer,
      fileName,
      fileSize,
      fileType,
      sha256,
      nextChunkIndex: 0,
      totalChunks: null,
      receivedBytes: 0,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    session.transfers.set(transferId, transfer);
    this.send(peer.ws, {
      type: 'file-meta',
      payload: {
        sessionId: session.id,
        transferId,
        from: conn.deviceId,
        fromName: conn.displayName,
        fileName,
        fileSize,
        fileType,
        ...(sha256 ? { sha256 } : {}),
      },
    });
    this.send(conn.ws, {
      type: 'file-meta-sent',
      payload: { sessionId: session.id, transferId, to: peer.deviceId },
    });
  }

  lookupTransferForSender(conn, session, payload, originalType) {
    const transferId = payload.transferId;
    if (typeof transferId !== 'string' || !TRANSFER_ID_PATTERN.test(transferId)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid transferId', originalType);
      return null;
    }
    const transfer = session.transfers.get(transferId);
    if (!transfer) {
      this.sendError(conn, 'TRANSFER_NOT_FOUND', 'Transfer not found', originalType);
      return null;
    }
    if (transfer.from !== conn) {
      this.sendError(conn, 'FORBIDDEN_TRANSFER', 'Transfer does not belong to this sender', originalType);
      return null;
    }
    transfer.lastActivityAt = Date.now();
    return transfer;
  }

  handleRelayFileChunk(conn, payload) {
    if (conn.endpoint !== 'relay') {
      this.sendError(conn, 'INVALID_FORMAT', 'file-chunk is only valid on relay', 'file-chunk');
      return;
    }
    const session = this.requireSession(conn, payload, 'file-chunk');
    if (!session) {
      return;
    }
    const transfer = this.lookupTransferForSender(conn, session, payload, 'file-chunk');
    if (!transfer) {
      return;
    }
    const { chunk, chunkIndex, totalChunks } = payload;
    if (!isValidBase64Chunk(chunk)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid chunk payload', 'file-chunk');
      return;
    }
    const chunkBytes = Buffer.from(chunk, 'base64').length;
    if (chunkBytes > MAX_RELAY_CHUNK_BYTES) {
      this.sendError(conn, 'INVALID_FORMAT', 'Chunk too large', 'file-chunk');
      return;
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex !== transfer.nextChunkIndex) {
      this.sendError(conn, 'INVALID_FORMAT', 'Unexpected chunk sequence', 'file-chunk');
      return;
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 1_000_000) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid totalChunks', 'file-chunk');
      return;
    }
    if (transfer.totalChunks !== null && transfer.totalChunks !== totalChunks) {
      this.sendError(conn, 'INVALID_FORMAT', 'Inconsistent totalChunks', 'file-chunk');
      return;
    }
    if (chunkIndex >= totalChunks || transfer.receivedBytes + chunkBytes > transfer.fileSize) {
      this.sendError(conn, 'INVALID_FORMAT', 'Chunk exceeds declared file metadata', 'file-chunk');
      return;
    }
    transfer.totalChunks = totalChunks;
    transfer.nextChunkIndex += 1;
    transfer.receivedBytes += chunkBytes;
    const peer = conn.peer;
    this.send(peer.ws, {
      type: 'file-chunk',
      payload: {
        sessionId: session.id,
        transferId: transfer.transferId,
        chunk,
        chunkIndex,
        totalChunks,
        from: conn.deviceId,
      },
    });
  }

  handleRelayFileEnd(conn, payload) {
    if (conn.endpoint !== 'relay') {
      this.sendError(conn, 'INVALID_FORMAT', 'file-end is only valid on relay', 'file-end');
      return;
    }
    const session = this.requireSession(conn, payload, 'file-end');
    if (!session) {
      return;
    }
    const transfer = this.lookupTransferForSender(conn, session, payload, 'file-end');
    if (!transfer) {
      return;
    }
    const expectedChunks = transfer.totalChunks ?? 0;
    const complete =
      transfer.fileSize === 0
        ? transfer.nextChunkIndex === 0 && transfer.receivedBytes === 0
        : transfer.totalChunks !== null &&
          transfer.nextChunkIndex === expectedChunks &&
          transfer.receivedBytes === transfer.fileSize;
    if (!complete) {
      this.sendError(conn, 'INCOMPLETE_TRANSFER', 'Transfer is incomplete', 'file-end');
      return;
    }
    let sha256 = transfer.sha256;
    if (payload.sha256 !== undefined) {
      if (typeof payload.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(payload.sha256)) {
        this.sendError(conn, 'INVALID_FORMAT', 'Invalid sha256', 'file-end');
        return;
      }
      const endSha256 = payload.sha256.toLowerCase();
      if (sha256 && sha256 !== endSha256) {
        this.sendError(conn, 'CHECKSUM_MISMATCH', 'Declared checksums differ', 'file-end');
        return;
      }
      sha256 = endSha256;
    }
    const peer = conn.peer;
    this.send(peer.ws, {
      type: 'file-end',
      payload: {
        sessionId: session.id,
        transferId: transfer.transferId,
        from: conn.deviceId,
        ...(sha256 ? { sha256 } : {}),
      },
    });
    session.transfers.delete(transfer.transferId);
  }

  handleRelayFileCancel(conn, payload) {
    if (conn.endpoint !== 'relay') {
      this.sendError(conn, 'INVALID_FORMAT', 'file-cancel is only valid on relay', 'file-cancel');
      return;
    }
    const session = this.requireSession(conn, payload, 'file-cancel');
    if (!session) {
      return;
    }
    const transferId = payload.transferId;
    if (typeof transferId !== 'string' || !TRANSFER_ID_PATTERN.test(transferId)) {
      this.sendError(conn, 'INVALID_FORMAT', 'Invalid transferId', 'file-cancel');
      return;
    }
    const transfer = session.transfers.get(transferId);
    if (!transfer) {
      this.sendError(conn, 'TRANSFER_NOT_FOUND', 'Transfer not found', 'file-cancel');
      return;
    }
    if (transfer.from !== conn && transfer.to !== conn) {
      this.sendError(conn, 'FORBIDDEN_TRANSFER', 'Transfer does not belong to this session', 'file-cancel');
      return;
    }
    const peer = conn.peer;
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 128)
        : 'cancelled';
    session.transfers.delete(transferId);
    this.send(peer.ws, {
      type: 'file-cancel',
      payload: {
        sessionId: session.id,
        transferId,
        from: conn.deviceId,
        reason,
      },
    });
  }

  createSession(a, b, reason, endpoint, roles = { a: 'generator', b: 'verifier' }) {
    if (
      !a ||
      !b ||
      a === b ||
      a.endpoint !== endpoint ||
      b.endpoint !== endpoint ||
      !a.registered ||
      !b.registered ||
      a.session ||
      b.session ||
      a.ws.readyState !== WebSocket.OPEN ||
      b.ws.readyState !== WebSocket.OPEN
    ) {
      return null;
    }
    for (const account of new Set([a.account, b.account].filter(Boolean))) {
      if (this.accountAtSessionCap(account, endpoint)) {
        return null;
      }
    }
    this.revokeActiveCodeFor(a);
    this.revokeActiveCodeFor(b);
    const id = crypto.randomBytes(24).toString('base64url');
    const session = {
      id,
      endpoint,
      reason,
      a,
      b,
      roles: { ...roles },
      createdAt: Date.now(),
      closed: false,
      transfers: new Map(),
      graceUntil: null,
      transportWaiting: false,
      resumeTokenHashes: { a: null, b: null },
    };
    this.sessions.set(id, session);
    a.session = session;
    a.peer = b;
    b.session = session;
    b.peer = a;
    const tokens = {
      a: this.issueResumeToken(session, 'a'),
      b: this.issueResumeToken(session, 'b'),
    };
    return { session, tokens };
  }

  issueResumeToken(session, slot) {
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = sha256Hex(token);
    this.resumeTokens.set(hash, { session, slot });
    session.resumeTokenHashes[slot] = hash;
    return token;
  }

  revokeResumeToken(session, slot) {
    const hash = session.resumeTokenHashes?.[slot];
    if (!hash) {
      return;
    }
    const record = this.resumeTokens.get(hash);
    if (record && record.session === session) {
      this.resumeTokens.delete(hash);
    }
    session.resumeTokenHashes[slot] = null;
  }

  isMemberAttached(session, slot) {
    const member = session[slot];
    return !!member && member.session === session && member.ws.readyState === WebSocket.OPEN;
  }

  getAttachedMembership(conn) {
    const session = conn.session;
    if (!session || session.closed) {
      return null;
    }
    let slot = null;
    if (session.a === conn) {
      slot = 'a';
    } else if (session.b === conn) {
      slot = 'b';
    }
    if (!slot) {
      return null;
    }
    return { session, slot, otherSlot: slot === 'a' ? 'b' : 'a' };
  }

  handleResumeSession(conn, payload) {
    if (!conn.registered) {
      this.sendError(conn, 'NOT_REGISTERED', 'Register before resuming a session', 'resume-session');
      return;
    }
    if (conn.session) {
      this.sendError(conn, 'ALREADY_PAIRED', 'Already paired', 'resume-session');
      return;
    }
    const token = payload.resumeToken;
    if (typeof token !== 'string' || !RESUME_TOKEN_PATTERN.test(token)) {
      this.sendError(conn, 'RESUME_TOKEN_INVALID', 'Resume token is invalid or expired', 'resume-session');
      return;
    }
    const hash = sha256Hex(token);
    const record = this.resumeTokens.get(hash);
    if (!record) {
      this.sendError(conn, 'RESUME_TOKEN_INVALID', 'Resume token is invalid or expired', 'resume-session');
      return;
    }
    const { session, slot } = record;
    if (session.closed || session.endpoint !== conn.endpoint) {
      this.sendError(conn, 'RESUME_TOKEN_INVALID', 'Resume token is invalid or expired', 'resume-session');
      return;
    }
    const member = session[slot];
    if (!member) {
      this.sendError(conn, 'RESUME_TOKEN_INVALID', 'Resume token is invalid or expired', 'resume-session');
      return;
    }
    if (this.isMemberAttached(session, slot)) {
      this.sendError(
        conn,
        'RESUME_ALREADY_ATTACHED',
        'Session is already attached to another connection',
        'resume-session'
      );
      return;
    }
    const now = Date.now();
    if (session.graceUntil !== null && now >= session.graceUntil) {
      this.endSession(session, 'grace-expired', { notify: false });
      this.sendError(conn, 'RESUME_EXPIRED', 'Reconnect grace period has expired', 'resume-session');
      return;
    }
    const otherSlot = slot === 'a' ? 'b' : 'a';
    const other = session[otherSlot];

    // One-time rotation: the presented token hash is consumed before rebinding.
    this.resumeTokens.delete(hash);
    session.resumeTokenHashes[slot] = null;
    const newToken = this.issueResumeToken(session, slot);
    // A reattached peer means at least one peer is connected again: cancel grace
    // and clear any P2P transport-waiting state so renegotiation can proceed.
    session.graceUntil = null;
    session.transportWaiting = false;

    // Restore the server-issued opaque identity bound to this session slot.
    if (this.discoveryEnabled) {
      const index = this.deviceIndexes[conn.endpoint];
      if (index.get(conn.deviceId) === conn) {
        index.delete(conn.deviceId);
      }
    }
    conn.deviceId = member.deviceId;
    conn.displayName = member.displayName;
    if (this.discoveryEnabled) {
      this.deviceIndexes[conn.endpoint].set(conn.deviceId, conn);
    }
    session[slot] = conn;
    conn.session = session;
    conn.peer = other;
    this.revokeActiveCodeFor(conn);

    const otherAttached = this.isMemberAttached(session, otherSlot);
    if (otherAttached) {
      other.peer = conn;
    }

    this.send(conn.ws, {
      type: 'pair-resumed',
      payload: {
        sessionId: session.id,
        role: session.roles?.[slot] ?? 'member',
        reason: session.reason,
        peer: this.peerInfo(other),
        resumeToken: newToken,
        deviceId: conn.deviceId,
        peerConnected: otherAttached,
        disconnectGraceMs: this.disconnectGraceMs,
      },
    });
    if (otherAttached) {
      this.send(other.ws, {
        type: 'peer-resumed',
        payload: {
          sessionId: session.id,
          role: session.roles?.[otherSlot] ?? 'member',
          peer: this.peerInfo(conn),
        },
      });
    }
    if (this.discoveryEnabled) {
      this.broadcastList(session.endpoint);
    }
    if (conn.account) {
      this.scheduleAccountBroadcast(conn.endpoint, conn.account);
    }
    logger.info('Pairing resumed', {
      endpoint: session.endpoint,
      peerConnected: otherAttached,
    });
  }

  peerInfo(conn) {
    return { deviceId: conn.deviceId, displayName: conn.displayName };
  }

  sendPairEstablished(session, conn, role, resumeToken) {
    this.send(conn.ws, {
      type: 'pair-established',
      payload: {
        sessionId: session.id,
        role,
        reason: session.reason,
        peer: this.peerInfo(conn.peer),
        ...(resumeToken ? { resumeToken } : {}),
      },
    });
  }

  removeCodeEntry(entry) {
    if (!entry) {
      return;
    }
    const current = this.codesByHash.get(entry.hash);
    if (current === entry) {
      this.codesByHash.delete(entry.hash);
    }
    if (entry.owner.activeCodeHash === entry.hash) {
      entry.owner.activeCodeHash = null;
    }
  }

  endSession(session, reason, options = {}) {
    if (!session || session.closed) {
      return;
    }
    session.closed = true;
    session.graceUntil = null;
    session.transportWaiting = false;
    this.sessions.delete(session.id);
    this.revokeResumeToken(session, 'a');
    this.revokeResumeToken(session, 'b');
    const members = [session.a, session.b];
    for (const member of members) {
      this.revokeActiveCodeFor(member);
      if (member.session === session) {
        member.session = null;
        member.peer = null;
      }
    }
    session.transfers.clear();

    const { notify = false, exclude = null } = options;
    if (notify) {
      for (const member of members) {
        if (member === exclude) {
          continue;
        }
        const other = member === session.a ? session.b : session.a;
        if (member.ws.readyState === WebSocket.OPEN && member.registered) {
          this.send(member.ws, {
            type: 'peer-disconnect',
            payload: {
              sessionId: session.id,
              from: other.deviceId,
              to: member.deviceId,
              reason,
              sessionRetained: false,
              peerConnected: false,
            },
          });
        }
      }
    }
  }

  detachMember(session, conn, reason) {
    if (!session || session.closed || conn.session !== session) {
      return;
    }
    let slot = null;
    if (session.a === conn) {
      slot = 'a';
    } else if (session.b === conn) {
      slot = 'b';
    }
    if (!slot) {
      return;
    }
    conn.session = null;
    conn.peer = null;
    const otherSlot = slot === 'a' ? 'b' : 'a';
    const other = session[otherSlot];
    if (this.isMemberAttached(session, otherSlot)) {
      // One peer is still connected: keep the session waiting; the grace timer
      // only starts after BOTH peers are disconnected.
      session.graceUntil = null;
      this.send(other.ws, {
        type: 'peer-disconnect',
        payload: {
          sessionId: session.id,
          from: conn.deviceId,
          to: other.deviceId,
          reason,
          sessionRetained: true,
          peerConnected: false,
          graceUntil: null,
        },
      });
      return;
    }
    // Last peer disconnected: start grace or clean up immediately when disabled.
    if (this.disconnectGraceMs > 0) {
      session.graceUntil = Date.now() + this.disconnectGraceMs;
    } else {
      this.endSession(session, 'grace-disabled', { notify: false });
    }
  }

  cleanupConnection(conn) {
    if (!conn || conn._cleaned) {
      return;
    }
    conn._cleaned = true;
    if (conn.session && !conn.session.closed) {
      this.detachMember(conn.session, conn, 'peer-disconnected');
    }
    this.revokeActiveCodeFor(conn);
    if (this.discoveryEnabled && conn.registered && conn.deviceId) {
      const index = this.deviceIndexes[conn.endpoint];
      if (index.get(conn.deviceId) === conn) {
        index.delete(conn.deviceId);
      }
    }
    this.connections.delete(conn.id);
    if (conn.endpoint === 'signal') {
      this.signalConnections.delete(conn);
    } else {
      this.relayConnections.delete(conn);
    }
    if (this.discoveryEnabled) {
      this.broadcastList(conn.endpoint);
    }
    if (conn.account) {
      this.scheduleAccountBroadcast(conn.endpoint, conn.account);
    }
  }

  pruneExpired() {
    const now = Date.now();
    for (const [hash, entry] of this.codesByHash.entries()) {
      if (now > entry.expiresAt + this.pairing.verifyWindowMs) {
        this.removeCodeEntry(entry);
      }
    }
    for (const [hash, record] of this.usedCodeHashes.entries()) {
      if (record.expiresAt <= now) {
        this.usedCodeHashes.delete(hash);
      }
    }
    for (const [hash, record] of this.failedCodeAttempts.entries()) {
      if (record.expiresAt <= now) {
        this.failedCodeAttempts.delete(hash);
      }
    }
    for (const session of [...this.sessions.values()]) {
      if (session.closed) {
        continue;
      }
      if (session.graceUntil !== null && now >= session.graceUntil) {
        this.endSession(session, 'grace-expired', { notify: false });
        continue;
      }
      for (const [transferId, transfer] of session.transfers.entries()) {
        const lastActivity = transfer.lastActivityAt ?? transfer.createdAt;
        if (now - lastActivity > this.transferIdleTtlMs) {
          session.transfers.delete(transferId);
        }
      }
    }
  }

  send(ws, message) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  sendError(conn, code, message, originalType) {
    const payload = { code, message };
    if (originalType) {
      payload.originalType = originalType;
    }
    this.send(conn.ws, { type: 'error', payload });
  }

  start(port) {
    const listenPort = port || PORT;
    this.setupWebSocket();
    this.server.listen(listenPort, HOST, () => {
      logger.info(
        `Server started on http://${HOST}:${listenPort} (publicMode=${this.publicMode}, trustedLanDiscovery=${this.discoveryEnabled}, identityMode=${this.identityMode})`
      );
    });
  }

  stop() {
    clearInterval(this.pruneTimer);
    for (const conn of this.connections.values()) {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
    this.wss.close();
    this.server.close();
    this.connections.clear();
    this.signalConnections.clear();
    this.relayConnections.clear();
    this.deviceIndexes.signal.clear();
    this.deviceIndexes.relay.clear();
    this.codesByHash.clear();
    this.usedCodeHashes.clear();
    this.failedCodeAttempts.clear();
    this.sessions.clear();
    this.resumeTokens.clear();
    for (const timer of this.accountBroadcastTimers.values()) {
      clearTimeout(timer);
    }
    this.accountBroadcastTimers.clear();
    this.accountLastBroadcastAt.clear();
    logger.info('Server stopped');
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const server = new FileTransferServer();
    server.start();
  } catch (error) {
    logger.error('Invalid configuration:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
