import { chromium, expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Download, Page, TestInfo } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const REPO_ROOT = process.cwd();
const UA_OFFERER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const UA_ANSWERER =
  'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
const DISPLAY_OFFERER = 'Chrome (macOS)';
const DISPLAY_ANSWERER = 'Firefox (Linux)';

type Client = {
  label: string;
  context: BrowserContext;
  page: Page;
  logs: string[];
  pageErrors: string[];
  downloads: string[];
};

type AppEvent = {
  type: string;
  at: number;
  transferId?: string;
  fileName?: string;
  fileSize?: number;
  sha256Match?: boolean;
  error?: string;
  progress?: number;
  text?: string;
};

type ProxyHandle = {
  server: https.Server;
  sockets: Set<net.Socket>;
  close: () => Promise<void>;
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

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Unable to allocate a local port'));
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
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not become ready at ${url}: ${String(lastError)}`);
}

function createTlsProxy(
  listenPort: number,
  backendPort: number,
  key: Buffer,
  cert: Buffer
): Promise<ProxyHandle> {
  const sockets = new Set<net.Socket>();
  const server = https.createServer({ key, cert }, (req, res) => {
    const host = req.headers.host || `fastshare.test:${listenPort}`;
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: backendPort,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          host,
          'x-forwarded-proto': 'https',
          'x-forwarded-host': host,
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end('Bad gateway');
    });
    req.pipe(upstream);
  });

  server.on('upgrade', (req, socket, head) => {
    const clientSocket = socket as net.Socket;
    sockets.add(clientSocket);
    const host = req.headers.host || `fastshare.test:${listenPort}`;
    const upstream = net.connect(backendPort, '127.0.0.1', () => {
      const lines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const headerName = req.rawHeaders[i].toLowerCase();
        if (headerName.startsWith('x-forwarded-')) {
          continue;
        }
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      lines.push('X-Forwarded-Proto: https');
      lines.push(`X-Forwarded-Host: ${host}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) {
        upstream.write(head);
      }
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    sockets.add(upstream);
    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on('error', cleanup);
    upstream.on('close', cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('close', cleanup);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      resolve({
        server,
        sockets,
        close: async () => {
          for (const socket of sockets) {
            socket.destroy();
          }
          sockets.clear();
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          });
        },
      });
    });
  });
}

async function probeWebSocketUpgrade(
  port: number,
  servername: string,
  requestPath: string
): Promise<{ statusLine: string; headers: Record<string, string> }> {
  const socket = tls.connect({
    host: '127.0.0.1',
    port,
    servername,
    rejectUnauthorized: false,
  });
  const key = crypto.randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WebSocket upgrade probe timed out'));
    }, 5000);
    socket.on('secureConnect', () => {
      socket.write(
        [
          `GET ${requestPath} HTTP/1.1`,
          `Host: ${servername}:${port}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${key}`,
          '',
          '',
        ].join('\r\n')
      );
    });
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      clearTimeout(timer);
      const lines = buffer.slice(0, headerEnd).split('\r\n');
      const statusLine = lines.shift() || '';
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      socket.destroy();
      resolve({ statusLine, headers });
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function probeHttpsRequest(
  port: number,
  servername: string,
  requestPath: string,
  headers: Record<string, string>
): Promise<{ statusCode: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        servername,
        path: requestPath,
        method: 'GET',
        rejectUnauthorized: false,
        headers: {
          Host: `${servername}:${port}`,
          ...headers,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function installProbes(): void {
  const target = window as any;
  target.__appEvents = [];
  target.__wsUrls = [];
  target.__signalMessages = [];
  target.__pcs = [];
  target.__channels = [];
  target.__subtleDigestCalls = 0;
  target.__binarySends = 0;
  target.__tamperNextBinary = false;

  const eventTypes = [
    'text-update',
    'local-text-update',
    'file-incoming',
    'file-progress',
    'file-complete',
    'file-failed',
    'transfer-complete',
    'transfer-failed',
  ];

  window.addEventListener('message', () => undefined);
  for (const eventType of eventTypes) {
    window.addEventListener(eventType, (event) => {
      const detail = (event as CustomEvent).detail || {};
      const entry: AppEvent = { type: eventType, at: performance.now() };
      for (const key of ['transferId', 'fileName', 'fileSize', 'sha256Match', 'error', 'progress'] as const) {
        if (detail[key] !== undefined) {
          (entry as any)[key] = detail[key];
        }
      }
      if (eventType === 'text-update' || eventType === 'local-text-update') {
        entry.text = typeof detail.content === 'string' ? detail.content.slice(0, 120) : '';
      }
      target.__appEvents.push(entry);
    });
  }

  const NativeWebSocket = window.WebSocket;
  const nativeWsSend = NativeWebSocket.prototype.send;
  NativeWebSocket.prototype.send = function patchedWsSend(this: WebSocket, data: any) {
    try {
      if (typeof data === 'string') {
        const parsed = JSON.parse(data);
        if (parsed?.type === 'offer' || parsed?.type === 'answer' || parsed?.type === 'peer-disconnect') {
          target.__signalMessages.push({
            type: parsed.type,
            from: parsed.payload?.from,
            to: parsed.payload?.to,
          });
        }
      }
    } catch {
      // Only inspect JSON signaling messages.
    }
    return nativeWsSend.call(this, data);
  };

  class TrackedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      target.__wsUrls.push(String(url));
    }
  }
  window.WebSocket = TrackedWebSocket as any;

  const NativePeerConnection = window.RTCPeerConnection;
  const trackChannel = (channel: RTCDataChannel) => {
    const item: any = {
      label: channel.label,
      channel,
      opened: channel.readyState === 'open',
      openAt: channel.readyState === 'open' ? performance.now() : null,
      closed: channel.readyState === 'closed',
    };
    target.__channels.push(item);
    if (!item.opened) {
      channel.addEventListener('open', () => {
        item.opened = true;
        item.openAt = performance.now();
      });
    }
    channel.addEventListener('close', () => {
      item.closed = true;
    });
    return channel;
  };

  class TrackedPeerConnection extends NativePeerConnection {
    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      target.__pcs.push(this);
      this.addEventListener('datachannel', (event) => {
        trackChannel(event.channel);
      });
    }

    createDataChannel(label: string, dataChannelDict?: RTCDataChannelInit): RTCDataChannel {
      return trackChannel(super.createDataChannel(label, dataChannelDict));
    }
  }
  window.RTCPeerConnection = TrackedPeerConnection as any;

  const nativeChannelSend = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function patchedChannelSend(this: RTCDataChannel, data: any) {
    if (data instanceof ArrayBuffer) {
      target.__binarySends += 1;
      if (target.__tamperNextBinary) {
        target.__tamperNextBinary = false;
        const mutated = new Uint8Array(data.slice(0));
        if (mutated.length > 0) {
          mutated[mutated.length - 1] ^= 0xff;
        }
        return nativeChannelSend.call(this, mutated.buffer);
      }
    }
    return nativeChannelSend.call(this, data);
  };

  const subtleProto = (window as any).SubtleCrypto?.prototype;
  if (subtleProto && typeof subtleProto.digest === 'function') {
    const nativeDigest = subtleProto.digest;
    subtleProto.digest = function patchedDigest(this: SubtleCrypto, ...args: any[]) {
      target.__subtleDigestCalls += 1;
      return nativeDigest.apply(this, args);
    };
  }
}

async function openClient(
  browser: Browser,
  url: string,
  label: string,
  userAgent: string
): Promise<Client> {
  const context = await browser.newContext({ userAgent, acceptDownloads: true });
  await context.addInitScript(installProbes);
  const page = await context.newPage();
  const logs: string[] = [];
  const pageErrors: string[] = [];
  const downloads: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      logs.push(`${message.type()}: ${message.text()}`);
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('download', (download) => {
    downloads.push(download.suggestedFilename());
  });
  await page.goto(url);
  await page.waitForSelector('h1', { timeout: 15000 });
  await page.waitForFunction(
    () => /^peer-[a-f0-9]{24}$/.test(localStorage.getItem('p2p-device-id') || ''),
    undefined,
    { timeout: 10000 }
  );
  return { label, context, page, logs, pageErrors, downloads };
}

async function switchToP2P(page: Page): Promise<void> {
  await page.locator('.mode-switch button', { hasText: 'P2P' }).click();
  await page.waitForSelector('.p2p-device-section', { timeout: 5000 });
}

async function readSecurity(page: Page) {
  return page.evaluate(() => {
    const app = document.querySelector('.app');
    const notice = document.querySelector('.context-notice');
    const noticeStyle = notice ? getComputedStyle(notice) : null;
    return {
      origin: location.origin,
      isSecureContext: window.isSecureContext,
      hasSubtle: !!(
        window.crypto &&
        window.crypto.subtle &&
        typeof window.crypto.subtle.digest === 'function'
      ),
      appSecureContext: app?.getAttribute('data-secure-context') || null,
      sha256Provider: app?.getAttribute('data-sha256-provider') || null,
      notice:
        notice && noticeStyle && noticeStyle.display !== 'none'
          ? (notice.textContent || '').replace(/\s+/g, ' ').trim()
          : null,
      noticeRole: notice?.getAttribute('role') || null,
      deviceId: localStorage.getItem('p2p-device-id') || '',
      wsUrls: (window as any).__wsUrls || [],
      subtleDigestCalls: (window as any).__subtleDigestCalls || 0,
    };
  });
}

async function readSubtleDigestCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).__subtleDigestCalls || 0);
}

async function readDeviceItems(page: Page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.p2p-device-section .device-item')).map((element) => ({
      text:
        element.querySelector('.device-name')?.textContent?.trim() ||
        (element.textContent || '').replace(/\s+/g, ' ').trim(),
      deviceId: element.getAttribute('data-device-id'),
    }))
  );
}

async function waitForDeviceList(page: Page, minCount = 1, timeout = 8000): Promise<boolean> {
  try {
    await page.waitForFunction(
      (count) => document.querySelectorAll('.p2p-device-section .device-item').length >= count,
      minCount,
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

async function readConnectedState(page: Page) {
  return page.evaluate(() => ({
    connectedDeviceVisible: !!document.querySelector('.connected-device'),
    statusText: document.querySelector('.connection-status__text')?.textContent?.trim() || null,
    connectedTo:
      document.querySelector('.connected-device p')?.textContent?.replace(/\s+/g, ' ').trim() || null,
    remoteId: document.querySelector('.connection-status__id code')?.textContent?.trim() || null,
    remoteName: document.querySelector('.connection-status__name')?.textContent?.trim() || null,
    sharedDisabled: document.querySelector('.shared-textarea')?.getAttribute('aria-disabled') || null,
    transfers: Array.from(document.querySelectorAll('.transfer-item')).map((element) => ({
      name: element.querySelector('.transfer-name')?.textContent?.trim() || '',
      status: element.querySelector('.progress-text')?.textContent?.trim() || '',
      error: element.querySelector('.transfer-error')?.textContent?.trim() || null,
      text: (element.textContent || '').replace(/\s+/g, ' ').trim(),
    })),
  }));
}

async function waitForConnectedUi(a: Client, b: Client, timeout = 12000): Promise<boolean> {
  try {
    await Promise.all([
      a.page.waitForSelector('.connected-device', { timeout }),
      b.page.waitForSelector('.connected-device', { timeout }),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function readChannels(page: Page) {
  return page.evaluate(() => {
    const items = ((window as any).__channels || []) as any[];
    return {
      openLabels: Array.from(
        new Set(
          items
            .filter((item) => item.channel.readyState === 'open')
            .map((item) => item.label as string)
        )
      ).sort(),
      openCount: items.filter((item) => item.channel.readyState === 'open').length,
      states: items.map((item) => ({
        label: item.label,
        readyState: item.channel.readyState,
        opened: item.opened,
        closed: item.closed,
      })),
    };
  });
}

async function waitForOpenChannels(page: Page, timeout = 12000): Promise<boolean> {
  try {
    await page.waitForFunction(
      () => {
        const items = ((window as any).__channels || []) as any[];
        const open = items.filter((item) => item.channel.readyState === 'open');
        return ['control', 'file', 'text'].every((label) =>
          open.some((item) => item.label === label)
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

async function readSignals(page: Page) {
  return page.evaluate(() => ((window as any).__signalMessages || []) as any[]);
}

async function readIce(page: Page) {
  return page.evaluate(async () => {
    const pcs = ((window as any).__pcs || []) as RTCPeerConnection[];
    const pc =
      [...pcs].reverse().find((candidate) => candidate.connectionState === 'connected') ||
      pcs[pcs.length - 1];
    if (!pc) {
      return null;
    }
    const stats = await pc.getStats();
    const candidates = new Map<string, any>();
    const rawPairs: any[] = [];
    stats.forEach((report: any) => {
      if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
        candidates.set(report.id, report);
      }
      if (report.type === 'candidate-pair') {
        rawPairs.push(report);
      }
    });
    const summarizeCandidate = (candidate: any) =>
      candidate
        ? {
            candidateType: candidate.candidateType,
            protocol: candidate.protocol,
            address: candidate.address,
            port: candidate.port,
          }
        : null;
    const pairs = rawPairs.map((pair) => ({
      state: pair.state,
      nominated: pair.nominated,
      selected: pair.selected,
      requestsSent: pair.requestsSent,
      responsesReceived: pair.responsesReceived,
      bytesSent: pair.bytesSent,
      bytesReceived: pair.bytesReceived,
      local: summarizeCandidate(candidates.get(pair.localCandidateId)),
      remote: summarizeCandidate(candidates.get(pair.remoteCandidateId)),
    }));
    const selected =
      pairs.find((pair) => pair.selected) ||
      pairs.find((pair) => pair.nominated && pair.state === 'succeeded') ||
      pairs.find((pair) => pair.state === 'succeeded') ||
      null;
    return {
      connectionState: pc.connectionState,
      iceConnectionState: pc.iceConnectionState,
      selected,
      pairs,
    };
  });
}

async function waitForIce(page: Page, timeout = 5000) {
  const started = Date.now();
  let latest = await readIce(page);
  while (
    Date.now() - started < timeout &&
    (!latest ||
      latest.connectionState !== 'connected' ||
      !latest.selected ||
      latest.selected.state !== 'succeeded')
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    latest = await readIce(page);
  }
  return latest;
}

async function readAppEvents(page: Page): Promise<AppEvent[]> {
  return page.evaluate(() => ((window as any).__appEvents || []) as AppEvent[]);
}

async function waitForFileCompleteEvent(
  page: Page,
  fileName: string,
  timeout = 6000
): Promise<AppEvent | null> {
  try {
    await page.waitForFunction(
      (name) =>
        ((window as any).__appEvents || []).some(
          (event: any) => event.type === 'file-complete' && event.fileName === name
        ),
      fileName,
      { timeout }
    );
    return page.evaluate((name) => {
      const events = ((window as any).__appEvents || []) as AppEvent[];
      return (
        [...events]
          .reverse()
          .find((event) => event.type === 'file-complete' && event.fileName === name) || null
      );
    }, fileName);
  } catch {
    return null;
  }
}

async function waitForTransferCompleteEvent(
  page: Page,
  timeout = 6000
): Promise<AppEvent | null> {
  try {
    await page.waitForFunction(
      () =>
        ((window as any).__appEvents || []).some(
          (event: any) => event.type === 'transfer-complete'
        ),
      undefined,
      { timeout }
    );
    return page.evaluate(() => {
      const events = ((window as any).__appEvents || []) as AppEvent[];
      return (
        [...events].reverse().find((event) => event.type === 'transfer-complete') || null
      );
    });
  } catch {
    return null;
  }
}

async function waitForFileFailedEvent(page: Page, timeout = 6000): Promise<AppEvent | null> {
  try {
    await page.waitForFunction(
      () =>
        ((window as any).__appEvents || []).some((event: any) => event.type === 'file-failed'),
      undefined,
      { timeout }
    );
    return page.evaluate(() => {
      const events = ((window as any).__appEvents || []) as AppEvent[];
      return [...events].reverse().find((event) => event.type === 'file-failed') || null;
    });
  } catch {
    return null;
  }
}

async function waitForTransferFailedEvent(page: Page, timeout = 6000): Promise<AppEvent | null> {
  try {
    await page.waitForFunction(
      () =>
        ((window as any).__appEvents || []).some((event: any) => event.type === 'transfer-failed'),
      undefined,
      { timeout }
    );
    return page.evaluate(() => {
      const events = ((window as any).__appEvents || []) as AppEvent[];
      return (
        [...events].reverse().find((event) => event.type === 'transfer-failed') || null
      );
    });
  } catch {
    return null;
  }
}

async function waitForSharedText(page: Page, needle: string, timeout = 8000): Promise<boolean> {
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
        return !!editor && (editor.innerText || '').trim().length === 0 && !editor.querySelector('img');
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
        canvas.toBlob((result) => (result ? resolve(result) : reject(new Error('blob failed'))), 'image/png');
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

async function waitForImage(page: Page, timeout = 10000): Promise<boolean> {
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
      alt: image?.getAttribute('alt') || null,
      pasteError: document.querySelector('.paste-error')?.textContent?.trim() || null,
      charCount: document.querySelector('.char-count')?.textContent?.trim() || null,
    };
  });
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const body = await page.screenshot({ fullPage: true });
  await testInfo.attach(name, { body, contentType: 'image/png' });
}

async function connectAssertions(
  a: Client,
  b: Client,
  label: string
): Promise<{
  securityA: Awaited<ReturnType<typeof readSecurity>>;
  securityB: Awaited<ReturnType<typeof readSecurity>>;
  statusA: Awaited<ReturnType<typeof readConnectedState>>;
  statusB: Awaited<ReturnType<typeof readConnectedState>>;
  channelsA: Awaited<ReturnType<typeof readChannels>>;
  channelsB: Awaited<ReturnType<typeof readChannels>>;
  ready: boolean;
}> {
  const securityA = await readSecurity(a.page);
  const securityB = await readSecurity(b.page);
  const uiConnected = await waitForConnectedUi(a, b);
  const channelsReady = await Promise.all([
    waitForOpenChannels(a.page),
    waitForOpenChannels(b.page),
  ]).then((results) => results.every(Boolean));
  const statusA = await readConnectedState(a.page);
  const statusB = await readConnectedState(b.page);
  const channelsA = await readChannels(a.page);
  const channelsB = await readChannels(b.page);
  const [iceA, iceB] = await Promise.all([waitForIce(a.page), waitForIce(b.page)]);
  const signalsA = await readSignals(a.page);
  const signalsB = await readSignals(b.page);
  const offer = signalsA.find((message) => message.type === 'offer');
  const answer = signalsB.find((message) => message.type === 'answer');

  expect.soft(securityA.deviceId).not.toBe('');
  expect.soft(securityB.deviceId).not.toBe('');
  expect.soft(securityA.deviceId).not.toBe(securityB.deviceId);
  expect.soft(uiConnected).toBe(true);
  expect.soft(channelsReady).toBe(true);
  expect.soft(statusA.statusText).toBe('Connected');
  expect.soft(statusB.statusText).toBe('Connected');
  expect.soft(statusA.connectedTo).toContain(DISPLAY_ANSWERER);
  expect.soft(statusB.connectedTo).toContain(DISPLAY_OFFERER);
  expect.soft(statusA.remoteId).toBe(securityB.deviceId);
  expect.soft(statusB.remoteId).toBe(securityA.deviceId);
  expect.soft(statusA.remoteId).not.toBe(securityA.deviceId);
  expect.soft(statusB.remoteId).not.toBe(securityB.deviceId);
  expect.soft(channelsA.openLabels).toEqual(['control', 'file', 'text']);
  expect.soft(channelsB.openLabels).toEqual(['control', 'file', 'text']);
  expect.soft(offer?.from).toBe(securityA.deviceId);
  expect.soft(offer?.to).toBe(securityB.deviceId);
  expect.soft(offer?.from).not.toBe(offer?.to);
  expect.soft(answer?.from).toBe(securityB.deviceId);
  expect.soft(answer?.to).toBe(securityA.deviceId);
  expect.soft(answer?.from).not.toBe(answer?.to);
  expect.soft(iceA?.connectionState).toBe('connected');
  expect.soft(iceB?.connectionState).toBe('connected');
  expect.soft(iceA?.selected?.state).toBe('succeeded');
  expect.soft(iceB?.selected?.state).toBe('succeeded');
  expect.soft(['host', 'srflx', 'prflx']).toContain(iceA?.selected?.local?.candidateType);
  expect.soft(['host', 'srflx', 'prflx']).toContain(iceA?.selected?.remote?.candidateType);
  expect.soft(['host', 'srflx', 'prflx']).toContain(iceB?.selected?.local?.candidateType);
  expect.soft(['host', 'srflx', 'prflx']).toContain(iceB?.selected?.remote?.candidateType);
  expect.soft(iceA?.selected?.local?.protocol).toBe('udp');
  expect.soft(iceB?.selected?.local?.protocol).toBe('udp');

  test.info().annotations.push({
    type: `connection-${label}`,
    description: JSON.stringify({
      deviceIdsDistinct: securityA.deviceId !== securityB.deviceId,
      uiConnected,
      channelsReady,
      channelsA: channelsA.openLabels,
      channelsB: channelsB.openLabels,
      remoteIdsMatch: statusA.remoteId === securityB.deviceId && statusB.remoteId === securityA.deviceId,
      offerTo: offer?.to,
      answerTo: answer?.to,
      iceA: iceA?.selected,
      iceB: iceB?.selected,
    }),
  });

  return {
    securityA,
    securityB,
    statusA,
    statusB,
    channelsA,
    channelsB,
    ready: uiConnected && channelsReady,
  };
}

async function exerciseTextAndImage(
  a: Client,
  b: Client,
  label: string,
  testInfo: TestInfo,
  withImage: boolean
): Promise<void> {
  const textFromOfferer = `offerer-to-answerer-${label}`;
  await a.page.locator('.shared-textarea').fill(textFromOfferer);
  const offererToAnswerer = await waitForSharedText(b.page, textFromOfferer);
  expect.soft(offererToAnswerer).toBe(true);

  const textFromAnswerer = `answerer-to-offerer-${label}-中文`;
  await b.page.locator('.shared-textarea').fill(textFromAnswerer);
  const answererToOfferer = await waitForSharedText(a.page, textFromAnswerer);
  expect.soft(answererToOfferer).toBe(true);

  await b.page.locator('.clear-btn').click();
  const clearLocal = await waitForEditorEmpty(b.page, 5000);
  const clearRemote = await waitForEditorEmpty(a.page, 5000);
  expect.soft(clearLocal).toBe(true);
  expect.soft(clearRemote).toBe(true);

  if (!withImage) {
    return;
  }

  const pasteResult = await pasteSyntheticImage(b.page, 1400, 1000);
  expect.soft(pasteResult.syntheticPngBytes).toBeGreaterThan(512 * 1024);
  expect.soft(pasteResult.defaultPrevented).toBe(true);

  const localImageReady = await waitForImage(b.page, 15000);
  const remoteImageReady = await waitForImage(a.page, 10000);
  const localState = await readImageState(b.page);
  const remoteState = await readImageState(a.page);
  expect.soft(localImageReady).toBe(true);
  expect.soft(remoteImageReady).toBe(true);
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
  expect.soft(await waitForEditorEmpty(b.page, 5000)).toBe(true);
  expect.soft(await waitForEditorEmpty(a.page, 5000)).toBe(true);
}

async function sendFileAndVerify(
  from: Client,
  to: Client,
  fileName: string,
  payload: Buffer,
  expectedProvider: 'webcrypto' | 'local'
): Promise<void> {
  const expectedHash = sha256Hex(payload);
  const fromDigestBefore = await readSubtleDigestCalls(from.page);
  const toDigestBefore = await readSubtleDigestCalls(to.page);
  const downloadPromise = to.page
    .waitForEvent('download', { timeout: 15000 })
    .then((download: Download) => ({ kind: 'download' as const, download }))
    .catch(() => ({ kind: 'none' as const }));

  const senderSettledPromise = from.page
    .waitForFunction(
      (name) => {
        const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
          (element.textContent || '').includes(name)
        );
        return !!item && /(Complete|Error)/.test(item.textContent || '');
      },
      fileName,
      { timeout: 15000 }
    )
    .then(async () => {
      const state = await readConnectedState(from.page);
      const item = state.transfers.find((transfer) => transfer.name === fileName);
      return { kind: item?.status === 'Error' ? ('error' as const) : ('complete' as const) };
    })
    .catch(() => ({ kind: 'timeout' as const }));

  await from.page.locator('.file-selector input[type=file]').setInputFiles({
    name: fileName,
    mimeType: 'application/octet-stream',
    buffer: payload,
  });

  const first = await Promise.race([downloadPromise, senderSettledPromise]);
  let download: Download | null = null;
  if (first.kind === 'download') {
    download = first.download;
  } else if (first.kind === 'complete') {
    const late = await Promise.race([
      downloadPromise,
      new Promise<{ kind: 'none' }>((resolve) => setTimeout(() => resolve({ kind: 'none' }), 2500)),
    ]);
    if (late.kind === 'download') {
      download = late.download;
    }
  }

  const senderState = await readConnectedState(from.page);
  const receiverState = await readConnectedState(to.page);
  let received: Buffer | null = null;
  let suggestedFilename: string | null = null;
  let downloadFailure: string | null = null;
  if (download) {
    suggestedFilename = download.suggestedFilename();
    downloadFailure = await download.failure();
    const downloadedPath = await download.path();
    received = downloadedPath ? await fsp.readFile(downloadedPath) : null;
  }

  const senderTransfer = senderState.transfers.find((transfer) => transfer.name === fileName);
  const receiverTransfer = receiverState.transfers.find((transfer) => transfer.name === fileName);
  const completeEvent = download ? await waitForFileCompleteEvent(to.page, fileName) : null;
  const transferCompleteEvent = download ? await waitForTransferCompleteEvent(from.page) : null;
  const fromDigestAfter = await readSubtleDigestCalls(from.page);
  const toDigestAfter = await readSubtleDigestCalls(to.page);
  const securityFrom = await readSecurity(from.page);
  const securityTo = await readSecurity(to.page);

  expect.soft(download, `${fileName}: receiver download`).not.toBeNull();
  expect.soft(suggestedFilename).toBe(fileName);
  expect.soft(downloadFailure).toBeNull();
  expect.soft(received?.equals(payload)).toBe(true);
  expect.soft(received ? sha256Hex(received) : null).toBe(expectedHash);
  expect.soft(senderTransfer?.status).toBe('Complete');
  expect.soft(receiverTransfer?.status).toBe('Complete');
  expect.soft(senderTransfer?.error).toBeNull();
  expect.soft(receiverTransfer?.error).toBeNull();
  expect.soft(completeEvent?.sha256Match).toBe(true);
  expect.soft(transferCompleteEvent?.sha256Match).toBe(true);
  expect.soft(securityFrom.sha256Provider).toBe(expectedProvider);
  expect.soft(securityTo.sha256Provider).toBe(expectedProvider);
  if (expectedProvider === 'webcrypto') {
    expect.soft(fromDigestAfter).toBeGreaterThan(fromDigestBefore);
    expect.soft(toDigestAfter).toBeGreaterThan(toDigestBefore);
    expect.soft(securityFrom.hasSubtle).toBe(true);
    expect.soft(securityTo.hasSubtle).toBe(true);
  } else {
    expect.soft(securityFrom.hasSubtle).toBe(false);
    expect.soft(securityTo.hasSubtle).toBe(false);
    expect.soft(fromDigestAfter).toBe(0);
    expect.soft(toDigestAfter).toBe(0);
  }

  test.info().annotations.push({
    type: `file-transfer-${fileName}`,
    description: JSON.stringify({
      name: fileName,
      sentBytes: payload.length,
      receivedBytes: received?.length ?? 0,
      sha256: received ? sha256Hex(received) : null,
      expectedSha256: expectedHash,
      bytesEqual: received?.equals(payload) ?? false,
      suggestedFilename,
      senderStatus: senderTransfer?.status,
      receiverStatus: receiverTransfer?.status,
      receiverSha256Match: completeEvent?.sha256Match,
      senderSha256Match: transferCompleteEvent?.sha256Match,
      providerFrom: securityFrom.sha256Provider,
      providerTo: securityTo.sha256Provider,
      subtleCallsFrom: fromDigestAfter - fromDigestBefore,
      subtleCallsTo: toDigestAfter - toDigestBefore,
    }),
  });
}

async function sendTamperedFileAndVerify(
  from: Client,
  to: Client,
  fileName: string,
  payload: Buffer,
  testInfo: TestInfo
): Promise<void> {
  await from.page.evaluate(() => {
    (window as any).__tamperNextBinary = true;
  });
  await from.page.locator('.file-selector input[type=file]').setInputFiles({
    name: fileName,
    mimeType: 'application/octet-stream',
    buffer: payload,
  });

  let senderErrorVisible = false;
  try {
    await from.page.waitForFunction(
      (name) => {
        const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
          (element.textContent || '').includes(name)
        );
        return !!item && /Error/.test(item.textContent || '') && !!item.querySelector('.transfer-error');
      },
      fileName,
      { timeout: 8000 }
    );
    senderErrorVisible = true;
  } catch {
    senderErrorVisible = false;
  }

  let receiverErrorVisible = false;
  try {
    await to.page.waitForFunction(
      (name) => {
        const item = Array.from(document.querySelectorAll('.transfer-item')).find((element) =>
          (element.textContent || '').includes(name)
        );
        return !!item && /Error/.test(item.textContent || '') && !!item.querySelector('.transfer-error');
      },
      fileName,
      { timeout: 8000 }
    );
    receiverErrorVisible = true;
  } catch {
    receiverErrorVisible = false;
  }

  const senderState = await readConnectedState(from.page);
  const receiverState = await readConnectedState(to.page);
  const senderTransfer = senderState.transfers.find((transfer) => transfer.name === fileName);
  const receiverTransfer = receiverState.transfers.find((transfer) => transfer.name === fileName);
  const receiverFailedEvent = await waitForFileFailedEvent(to.page, 4000);
  const senderFailedEvent = await waitForTransferFailedEvent(from.page, 4000);
  const receiverEvents = await readAppEvents(to.page);
  const receiverCompleted = receiverEvents.some(
    (event) => event.type === 'file-complete' && event.fileName === fileName
  );

  expect.soft(senderErrorVisible).toBe(true);
  expect.soft(receiverErrorVisible).toBe(true);
  expect.soft(senderTransfer?.status).toBe('Error');
  expect.soft(receiverTransfer?.status).toBe('Error');
  expect.soft(senderTransfer?.error).toContain('CHECKSUM_MISMATCH');
  expect.soft(receiverTransfer?.error).toContain('CHECKSUM_MISMATCH');
  expect.soft(receiverFailedEvent?.error).toContain('CHECKSUM_MISMATCH');
  expect.soft(senderFailedEvent?.error).toContain('CHECKSUM_MISMATCH');
  expect.soft(receiverCompleted).toBe(false);
  expect.soft(to.downloads.includes(fileName)).toBe(false);

  testInfo.annotations.push({
    type: `checksum-mismatch-${fileName}`,
    description: JSON.stringify({
      senderErrorVisible,
      receiverErrorVisible,
      senderStatus: senderTransfer?.status,
      receiverStatus: receiverTransfer?.status,
      senderError: senderTransfer?.error,
      receiverError: receiverTransfer?.error,
      receiverFileFailed: receiverFailedEvent?.error,
      senderTransferFailed: senderFailedEvent?.error,
      receiverCompleted,
      receiverDownloaded: to.downloads.includes(fileName),
    }),
  });
  await attachScreenshot(to.page, testInfo, `${fileName}-checksum-error.png`);
}

async function disconnectPair(a: Client, b: Client): Promise<void> {
  await a.page.locator('.disconnect-btn').click();
  const aDisconnected = await a.page
    .waitForSelector('.connected-device', { state: 'detached', timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  const bDisconnected = await b.page
    .waitForSelector('.connected-device', { state: 'detached', timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  const stateA = await readConnectedState(a.page);
  const stateB = await readConnectedState(b.page);
  const channelsA = await readChannels(a.page);
  const channelsB = await readChannels(b.page);

  expect.soft(aDisconnected).toBe(true);
  expect.soft(bDisconnected).toBe(true);
  expect.soft(stateA.statusText).toBe('Disconnected');
  expect.soft(stateB.statusText).toBe('Disconnected');
  expect.soft(channelsA.openCount).toBe(0);
  expect.soft(channelsB.openCount).toBe(0);
}

async function reconnectViaDiscovery(a: Client, b: Client, label: string) {
  const listReady = await waitForDeviceList(a.page, 1, 8000);
  expect.soft(listReady).toBe(true);
  const itemsBefore = await readDeviceItems(a.page);
  expect.soft(itemsBefore.map((item) => item.text)).toEqual([DISPLAY_ANSWERER]);
  const target = a.page.locator('.p2p-device-section .device-item', { hasText: DISPLAY_ANSWERER });
  await target.first().click();
  return connectAssertions(a, b, `${label}-reconnect-discovery`);
}

async function reconnectViaShortCode(a: Client, b: Client, label: string) {
  await b.page.locator('.generate-btn').click();
  await b.page.waitForSelector('.short-code-display strong', { timeout: 5000 });
  const code = ((await b.page.locator('.short-code-display strong').textContent()) || '').trim();
  expect.soft(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);
  await a.page.locator('.enter-code-btn').click();
  await a.page.locator('.short-code-input').fill(code);
  await a.page.locator('.connect-btn').click();
  return connectAssertions(a, b, `${label}-reconnect-code`);
}

async function runEnvironment(
  browser: Browser,
  testInfo: TestInfo,
  options: {
    label: string;
    baseUrl: string;
    expectedSecureContext: boolean;
    expectedProvider: 'webcrypto' | 'local';
    expectedWsScheme: 'ws:' | 'wss:';
    expectedHost: string;
    testImage: boolean;
  }
): Promise<void> {
  const { label, baseUrl, expectedSecureContext, expectedProvider, expectedWsScheme, expectedHost } =
    options;
  const expectedSignalUrl = `${expectedWsScheme}//${expectedHost}:${new URL(baseUrl).port}/signal`;

  const a = await openClient(browser, baseUrl, `${label}-A`, UA_OFFERER);
  const b = await openClient(browser, baseUrl, `${label}-B`, UA_ANSWERER);

  try {
    const securityA = await readSecurity(a.page);
    const securityB = await readSecurity(b.page);
    expect.soft(securityA.origin).toBe(baseUrl);
    expect.soft(securityA.isSecureContext).toBe(expectedSecureContext);
    expect.soft(securityB.isSecureContext).toBe(expectedSecureContext);
    expect.soft(securityA.hasSubtle).toBe(expectedSecureContext);
    expect.soft(securityB.hasSubtle).toBe(expectedSecureContext);
    expect.soft(securityA.appSecureContext).toBe(String(expectedSecureContext));
    expect.soft(securityB.appSecureContext).toBe(String(expectedSecureContext));
    expect.soft(securityA.sha256Provider).toBe(expectedProvider);
    expect.soft(securityB.sha256Provider).toBe(expectedProvider);
    expect.soft(
      securityA.wsUrls.some(
        (url: string) => url.startsWith(`${expectedWsScheme}//${expectedHost}:`)
      )
    ).toBe(true);
    expect.soft(securityA.wsUrls).toContain(expectedSignalUrl);
    expect.soft(
      securityB.wsUrls.some(
        (url: string) => url.startsWith(`${expectedWsScheme}//${expectedHost}:`)
      )
    ).toBe(true);
    expect.soft(securityB.wsUrls).toContain(expectedSignalUrl);

    if (!expectedSecureContext) {
      expect.soft(securityA.notice).toContain('SHA-256');
      expect.soft(securityA.notice).toContain('HTTPS');
      expect.soft(securityA.noticeRole).toBeTruthy();
      expect.soft(securityB.notice).toContain('SHA-256');
      const modeButton = a.page.locator('.mode-switch button', { hasText: 'P2P' });
      expect.soft(await modeButton.isEnabled()).toBe(true);
      await attachScreenshot(a.page, testInfo, `${label}-insecure-notice.png`);
    } else {
      expect.soft(securityA.notice).toBeNull();
      expect.soft(securityB.notice).toBeNull();
    }

    testInfo.annotations.push({
      type: `security-${label}`,
      description: JSON.stringify({
        origin: securityA.origin,
        isSecureContext: securityA.isSecureContext,
        hasSubtle: securityA.hasSubtle,
        provider: securityA.sha256Provider,
        notice: securityA.notice,
        wsUrls: securityA.wsUrls,
      }),
    });

    // Path 1: auto discovery + full transfer cycle + reconnect.
    await Promise.all([switchToP2P(a.page), switchToP2P(b.page)]);
    const listAReady = await waitForDeviceList(a.page, 1, 8000);
    const listBReady = await waitForDeviceList(b.page, 1, 8000);
    expect.soft(listAReady).toBe(true);
    expect.soft(listBReady).toBe(true);
    const itemsA = await readDeviceItems(a.page);
    const itemsB = await readDeviceItems(b.page);
    expect.soft(itemsA.map((item) => item.text)).toEqual([DISPLAY_ANSWERER]);
    expect.soft(itemsB.map((item) => item.text)).toEqual([DISPLAY_OFFERER]);
    expect.soft(itemsA[0]?.deviceId).toBe(securityB.deviceId);
    expect.soft(itemsB[0]?.deviceId).toBe(securityA.deviceId);

    await a.page
      .locator('.p2p-device-section .device-item', { hasText: DISPLAY_ANSWERER })
      .first()
      .click();
    const discoveryConnection = await connectAssertions(a, b, `${label}-discovery`);
    expect.soft(discoveryConnection.ready).toBe(true);
    await attachScreenshot(a.page, testInfo, `${label}-discovery-connected.png`);

    await exerciseTextAndImage(a, b, `${label}-discovery`, testInfo, options.testImage);
    await sendFileAndVerify(
      a,
      b,
      `${label}-offerer-to-answerer.bin`,
      makeBytes(256 * 1024 + 37, 0x1111),
      expectedProvider
    );
    await sendFileAndVerify(
      b,
      a,
      `${label}-answerer-to-offerer.bin`,
      makeBytes(384 * 1024 + 11, 0x2222),
      expectedProvider
    );
    await sendTamperedFileAndVerify(
      a,
      b,
      `${label}-tampered.bin`,
      makeBytes(4096 + 3, 0x3333),
      testInfo
    );

    await disconnectPair(a, b);
    await attachScreenshot(a.page, testInfo, `${label}-after-disconnect.png`);
    const reconnect = await reconnectViaDiscovery(a, b, `${label}-discovery`);
    expect.soft(reconnect.ready).toBe(true);
    await attachScreenshot(a.page, testInfo, `${label}-after-reconnect.png`);
    await exerciseTextAndImage(a, b, `${label}-reconnect`, testInfo, false);
    await sendFileAndVerify(
      a,
      b,
      `${label}-reconnect-offerer.bin`,
      makeBytes(128 * 1024 + 23, 0x4444),
      expectedProvider
    );
    await sendFileAndVerify(
      b,
      a,
      `${label}-reconnect-answerer.bin`,
      makeBytes(96 * 1024 + 7, 0x5555),
      expectedProvider
    );
  } finally {
    await a.context.close();
    await b.context.close();
  }

  // Path 2: short code fresh pair + full cycle + reconnect.
  const c = await openClient(browser, baseUrl, `${label}-CODE-A`, UA_OFFERER);
  const d = await openClient(browser, baseUrl, `${label}-CODE-B`, UA_ANSWERER);
  try {
    await Promise.all([switchToP2P(c.page), switchToP2P(d.page)]);
    await waitForDeviceList(c.page, 1, 5000);
    await d.page.locator('.generate-btn').click();
    await d.page.waitForSelector('.short-code-display strong', { timeout: 5000 });
    const code = ((await d.page.locator('.short-code-display strong').textContent()) || '').trim();
    expect.soft(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);
    await c.page.locator('.enter-code-btn').click();
    await c.page.locator('.short-code-input').fill(code);
    await c.page.locator('.connect-btn').click();

    const shortCodeConnection = await connectAssertions(c, d, `${label}-short-code`);
    expect.soft(shortCodeConnection.ready).toBe(true);
    await attachScreenshot(c.page, testInfo, `${label}-short-code-connected.png`);

    await exerciseTextAndImage(c, d, `${label}-short-code`, testInfo, false);
    await sendFileAndVerify(
      c,
      d,
      `${label}-code-offerer-to-answerer.bin`,
      makeBytes(192 * 1024 + 29, 0x6666),
      expectedProvider
    );
    await sendFileAndVerify(
      d,
      c,
      `${label}-code-answerer-to-offerer.bin`,
      makeBytes(224 * 1024 + 13, 0x7777),
      expectedProvider
    );

    await disconnectPair(c, d);
    const shortCodeReconnect = await reconnectViaShortCode(c, d, `${label}-short-code`);
    expect.soft(shortCodeReconnect.ready).toBe(true);
    await exerciseTextAndImage(c, d, `${label}-code-reconnect`, testInfo, false);
    await sendFileAndVerify(
      c,
      d,
      `${label}-code-reconnect-offerer.bin`,
      makeBytes(80 * 1024 + 5, 0x8888),
      expectedProvider
    );
    await sendFileAndVerify(
      d,
      c,
      `${label}-code-reconnect-answerer.bin`,
      makeBytes(72 * 1024 + 9, 0x9999),
      expectedProvider
    );
  } finally {
    await c.context.close();
    await d.context.close();
  }
}

let backend: ChildProcess | null = null;
let backendPort = 0;
let tlsProxy: ProxyHandle | null = null;
let tlsProxyPort = 0;
let browser: Browser | null = null;
let certDir = '';

test.describe('Secure-context, SHA-256 fallback, and full P2P transfer paths', () => {
  test.describe.configure({ mode: 'serial', timeout: 180000 });

  test.beforeAll(async () => {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });

    backendPort = await getFreePort();
    backend = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(backendPort),
        HOST: '127.0.0.1',
        PUBLIC_MODE: 'false',
        TRUSTED_LAN_DISCOVERY: 'true',
        PAIRING_CODE_TTL_SECONDS: '120',
        PAIRING_CODE_MAX_ATTEMPTS: '5',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    backend.stdout?.resume();
    backend.stderr?.resume();
    await waitForHttp(`http://127.0.0.1:${backendPort}/`);

    certDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fastshare-tls-'));
    const keyPath = path.join(certDir, 'server.key');
    const certPath = path.join(certDir, 'server.crt');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=fastshare.test',
        '-addext',
        'subjectAltName=DNS:fastshare.test,DNS:localhost,IP:127.0.0.1',
      ],
      { stdio: 'pipe' }
    );
    const key = await fsp.readFile(keyPath);
    const cert = await fsp.readFile(certPath);
    const publicPem = execFileSync('openssl', ['x509', '-in', certPath, '-pubkey', '-noout']);
    const publicDer = execFileSync('openssl', ['pkey', '-pubin', '-outform', 'DER'], {
      input: publicPem,
    });
    const spki = crypto.createHash('sha256').update(publicDer).digest('base64');

    tlsProxyPort = await getFreePort();
    tlsProxy = await createTlsProxy(tlsProxyPort, backendPort, key, cert);

    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      args: [
        '--host-resolver-rules=MAP fastshare.test 127.0.0.1',
        `--ignore-certificate-errors-spki-list=${spki}`,
      ],
    });
  });

  test.afterAll(async () => {
    if (browser) {
      await browser.close();
      browser = null;
    }
    if (tlsProxy) {
      await tlsProxy.close();
      tlsProxy = null;
    }
    if (backend) {
      backend.kill('SIGTERM');
      backend = null;
    }
    if (certDir) {
      await fsp.rm(certDir, { recursive: true, force: true });
      certDir = '';
    }
  });

  test('LAN HTTP non-secure origin uses local SHA-256 and completes verified transfers', async (
    {},
    testInfo
  ) => {
    if (!browser) {
      throw new Error('Browser not initialized');
    }
    await runEnvironment(browser, testInfo, {
      label: 'lan-http',
      baseUrl: `http://fastshare.test:${backendPort}`,
      expectedSecureContext: false,
      expectedProvider: 'local',
      expectedWsScheme: 'ws:',
      expectedHost: 'fastshare.test',
      testImage: true,
    });
  });

  test('localhost HTTP secure control uses WebCrypto and completes full P2P paths', async (
    {},
    testInfo
  ) => {
    if (!browser) {
      throw new Error('Browser not initialized');
    }
    await runEnvironment(browser, testInfo, {
      label: 'localhost',
      baseUrl: `http://localhost:${backendPort}`,
      expectedSecureContext: true,
      expectedProvider: 'webcrypto',
      expectedWsScheme: 'ws:',
      expectedHost: 'localhost',
      testImage: true,
    });
  });

  test('trusted HTTPS + wss control uses WebCrypto and completes full P2P paths', async (
    {},
    testInfo
  ) => {
    if (!browser) {
      throw new Error('Browser not initialized');
    }
    const upgrade = await probeWebSocketUpgrade(tlsProxyPort, 'fastshare.test', '/signal');
    expect.soft(upgrade.statusLine).toContain('101');
    expect.soft(upgrade.headers.upgrade?.toLowerCase()).toBe('websocket');
    const spoofedForwarded = await probeHttpsRequest(
      tlsProxyPort,
      'fastshare.test',
      '/',
      {
        'X-Forwarded-Host': 'attacker.invalid',
        'X-Forwarded-Proto': 'http',
      }
    );
    expect.soft(spoofedForwarded.statusCode).toBe(200);
    expect.soft(spoofedForwarded.body).toContain('<title>FastShare');
    expect.soft(spoofedForwarded.body).not.toContain('attacker.invalid');
    testInfo.annotations.push({
      type: 'https-proxy-upgrade',
      description: JSON.stringify({
        path: '/signal',
        statusLine: upgrade.statusLine,
        upgrade: upgrade.headers.upgrade,
        connection: upgrade.headers.connection,
        spoofedForwardedStatus: spoofedForwarded.statusCode,
      }),
    });
    await runEnvironment(browser, testInfo, {
      label: 'https',
      baseUrl: `https://fastshare.test:${tlsProxyPort}`,
      expectedSecureContext: true,
      expectedProvider: 'webcrypto',
      expectedWsScheme: 'wss:',
      expectedHost: 'fastshare.test',
      testImage: true,
    });
  });
});
