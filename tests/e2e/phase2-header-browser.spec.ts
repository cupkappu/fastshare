import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';

const PROXY_TOKEN = 'phase2-browser-proxy-token-0123456789abcdef';
const ACCOUNT = 'phase2-ui-alice';
const UA_A =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const UA_B =
  'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const UA_C =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

type Client = {
  label: string;
  context: BrowserContext;
  page: Page;
  logs: string[];
  pageErrors: string[];
};

type Backend = {
  port: number;
  child: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
};

type IdentityProxy = {
  port: number;
  close: () => Promise<void>;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Unable to allocate local port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs = 15000): Promise<void> {
  const started = Date.now();
  let lastError: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(75);
  }
  throw new Error(`Backend not ready at ${url}: ${String(lastError)}`);
}

async function startBackend(env: Record<string, string>): Promise<Backend> {
  const port = await getFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    output += chunk.toString();
  });
  await waitForHttp(`http://127.0.0.1:${port}/`);
  return {
    port,
    child,
    logs: () => output,
    stop: async () => {
      if (child.exitCode !== null || child.killed) {
        return;
      }
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null) {
            child.kill('SIGKILL');
            resolve();
          }
        }, 1500);
      });
    },
  };
}

function isStrippedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('remote-') ||
    lower === 'x-fastshare-proxy-token' ||
    lower === 'cookie' ||
    lower === 'authorization'
  );
}

async function startIdentityProxy(
  targetPort: number,
  identityHeaders: Record<string, string> | null
): Promise<IdentityProxy> {
  const server = http.createServer((req, res) => {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || isStrippedHeader(name)) {
        continue;
      }
      headers[name] = value;
    }
    if (identityHeaders) {
      for (const [name, value] of Object.entries(identityHeaders)) {
        headers[name] = value;
      }
    }
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamResponse) => {
        res.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
        upstreamResponse.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end('Bad Gateway');
    });
    req.pipe(upstream);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      const lines = [`GET ${req.url || '/'} HTTP/1.1`];
      const raw = req.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        if (isStrippedHeader(raw[i])) {
          continue;
        }
        lines.push(`${raw[i]}: ${raw[i + 1]}`);
      }
      if (identityHeaders) {
        for (const [name, value] of Object.entries(identityHeaders)) {
          lines.push(`${name}: ${value}`);
        }
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  const port = await getFreePort();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    port,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function installProbes(): void {
  const target = window as unknown as Record<string, unknown>;
  target.__incoming = [];
  const NativeWebSocket = window.WebSocket;
  class TrackedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data)) as {
            type: string;
            payload?: Record<string, unknown>;
          };
          let safePayload: unknown = message.payload;
          if (message.type === 'short-code-generated') {
            safePayload = {
              expiresAt: message.payload?.expiresAt,
              ttlMs: message.payload?.ttlMs,
            };
          } else if (message.type === 'pair-established' || message.type === 'short-code-verified') {
            safePayload = {
              sessionId: message.payload?.sessionId,
              role: message.payload?.role,
              reason: message.payload?.reason,
              peer: message.payload?.peer,
            };
          }
          (target.__incoming as unknown[]).push({ type: message.type, payload: safePayload });
        } catch {
          // Ignore non-JSON frames.
        }
      });
    }
  }
  window.WebSocket = TrackedWebSocket as unknown as typeof WebSocket;
}

async function openClient(
  browser: Browser,
  baseUrl: string,
  label: string,
  userAgent: string
): Promise<Client> {
  const context = await browser.newContext({ userAgent });
  await context.addInitScript(installProbes);
  const page = await context.newPage();
  const logs: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      logs.push(`${message.type()}: ${message.text()}`);
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  await page.goto(baseUrl);
  await page.waitForSelector('h1', { timeout: 15000 });
  return { label, context, page, logs, pageErrors };
}

async function waitRegistered(page: Page, endpointMessage: 'register-ack' | 'registered'): Promise<void> {
  await page.waitForFunction(
    (type) => {
      const incoming = ((window as any).__incoming || []) as Array<{ type: string }>;
      const p2pId = localStorage.getItem('p2p-device-id') || '';
      const relayId = localStorage.getItem('fastshare-relay-device-id') || '';
      return (
        incoming.some((message) => message.type === 'hello') &&
        incoming.some((message) => message.type === type) &&
        /^peer-[a-f0-9]{24}$/.test(p2pId) &&
        /^peer-[a-f0-9]{24}$/.test(relayId)
      );
    },
    endpointMessage,
    { timeout: 10000 }
  );
}

async function readAppConfig(page: Page) {
  return page.evaluate(() => {
    const app = document.querySelector('.app') as HTMLElement | null;
    const notice = document.querySelector('.mode-notice') as HTMLElement | null;
    return {
      mode: app?.dataset.mode || null,
      publicMode: app?.dataset.publicMode || null,
      discoveryEnabled: app?.dataset.discoveryEnabled || null,
      identityMode: app?.dataset.identityMode || null,
      authenticated: app?.dataset.identityAuthenticated || null,
      accountDiscovery: app?.dataset.accountDiscoveryEnabled || null,
      notice: (notice?.textContent || '').replace(/\s+/g, ' ').trim(),
    };
  });
}

async function readUiState(page: Page) {
  return page.evaluate(() => ({
    connected: !!document.querySelector('.connected-device'),
    statusText:
      document.querySelector('.connection-status__text')?.textContent?.trim() || null,
    remoteId:
      document.querySelector('.connection-status__id code')?.textContent?.trim() || null,
    relayHeader: document.querySelector('.device-list h3')?.textContent?.trim() || null,
    relayItems: Array.from(document.querySelectorAll('.device-list .device-item')).map(
      (element) => ({
        id: element.getAttribute('data-device-id') || '',
        text: (element.textContent || '').replace(/\s+/g, ' ').trim(),
      })
    ),
    p2pHeader: document.querySelector('.p2p-header h3')?.textContent?.trim() || null,
    p2pItems: Array.from(
      document.querySelectorAll('.p2p-device-section .device-item')
    ).map((element) => ({
      id: element.getAttribute('data-device-id') || '',
      text: (element.textContent || '').replace(/\s+/g, ' ').trim(),
    })),
    relayEmptyText:
      document.querySelector('.device-list .no-devices')?.textContent?.trim() || null,
    p2pEmptyText:
      document.querySelector('.p2p-device-section .no-devices')?.textContent?.trim() || null,
    hasPairingPanel: !!document.querySelector('.short-code-section'),
  }));
}

async function readIncoming(page: Page) {
  return page.evaluate(
    () =>
      ((window as any).__incoming || []) as Array<{
        type: string;
        payload?: Record<string, unknown>;
      }>
  );
}

async function waitForRelayItemCount(page: Page, count: number): Promise<void> {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('.device-list .device-item').length === expected,
    count,
    { timeout: 10000 }
  );
}

async function waitForP2pItemCount(page: Page, count: number): Promise<void> {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('.p2p-device-section .device-item').length === expected,
    count,
    { timeout: 10000 }
  );
}

async function waitDisconnected(a: Client, b: Client, timeout = 8000): Promise<void> {
  await Promise.all([
    a.page.waitForFunction(() => !document.querySelector('.connected-device'), null, { timeout }),
    b.page.waitForFunction(() => !document.querySelector('.connected-device'), null, { timeout }),
  ]);
}

async function switchToP2P(page: Page): Promise<void> {
  await page.locator('.mode-switch button', { hasText: 'P2P' }).click();
  await page.waitForSelector('.p2p-device-section', { timeout: 5000 });
}

let backend: Backend;
let aliceProxy: IdentityProxy;
let anonProxy: IdentityProxy;
let buildDone = false;

test.describe('Phase 2 browser: same-account discovery and click-to-connect', () => {
  test.describe.configure({ mode: 'serial', timeout: 120000 });

  test.beforeAll(async () => {
    if (!buildDone) {
      execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: process.cwd(),
        stdio: 'pipe',
      });
      buildDone = true;
    }
    backend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      IDENTITY_MODE: 'header',
      PROXY_TOKEN,
      DISCONNECT_GRACE_SECONDS: '5',
    });
    aliceProxy = await startIdentityProxy(backend.port, {
      'Remote-User': ACCOUNT,
      'X-FastShare-Proxy-Token': PROXY_TOKEN,
    });
    anonProxy = await startIdentityProxy(backend.port, null);
  });

  test.afterAll(async () => {
    await Promise.all([aliceProxy?.close(), anonProxy?.close(), backend?.stop()]);
    const logs = backend?.logs() || '';
    expect(logs).not.toContain(PROXY_TOKEN);
    expect(logs).not.toContain(ACCOUNT);
  });

  test('Relay: same-account list empty/loading/list states, click-to-connect, immediate unpair, anonymous short-code fallback', async ({ browser }) => {
    const aliceUrl = `http://127.0.0.1:${aliceProxy.port}`;
    const anonUrl = `http://127.0.0.1:${anonProxy.port}`;
    const a = await openClient(browser, aliceUrl, 'Alice-A', UA_A);
    const b = await openClient(browser, aliceUrl, 'Alice-B', UA_B);
    const c = await openClient(browser, anonUrl, 'Anon-C', UA_C);
    try {
      await Promise.all([
        waitRegistered(a.page, 'registered'),
        waitRegistered(b.page, 'registered'),
        waitRegistered(c.page, 'registered'),
      ]);

      const configA = await readAppConfig(a.page);
      const configB = await readAppConfig(b.page);
      const configC = await readAppConfig(c.page);
      expect(configA.identityMode).toBe('header');
      expect(configA.authenticated).toBe('true');
      expect(configA.accountDiscovery).toBe('true');
      expect(configA.notice).toContain('同帳號模式');
      expect(configA.notice).toContain(ACCOUNT);
      expect(configB.authenticated).toBe('true');
      expect(configC.identityMode).toBe('header');
      expect(configC.authenticated).toBe('false');
      expect(configC.accountDiscovery).toBe('false');
      expect(configC.notice).toContain('身份未驗證');

      await waitForRelayItemCount(a.page, 1);
      await waitForRelayItemCount(b.page, 1);
      const stateA = await readUiState(a.page);
      const stateB = await readUiState(b.page);
      const stateC = await readUiState(c.page);
      expect(stateA.relayHeader).toBe('Same-account devices (1)');
      expect(stateB.relayHeader).toBe('Same-account devices (1)');
      expect(stateA.relayItems[0].id).toBe(
        await b.page.evaluate(() => localStorage.getItem('fastshare-relay-device-id') || '')
      );
      expect(stateA.relayItems[0].text).toContain('Firefox (Linux)');
      expect(stateA.relayItems[0].id).not.toBe(
        await a.page.evaluate(() => localStorage.getItem('fastshare-relay-device-id') || '')
      );
      expect(stateB.relayItems[0].id).toBe(
        await a.page.evaluate(() => localStorage.getItem('fastshare-relay-device-id') || '')
      );
      expect(stateC.relayHeader).toBe('Connected Devices (0)');
      expect(stateC.relayItems).toHaveLength(0);
      expect(stateC.hasPairingPanel).toBe(true);

      const incomingBeforeClickA = await readIncoming(a.page);
      expect(incomingBeforeClickA.some((message) => message.type === 'pair-established')).toBe(
        false
      );

      await a.page.locator('.device-list .device-item').first().click();
      await Promise.all([
        a.page.waitForSelector('.connected-device', { timeout: 10000 }),
        b.page.waitForSelector('.connected-device', { timeout: 10000 }),
      ]);
      const incomingAfterClickA = await readIncoming(a.page);
      const incomingAfterClickB = await readIncoming(b.page);
      const pairA = incomingAfterClickA.find((message) => message.type === 'pair-established');
      const pairB = incomingAfterClickB.find((message) => message.type === 'pair-established');
      expect(pairA?.payload?.reason).toBe('account');
      expect(pairB?.payload?.reason).toBe('account');
      expect(pairA?.payload?.sessionId).toBe(pairB?.payload?.sessionId);
      expect(
        incomingAfterClickA.some((message) => message.type === 'short-code-generated')
      ).toBe(false);

      await a.page.locator('.connected-device .disconnect-btn').click();
      await waitDisconnected(a, b);
      const pairCountAfterUnpair = (await readIncoming(a.page)).filter(
        (message) => message.type === 'pair-established'
      ).length;
      await sleep(600);
      expect(
        (await readIncoming(a.page)).filter((message) => message.type === 'pair-established')
          .length
      ).toBe(pairCountAfterUnpair);
      expect((await readUiState(a.page)).connected).toBe(false);
      expect((await readUiState(b.page)).connected).toBe(false);

      await c.page.locator('.short-code-section .generate-btn').click();
      await c.page.waitForSelector('.short-code-display strong', { timeout: 5000 });
      const code = (
        (await c.page.locator('.short-code-display strong').textContent()) || ''
      ).trim();
      expect(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);
      await b.page.locator('.short-code-section .enter-code-btn').click();
      await b.page.locator('.short-code-input').fill(code);
      await b.page.locator('.connect-btn').click();
      await Promise.all([
        b.page.waitForSelector('.connected-device', { timeout: 10000 }),
        c.page.waitForSelector('.connected-device', { timeout: 10000 }),
      ]);
      const fallbackIncomingB = await readIncoming(b.page);
      expect(
        fallbackIncomingB.some(
          (message) =>
            (message.type === 'pair-established' || message.type === 'short-code-verified') &&
            message.payload?.reason === 'short-code'
        )
      ).toBe(true);
      expect(a.logs.filter((line) => line.includes(PROXY_TOKEN))).toEqual([]);
      expect(c.logs.filter((line) => line.includes(ACCOUNT))).toEqual([]);
      expect([...a.pageErrors, ...b.pageErrors, ...c.pageErrors]).toEqual([]);
    } finally {
      await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
    }
  });

  test('P2P: same-account list click connects over WebRTC; anonymous sees empty list and can still pair with code', async ({ browser }) => {
    const aliceUrl = `http://127.0.0.1:${aliceProxy.port}`;
    const anonUrl = `http://127.0.0.1:${anonProxy.port}`;
    const a = await openClient(browser, aliceUrl, 'P2P-Alice-A', UA_A);
    const b = await openClient(browser, aliceUrl, 'P2P-Alice-B', UA_B);
    const c = await openClient(browser, anonUrl, 'P2P-Anon-C', UA_C);
    try {
      await Promise.all([
        waitRegistered(a.page, 'register-ack'),
        waitRegistered(b.page, 'register-ack'),
        waitRegistered(c.page, 'register-ack'),
      ]);
      await Promise.all([
        switchToP2P(a.page),
        switchToP2P(b.page),
        switchToP2P(c.page),
      ]);
      await waitForP2pItemCount(a.page, 1);
      await waitForP2pItemCount(b.page, 1);
      await waitForP2pItemCount(c.page, 0);

      const stateA = await readUiState(a.page);
      const stateB = await readUiState(b.page);
      const stateC = await readUiState(c.page);
      expect(stateA.p2pHeader).toBe('Same-account devices (1)');
      expect(stateB.p2pHeader).toBe('Same-account devices (1)');
      expect(stateA.p2pItems[0].id).toBe(
        await b.page.evaluate(() => localStorage.getItem('p2p-device-id') || '')
      );
      expect(stateA.p2pItems[0].text).toContain('Firefox (Linux)');
      expect(stateA.p2pItems[0].text).toContain('online');
      expect(stateC.p2pHeader).toBe('Online Devices (0)');
      expect(stateC.p2pEmptyText).toContain('Public mode');
      expect(stateC.hasPairingPanel).toBe(true);

      await a.page.locator('.p2p-device-section .device-item').first().click();
      await Promise.all([
        a.page.waitForSelector('.connected-device', { timeout: 15000 }),
        b.page.waitForSelector('.connected-device', { timeout: 15000 }),
      ]);
      const pairIncomingA = (await readIncoming(a.page)).find(
        (message) => message.type === 'pair-established'
      );
      const pairIncomingB = (await readIncoming(b.page)).find(
        (message) => message.type === 'pair-established'
      );
      expect(pairIncomingA?.payload?.reason).toBe('account');
      expect(pairIncomingB?.payload?.reason).toBe('account');
      expect(pairIncomingA?.payload?.sessionId).toBe(pairIncomingB?.payload?.sessionId);

      await a.page.locator('.shared-textarea').fill('phase2-account-p2p-text');
      await b.page.waitForFunction(
        () =>
          (document.querySelector('.shared-textarea')?.textContent || '').includes(
            'phase2-account-p2p-text'
          ),
        null,
        { timeout: 10000 }
      );

      await a.page.locator('.connected-device .disconnect-btn').click();
      await waitDisconnected(a, b);
      const pairCount = (await readIncoming(a.page)).filter(
        (message) => message.type === 'pair-established'
      ).length;
      await sleep(600);
      expect(
        (await readIncoming(a.page)).filter((message) => message.type === 'pair-established')
          .length
      ).toBe(pairCount);

      await c.page.locator('.short-code-section .generate-btn').click();
      await c.page.waitForSelector('.short-code-display strong', { timeout: 5000 });
      const code = (
        (await c.page.locator('.short-code-display strong').textContent()) || ''
      ).trim();
      expect(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);
      await b.page.locator('.short-code-section .enter-code-btn').click();
      await b.page.locator('.short-code-input').fill(code);
      await b.page.locator('.connect-btn').click();
      await Promise.all([
        b.page.waitForSelector('.connected-device', { timeout: 15000 }),
        c.page.waitForSelector('.connected-device', { timeout: 15000 }),
      ]);
      expect([...a.pageErrors, ...b.pageErrors, ...c.pageErrors]).toEqual([]);
    } finally {
      await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
    }
  });
});
