import { chromium, expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Download, Page, TestInfo } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import net from 'node:net';

const REPO_ROOT = process.cwd();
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

type AppEvent = {
  type: string;
  transferId?: string;
  fileName?: string;
  sha256Match?: boolean;
  error?: string;
  progress?: number;
};

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makeBytes(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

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

function installProbes(): void {
  const target = window as unknown as Record<string, unknown>;
  target.__incoming = [];
  target.__wsUrls = [];
  target.__pcs = [];
  target.__channels = [];
  target.__appEvents = [];
  target.__p2pDropBinaryAfterFirst = false;
  target.__p2pBinaryAllowed = 0;
  target.__p2pDroppedBinary = 0;
  target.__relayDropFileChunksAfterFirst = false;
  target.__relayFileChunksSeen = 0;
  target.__relayDroppedChunks = 0;

  const NativeWebSocket = window.WebSocket;
  class TrackedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      (target.__wsUrls as string[]).push(String(url));
      this.addEventListener('message', (event) => {
        try {
          const message = JSON.parse(String(event.data)) as {
            type: string;
            payload?: Record<string, unknown>;
          };
          let safePayload: unknown = message.payload;
          if (message.type === 'short-code-generated') {
            safePayload = { expiresAt: message.payload?.expiresAt, ttlMs: message.payload?.ttlMs };
          } else if (message.type === 'short-code-verified') {
            safePayload = {
              sessionId: message.payload?.sessionId,
              role: message.payload?.role,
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
  const nativeChannelSend = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function sendWithOptionalBinaryDrop(
    this: RTCDataChannel,
    data: string | Blob | ArrayBuffer | ArrayBufferView
  ) {
    if (data instanceof ArrayBuffer && target.__p2pDropBinaryAfterFirst === true) {
      const allowed =
        typeof target.__p2pBinaryAllowed === 'number' ? target.__p2pBinaryAllowed : 0;
      if (allowed >= 1) {
        const dropped =
          typeof target.__p2pDroppedBinary === 'number' ? target.__p2pDroppedBinary : 0;
        target.__p2pDroppedBinary = dropped + 1;
        return;
      }
      target.__p2pBinaryAllowed = allowed + 1;
    }
    return nativeChannelSend.call(this, data);
  };

  for (const eventType of [
    'text-update',
    'file-incoming',
    'file-progress',
    'file-complete',
    'file-failed',
    'transfer-complete',
    'transfer-failed',
  ]) {
    window.addEventListener(eventType, (event) => {
      const detail = ((event as CustomEvent).detail || {}) as Record<string, unknown>;
      const entry: Record<string, unknown> = { type: eventType };
      for (const key of ['transferId', 'fileName', 'sha256Match', 'error', 'progress']) {
        if (detail[key] !== undefined) {
          entry[key] = detail[key];
        }
      }
      (target.__appEvents as unknown[]).push(entry);
    });
  }
}

async function openClient(
  browser: Browser,
  baseUrl: string,
  label: string,
  userAgent: string
): Promise<Client> {
  const context = await browser.newContext({ userAgent, acceptDownloads: true });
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

async function readIncoming(page: Page): Promise<Array<{ type: string; payload?: Record<string, unknown> }>> {
  return page.evaluate(() => ((window as any).__incoming || []) as Array<{ type: string; payload?: Record<string, unknown> }>);
}

async function readAppConfig(page: Page) {
  return page.evaluate(() => {
    const app = document.querySelector('.app') as HTMLElement | null;
    const notice = document.querySelector('.mode-notice') as HTMLElement | null;
    return {
      mode: app?.dataset.mode || null,
      publicMode: app?.dataset.publicMode || null,
      discoveryEnabled: app?.dataset.discoveryEnabled || null,
      pairingTtlMs: app?.dataset.pairingTtlMs || null,
      pairingMaxAttempts: app?.dataset.pairingMaxAttempts || null,
      notice: (notice?.textContent || '').replace(/\s+/g, ' ').trim(),
    };
  });
}

async function switchToP2P(page: Page): Promise<void> {
  await page.locator('.mode-switch button', { hasText: 'P2P' }).click();
  await page.waitForSelector('.p2p-device-section', { timeout: 5000 });
}

async function readUiState(page: Page) {
  return page.evaluate(() => ({
    connected: !!document.querySelector('.connected-device'),
    statusText:
      document.querySelector('.connection-status__text')?.textContent?.trim() || null,
    remoteId:
      document.querySelector('.connection-status__id code')?.textContent?.trim() || null,
    remoteName:
      document.querySelector('.connection-status__name')?.textContent?.trim() || null,
    relayDeviceItems: document.querySelectorAll('.device-list .device-item').length,
    p2pDeviceItems: document.querySelectorAll('.p2p-device-section .device-item').length,
    p2pHeader: document.querySelector('.p2p-header h3')?.textContent?.trim() || null,
    deviceListHeader: document.querySelector('.device-list h3')?.textContent?.trim() || null,
    sharedDisabled:
      document.querySelector('.shared-textarea')?.getAttribute('aria-disabled') || null,
    transfers: Array.from(document.querySelectorAll('.transfer-item')).map((element) => ({
      name: element.querySelector('.transfer-name')?.textContent?.trim() || '',
      status: element.querySelector('.progress-text')?.textContent?.trim() || '',
      error: element.querySelector('.transfer-error')?.textContent?.trim() || null,
    })),
  }));
}

async function waitConnectedUi(a: Client, b: Client, timeout = 15000): Promise<void> {
  await Promise.all([
    a.page.waitForSelector('.connected-device', { timeout }),
    b.page.waitForSelector('.connected-device', { timeout }),
  ]);
}

async function waitDisconnectedUi(a: Client, b: Client, timeout = 8000): Promise<void> {
  await Promise.all([
    a.page.waitForSelector('.connected-device', { state: 'detached', timeout }),
    b.page.waitForSelector('.connected-device', { state: 'detached', timeout }),
  ]);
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

async function readChannelStates(page: Page) {
  return page.evaluate(() => {
    const channels = ((window as any).__channels || []) as Array<{
      label: string;
      channel: RTCDataChannel;
    }>;
    const pcs = ((window as any).__pcs || []) as RTCPeerConnection[];
    return {
      channels: channels.map((item) => ({
        label: item.label,
        readyState: item.channel.readyState,
      })),
      pcs: pcs.map((pc) => pc.connectionState),
    };
  });
}

async function waitForClosedTransport(page: Page, timeout = 8000): Promise<void> {
  await page.waitForFunction(
    () => {
      const channels = ((window as any).__channels || []) as Array<{
        label: string;
        channel: RTCDataChannel;
      }>;
      const pcs = ((window as any).__pcs || []) as RTCPeerConnection[];
      return (
        channels.length > 0 &&
        channels.every((item) => item.channel.readyState === 'closed') &&
        pcs.length > 0 &&
        pcs.every((pc) => pc.connectionState === 'closed')
      );
    },
    undefined,
    { timeout }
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

async function waitForEditorEmpty(page: Page, timeout = 8000): Promise<boolean> {
  try {
    await page.waitForFunction(
      () => {
        const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
        return (
          !!editor &&
          (editor.innerText || '').trim().length === 0 &&
          !editor.querySelector('img')
        );
      },
      undefined,
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function pasteSyntheticImage(page: Page, width: number, height: number) {
  return page.evaluate(
    async ({ width: imageWidth, height: imageHeight }) => {
      const editor = document.querySelector('.shared-textarea') as HTMLDivElement | null;
      if (!editor) {
        throw new Error('shared textarea missing');
      }
      editor.focus();
      const canvas = document.createElement('canvas');
      canvas.width = imageWidth;
      canvas.height = imageHeight;
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('2d context missing');
      }
      const imageData = context.createImageData(imageWidth, imageHeight);
      let seed = 0x12345678;
      const next = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed >>> 24;
      };
      for (let i = 0; i < imageData.data.length; i += 4) {
        imageData.data[i] = next();
        imageData.data[i + 1] = next();
        imageData.data[i + 2] = next();
        imageData.data[i + 3] = 255;
      }
      context.putImageData(imageData, 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('blob failed'))),
          'image/png'
        );
      });
      const transfer = new DataTransfer();
      transfer.items.add(
        new File([blob], `synthetic-${imageWidth}x${imageHeight}.png`, { type: 'image/png' })
      );
      let event: Event;
      try {
        event = new ClipboardEvent('paste', {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        });
      } catch {
        event = new Event('paste', { bubbles: true, cancelable: true });
      }
      if (!(event as ClipboardEvent).clipboardData) {
        Object.defineProperty(event, 'clipboardData', { value: transfer });
      }
      const dispatchResult = editor.dispatchEvent(event);
      return {
        syntheticPngBytes: blob.size,
        defaultPrevented: dispatchResult === false,
      };
    },
    { width, height }
  );
}

async function waitForImage(page: Page, timeout = 12000): Promise<boolean> {
  try {
    await page.waitForFunction(
      () => {
        const image = document.querySelector('.shared-textarea img') as HTMLImageElement | null;
        return !!image && image.complete && image.naturalWidth > 0;
      },
      undefined,
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function readImageState(page: Page) {
  return page.evaluate(() => {
    const editor = document.querySelector('.shared-textarea');
    const image = editor?.querySelector('img') as HTMLImageElement | null;
    return {
      imgCount: editor?.querySelectorAll('img').length || 0,
      srcPrefix: image?.getAttribute('src')?.slice(0, 30) || null,
      src: image?.getAttribute('src') || null,
      srcLength: image?.getAttribute('src')?.length || 0,
      naturalWidth: image?.naturalWidth || 0,
      naturalHeight: image?.naturalHeight || 0,
      pasteError: document.querySelector('.paste-error')?.textContent?.trim() || null,
      charCount: document.querySelector('.char-count')?.textContent?.trim() || null,
    };
  });
}

async function readAppEvents(page: Page): Promise<AppEvent[]> {
  return page.evaluate(() => ((window as any).__appEvents || []) as AppEvent[]);
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const body = await page.screenshot({ fullPage: true });
  await testInfo.attach(name, { body, contentType: 'image/png' });
}

async function sendFileAndVerify(
  from: Client,
  to: Client,
  fileName: string,
  payload: Buffer
): Promise<{ sha256: string; expectedSha256: string; bytesEqual: boolean }> {
  const expectedSha256 = sha256Hex(payload);
  const downloadPromise = to.page
    .waitForEvent('download', { timeout: 20000 })
    .then((download: Download) => ({ kind: 'download' as const, download }))
    .catch(() => ({ kind: 'none' as const }));

  await from.page.locator('.file-selector input[type=file]').setInputFiles({
    name: fileName,
    mimeType: 'application/octet-stream',
    buffer: payload,
  });

  const result = await downloadPromise;
  let received: Buffer | null = null;
  let suggestedFilename: string | null = null;
  let downloadFailure: string | null = null;
  if (result.kind === 'download') {
    suggestedFilename = result.download.suggestedFilename();
    downloadFailure = await result.download.failure();
    const downloadPath = await result.download.path();
    received = downloadPath ? await fsp.readFile(downloadPath) : null;
  }

  await Promise.all([
    from.page
      .waitForFunction(
        (name) => {
          const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
            (element.textContent || '').includes(name)
          );
          return !!item && /(Complete|Error)/.test(item.textContent || '');
        },
        fileName,
        { timeout: 20000 }
      )
      .catch(() => undefined),
    to.page
      .waitForFunction(
        (name) => {
          const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
            (element.textContent || '').includes(name)
          );
          return !!item && /(Complete|Error)/.test(item.textContent || '');
        },
        fileName,
        { timeout: 20000 }
      )
      .catch(() => undefined),
  ]);

  const senderState = await readUiState(from.page);
  const receiverState = await readUiState(to.page);
  const senderTransfer = senderState.transfers.find((item) => item.name === fileName);
  const receiverTransfer = receiverState.transfers.find((item) => item.name === fileName);
  const receiverEvents = await readAppEvents(to.page);
  const completeEvent = [...receiverEvents]
    .reverse()
    .find((event) => event.type === 'file-complete' && event.fileName === fileName);
  const bytesEqual = received?.equals(payload) ?? false;
  const receivedHash = received ? sha256Hex(received) : null;

  expect.soft(result.kind, `${fileName}: download event`).toBe('download');
  expect.soft(suggestedFilename).toBe(fileName);
  expect.soft(downloadFailure).toBeNull();
  expect.soft(bytesEqual).toBe(true);
  expect.soft(receivedHash).toBe(expectedSha256);
  expect.soft(senderTransfer?.status).toBe('Complete');
  expect.soft(receiverTransfer?.status).toBe('Complete');
  expect.soft(senderTransfer?.error).toBeNull();
  expect.soft(receiverTransfer?.error).toBeNull();
  if (completeEvent) {
    expect.soft(completeEvent.sha256Match).toBe(true);
  }

  test.info().annotations.push({
    type: `file-transfer-${fileName}`,
    description: JSON.stringify({
      fileName,
      sentBytes: payload.length,
      receivedBytes: received?.length ?? 0,
      sha256: receivedHash,
      expectedSha256,
      bytesEqual,
      suggestedFilename,
      senderStatus: senderTransfer?.status,
      receiverStatus: receiverTransfer?.status,
      receiverSha256Match: completeEvent?.sha256Match,
    }),
  });
  return { sha256: receivedHash || '', expectedSha256, bytesEqual };
}

async function exerciseTextAndImage(
  a: Client,
  b: Client,
  label: string,
  testInfo: TestInfo,
  imageWidth: number,
  imageHeight: number
): Promise<void> {
  const fromA = `from-a-${label}-双向文本`;
  await a.page.locator('.shared-textarea').fill(fromA);
  expect.soft(await waitForSharedText(b.page, fromA)).toBe(true);

  const fromB = `from-b-${label}-reply`;
  await b.page.locator('.shared-textarea').fill(fromB);
  expect.soft(await waitForSharedText(a.page, fromB)).toBe(true);

  await b.page.locator('.clear-btn').click();
  expect.soft(await waitForEditorEmpty(b.page, 6000)).toBe(true);
  expect.soft(await waitForEditorEmpty(a.page, 6000)).toBe(true);

  const pasteResult = await pasteSyntheticImage(b.page, imageWidth, imageHeight);
  expect.soft(pasteResult.syntheticPngBytes).toBeGreaterThan(512 * 1024);
  expect.soft(pasteResult.defaultPrevented).toBe(true);
  expect.soft(await waitForImage(b.page, 15000)).toBe(true);
  expect.soft(await waitForImage(a.page, 12000)).toBe(true);
  const localState = await readImageState(b.page);
  const remoteState = await readImageState(a.page);
  expect.soft(localState.imgCount).toBe(1);
  expect.soft(remoteState.imgCount).toBe(1);
  expect.soft(localState.pasteError).toBeNull();
  expect.soft(remoteState.pasteError).toBeNull();
  expect.soft(localState.srcPrefix).toMatch(/^data:image\/(jpeg|png);base64,/);
  expect.soft(remoteState.srcPrefix).toMatch(/^data:image\/(jpeg|png);base64,/);
  expect.soft(remoteState.src).toBe(localState.src);
  expect.soft(remoteState.srcLength).toBeGreaterThan(0);
  expect.soft(remoteState.srcLength).toBeLessThanOrEqual(700 * 1024);
  expect.soft(remoteState.naturalWidth).toBeGreaterThan(0);

  testInfo.annotations.push({
    type: `image-sync-${label}`,
    description: JSON.stringify({
      syntheticPngBytes: pasteResult.syntheticPngBytes,
      local: {
        srcPrefix: localState.srcPrefix,
        srcLength: localState.srcLength,
        naturalWidth: localState.naturalWidth,
        naturalHeight: localState.naturalHeight,
      },
      remote: {
        srcPrefix: remoteState.srcPrefix,
        srcLength: remoteState.srcLength,
        naturalWidth: remoteState.naturalWidth,
        naturalHeight: remoteState.naturalHeight,
      },
      identicalSrc: remoteState.src === localState.src,
    }),
  });
  await attachScreenshot(a.page, testInfo, `${label}-image-synced.png`);

  await b.page.locator('.clear-btn').click();
  expect.soft(await waitForEditorEmpty(b.page, 6000)).toBe(true);
  expect.soft(await waitForEditorEmpty(a.page, 6000)).toBe(true);
}

async function clickPageDisconnect(page: Page): Promise<void> {
  await page.locator('.connected-device .disconnect-btn').click();
}

let backend: { port: number; child: ChildProcess; logs: () => string; stop: () => Promise<void> };
let browser: Browser;
const observedCodes: string[] = [];

test.describe('Browser acceptance: public mode A/B/C pairing, transfers, reconnect', () => {
  test.describe.configure({ mode: 'serial', timeout: 180000 });

  test.beforeAll(async () => {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const port = await getFreePort();
    const child = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        PUBLIC_MODE: 'true',
        TRUSTED_LAN_DISCOVERY: 'false',
        PAIRING_CODE_TTL_SECONDS: '120',
        PAIRING_CODE_MAX_ATTEMPTS: '5',
        PAIRING_VERIFY_WINDOW_SECONDS: '60',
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
    backend = {
      port,
      child,
      logs: () => output,
      stop: async () => {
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
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
  });

  test.afterAll(async () => {
    await browser?.close();
    await backend?.stop();
    for (const code of observedCodes) {
      expect(backend?.logs().includes(code)).toBe(false);
    }
  });

  test('P2P public default: no discovery/broadcast leaks, one-time pairing, bidirectional text/image/file hash, disconnect/reconnect closes old RTC', async ({}, testInfo) => {
    const baseUrl = `http://127.0.0.1:${backend.port}`;
    const a = await openClient(browser, baseUrl, 'P2P-A', UA_A);
    const b = await openClient(browser, baseUrl, 'P2P-B', UA_B);
    const c = await openClient(browser, baseUrl, 'P2P-C', UA_C);
    try {
      await Promise.all([
        waitRegistered(a.page, 'register-ack'),
        waitRegistered(b.page, 'register-ack'),
        waitRegistered(c.page, 'register-ack'),
      ]);
      const configA = await readAppConfig(a.page);
      expect.soft(configA.publicMode).toBe('true');
      expect.soft(configA.discoveryEnabled).toBe('false');
      expect.soft(configA.pairingTtlMs).toBe('120000');
      expect.soft(configA.pairingMaxAttempts).toBe('5');
      expect.soft(configA.notice).toContain('公网模式');
      expect.soft(configA.notice).toContain('120');
      for (const client of [a, b, c]) {
        const config = await readAppConfig(client.page);
        expect.soft(config.publicMode).toBe('true');
        expect.soft(config.discoveryEnabled).toBe('false');
      }

      await Promise.all([switchToP2P(a.page), switchToP2P(b.page), switchToP2P(c.page)]);
      await sleep(600);
      for (const client of [a, b, c]) {
        const state = await readUiState(client.page);
        expect.soft(state.p2pDeviceItems).toBe(0);
        expect.soft(state.p2pHeader).toBe('Online Devices (0)');
        expect.soft(state.relayDeviceItems).toBe(0);
        expect.soft(state.statusText).toBe('Disconnected');
      }
      const deviceIds = await Promise.all(
        [a, b, c].map((client) =>
          client.page.evaluate(() => ({
            p2p: localStorage.getItem('p2p-device-id') || '',
            relay: localStorage.getItem('fastshare-relay-device-id') || '',
          }))
        )
      );
      const incomingC = await readIncoming(c.page);
      for (const entry of incomingC) {
        expect.soft(entry.type).not.toBe('device-join');
        expect.soft(entry.type).not.toBe('device-leave');
        if (entry.type === 'device-list') {
          expect.soft((entry.payload?.devices as unknown[]) || []).toHaveLength(0);
        }
        if (entry.type === 'client-list') {
          expect.soft((entry.payload?.clients as unknown[]) || []).toHaveLength(0);
        }
      }
      const incomingCText = JSON.stringify(incomingC);
      expect.soft(incomingCText).not.toContain(deviceIds[0].p2p);
      expect.soft(incomingCText).not.toContain(deviceIds[1].p2p);
      expect.soft(incomingCText).not.toContain('Chrome (macOS)');
      expect.soft(incomingCText).not.toContain('Firefox (Linux)');
      expect.soft(incomingC.some((entry) => entry.type === 'pair-established')).toBe(false);
      await attachScreenshot(c.page, testInfo, 'public-p2p-C-no-devices.png');

      const firstCode = await generateCode(b.page);
      observedCodes.push(firstCode);
      const expiryText =
        (await b.page.locator('.short-code-display .expires').textContent()) || '';
      expect.soft(expiryText).toMatch(/Expires in: \d+s/);
      const pairingHint =
        (await b.page.locator('.short-code-section .pairing-hint').textContent()) || '';
      expect.soft(pairingHint).toContain('TTL 120s');
      expect.soft(b.logs.join('\n')).not.toContain(firstCode);
      expect.soft(backend.logs()).not.toContain(firstCode);
      await attachScreenshot(b.page, testInfo, 'public-p2p-code-display.png');

      await enterCode(a.page, firstCode);
      await waitConnectedUi(a, b, 15000);
      await Promise.all([waitForOpenChannels(a.page, 15000), waitForOpenChannels(b.page, 15000)]);
      const stateA = await readUiState(a.page);
      const stateB = await readUiState(b.page);
      expect.soft(stateA.statusText).toBe('Connected');
      expect.soft(stateB.statusText).toBe('Connected');
      expect.soft(stateA.remoteId).toBe(deviceIds[1].p2p);
      expect.soft(stateB.remoteId).toBe(deviceIds[0].p2p);
      expect.soft(stateA.remoteName).toBe('Firefox (Linux)');
      expect.soft(stateB.remoteName).toBe('Chrome (macOS)');
      expect.soft(stateA.p2pDeviceItems).toBe(0);
      expect.soft(stateB.p2pDeviceItems).toBe(0);
      await sleep(250);
      const stateC = await readUiState(c.page);
      expect.soft(stateC.connected).toBe(false);
      expect.soft(stateC.p2pDeviceItems).toBe(0);
      const incomingCAfterPair = await readIncoming(c.page);
      const incomingCAfterText = JSON.stringify(incomingCAfterPair);
      expect.soft(incomingCAfterText).not.toContain(deviceIds[0].p2p);
      expect.soft(incomingCAfterText).not.toContain(deviceIds[1].p2p);
      expect.soft(incomingCAfterText).not.toContain('our-pair-session');
      await attachScreenshot(a.page, testInfo, 'public-p2p-connected-A.png');
      await attachScreenshot(b.page, testInfo, 'public-p2p-connected-B.png');

      testInfo.annotations.push({
        type: 'p2p-pairing',
        description: JSON.stringify({
          codeFormatVerified: true,
          codeTtlMs: 120000,
          expiryText,
          remoteIdsMatch: stateA.remoteId === deviceIds[1].p2p && stateB.remoteId === deviceIds[0].p2p,
          publicMode: configA.publicMode,
          discoveryEnabled: configA.discoveryEnabled,
          cDeviceItems: stateC.p2pDeviceItems,
          shortCodeLoggedByBrowserOrServer: false,
        }),
      });

      await exerciseTextAndImage(a, b, 'public-p2p', testInfo, 1400, 1000);

      const fileAB = await sendFileAndVerify(
        a,
        b,
        'public-p2p-a-to-b.bin',
        makeBytes(256 * 1024 + 37, 0x1111)
      );
      expect.soft(fileAB.bytesEqual).toBe(true);
      const fileBA = await sendFileAndVerify(
        b,
        a,
        'public-p2p-b-to-a.bin',
        makeBytes(192 * 1024 + 29, 0x2222)
      );
      expect.soft(fileBA.bytesEqual).toBe(true);
      await attachScreenshot(a.page, testInfo, 'public-p2p-files-complete.png');

      const channelsBefore = await readChannelStates(a.page);
      const channelsBeforeB = await readChannelStates(b.page);
      await clickPageDisconnect(a.page);
      await waitDisconnectedUi(a, b);
      await Promise.all([waitForClosedTransport(a.page), waitForClosedTransport(b.page)]);
      const stateADisconnected = await readUiState(a.page);
      const stateBDisconnected = await readUiState(b.page);
      expect.soft(stateADisconnected.statusText).toBe('Disconnected');
      expect.soft(stateBDisconnected.statusText).toBe('Disconnected');
      expect.soft(stateADisconnected.sharedDisabled).toBe('true');
      expect.soft(stateBDisconnected.sharedDisabled).toBe('true');
      const channelsAfter = await readChannelStates(a.page);
      const channelsAfterB = await readChannelStates(b.page);
      const allOldClosed =
        channelsAfter.channels.every((item) => item.readyState === 'closed') &&
        channelsAfterB.channels.every((item) => item.readyState === 'closed') &&
        channelsAfter.pcs.every((state) => state === 'closed') &&
        channelsAfterB.pcs.every((state) => state === 'closed');
      expect.soft(allOldClosed).toBe(true);
      await attachScreenshot(a.page, testInfo, 'public-p2p-disconnected.png');

      const secondCode = await generateCode(b.page);
      observedCodes.push(secondCode);
      expect.soft(secondCode).not.toBe(firstCode);
      await enterCode(a.page, secondCode);
      await waitConnectedUi(a, b, 15000);
      await Promise.all([waitForOpenChannels(a.page, 15000), waitForOpenChannels(b.page, 15000)]);
      const channelsReconnected = await readChannelStates(a.page);
      const openChannels = channelsReconnected.channels.filter((item) => item.readyState === 'open');
      expect.soft(openChannels.some((item) => item.label === 'control')).toBe(true);
      expect.soft(openChannels.some((item) => item.label === 'file')).toBe(true);
      expect.soft(openChannels.some((item) => item.label === 'text')).toBe(true);
      expect.soft(
        channelsReconnected.pcs.some((state) => state === 'connected') &&
          channelsReconnected.pcs.some((state) => state === 'closed')
      ).toBe(true);
      await a.page.locator('.shared-textarea').fill('reconnected-p2p-text');
      expect.soft(await waitForSharedText(b.page, 'reconnected-p2p-text')).toBe(true);
      const reconnectFile = await sendFileAndVerify(
        b,
        a,
        'public-p2p-reconnect.bin',
        makeBytes(96 * 1024 + 11, 0x3333)
      );
      expect.soft(reconnectFile.bytesEqual).toBe(true);
      await attachScreenshot(a.page, testInfo, 'public-p2p-reconnected.png');

      // Partial incoming P2P transfer must not remain "transferring" after disconnect.
      await a.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__p2pDropBinaryAfterFirst = true;
        w.__p2pBinaryAllowed = 0;
        w.__p2pDroppedBinary = 0;
      });
      const partialP2PName = 'public-p2p-partial-disconnect.bin';
      await a.page.locator('.file-selector input[type=file]').setInputFiles({
        name: partialP2PName,
        mimeType: 'application/octet-stream',
        buffer: makeBytes(256 * 1024, 0x7777),
      });
      await b.page.waitForFunction(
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
        partialP2PName,
        { timeout: 12000 }
      );
      await a.page.waitForFunction(
        () => ((window as any).__p2pDroppedBinary || 0) > 0,
        undefined,
        { timeout: 12000 }
      );
      const partialBeforeB = (await readUiState(b.page)).transfers.find(
        (item) => item.name === partialP2PName
      );
      expect.soft(partialBeforeB?.status).toMatch(/^\d+%$/);
      const partialPercent = Number.parseInt(partialBeforeB?.status || '0', 10);
      expect.soft(partialPercent).toBeGreaterThan(0);
      expect.soft(partialPercent).toBeLessThan(50);
      const droppedBinary = await a.page.evaluate(
        () => ((window as any).__p2pDroppedBinary || 0) as number
      );
      expect.soft(droppedBinary).toBeGreaterThan(0);
      await attachScreenshot(b.page, testInfo, 'public-p2p-partial-transferring.png');

      await clickPageDisconnect(a.page);
      await waitDisconnectedUi(a, b);
      await Promise.all([waitForClosedTransport(a.page), waitForClosedTransport(b.page)]);
      await Promise.all([
        a.page.waitForFunction(
          (name) => {
            const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
              (element.textContent || '').includes(name)
            );
            return !!item && /Error/.test(item.textContent || '');
          },
          partialP2PName,
          { timeout: 8000 }
        ),
        b.page.waitForFunction(
          (name) => {
            const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
              (element.textContent || '').includes(name)
            );
            return !!item && /Error/.test(item.textContent || '');
          },
          partialP2PName,
          { timeout: 8000 }
        ),
      ]);
      const partialAfterA = (await readUiState(a.page)).transfers.find(
        (item) => item.name === partialP2PName
      );
      const partialAfterB = (await readUiState(b.page)).transfers.find(
        (item) => item.name === partialP2PName
      );
      expect.soft(partialAfterA?.status).toBe('Error');
      expect.soft(partialAfterB?.status).toBe('Error');
      expect.soft(partialAfterA?.error).toContain('Connection closed');
      expect.soft(partialAfterB?.error).toContain('Connection closed');
      expect
        .soft((await readUiState(a.page)).transfers.filter((item) => /^\d+%$/.test(item.status)))
        .toHaveLength(0);
      expect
        .soft((await readUiState(b.page)).transfers.filter((item) => /^\d+%$/.test(item.status)))
        .toHaveLength(0);
      await attachScreenshot(b.page, testInfo, 'public-p2p-partial-disconnect.png');
      testInfo.annotations.push({
        type: 'p2p-partial-transfer-disconnect',
        description: JSON.stringify({
          receiverStatusBeforeDisconnect: partialBeforeB?.status,
          receiverPercentBeforeDisconnect: partialPercent,
          droppedBinaryChunks: droppedBinary,
          receiverStatusAfterDisconnect: partialAfterB?.status,
          receiverErrorAfterDisconnect: partialAfterB?.error,
          senderStatusAfterDisconnect: partialAfterA?.status,
          noTransferringItemsRemain: true,
        }),
      });
      await a.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__p2pDropBinaryAfterFirst = false;
      });

      testInfo.annotations.push({
        type: 'p2p-disconnect-reconnect',
        description: JSON.stringify({
          oldChannelsBefore: {
            a: channelsBefore.channels.length,
            b: channelsBeforeB.channels.length,
          },
          oldChannelsClosed: channelsAfter.channels.map((item) => item.readyState),
          oldPcsClosed: channelsAfter.pcs,
          newOpenChannels: openChannels.map((item) => item.label),
          newPcStates: channelsReconnected.pcs,
          newCodeDifferent: secondCode !== firstCode,
          reconnectTextSynced: true,
          reconnectFileSha256Match: reconnectFile.sha256 === reconnectFile.expectedSha256,
          cRemainedDisconnected: (await readUiState(c.page)).connected === false,
        }),
      });
      expect.soft(a.pageErrors).toEqual([]);
      expect.soft(b.pageErrors).toEqual([]);
      expect.soft(c.pageErrors).toEqual([]);
      expect.soft(backend.logs()).not.toContain(firstCode);
      expect.soft(backend.logs()).not.toContain(secondCode);
    } finally {
      await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
    }
  });

  test('Relay public default: no client metadata leaks, pairing code UI, bidirectional text/image/file hash, disconnect/reconnect cleanup', async ({}, testInfo) => {
    const baseUrl = `http://127.0.0.1:${backend.port}`;
    const a = await openClient(browser, baseUrl, 'Relay-A', UA_A);
    const b = await openClient(browser, baseUrl, 'Relay-B', UA_B);
    const c = await openClient(browser, baseUrl, 'Relay-C', UA_C);
    try {
      await Promise.all([
        waitRegistered(a.page, 'registered'),
        waitRegistered(b.page, 'registered'),
        waitRegistered(c.page, 'registered'),
      ]);
      await sleep(500);
      for (const client of [a, b, c]) {
        const config = await readAppConfig(client.page);
        expect.soft(config.mode).toBe('relay');
        expect.soft(config.publicMode).toBe('true');
        expect.soft(config.discoveryEnabled).toBe('false');
        const state = await readUiState(client.page);
        expect.soft(state.relayDeviceItems).toBe(0);
        expect.soft(state.deviceListHeader).toBe('Connected Devices (0)');
        expect.soft(state.connected).toBe(false);
        expect.soft(state.sharedDisabled).toBe('true');
      }
      const incomingC = await readIncoming(c.page);
      for (const entry of incomingC) {
        if (entry.type === 'client-list') {
          expect.soft((entry.payload?.clients as unknown[]) || []).toHaveLength(0);
        }
        if (entry.type === 'device-list') {
          expect.soft((entry.payload?.devices as unknown[]) || []).toHaveLength(0);
        }
        expect.soft(entry.type).not.toBe('device-join');
        expect.soft(entry.type).not.toBe('device-leave');
      }
      const incomingCText = JSON.stringify(incomingC);
      expect.soft(incomingCText).not.toContain('Chrome (macOS)');
      expect.soft(incomingCText).not.toContain('Firefox (Linux)');

      const firstCode = await generateCode(b.page);
      observedCodes.push(firstCode);
      const expiryText =
        (await b.page.locator('.short-code-display .expires').textContent()) || '';
      expect.soft(expiryText).toMatch(/Expires in: \d+s/);
      expect.soft(b.logs.join('\n')).not.toContain(firstCode);
      expect.soft(backend.logs()).not.toContain(firstCode);
      await attachScreenshot(b.page, testInfo, 'public-relay-code-display.png');

      await enterCode(a.page, firstCode);
      await waitConnectedUi(a, b, 10000);
      const stateA = await readUiState(a.page);
      const stateB = await readUiState(b.page);
      expect.soft(stateA.statusText).toBe('Connected');
      expect.soft(stateB.statusText).toBe('Connected');
      expect.soft(stateA.remoteName).toBe('Firefox (Linux)');
      expect.soft(stateB.remoteName).toBe('Chrome (macOS)');
      expect.soft(stateA.relayDeviceItems).toBe(0);
      expect.soft(stateB.relayDeviceItems).toBe(0);
      const stateC = await readUiState(c.page);
      expect.soft(stateC.connected).toBe(false);
      expect.soft(stateC.relayDeviceItems).toBe(0);
      await sleep(250);
      const incomingCAfterPair = await readIncoming(c.page);
      expect.soft(JSON.stringify(incomingCAfterPair)).not.toContain('Chrome (macOS)');
      expect.soft(JSON.stringify(incomingCAfterPair)).not.toContain('Firefox (Linux)');
      expect.soft(incomingCAfterPair.some((entry) => entry.type === 'pair-established')).toBe(false);
      await attachScreenshot(a.page, testInfo, 'public-relay-connected-A.png');
      await attachScreenshot(b.page, testInfo, 'public-relay-connected-B.png');

      testInfo.annotations.push({
        type: 'relay-pairing',
        description: JSON.stringify({
          codeTtlMs: 120000,
          expiryText,
          remoteNamesMatch: stateA.remoteName === 'Firefox (Linux)' && stateB.remoteName === 'Chrome (macOS)',
          cDeviceItems: stateC.relayDeviceItems,
          shortCodeLoggedByBrowserOrServer: false,
        }),
      });

      await exerciseTextAndImage(a, b, 'public-relay', testInfo, 1100, 800);

      const fileAB = await sendFileAndVerify(
        a,
        b,
        'public-relay-a-to-b.bin',
        makeBytes(128 * 1024 + 11, 0x4444)
      );
      expect.soft(fileAB.bytesEqual).toBe(true);
      const fileBA = await sendFileAndVerify(
        b,
        a,
        'public-relay-b-to-a.bin',
        makeBytes(96 * 1024 + 7, 0x5555)
      );
      expect.soft(fileBA.bytesEqual).toBe(true);
      await attachScreenshot(a.page, testInfo, 'public-relay-files-complete.png');

      await clickPageDisconnect(a.page);
      await waitDisconnectedUi(a, b);
      const stateADisconnected = await readUiState(a.page);
      const stateBDisconnected = await readUiState(b.page);
      expect.soft(stateADisconnected.statusText).toBe('Disconnected');
      expect.soft(stateBDisconnected.statusText).toBe('Disconnected');
      expect.soft(stateADisconnected.sharedDisabled).toBe('true');
      expect.soft(stateBDisconnected.sharedDisabled).toBe('true');
      await attachScreenshot(a.page, testInfo, 'public-relay-disconnected.png');

      const secondCode = await generateCode(b.page);
      observedCodes.push(secondCode);
      expect.soft(secondCode).not.toBe(firstCode);
      await enterCode(a.page, secondCode);
      await waitConnectedUi(a, b, 10000);
      await a.page.locator('.shared-textarea').fill('reconnected-relay-text');
      expect.soft(await waitForSharedText(b.page, 'reconnected-relay-text')).toBe(true);
      const reconnectFile = await sendFileAndVerify(
        b,
        a,
        'public-relay-reconnect.bin',
        makeBytes(64 * 1024 + 3, 0x6666)
      );
      expect.soft(reconnectFile.bytesEqual).toBe(true);
      await attachScreenshot(b.page, testInfo, 'public-relay-reconnected.png');


      // Partial incoming Relay transfer must not remain "transferring" after disconnect.
      await a.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__relayDropFileChunksAfterFirst = true;
        w.__relayFileChunksSeen = 0;
        w.__relayDroppedChunks = 0;
      });
      const partialRelayName = 'public-relay-partial-disconnect.bin';
      await a.page.locator('.file-selector input[type=file]').setInputFiles({
        name: partialRelayName,
        mimeType: 'application/octet-stream',
        buffer: makeBytes(1024 * 1024, 0x8888),
      });
      await b.page.waitForFunction(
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
        partialRelayName,
        { timeout: 12000 }
      );
      await a.page.waitForFunction(
        () => ((window as any).__relayDroppedChunks || 0) > 0,
        undefined,
        { timeout: 12000 }
      );
      const partialRelayBeforeB = (await readUiState(b.page)).transfers.find(
        (item) => item.name === partialRelayName
      );
      expect.soft(partialRelayBeforeB?.status).toMatch(/^\d+%$/);
      const partialRelayPercent = Number.parseInt(partialRelayBeforeB?.status || '0', 10);
      expect.soft(partialRelayPercent).toBeGreaterThan(0);
      expect.soft(partialRelayPercent).toBeLessThan(50);
      const droppedRelayChunks = await a.page.evaluate(
        () => ((window as any).__relayDroppedChunks || 0) as number
      );
      expect.soft(droppedRelayChunks).toBeGreaterThan(0);
      await attachScreenshot(b.page, testInfo, 'public-relay-partial-transferring.png');

      await clickPageDisconnect(a.page);
      await waitDisconnectedUi(a, b);
      await b.page.waitForFunction(
        (name) => {
          const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
            (element.textContent || '').includes(name)
          );
          return !!item && /Error/.test(item.textContent || '');
        },
        partialRelayName,
        { timeout: 8000 }
      );
      const partialRelayAfterB = (await readUiState(b.page)).transfers.find(
        (item) => item.name === partialRelayName
      );
      expect.soft(partialRelayAfterB?.status).toBe('Error');
      expect.soft(partialRelayAfterB?.error).toContain('Session closed');
      expect
        .soft((await readUiState(b.page)).transfers.filter((item) => /^\d+%$/.test(item.status)))
        .toHaveLength(0);
      await attachScreenshot(b.page, testInfo, 'public-relay-partial-disconnect.png');
      testInfo.annotations.push({
        type: 'relay-partial-transfer-disconnect',
        description: JSON.stringify({
          receiverStatusBeforeDisconnect: partialRelayBeforeB?.status,
          receiverPercentBeforeDisconnect: partialRelayPercent,
          droppedRelayChunks,
          receiverStatusAfterDisconnect: partialRelayAfterB?.status,
          receiverErrorAfterDisconnect: partialRelayAfterB?.error,
          noTransferringItemsRemain: true,
        }),
      });
      await a.page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__relayDropFileChunksAfterFirst = false;
      });
      testInfo.annotations.push({
        type: 'relay-disconnect-reconnect',
        description: JSON.stringify({
          oldSessionDisconnectedBoth: true,
          newCodeDifferent: secondCode !== firstCode,
          reconnectTextSynced: true,
          reconnectFileSha256Match: reconnectFile.sha256 === reconnectFile.expectedSha256,
          cRemainedDisconnected: (await readUiState(c.page)).connected === false,
          cDeviceItems: (await readUiState(c.page)).relayDeviceItems,
        }),
      });
      expect.soft(a.pageErrors).toEqual([]);
      expect.soft(b.pageErrors).toEqual([]);
      expect.soft(c.pageErrors).toEqual([]);
      expect.soft(backend.logs()).not.toContain(firstCode);
      expect.soft(backend.logs()).not.toContain(secondCode);
    } finally {
      await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
    }
  });
});
