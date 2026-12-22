import {
  Message,
  PairEstablishedPayload,
  ServerHelloPayload,
} from '../types';

type MessageHandler = (message: Message) => void;
type StateHandler = (state: 'open' | 'closed') => void;

interface ServerErrorPayload {
  code?: string;
  message?: string;
  originalType?: string;
}

function toServerError(payload: ServerErrorPayload): Error {
  const error = new Error(payload.message || payload.code || 'Server error');
  (error as Error & { code?: string }).code = payload.code;
  return error;
}

class WSClient {
  private ws: WebSocket | null = null;
  private url: string;
  private deviceId: string | null = null;
  private messageHandlers: Set<MessageHandler> = new Set();
  private stateHandlers: Set<StateHandler> = new Set();
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private reconnectDelay = 1000;
  private reconnectTimer: number | null = null;
  private shouldReconnect = true;
  private serverConfig: ServerHelloPayload | null = null;

  constructor() {
    // Vite dev server (any port): /ws is proxied to the backend.
    // Production static server: relay WS is on root path.
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsPath = import.meta.env.DEV ? '/ws' : '';
    this.url = `${protocol}//${window.location.host}${wsPath}`;
  }

  connect(deviceId?: string): Promise<string> {
    const self = this;
    return new Promise(function (resolve, reject) {
      self.shouldReconnect = true;
      if (deviceId) {
        self.deviceId = deviceId;
      }
      if (self.reconnectTimer !== null) {
        window.clearTimeout(self.reconnectTimer);
        self.reconnectTimer = null;
      }
      const socket = new WebSocket(self.url);
      self.ws = socket;
      let settled = false;

      socket.onopen = function () {
        if (self.ws !== socket) {
          return;
        }
        console.log('[WS] Connected');
        self.reconnectAttempts = 0;
        window.dispatchEvent(new Event('ws-connected'));
        self.notifyState('open');
        if (!settled) {
          settled = true;
          resolve(self.deviceId || '');
        }
      };

      socket.onmessage = function (event) {
        try {
          const message: Message = JSON.parse(event.data);
          console.log('[WS] Received:', message.type);
          if (message.type === 'hello') {
            self.serverConfig = message.payload as ServerHelloPayload;
          }
          if (message.type === 'registered') {
            const payload = message.payload as { deviceId?: unknown };
            if (typeof payload?.deviceId === 'string') {
              self.deviceId = payload.deviceId;
            }
          }
          self.messageHandlers.forEach(function (handler) {
            handler(message);
          });
        } catch (error) {
          console.error('[WS] Failed to parse message:', error);
        }
      };

      socket.onerror = function (error) {
        console.error('[WS] Error:', error);
        if (!settled) {
          settled = true;
          reject(error);
        }
      };

      socket.onclose = function () {
        if (self.ws === socket) {
          self.ws = null;
        }
        console.log('[WS] Disconnected');
        self.notifyState('closed');
        if (self.shouldReconnect && self.reconnectAttempts < self.maxReconnectAttempts) {
          self.reconnectAttempts++;
          console.log(
            '[WS] Reconnecting... (' +
              self.reconnectAttempts +
              '/' +
              self.maxReconnectAttempts +
              ')'
          );
          self.reconnectTimer = window.setTimeout(function () {
            self.reconnectTimer = null;
            self.connect().catch(function () {});
          }, self.reconnectDelay * self.reconnectAttempts);
        }
      };
    });
  }

  disconnect() {
    this.shouldReconnect = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    if (socket) {
      socket.onclose = null;
      socket.close();
      this.ws = null;
      this.notifyState('closed');
    }
  }

  send(message: Message) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    } else {
      console.warn('[WS] Cannot send, not connected');
    }
  }

  register(deviceId: string, name?: string) {
    const browserInfo = this.getBrowserInfo();
    this.deviceId = deviceId;
    this.send({
      type: 'register',
      payload: {
        deviceId,
        name: name || browserInfo.displayName,
        browser: browserInfo.browser,
        os: browserInfo.os,
        capabilities: ['text', 'file-transfer', 'short-code'],
      },
    });
  }

  getClients() {
    this.send({ type: 'clients' });
  }

  generateShortCode(): Promise<{
    shortCode: string;
    expiresAt: number;
    ttlMs: number;
    maxAttempts: number;
  }> {
    return this.request('generate-short-code', {}, 'short-code-generated');
  }

  verifyShortCode(shortCode: string): Promise<PairEstablishedPayload> {
    return this.request('verify-short-code', { shortCode }, 'short-code-verified');
  }

  revokeShortCode(shortCode?: string): Promise<void> {
    const payload: Record<string, unknown> = {};
    if (shortCode) {
      payload.shortCode = shortCode;
    }
    return this.request('revoke-short-code', payload, 'short-code-revoked').then(() => undefined);
  }

  resumeSession(resumeToken: string) {
    this.send({ type: 'resume-session', payload: { resumeToken } });
  }

  setDeviceId(deviceId: string) {
    this.deviceId = deviceId;
  }

  lanConnect(to: string): Promise<PairEstablishedPayload> {
    return this.request('lan-connect', { to }, 'pair-established');
  }

  accountConnect(to: string): Promise<PairEstablishedPayload> {
    return this.request('account-connect', { to }, 'pair-established');
  }

  sendText(sessionId: string, to: string, text: string) {
    this.send({
      type: 'text',
      payload: {
        sessionId,
        from: this.deviceId,
        to,
        text,
      },
    });
  }

  sendPeerDisconnect(sessionId: string, to: string, reason = 'local-disconnect') {
    this.send({
      type: 'peer-disconnect',
      payload: {
        sessionId,
        from: this.deviceId,
        to,
        reason,
      },
    });
  }

  private request<T>(
    type: string,
    payload: Record<string, unknown>,
    expectedType: string
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for ${expectedType}`));
      }, 10000);
      const handler = (message: Message) => {
        if (message.type === expectedType) {
          cleanup();
          resolve(message.payload as T);
          return;
        }
        if (message.type === 'error') {
          const errorPayload = (message.payload || {}) as ServerErrorPayload;
          if (errorPayload.originalType && errorPayload.originalType !== type) {
            return;
          }
          cleanup();
          reject(toServerError(errorPayload));
        }
      };
      const cleanup = () => {
        window.clearTimeout(timer);
        this.messageHandlers.delete(handler);
      };
      this.messageHandlers.add(handler);
      this.send({ type, payload });
    });
  }

  onMessage(handler: MessageHandler) {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onState(handler: StateHandler) {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  private notifyState(state: 'open' | 'closed') {
    this.stateHandlers.forEach((handler) => handler(state));
  }

  getDeviceId() {
    return this.deviceId;
  }

  getServerConfig(): ServerHelloPayload | null {
    return this.serverConfig;
  }

  isConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private getBrowserInfo() {
    const ua = navigator.userAgent;
    let browser = 'Unknown';
    let os = 'Unknown';

    if (ua.includes('Firefox')) browser = 'Firefox';
    else if (ua.includes('Chrome')) browser = 'Chrome';
    else if (ua.includes('Safari')) browser = 'Safari';
    else if (ua.includes('Edge')) browser = 'Edge';

    if (ua.includes('Windows')) os = 'Windows';
    else if (ua.includes('Mac')) os = 'macOS';
    else if (ua.includes('Linux')) os = 'Linux';
    else if (ua.includes('Android')) os = 'Android';
    else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';

    const displayName = `${browser} (${os})`;
    return { displayName, browser, os };
  }
}

export const wsClient = new WSClient();
