import { chromium, expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';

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
  consoleLogs: string[];
  pageErrors: string[];
  requests: string[];
};

type Backend = {
  port: number;
  child: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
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

function installProbes(): void {
  const target = window as unknown as Record<string, unknown>;
  target.__incoming = [];
  target.__relayDropFileChunksAfterFirst = false;
  target.__relayFileChunksSeen = 0;
  target.__relayDroppedChunks = 0;
  target.__pcs = [];
  target.__channels = [];

  const NativeWebSocket = window.WebSocket;
  class TrackedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data)) as { type: string };
          (target.__incoming as unknown[]).push({ type: message.type });
        } catch {
          // Ignore non-JSON frames.
        }
      });
    }
  }
  window.WebSocket = TrackedWebSocket as unknown as typeof WebSocket;

  const nativeWebSocketSend = NativeWebSocket.prototype.send;
  NativeWebSocket.prototype.send = function sendWithRelayDrop(
    this: WebSocket,
    data: string | ArrayBufferLike | Blob | ArrayBufferView
  ) {
    if (typeof data === 'string' && target.__relayDropFileChunksAfterFirst === true) {
      try {
        const parsed = JSON.parse(data) as { type?: string };
        if (parsed?.type === 'file-chunk') {
          const seen =
            typeof target.__relayFileChunksSeen === 'number' ? target.__relayFileChunksSeen : 0;
          if (seen >= 1) {
            const dropped =
              typeof target.__relayDroppedChunks === 'number'
                ? target.__relayDroppedChunks
                : 0;
            target.__relayDroppedChunks = dropped + 1;
            return;
          }
          target.__relayFileChunksSeen = seen + 1;
        }
      } catch {
        // Non-JSON frames pass through unchanged.
      }
    }
    return nativeWebSocketSend.call(this, data);
  };

  const NativePeerConnection = window.RTCPeerConnection;
  const trackChannel = (channel: RTCDataChannel) => {
    (target.__channels as unknown[]).push({ label: channel.label, channel });
    return channel;
  };
  class TrackedPeerConnection extends NativePeerConnection {
    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      (target.__pcs as unknown[]).push(this);
      this.addEventListener('datachannel', (event) => trackChannel(event.channel));
    }

    createDataChannel(label: string, dataChannelDict?: RTCDataChannelInit): RTCDataChannel {
      return trackChannel(super.createDataChannel(label, dataChannelDict));
    }
  }
  window.RTCPeerConnection = TrackedPeerConnection as unknown as typeof RTCPeerConnection;
}

async function openClient(
  browser: Browser,
  baseUrl: string,
  label: string,
  userAgent: string,
  options: { urlSuffix?: string; relayToken?: string; p2pToken?: string } = {}
): Promise<Client> {
  const context = await browser.newContext({ userAgent });
  await context.addInitScript(installProbes);
  const page = await context.newPage();
  const consoleLogs: string[] = [];
  const pageErrors: string[] = [];
  const requests: string[] = [];
  page.on('console', (message) => {
    consoleLogs.push(`${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (request) => {
    requests.push(request.url());
  });
  if (options.relayToken || options.p2pToken) {
    // Seed sessionStorage once on the app origin, then navigate again so the
    // app starts with the stored token. (A persistent init script would reset
    // the rotated token on later reloads.)
    await page.goto(baseUrl);
    await page.evaluate(
      ({ relayToken, p2pToken }: { relayToken?: string; p2pToken?: string }) => {
        if (relayToken) {
          window.sessionStorage.setItem('fastshare-relay-resume-token', relayToken);
        }
        if (p2pToken) {
          window.sessionStorage.setItem('fastshare-p2p-resume-token', p2pToken);
        }
      },
      { relayToken: options.relayToken, p2pToken: options.p2pToken }
    );
  }
  await page.goto(`${baseUrl}${options.urlSuffix || ''}`);
  await page.waitForSelector('h1', { timeout: 15000 });
  return { label, context, page, consoleLogs, pageErrors, requests };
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

async function generateCode(page: Page): Promise<string> {
  await page.locator('.short-code-section .generate-btn').click();
  await page.waitForSelector('.short-code-display strong', { timeout: 5000 });
  const code = ((await page.locator('.short-code-display strong').textContent()) || '').trim();
  expect(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);
  return code;
}

async function enterCode(page: Page, code: string): Promise<void> {
  await page.locator('.short-code-section .enter-code-btn').click();
  await page.locator('.short-code-input').fill(code);
  await page.locator('.connect-btn').click();
}

async function waitConnectedUi(a: Client, b: Client, timeout = 15000): Promise<void> {
  await Promise.all([
    a.page.waitForSelector('.connected-device', { timeout }),
    b.page.waitForSelector('.connected-device', { timeout }),
  ]);
}

async function waitForSharedText(page: Page, needle: string, timeout = 10000): Promise<boolean> {
  try {
    await page.waitForFunction(
      (text) => {
        const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
        return !!editor && (editor.innerText || '').includes(text);
      },
      needle,
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function waitForOpenChannels(page: Page, timeout = 15000): Promise<void> {
  await page.waitForFunction(
    () => {
      const channels = ((window as any).__channels || []) as Array<{
        label: string;
        channel: RTCDataChannel;
      }>;
      const open = channels.filter((item) => item.channel.readyState === 'open');
      return ['control', 'file', 'text'].every((label) => open.some((item) => item.label === label));
    },
    undefined,
    { timeout }
  );
}

async function switchToP2P(page: Page): Promise<void> {
  await page.locator('.mode-switch button', { hasText: 'P2P' }).click();
  await page.waitForSelector('.p2p-device-section', { timeout: 5000 });
}

async function forcePeerConnectionState(
  page: Page,
  state: 'disconnected' | 'failed' | 'closed'
): Promise<void> {
  await page.evaluate((targetState) => {
    const pcs = (((window as any).__pcs || []) as RTCPeerConnection[]).slice();
    const pc =
      [...pcs].reverse().find((candidate) => candidate.connectionState === 'connected') ||
      pcs[pcs.length - 1];
    if (!pc) {
      throw new Error('No RTCPeerConnection found');
    }
    Object.defineProperty(pc, 'connectionState', {
      configurable: true,
      get: () => targetState,
    });
    pc.dispatchEvent(new Event('connectionstatechange'));
  }, state);
}

async function readErrorText(page: Page): Promise<string | null> {
  const error = page.locator('.error-message');
  if ((await error.count()) === 0) {
    return null;
  }
  return ((await error.first().textContent()) || '').trim();
}

async function readStoredToken(page: Page, key: string): Promise<string | null> {
  return page.evaluate((storageKey) => window.sessionStorage.getItem(storageKey), key);
}

async function expectTokenRejected(
  backendPort: number,
  requestPath: '/ws' | '/signal',
  token: string,
  expectedCodes: string[]
): Promise<void> {
  const ws = new WebSocket(`ws://127.0.0.1:${backendPort}${requestPath}`);
  const messages: Array<{ type: string; payload?: Record<string, any> }> = [];
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString()));
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const waitForType = async (type: string) => {
    const started = Date.now();
    while (Date.now() - started < 4000) {
      const index = messages.findIndex((message) => message.type === type);
      if (index !== -1) {
        return messages.splice(index, 1)[0];
      }
      await sleep(15);
    }
    throw new Error(`Timed out waiting for ${type}`);
  };
  await waitForType('hello');
  ws.send(
    JSON.stringify({
      type: 'register',
      payload: { deviceId: 'raw-replay', displayName: 'Raw Replay' },
    })
  );
  await waitForType(requestPath === '/signal' ? 'register-ack' : 'registered');
  ws.send(JSON.stringify({ type: 'resume-session', payload: { resumeToken: token } }));
  const response = await waitForType('error');
  expect(expectedCodes).toContain(response.payload?.code);
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
    setTimeout(resolve, 300);
  });
}

async function navigateFullReload(page: Page, url: string): Promise<void> {
  await page.evaluate((target) => window.history.replaceState(null, '', target), url);
  await page.reload();
  await page.waitForSelector('h1', { timeout: 10000 });
}

async function waitForNoHash(page: Page): Promise<void> {
  await page.waitForFunction(() => !window.location.hash.includes('pair='), undefined, {
    timeout: 8000,
  });
}

let shortBackend: Backend;
let qrBackend: Backend;
let zeroBackend: Backend;
let transportBackend: Backend;
let browser: Browser;
let browserServer: Awaited<ReturnType<typeof chromium.launchServer>> | null = null;
const observedCodes: string[] = [];
const observedTokens: string[] = [];

async function settleWithin(promise: Promise<unknown>, timeoutMs = 5000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

test.describe('Phase 1 browser acceptance: QR pairing, TTL UI, disconnect grace, resume tokens', () => {
  test.describe.configure({ mode: 'serial', timeout: 240000 });

  test.beforeAll(async () => {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
    shortBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '3',
      PAIRING_CODE_MAX_ATTEMPTS: '5',
      PAIRING_VERIFY_WINDOW_SECONDS: '10',
      RELAY_TRANSFER_IDLE_TTL_SECONDS: '1',
      DISCONNECT_GRACE_SECONDS: '3',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
    qrBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '120',
      PAIRING_CODE_MAX_ATTEMPTS: '3',
      PAIRING_VERIFY_WINDOW_SECONDS: '60',
      RELAY_TRANSFER_IDLE_TTL_SECONDS: '1',
      DISCONNECT_GRACE_SECONDS: '3',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
    zeroBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '120',
      PAIRING_CODE_MAX_ATTEMPTS: '5',
      PAIRING_VERIFY_WINDOW_SECONDS: '60',
      DISCONNECT_GRACE_SECONDS: '0',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
    transportBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '120',
      PAIRING_CODE_MAX_ATTEMPTS: '5',
      PAIRING_VERIFY_WINDOW_SECONDS: '60',
      RELAY_TRANSFER_IDLE_TTL_SECONDS: '1',
      DISCONNECT_GRACE_SECONDS: '5',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
    browserServer = await chromium.launchServer({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
    browser = await chromium.connect(browserServer.wsEndpoint());
  });

  test.afterAll(async () => {
    // Stop isolated backends first so a slow browser teardown can never leave
    // test servers behind.
    await Promise.all([
      shortBackend?.stop(),
      qrBackend?.stop(),
      zeroBackend?.stop(),
      transportBackend?.stop(),
    ]);
    if (browser) {
      await settleWithin(
        (async () => {
          for (const ctx of browser!.contexts()) {
            await ctx.close().catch(() => undefined);
          }
          await browser!.close();
        })()
      );
    }
    if (browserServer) {
      await settleWithin(browserServer.kill());
    }
    for (const code of observedCodes) {
      expect(shortBackend?.logs().includes(code)).toBe(false);
      expect(qrBackend?.logs().includes(code)).toBe(false);
      expect(zeroBackend?.logs().includes(code)).toBe(false);
      expect(transportBackend?.logs().includes(code)).toBe(false);
    }
    for (const token of observedTokens) {
      expect(shortBackend?.logs().includes(token)).toBe(false);
      expect(qrBackend?.logs().includes(token)).toBe(false);
      expect(zeroBackend?.logs().includes(token)).toBe(false);
      expect(transportBackend?.logs().includes(token)).toBe(false);
    }
  });

  test('QR payload uses origin + #pair fragment, auto-submits after registration, removes fragment, manual fallback works; expired/used/invalid/max-attempts handled', async () => {
    const baseUrl = `http://127.0.0.1:${qrBackend.port}`;
    const a = await openClient(browser, baseUrl, 'QR-A', UA_A);
    let b: Client | null = null;
    try {
      await waitRegistered(a.page, 'registered');
      const code = await generateCode(a.page);
      observedCodes.push(code);

      const qr = a.page.locator('.short-code-display .qr-code');
      await expect(qr).toBeVisible();
      const qrPayload = await qr.getAttribute('data-qr-payload');
      expect(qrPayload).toBe(`${baseUrl}/#pair=${code}&mode=relay`);
      expect(qrPayload).not.toContain('?pair=');
      expect(await qr.locator('svg rect').count()).toBeGreaterThan(100);
      await expect(a.page.locator('.short-code-display strong')).toHaveText(code);
      await expect(a.page.locator('.copy-code-btn')).toBeVisible();
      // QR is generated locally: no external network requests.
      const externalRequests = a.requests.filter((url) => !url.startsWith(baseUrl) && !url.startsWith('data:'));
      expect(externalRequests).toEqual([]);

      // B opens the QR URL directly; after registration the page auto-submits
      // the fragment code, connects, and removes the fragment via replaceState.
      b = await openClient(browser, baseUrl, 'QR-B', UA_B, { urlSuffix: `#pair=${code}&mode=relay` });
      await waitConnectedUi(a, b, 15000);
      await waitForNoHash(b.page);
      expect(b.page.url()).not.toContain('#pair=');
      expect(b.page.url()).not.toContain(code);
      const tokenA = await readStoredToken(a.page, 'fastshare-relay-resume-token');
      const tokenB = await readStoredToken(b.page, 'fastshare-relay-resume-token');
      expect(tokenA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenB).toMatch(/^[A-Za-z0-9_-]{43}$/);
      observedTokens.push(tokenA!, tokenB!);
      expect(await a.page.evaluate(() => JSON.stringify(localStorage))).not.toContain(tokenA!);
      expect(await b.page.evaluate(() => JSON.stringify(localStorage))).not.toContain(tokenB!);
      expect(a.page.url()).not.toContain(tokenA!);
      expect(b.page.url()).not.toContain(tokenB!);
      for (const client of [a, b]) {
        const logs = client.consoleLogs.join('\n');
        expect(logs).not.toContain(code);
        expect(logs).not.toContain(tokenA!);
        expect(logs).not.toContain(tokenB!);
      }

      // Text sync works after QR pairing.
      await a.page.locator('.shared-textarea').fill('qr-paired-text');
      expect(await waitForSharedText(b.page, 'qr-paired-text')).toBe(true);

      // Manual code fallback still works after explicit disconnect.
      await a.page.locator('.connected-device .disconnect-btn').click();
      await Promise.all([
        a.page.waitForSelector('.connected-device', { state: 'detached', timeout: 8000 }),
        b.page.waitForSelector('.connected-device', { state: 'detached', timeout: 8000 }),
      ]);
      const secondCode = await generateCode(a.page);
      observedCodes.push(secondCode);
      expect(secondCode).not.toBe(code);
      expect(await a.page.locator('.short-code-display .qr-code').getAttribute('data-qr-payload')).toBe(
        `${baseUrl}/#pair=${secondCode}&mode=relay`
      );
      await enterCode(b.page, secondCode);
      await waitConnectedUi(a, b, 10000);

      // Used code via QR URL: clear error + fragment removed + pairing panel available.
      const usedPage = await openClient(browser, baseUrl, 'QR-USED', UA_C, {
        urlSuffix: `#pair=${secondCode}&mode=relay`,
      });
      await usedPage.page.waitForFunction(
        () => {
          const error = document.querySelector('.error-message')?.textContent || '';
          return /already been used/i.test(error);
        },
        undefined,
        { timeout: 8000 }
      );
      await waitForNoHash(usedPage.page);
      await expect(usedPage.page.locator('.short-code-section .generate-btn')).toBeVisible();
      await usedPage.context.close();

      // Invalid code via QR URL.
      const invalidPage = await openClient(browser, baseUrl, 'QR-INVALID-1', UA_C, {
        urlSuffix: '#pair=AAAAAA-AA&mode=relay',
      });
      await invalidPage.page.waitForFunction(
        () => {
          const error = document.querySelector('.error-message')?.textContent || '';
          return /invalid or was revoked/i.test(error);
        },
        undefined,
        { timeout: 8000 }
      );
      await waitForNoHash(invalidPage.page);
      await invalidPage.context.close();

      // Second failure for the same unknown code, then max attempts on the third.
      const invalidPage2 = await openClient(browser, baseUrl, 'QR-INVALID-2', UA_C, {
        urlSuffix: '#pair=AAAAAA-AA&mode=relay',
      });
      await invalidPage2.page.waitForFunction(
        () => {
          const error = document.querySelector('.error-message')?.textContent || '';
          return /invalid or was revoked/i.test(error);
        },
        undefined,
        { timeout: 8000 }
      );
      await invalidPage2.context.close();
      const maxAttemptsPage = await openClient(browser, baseUrl, 'QR-MAX', UA_C, {
        urlSuffix: '#pair=AAAAAA-AA&mode=relay',
      });
      await maxAttemptsPage.page.waitForFunction(
        () => {
          const error = document.querySelector('.error-message')?.textContent || '';
          return /Too many pairing attempts/i.test(error);
        },
        undefined,
        { timeout: 8000 }
      );
      await waitForNoHash(maxAttemptsPage.page);
      await expect(maxAttemptsPage.page.locator('.short-code-section .enter-code-btn')).toBeVisible();
      await maxAttemptsPage.context.close();

      expect(a.pageErrors).toEqual([]);
      expect(b.pageErrors).toEqual([]);
      for (const client of [a, b]) {
        expect(client.consoleLogs.join('\n')).not.toContain(code);
        expect(client.consoleLogs.join('\n')).not.toContain(secondCode);
      }
      expect(qrBackend.logs()).not.toContain(code);
      expect(qrBackend.logs()).not.toContain(secondCode);
      for (const token of observedTokens) {
        expect(qrBackend.logs()).not.toContain(token);
      }
    } finally {
      await Promise.all([a.context.close(), b?.context.close()]);
    }
  });

  test('expired QR shows clear UI and allows regenerate', async () => {
    const baseUrl = `http://127.0.0.1:${shortBackend.port}`;
    const a = await openClient(browser, baseUrl, 'EXP-A', UA_A);
    let b: Client | null = null;
    try {
      await waitRegistered(a.page, 'registered');
      const code = await generateCode(a.page);
      observedCodes.push(code);
      expect(await a.page.locator('.short-code-display .qr-code').getAttribute('data-qr-payload')).toBe(
        `${baseUrl}/#pair=${code}&mode=relay`
      );
      await sleep(3300);
      await expect(a.page.locator('.short-code-display .expires')).toContainText('Expired');
      await expect(a.page.locator('.short-code-display .generate-btn')).toBeVisible();
      b = await openClient(browser, baseUrl, 'EXP-B', UA_B, { urlSuffix: `#pair=${code}&mode=relay` });
      await b.page.waitForFunction(
        () => {
          const error = document.querySelector('.error-message')?.textContent || '';
          return /Pairing code expired/i.test(error);
        },
        undefined,
        { timeout: 8000 }
      );
      await waitForNoHash(b.page);
      await expect(b.page.locator('.short-code-section .generate-btn')).toBeVisible();
      // Regenerating on A produces a fresh QR/code that works.
      await a.page.locator('.short-code-section .generate-btn').click();
      await a.page.waitForFunction(
        (oldCode) => {
          const el = document.querySelector('.short-code-display strong');
          const value = (el?.textContent || '').trim();
          return value !== oldCode && /^[A-Z2-7]{6}-[A-Z2-7]{2}$/.test(value);
        },
        code,
        { timeout: 5000 }
      );
      const fresh = ((await a.page.locator('.short-code-display strong').textContent()) || '').trim();
      observedCodes.push(fresh);
      expect(fresh).not.toBe(code);
      expect(await a.page.locator('.short-code-display .qr-code').getAttribute('data-qr-payload')).toBe(
        `${baseUrl}/#pair=${fresh}&mode=relay`
      );
      await enterCode(b.page, fresh);
      await waitConnectedUi(a, b, 10000);
    } finally {
      await Promise.all([a.context.close(), b?.context.close()]);
    }
  });

  test('active connection does not expire with short T1/T4; connected UI shows no expiry countdown; one peer disconnect waits past grace; both disconnect grace resumes with token rotation; grace expiry cleans state', async () => {
    const baseUrl = `http://127.0.0.1:${shortBackend.port}`;
    const a = await openClient(browser, baseUrl, 'GRACE-A', UA_A);
    let b: Client | null = null;
    let resumedA: Client | null = null;
    try {
      await waitRegistered(a.page, 'registered');
      b = await openClient(browser, baseUrl, 'GRACE-B', UA_B);
      await waitRegistered(b.page, 'registered');
      const code = await generateCode(a.page);
      observedCodes.push(code);
      // Code countdown exists only before pairing.
      await expect(a.page.locator('.short-code-display .expires')).toContainText('Expires in:');
      await enterCode(b.page, code);
      await waitConnectedUi(a, b, 10000);

      // Connected state shows no expiry countdown.
      const connectedText = ((await a.page.locator('.connected-device').textContent()) || '') + ((await a.page.locator('.connection-status').textContent()) || '');
      expect(connectedText).not.toMatch(/Expires in|\d+s/);

      // T1 (3s) and T4 (1s) are both shorter than the wait; the active session stays alive.
      await sleep(3400);
      await expect(a.page.locator('.connected-device')).toBeVisible();
      await expect(b.page.locator('.connected-device')).toBeVisible();
      expect(await a.page.locator('.connection-status__text').textContent()).toBe('Connected');
      await a.page.locator('.shared-textarea').fill('alive-after-short-ttls');
      expect(await waitForSharedText(b.page, 'alive-after-short-ttls')).toBe(true);

      // Start a partial relay transfer on B, then close A (transient disconnect).
      await b.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__relayDropFileChunksAfterFirst = true;
        w.__relayFileChunksSeen = 0;
        w.__relayDroppedChunks = 0;
      });
      const partialName = 'phase1-partial-disconnect.bin';
      await b.page.locator('.file-selector input[type=file]').setInputFiles({
        name: partialName,
        mimeType: 'application/octet-stream',
        buffer: Buffer.alloc(1024 * 1024, 0x5a),
      });
      await a.page.waitForFunction(
        (name) => {
          const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
            (element.textContent || '').includes(name)
          );
          if (!item) {
            return false;
          }
          const status = item.querySelector('.progress-text')?.textContent?.trim() || '';
          const match = /^(\d+)%$/.exec(status);
          if (!match) {
            return false;
          }
          const percent = Number.parseInt(match[1], 10);
          return percent > 0 && percent < 100;
        },
        partialName,
        { timeout: 12000 }
      );

      const tokenA = await readStoredToken(a.page, 'fastshare-relay-resume-token');
      const tokenB = await readStoredToken(b.page, 'fastshare-relay-resume-token');
      expect(tokenA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenB).toMatch(/^[A-Za-z0-9_-]{43}$/);
      observedTokens.push(tokenA!, tokenB!);

      await a.context.close();
      // B is notified of peer disconnect; session waits (no grace timer yet) and
      // partial transfer UI clears to Error.
      await b.page.waitForSelector('.session-waiting', { timeout: 8000 });
      await expect(b.page.locator('.session-waiting')).toHaveAttribute('data-session-state', 'waiting');
      await expect(b.page.locator('.session-waiting')).toContainText('Peer disconnected');
      await expect(b.page.locator('.session-waiting')).toContainText('Reconnect grace: 3s');
      await b.page.waitForFunction(
        (name) => {
          const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
            (element.textContent || '').includes(name)
          );
          return !!item && /Error/.test(item.textContent || '') && /Session closed/.test(item.textContent || '');
        },
        partialName,
        { timeout: 8000 }
      );
      expect(
        (await b.page.locator('.transfer-item .progress-text').allTextContents()).filter((text) =>
          /^\d+%$/.test(text.trim())
        )
      ).toHaveLength(0);

      // Wait longer than the 3s grace window while B stays connected: session must NOT expire.
      await sleep(3400);
      await expect(b.page.locator('.session-waiting')).toBeVisible();
      await expect(b.page.locator('.connected-device')).toHaveCount(0);

      // A reconnects with its resume token (no new code); token rotates.
      resumedA = await openClient(browser, baseUrl, 'GRACE-A-RESUME', UA_A, { relayToken: tokenA! });
      await waitConnectedUi(resumedA, b, 15000);
      const rotatedA = await readStoredToken(resumedA.page, 'fastshare-relay-resume-token');
      expect(rotatedA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(rotatedA).not.toBe(tokenA);
      observedTokens.push(rotatedA!);
      await resumedA.page.locator('.shared-textarea').fill('resumed-one-peer-text');
      expect(await waitForSharedText(b.page, 'resumed-one-peer-text')).toBe(true);
      // Replaying the consumed token is rejected.
      await expectTokenRejected(shortBackend.port, '/ws', tokenA!, ['RESUME_TOKEN_INVALID']);

      // Both peers disconnect (reload both pages) -> grace starts; auto-resume succeeds.
      const beforeReloadA = rotatedA!;
      const beforeReloadB = await readStoredToken(b.page, 'fastshare-relay-resume-token');
      await Promise.all([resumedA.page.reload(), b.page.reload()]);
      await Promise.all([
        resumedA.page.waitForSelector('h1', { timeout: 10000 }),
        b.page.waitForSelector('h1', { timeout: 10000 }),
      ]);
      await waitConnectedUi(resumedA, b, 15000);
      const afterReloadA = await readStoredToken(resumedA.page, 'fastshare-relay-resume-token');
      const afterReloadB = await readStoredToken(b.page, 'fastshare-relay-resume-token');
      expect(afterReloadA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(afterReloadB).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(afterReloadA).not.toBe(beforeReloadA);
      expect(afterReloadB).not.toBe(beforeReloadB);
      observedTokens.push(afterReloadA!, afterReloadB!);
      await resumedA.page.locator('.shared-textarea').fill('resumed-after-both-reload');
      expect(await waitForSharedText(b.page, 'resumed-after-both-reload')).toBe(true);

      // Grace expiry: both close and wait past grace, then attempt resume with old tokens.
      await resumedA.context.close();
      await b.context.close();
      await sleep(3600);
      await expectTokenRejected(shortBackend.port, '/ws', afterReloadA!, [
        'RESUME_TOKEN_INVALID',
        'RESUME_EXPIRED',
      ]);
      const expiredA = await openClient(browser, baseUrl, 'GRACE-EXPIRED-A', UA_A, {
        relayToken: afterReloadA!,
      });
      try {
        await expiredA.page.waitForFunction(
          () => {
            const error = document.querySelector('.error-message')?.textContent || '';
            return /Reconnect grace expired|session ended/i.test(error);
          },
          undefined,
          { timeout: 10000 }
        );
        await expect(expiredA.page.locator('.connected-device')).toHaveCount(0);
        await expect(expiredA.page.locator('.short-code-section .generate-btn')).toBeVisible();
        expect(await readStoredToken(expiredA.page, 'fastshare-relay-resume-token')).toBeNull();
        expect(await expiredA.page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
          afterReloadA!
        );
      } finally {
        await expiredA.context.close();
      }
    } finally {
      await Promise.all([
        a.context.close().catch(() => undefined),
        b?.context.close().catch(() => undefined),
        resumedA?.context.close().catch(() => undefined),
      ]);
    }
  });

  test('P2P pair resumes across reload with rotated tokens and re-establishes WebRTC text sync', async () => {
    const baseUrl = `http://127.0.0.1:${qrBackend.port}`;
    const a = await openClient(browser, baseUrl, 'P2P-RESUME-A', UA_A);
    const b = await openClient(browser, baseUrl, 'P2P-RESUME-B', UA_B);
    try {
      await Promise.all([waitRegistered(a.page, 'register-ack'), waitRegistered(b.page, 'register-ack')]);
      await Promise.all([switchToP2P(a.page), switchToP2P(b.page)]);
      const code = await generateCode(a.page);
      observedCodes.push(code);
      await enterCode(b.page, code);
      await waitConnectedUi(a, b, 15000);
      await Promise.all([waitForOpenChannels(a.page, 15000), waitForOpenChannels(b.page, 15000)]);
      const tokenA = await readStoredToken(a.page, 'fastshare-p2p-resume-token');
      const tokenB = await readStoredToken(b.page, 'fastshare-p2p-resume-token');
      expect(tokenA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenB).toMatch(/^[A-Za-z0-9_-]{43}$/);
      observedTokens.push(tokenA!, tokenB!);
      await a.page.locator('.shared-textarea').fill('p2p-before-reload');
      expect(await waitForSharedText(b.page, 'p2p-before-reload')).toBe(true);

      await Promise.all([a.page.reload(), b.page.reload()]);
      await Promise.all([
        a.page.waitForSelector('h1', { timeout: 10000 }),
        b.page.waitForSelector('h1', { timeout: 10000 }),
      ]);
      await Promise.all([switchToP2P(a.page), switchToP2P(b.page)]);
      await waitConnectedUi(a, b, 20000);
      await Promise.all([waitForOpenChannels(a.page, 20000), waitForOpenChannels(b.page, 20000)]);
      const tokenA2 = await readStoredToken(a.page, 'fastshare-p2p-resume-token');
      const tokenB2 = await readStoredToken(b.page, 'fastshare-p2p-resume-token');
      expect(tokenA2).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenB2).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenA2).not.toBe(tokenA);
      expect(tokenB2).not.toBe(tokenB);
      observedTokens.push(tokenA2!, tokenB2!);
      await a.page.locator('.shared-textarea').fill('p2p-after-reload');
      expect(await waitForSharedText(b.page, 'p2p-after-reload')).toBe(true);
      await expectTokenRejected(qrBackend.port, '/signal', tokenA!, ['RESUME_TOKEN_INVALID']);
      expect(a.pageErrors).toEqual([]);
      expect(b.pageErrors).toEqual([]);
    } finally {
      await Promise.all([a.context.close(), b.context.close()]);
    }
  });

  test('explicit Disconnect revokes immediately with no waiting/grace and clears stored tokens', async () => {
    const baseUrl = `http://127.0.0.1:${qrBackend.port}`;
    const a = await openClient(browser, baseUrl, 'EXPLICIT-A', UA_A);
    const b = await openClient(browser, baseUrl, 'EXPLICIT-B', UA_B);
    try {
      await Promise.all([waitRegistered(a.page, 'registered'), waitRegistered(b.page, 'registered')]);
      const code = await generateCode(a.page);
      observedCodes.push(code);
      await enterCode(b.page, code);
      await waitConnectedUi(a, b, 10000);
      const tokenA = await readStoredToken(a.page, 'fastshare-relay-resume-token');
      const tokenB = await readStoredToken(b.page, 'fastshare-relay-resume-token');
      observedTokens.push(tokenA!, tokenB!);
      await a.page.locator('.connected-device .disconnect-btn').click();
      await Promise.all([
        a.page.waitForSelector('.connected-device', { state: 'detached', timeout: 8000 }),
        b.page.waitForSelector('.connected-device', { state: 'detached', timeout: 8000 }),
      ]);
      await expect(a.page.locator('.session-waiting')).toHaveCount(0);
      await expect(b.page.locator('.session-waiting')).toHaveCount(0);
      expect(await a.page.locator('.connection-status__text').textContent()).toBe('Disconnected');
      expect(await b.page.locator('.connection-status__text').textContent()).toBe('Disconnected');
      expect(await readStoredToken(a.page, 'fastshare-relay-resume-token')).toBeNull();
      expect(await readStoredToken(b.page, 'fastshare-relay-resume-token')).toBeNull();
      await expectTokenRejected(qrBackend.port, '/ws', tokenA!, ['RESUME_TOKEN_INVALID']);
      await expectTokenRejected(qrBackend.port, '/ws', tokenB!, ['RESUME_TOKEN_INVALID']);
      await expect(a.page.locator('.shared-textarea')).toHaveAttribute('aria-disabled', 'true');
      await expect(b.page.locator('.shared-textarea')).toHaveAttribute('aria-disabled', 'true');
    } finally {
      await Promise.all([a.context.close(), b.context.close()]);
    }
  });

  test('P2P QR first scan switches mode/endpoint and connects; repeated wrong-mode scans do not burn the code', async () => {
    const baseUrl = `http://127.0.0.1:${qrBackend.port}`;
    const a = await openClient(browser, baseUrl, 'P2P-QR-A', UA_A);
    let d: Client | null = null;
    const wrongPages: Client[] = [];
    try {
      await Promise.all([waitRegistered(a.page, 'register-ack'), waitRegistered(a.page, 'registered')]);
      await switchToP2P(a.page);
      const code = await generateCode(a.page);
      observedCodes.push(code);
      const qr = a.page.locator('.short-code-display .qr-code');
      await expect(qr).toBeVisible();
      expect(await qr.getAttribute('data-qr-payload')).toBe(`${baseUrl}/#pair=${code}&mode=p2p`);
      await expect(a.page.locator('.short-code-section')).toHaveAttribute('data-pairing-mode', 'p2p');

      // Wrong-mode scans (explicit mode=relay) submit to /ws, get invalid, and
      // must not burn the valid P2P code. Repeat to the per-code cap (3).
      for (let index = 0; index < 3; index += 1) {
        const wrong = await openClient(browser, baseUrl, `P2P-QR-WRONG-${index}`, UA_C, {
          urlSuffix: `#pair=${code}&mode=relay`,
        });
        wrongPages.push(wrong);
        await wrong.page.waitForFunction(
          () => {
            const error = document.querySelector('.error-message')?.textContent || '';
            return /invalid or was revoked/i.test(error);
          },
          undefined,
          { timeout: 8000 }
        );
        expect(await wrong.page.locator('.app').getAttribute('data-mode')).toBe('relay');
        await waitForNoHash(wrong.page);
        await wrong.context.close();
      }

      // Correct-mode scan switches the default Relay page to P2P before
      // auto-submitting on /signal, then connects over WebRTC.
      d = await openClient(browser, baseUrl, 'P2P-QR-D', UA_B, {
        urlSuffix: `#pair=${code}&mode=p2p`,
      });
      await waitConnectedUi(a, d, 15000);
      expect(await d.page.locator('.app').getAttribute('data-mode')).toBe('p2p');
      await waitForNoHash(d.page);
      await Promise.all([waitForOpenChannels(a.page, 15000), waitForOpenChannels(d.page, 15000)]);
      await a.page.locator('.shared-textarea').fill('p2p-qr-first-scan');
      expect(await waitForSharedText(d.page, 'p2p-qr-first-scan')).toBe(true);
      expect(a.pageErrors).toEqual([]);
      expect(d.pageErrors).toEqual([]);
    } finally {
      await Promise.all([
        a.context.close(),
        d?.context.close(),
        ...wrongPages.map((client) => client.context.close().catch(() => undefined)),
      ]);
    }
  });

  test('P2P transport disconnected/failed keeps session and resume token (waiting UI); reconnect resumes over grace; explicit unpair still clears', async () => {
    const baseUrl = `http://127.0.0.1:${transportBackend.port}`;
    const a = await openClient(browser, baseUrl, 'TRANS-A', UA_A);
    let b: Client | null = null;
    let a2: Client | null = null;
    let b2: Client | null = null;
    try {
      await Promise.all([waitRegistered(a.page, 'register-ack'), waitRegistered(a.page, 'registered')]);
      b = await openClient(browser, baseUrl, 'TRANS-B', UA_B);
      await Promise.all([waitRegistered(b.page, 'register-ack'), waitRegistered(b.page, 'registered')]);
      await Promise.all([switchToP2P(a.page), switchToP2P(b.page)]);
      const code = await generateCode(a.page);
      observedCodes.push(code);
      await enterCode(b.page, code);
      await waitConnectedUi(a, b, 15000);
      await Promise.all([waitForOpenChannels(a.page, 15000), waitForOpenChannels(b.page, 15000)]);
      const tokenA = await readStoredToken(a.page, 'fastshare-p2p-resume-token');
      const tokenB = await readStoredToken(b.page, 'fastshare-p2p-resume-token');
      expect(tokenA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenB).toMatch(/^[A-Za-z0-9_-]{43}$/);
      observedTokens.push(tokenA!, tokenB!);

      // Simulate WebRTC transport 'disconnected' on A. This must NOT send
      // explicit peer-disconnect or clear tokens/session; both sides show waiting.
      await forcePeerConnectionState(a.page, 'disconnected');
      await Promise.all([
        a.page.waitForSelector('.session-waiting', { timeout: 8000 }),
        b.page.waitForSelector('.session-waiting', { timeout: 8000 }),
      ]);
      await expect(a.page.locator('.connected-device')).toHaveCount(0);
      await expect(b.page.locator('.connected-device')).toHaveCount(0);
      expect(await readStoredToken(a.page, 'fastshare-p2p-resume-token')).toBe(tokenA);
      expect(await readStoredToken(b.page, 'fastshare-p2p-resume-token')).toBe(tokenB);

      // Reload A (transient WS close): server resumes within the waiting
      // session, clears transport-waiting, and renegotiates WebRTC.
      await a.page.reload();
      await a.page.waitForSelector('h1', { timeout: 10000 });
      await switchToP2P(a.page);
      await waitConnectedUi(a, b, 20000);
      await Promise.all([waitForOpenChannels(a.page, 20000), waitForOpenChannels(b.page, 20000)]);
      const tokenA2 = await readStoredToken(a.page, 'fastshare-p2p-resume-token');
      expect(tokenA2).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenA2).not.toBe(tokenA);
      expect(await readStoredToken(b.page, 'fastshare-p2p-resume-token')).toBe(tokenB);
      observedTokens.push(tokenA2!);
      await a.page.locator('.shared-textarea').fill('p2p-after-disconnected');
      expect(await waitForSharedText(b.page, 'p2p-after-disconnected')).toBe(true);

      // Simulate WebRTC transport 'failed' on B; still waiting, tokens retained.
      await forcePeerConnectionState(b.page, 'failed');
      await Promise.all([
        a.page.waitForSelector('.session-waiting', { timeout: 8000 }),
        b.page.waitForSelector('.session-waiting', { timeout: 8000 }),
      ]);
      expect(await readStoredToken(a.page, 'fastshare-p2p-resume-token')).toBe(tokenA2);
      expect(await readStoredToken(b.page, 'fastshare-p2p-resume-token')).toBe(tokenB);

      // Both WebSockets disconnect -> T3 grace starts; both resume with tokens
      // inside grace and WebRTC re-establishes.
      await Promise.all([a.context.close(), b.context.close()]);
      await sleep(200);
      [a2, b2] = await Promise.all([
        openClient(browser, baseUrl, 'TRANS-A2', UA_A, { p2pToken: tokenA2! }),
        openClient(browser, baseUrl, 'TRANS-B2', UA_B, { p2pToken: tokenB! }),
      ]);
      await Promise.all([switchToP2P(a2.page), switchToP2P(b2.page)]);
      await waitConnectedUi(a2, b2, 20000);
      await Promise.all([waitForOpenChannels(a2.page, 20000), waitForOpenChannels(b2.page, 20000)]);
      const tokenA3 = await readStoredToken(a2.page, 'fastshare-p2p-resume-token');
      const tokenB3 = await readStoredToken(b2.page, 'fastshare-p2p-resume-token');
      expect(tokenA3).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenB3).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenA3).not.toBe(tokenA2);
      expect(tokenB3).not.toBe(tokenB);
      observedTokens.push(tokenA3!, tokenB3!);
      await a2.page.locator('.shared-textarea').fill('p2p-after-failed-grace-resume');
      expect(await waitForSharedText(b2.page, 'p2p-after-failed-grace-resume')).toBe(true);

      // Explicit Disconnect still revokes immediately and clears tokens.
      await a2.page.locator('.connected-device .disconnect-btn').click();
      await Promise.all([
        a2.page.waitForSelector('.connected-device', { state: 'detached', timeout: 8000 }),
        b2.page.waitForSelector('.connected-device', { state: 'detached', timeout: 8000 }),
      ]);
      await expect(a2.page.locator('.session-waiting')).toHaveCount(0);
      await expect(b2.page.locator('.session-waiting')).toHaveCount(0);
      expect(await readStoredToken(a2.page, 'fastshare-p2p-resume-token')).toBeNull();
      expect(await readStoredToken(b2.page, 'fastshare-p2p-resume-token')).toBeNull();
      await expectTokenRejected(transportBackend.port, '/signal', tokenA3!, ['RESUME_TOKEN_INVALID']);
      await expectTokenRejected(transportBackend.port, '/signal', tokenB3!, ['RESUME_TOKEN_INVALID']);
      expect(a2.pageErrors).toEqual([]);
      expect(b2.pageErrors).toEqual([]);
    } finally {
      await Promise.all([
        a.context.close().catch(() => undefined),
        b?.context.close().catch(() => undefined),
        a2?.context.close().catch(() => undefined),
        b2?.context.close().catch(() => undefined),
      ]);
    }
  });

  test('client retries RESUME_ALREADY_ATTACHED on network-blip reconnect without clearing the token', async () => {
    const baseUrl = `http://127.0.0.1:${qrBackend.port}`;
    const a = await openClient(browser, baseUrl, 'RETRY-A', UA_A);
    const b = await openClient(browser, baseUrl, 'RETRY-B', UA_B);
    let a2: Client | null = null;
    try {
      await Promise.all([waitRegistered(a.page, 'registered'), waitRegistered(b.page, 'registered')]);
      const code = await generateCode(a.page);
      observedCodes.push(code);
      await enterCode(b.page, code);
      await waitConnectedUi(a, b, 10000);
      const tokenA = await readStoredToken(a.page, 'fastshare-relay-resume-token');
      expect(tokenA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      observedTokens.push(tokenA!);

      // Open a second connection presenting A's still-attached token while A
      // is still connected: server returns RESUME_ALREADY_ATTACHED; the client
      // keeps the token and retries instead of clearing the session.
      a2 = await openClient(browser, baseUrl, 'RETRY-A2', UA_A, { relayToken: tokenA! });
      await sleep(1200);
      expect(await readStoredToken(a2.page, 'fastshare-relay-resume-token')).toBe(tokenA);
      await expect(a2.page.locator('.connected-device')).toHaveCount(0);

      // Original A disconnects; A2's retry reattaches and rotates the token.
      await a.context.close();
      await waitConnectedUi(a2, b, 15000);
      const tokenA2 = await readStoredToken(a2.page, 'fastshare-relay-resume-token');
      expect(tokenA2).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(tokenA2).not.toBe(tokenA);
      observedTokens.push(tokenA2!);
      await expectTokenRejected(qrBackend.port, '/ws', tokenA!, ['RESUME_TOKEN_INVALID']);
      await a2.page.locator('.shared-textarea').fill('retry-already-attached-text');
      expect(await waitForSharedText(b.page, 'retry-already-attached-text')).toBe(true);
    } finally {
      await Promise.all([
        a.context.close().catch(() => undefined),
        b.context.close().catch(() => undefined),
        a2?.context.close().catch(() => undefined),
      ]);
    }
  });

  test('same-tab QR navigation clears existing other-mode session before auto-resume/QR pairing (no two live sessions)', async () => {
    const baseUrl = `http://127.0.0.1:${qrBackend.port}`;
    const relayA = await openClient(browser, baseUrl, 'CROSS-RELAY-A', UA_A);
    const relayB = await openClient(browser, baseUrl, 'CROSS-RELAY-B', UA_B);
    const p2pC = await openClient(browser, baseUrl, 'CROSS-P2P-C', UA_C);
    let relayD: Client | null = null;
    try {
      await Promise.all([
        waitRegistered(relayA.page, 'registered'),
        waitRegistered(relayB.page, 'registered'),
        waitRegistered(p2pC.page, 'register-ack'),
      ]);
      // Existing Relay session on relayA.
      const relayCode = await generateCode(relayA.page);
      observedCodes.push(relayCode);
      await enterCode(relayB.page, relayCode);
      await waitConnectedUi(relayA, relayB, 10000);
      const relayTokenA = await readStoredToken(relayA.page, 'fastshare-relay-resume-token');
      expect(relayTokenA).toMatch(/^[A-Za-z0-9_-]{43}$/);
      observedTokens.push(relayTokenA!);

      // P2P code from p2pC.
      await switchToP2P(p2pC.page);
      const p2pCode = await generateCode(p2pC.page);
      observedCodes.push(p2pCode);
      const p2pQrUrl = `${baseUrl}/#pair=${p2pCode}&mode=p2p`;

      // Same-tab full navigation to the P2P QR URL while relayA still has a
      // Relay resume token in sessionStorage. The Relay session must be
      // cleared/unpaired instead of auto-resumed alongside the new P2P pair.
      await navigateFullReload(relayA.page, p2pQrUrl);
      await waitConnectedUi(relayA, p2pC, 15000);
      await waitForNoHash(relayA.page);
      expect(await relayA.page.locator('.app').getAttribute('data-mode')).toBe('p2p');
      expect(await readStoredToken(relayA.page, 'fastshare-relay-resume-token')).toBeNull();
      const incomingA = await relayA.page.evaluate(
        () => ((window as any).__incoming || []) as Array<{ type: string }>
      );
      expect(incomingA.some((entry) => entry.type === 'pair-resumed')).toBe(false);
      await Promise.all([waitForOpenChannels(relayA.page, 15000), waitForOpenChannels(p2pC.page, 15000)]);
      await relayA.page.locator('.shared-textarea').fill('cross-mode-p2p-text');
      expect(await waitForSharedText(p2pC.page, 'cross-mode-p2p-text')).toBe(true);
      // Relay peer B must not remain connected to relayA (no second live session).
      await relayB.page.waitForFunction(
        () =>
          !document.querySelector('.connected-device') &&
          (!!document.querySelector('.session-waiting') || !!document.querySelector('.short-code-section')),
        undefined,
        { timeout: 8000 }
      );

      // Reverse direction: p2pC (now paired over P2P) navigates to a Relay QR
      // URL in the same tab; its P2P session/token must be cleared first.
      relayD = await openClient(browser, baseUrl, 'CROSS-RELAY-D', UA_A);
      await waitRegistered(relayD.page, 'registered');
      const relayCode2 = await generateCode(relayD.page);
      observedCodes.push(relayCode2);
      const relayQrUrl = `${baseUrl}/#pair=${relayCode2}&mode=relay`;
      await navigateFullReload(p2pC.page, relayQrUrl);
      await waitConnectedUi(p2pC, relayD, 15000);
      await waitForNoHash(p2pC.page);
      expect(await p2pC.page.locator('.app').getAttribute('data-mode')).toBe('relay');
      expect(await readStoredToken(p2pC.page, 'fastshare-p2p-resume-token')).toBeNull();
      const incomingC = await p2pC.page.evaluate(
        () => ((window as any).__incoming || []) as Array<{ type: string }>
      );
      expect(incomingC.some((entry) => entry.type === 'pair-resumed')).toBe(false);
      await p2pC.page.locator('.shared-textarea').fill('cross-mode-relay-text');
      expect(await waitForSharedText(relayD.page, 'cross-mode-relay-text')).toBe(true);
      // Previous P2P peer (relayA) is not connected to p2pC anymore.
      await relayA.page.waitForFunction(
        () => !document.querySelector('.connected-device'),
        undefined,
        { timeout: 8000 }
      );
      expect(relayA.pageErrors).toEqual([]);
      expect(relayB.pageErrors).toEqual([]);
      expect(p2pC.pageErrors).toEqual([]);
      expect(relayD.pageErrors).toEqual([]);
    } finally {
      await Promise.all([
        relayA.context.close().catch(() => undefined),
        relayB.context.close().catch(() => undefined),
        p2pC.context.close().catch(() => undefined),
        relayD?.context.close().catch(() => undefined),
      ]);
    }
  });

  test('grace=0: one-peer waiting still resumes, both disconnected cleans immediately', async () => {
    const baseUrl = `http://127.0.0.1:${zeroBackend.port}`;
    const a = await openClient(browser, baseUrl, 'ZERO-A', UA_A);
    let b: Client | null = null;
    let resumedA: Client | null = null;
    try {
      await waitRegistered(a.page, 'registered');
      b = await openClient(browser, baseUrl, 'ZERO-B', UA_B);
      await waitRegistered(b.page, 'registered');
      expect(await a.page.locator('.app').getAttribute('data-disconnect-grace-ms')).toBe('0');
      const code = await generateCode(a.page);
      observedCodes.push(code);
      await enterCode(b.page, code);
      await waitConnectedUi(a, b, 10000);
      const tokenA = await readStoredToken(a.page, 'fastshare-relay-resume-token');
      const tokenB = await readStoredToken(b.page, 'fastshare-relay-resume-token');
      observedTokens.push(tokenA!, tokenB!);

      // One peer offline while B remains connected: waiting session can resume.
      await a.context.close();
      await b.page.waitForSelector('.session-waiting', { timeout: 8000 });
      await expect(b.page.locator('.session-waiting')).toContainText('Reconnect grace disabled');
      resumedA = await openClient(browser, baseUrl, 'ZERO-A-RESUME', UA_A, { relayToken: tokenA! });
      await waitConnectedUi(resumedA, b, 15000);
      const rotatedA = await readStoredToken(resumedA.page, 'fastshare-relay-resume-token');
      expect(rotatedA).not.toBe(tokenA);
      observedTokens.push(rotatedA!);

      // Both disconnect: grace=0 cleans immediately.
      await resumedA.context.close();
      await b.context.close();
      await sleep(1000);
      await expectTokenRejected(zeroBackend.port, '/ws', rotatedA!, [
        'RESUME_TOKEN_INVALID',
        'RESUME_EXPIRED',
      ]);
      const expired = await openClient(browser, baseUrl, 'ZERO-EXPIRED', UA_A, {
        relayToken: rotatedA!,
      });
      try {
        await expired.page.waitForFunction(
          () => {
            const error = document.querySelector('.error-message')?.textContent || '';
            return /Reconnect grace expired|session ended/i.test(error);
          },
          undefined,
          { timeout: 10000 }
        );
        await expect(expired.page.locator('.connected-device')).toHaveCount(0);
        await expect(expired.page.locator('.short-code-section .generate-btn')).toBeVisible();
      } finally {
        await expired.context.close();
      }
    } finally {
      await Promise.all([
        a.context.close().catch(() => undefined),
        b?.context.close().catch(() => undefined),
        resumedA?.context.close().catch(() => undefined),
      ]);
    }
  });
});
