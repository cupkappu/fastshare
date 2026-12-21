import { test, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import WebSocket from 'ws';

type WireMessage = {
  type: string;
  payload?: Record<string, any>;
  [key: string]: unknown;
};

class RawClient {
  readonly ws: WebSocket;
  readonly messages: WireMessage[] = [];
  readonly all: WireMessage[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as WireMessage;
      this.messages.push(parsed);
      this.all.push(parsed);
    });
  }

  static async connect(port: number, requestPath = '/signal'): Promise<RawClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${requestPath}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new RawClient(ws);
  }

  send(type: string, payload: Record<string, unknown> = {}): void {
    this.ws.send(JSON.stringify({ type, payload }));
  }

  async waitFor(
    predicate: string | ((message: WireMessage) => boolean),
    timeout = 4000
  ): Promise<WireMessage> {
    const matcher =
      typeof predicate === 'string' ? (message: WireMessage) => message.type === predicate : predicate;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const index = this.messages.findIndex(matcher);
      if (index !== -1) {
        return this.messages.splice(index, 1)[0];
      }
      await sleep(15);
    }
    throw new Error(
      `Timed out waiting for message (${typeof predicate === 'string' ? predicate : 'predicate'}); queued=${JSON.stringify(
        this.messages.map((message) => message.type)
      )}`
    );
  }

  async waitForPayload<T = Record<string, any>>(type: string, timeout = 4000): Promise<T> {
    const message = await this.waitFor(type, timeout);
    return message.payload as T;
  }

  async waitForError(code?: string, timeout = 4000): Promise<Record<string, any>> {
    const payload = await this.waitForPayload<Record<string, any>>('error', timeout);
    if (code) {
      expect(payload.code, `error code for ${payload.originalType || 'message'}`).toBe(code);
    }
    return payload;
  }

  hasQueued(type: string): boolean {
    return this.messages.some((message) => message.type === type);
  }

  takeQueued(type: string): WireMessage[] {
    const taken = this.messages.filter((message) => message.type === type);
    for (const message of taken) {
      this.messages.splice(this.messages.indexOf(message), 1);
    }
    return taken;
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
      setTimeout(() => {
        if (this.ws.readyState !== WebSocket.CLOSED) {
          this.ws.terminate();
          resolve();
        }
      }, 500);
    });
  }
}

interface Backend {
  port: number;
  child: ChildProcess;
  logs: () => string;
  stop: () => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

async function connectRegistered(
  port: number,
  requestPath: string,
  deviceId: string,
  displayName: string
): Promise<{
  client: RawClient;
  hello: Record<string, any>;
  ack: Record<string, any>;
}> {
  const client = await RawClient.connect(port, requestPath);
  const hello = await client.waitForPayload('hello');
  client.send('register', { deviceId, displayName, capabilities: ['file-transfer', 'short-code'] });
  const ack = await client.waitForPayload(
    requestPath === '/signal' ? 'register-ack' : 'registered'
  );
  return { client, hello, ack };
}

async function pairByCode(
  owner: RawClient,
  verifier: RawClient
): Promise<{ sessionId: string; code: string }> {
  owner.send('generate-short-code', {});
  const generated = await owner.waitForPayload('short-code-generated');
  verifier.send('verify-short-code', { shortCode: generated.shortCode });
  const [verified, established] = await Promise.all([
    verifier.waitForPayload('short-code-verified'),
    owner.waitForPayload('pair-established'),
  ]);
  expect(verified.sessionId).toBe(established.sessionId);
  return { sessionId: verified.sessionId as string, code: generated.shortCode as string };
}

function validButUnknownCode(index: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let data = '';
  let value = index + 1;
  for (let i = 0; i < 6; i += 1) {
    data += alphabet[value % 32];
    value = Math.floor(value / 32) + 7;
  }
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    sum += data.charCodeAt(i);
  }
  const checksum = `${alphabet[sum % 26]}${alphabet[(sum * 3) % 26]}`;
  return `${data}-${checksum}`;
}

async function relaySendFile(
  sender: RawClient,
  receiver: RawClient,
  session: { sessionId: string; from: string; to: string },
  transferId: string,
  fileName: string,
  payload: Buffer
): Promise<{ received: Buffer; sha256: string; expectedSha256: string }> {
  const chunkSize = 64 * 1024;
  const totalChunks = Math.ceil(payload.length / chunkSize);
  const digest = sha256Hex(payload);
  sender.send('file-meta', {
    sessionId: session.sessionId,
    from: session.from,
    to: session.to,
    transferId,
    fileName,
    fileSize: payload.length,
    fileType: 'application/octet-stream',
    sha256: digest,
  });
  const meta = await receiver.waitForPayload('file-meta');
  expect(meta.transferId).toBe(transferId);
  expect(meta.from).toBe(session.from);
  expect(meta.sessionId).toBe(session.sessionId);
  expect(meta.sha256).toBe(digest);

  const chunks: Buffer[] = [];
  for (let index = 0; index < totalChunks; index += 1) {
    const chunk = payload.subarray(index * chunkSize, (index + 1) * chunkSize);
    sender.send('file-chunk', {
      sessionId: session.sessionId,
      from: session.from,
      to: session.to,
      transferId,
      chunk: chunk.toString('base64'),
      chunkIndex: index,
      totalChunks,
    });
    const forwarded = await receiver.waitForPayload('file-chunk');
    expect(forwarded.transferId).toBe(transferId);
    expect(forwarded.chunkIndex).toBe(index);
    expect(forwarded.from).toBe(session.from);
    chunks.push(Buffer.from(forwarded.chunk as string, 'base64'));
  }
  sender.send('file-end', {
    sessionId: session.sessionId,
    from: session.from,
    to: session.to,
    transferId,
    sha256: digest,
  });
  const end = await receiver.waitForPayload('file-end');
  expect(end.transferId).toBe(transferId);
  expect(end.from).toBe(session.from);
  expect(end.sha256).toBe(digest);

  const received = Buffer.concat(chunks);
  expect(received.equals(payload)).toBe(true);
  return {
    received,
    sha256: sha256Hex(received),
    expectedSha256: sha256Hex(payload),
  };
}

let publicBackend: Backend;
let shortTtlBackend: Backend;
let lanBackend: Backend;
const observedCodes: string[] = [];

test.describe('Public-mode pairing and session authorization protocol', () => {
  test.describe.configure({ mode: 'serial', timeout: 120000 });

  test.beforeAll(async () => {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
    publicBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '120',
      PAIRING_CODE_MAX_ATTEMPTS: '3',
      PAIRING_VERIFY_WINDOW_SECONDS: '10',
    });
    shortTtlBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '1',
      PAIRING_CODE_MAX_ATTEMPTS: '3',
      PAIRING_VERIFY_WINDOW_SECONDS: '10',
    });
    lanBackend = await startBackend({
      PUBLIC_MODE: 'false',
      TRUSTED_LAN_DISCOVERY: 'true',
      PAIRING_CODE_TTL_SECONDS: '120',
      PAIRING_CODE_MAX_ATTEMPTS: '5',
      PAIRING_VERIFY_WINDOW_SECONDS: '60',
    });
  });

  test.afterAll(async () => {
    await Promise.all([
      publicBackend?.stop(),
      shortTtlBackend?.stop(),
      lanBackend?.stop(),
    ]);
    for (const code of observedCodes) {
      expect(publicBackend?.logs().includes(code)).toBe(false);
      expect(shortTtlBackend?.logs().includes(code)).toBe(false);
      expect(lanBackend?.logs().includes(code)).toBe(false);
    }
  });

  test('public default: queries, registration responses, and broadcasts leak no device metadata; ID interaction denied', async () => {
    const p2p: RawClient[] = [];
    const relay: RawClient[] = [];
    try {
      const a = await connectRegistered(publicBackend.port, '/signal', 'dev-a', 'Alice');
      const b = await connectRegistered(publicBackend.port, '/signal', 'dev-b', 'Bob');
      const c = await connectRegistered(publicBackend.port, '/signal', 'dev-c', 'Carol');
      p2p.push(a.client, b.client, c.client);

      const p2pIdentities = [
        { id: 'dev-a', name: 'Alice' },
        { id: 'dev-b', name: 'Bob' },
        { id: 'dev-c', name: 'Carol' },
      ];
      const p2pItems = [a, b, c];
      for (const [index, item] of p2pItems.entries()) {
        expect(item.hello.protocol).toBe(2);
        expect(item.hello.publicMode).toBe(true);
        expect(item.hello.discoveryEnabled).toBe(false);
        expect(item.hello.pairing.codeTtlMs).toBe(120000);
        expect(item.hello.pairing.maxAttempts).toBe(3);
        expect(item.hello.pairing.verifyWindowMs).toBe(10000);
        const ackText = JSON.stringify(item.ack);
        expect(ackText).not.toContain(p2pIdentities[index].id);
        for (const [otherIndex, other] of p2pIdentities.entries()) {
          if (otherIndex === index) {
            continue;
          }
          expect(ackText).not.toContain(other.id);
          expect(ackText).not.toContain(other.name);
        }
      }

      await sleep(250);
      for (const [index, item] of p2pItems.entries()) {
        const types = item.client.all.map((message) => message.type);
        expect(types).toEqual(['hello', 'register-ack']);
        const allText = JSON.stringify(item.client.all);
        for (const [otherIndex, other] of p2pIdentities.entries()) {
          if (otherIndex === index) {
            continue;
          }
          expect(allText).not.toContain(other.id);
          expect(allText).not.toContain(other.name);
        }
      }

      a.client.send('discover', {});
      const list = await a.client.waitForPayload('device-list');
      expect(list.devices).toEqual([]);
      expect(list.discoveryEnabled).toBe(false);
      expect(list.publicMode).toBe(true);

      c.client.send('offer', {
        sessionId: 'guessed-session',
        from: 'dev-c',
        to: 'dev-a',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      await c.client.waitForError('NOT_PAIRED');
      c.client.send('answer', {
        sessionId: 'guessed-session',
        from: 'dev-c',
        to: 'dev-a',
        sdp: { type: 'answer', sdp: 'v=0' },
      });
      await c.client.waitForError('NOT_PAIRED');
      c.client.send('ice-candidate', {
        sessionId: 'guessed-session',
        from: 'dev-c',
        to: 'dev-a',
        candidate: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 1 typ host' },
      });
      await c.client.waitForError('NOT_PAIRED');
      c.client.send('peer-disconnect', {
        sessionId: 'guessed-session',
        from: 'dev-c',
        to: 'dev-a',
      });
      await c.client.waitForError('NOT_PAIRED');
      c.client.send('lan-connect', { to: 'dev-a' });
      await c.client.waitForError('DISCOVERY_DISABLED');
      await sleep(120);
      expect(a.client.hasQueued('offer')).toBe(false);
      expect(a.client.hasQueued('answer')).toBe(false);
      expect(a.client.hasQueued('ice-candidate')).toBe(false);
      expect(a.client.hasQueued('peer-disconnect')).toBe(false);

      const ra = await connectRegistered(publicBackend.port, '/ws', 'relay-a', 'Relay Alice');
      const rb = await connectRegistered(publicBackend.port, '/ws', 'relay-b', 'Relay Bob');
      const rc = await connectRegistered(publicBackend.port, '/ws', 'relay-c', 'Relay Carol');
      relay.push(ra.client, rb.client, rc.client);
      const relayIdentities = [
        { id: 'relay-a', name: 'Relay Alice' },
        { id: 'relay-b', name: 'Relay Bob' },
        { id: 'relay-c', name: 'Relay Carol' },
      ];
      const relayItems = [ra, rb, rc];
      for (const [index, item] of relayItems.entries()) {
        expect(item.hello.publicMode).toBe(true);
        expect(item.hello.discoveryEnabled).toBe(false);
        const ackText = JSON.stringify(item.ack);
        expect(ackText).not.toContain(relayIdentities[index].id);
        for (const [otherIndex, other] of relayIdentities.entries()) {
          if (otherIndex === index) {
            continue;
          }
          expect(ackText).not.toContain(other.id);
          expect(ackText).not.toContain(other.name);
        }
      }
      await sleep(250);
      for (const item of relayItems) {
        expect(item.client.all.map((message) => message.type)).toEqual(['hello', 'registered']);
      }
      ra.client.send('clients', {});
      const clients = await ra.client.waitForPayload('client-list');
      expect(clients.clients).toEqual([]);
      expect(clients.discoveryEnabled).toBe(false);
      expect(clients.publicMode).toBe(true);

      rc.client.send('text', {
        sessionId: 'guessed-session',
        from: 'relay-c',
        to: 'relay-a',
        text: 'forged',
      });
      await rc.client.waitForError('NOT_PAIRED');
      rc.client.send('file-meta', {
        sessionId: 'guessed-session',
        from: 'relay-c',
        to: 'relay-a',
        transferId: 'forged-transfer',
        fileName: 'forged.bin',
        fileSize: 4,
        fileType: 'application/octet-stream',
      });
      await rc.client.waitForError('NOT_PAIRED');
      rc.client.send('file-chunk', {
        sessionId: 'guessed-session',
        from: 'relay-c',
        to: 'relay-a',
        transferId: 'forged-transfer',
        chunk: Buffer.from('test').toString('base64'),
        chunkIndex: 0,
        totalChunks: 1,
      });
      await rc.client.waitForError('NOT_PAIRED');
      rc.client.send('file-end', {
        sessionId: 'guessed-session',
        from: 'relay-c',
        to: 'relay-a',
        transferId: 'forged-transfer',
      });
      await rc.client.waitForError('NOT_PAIRED');
      await sleep(120);
      for (const item of [ra, rb]) {
        expect(item.client.hasQueued('text')).toBe(false);
        expect(item.client.hasQueued('file-meta')).toBe(false);
        expect(item.client.hasQueued('file-chunk')).toBe(false);
        expect(item.client.hasQueued('file-end')).toBe(false);
      }

      test.info().annotations.push({
        type: 'public-mode-no-leak',
        description: JSON.stringify({
          p2pRegistrationMessages: ['hello', 'register-ack'],
          p2pDiscoverDevices: 0,
          relayRegistrationMessages: ['hello', 'registered'],
          relayClientList: 0,
          unpairedErrors: [
            'NOT_PAIRED',
            'NOT_PAIRED',
            'NOT_PAIRED',
            'NOT_PAIRED',
            'DISCOVERY_DISABLED',
            'NOT_PAIRED',
            'NOT_PAIRED',
            'NOT_PAIRED',
            'NOT_PAIRED',
          ],
        }),
      });
    } finally {
      await Promise.all([...p2p, ...relay].map((client) => client.close()));
    }
  });

  test('one-time code: secure format, explicit short TTL, attempt limit, revoke, concurrent claim, replay, expiry', async () => {
    const clients: RawClient[] = [];
    try {
      const a = await connectRegistered(publicBackend.port, '/signal', 'code-a', 'Code Alice');
      clients.push(a.client);
      a.client.send('generate-short-code', {});
      const first = await a.client.waitForPayload('short-code-generated');
      observedCodes.push(first.shortCode);
      expect(first.shortCode).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);
      expect(first.ttlMs).toBe(120000);
      expect(first.expiresAt - Date.now()).toBeGreaterThan(115000);
      expect(first.expiresAt - Date.now()).toBeLessThanOrEqual(120500);

      a.client.send('verify-short-code', { shortCode: first.shortCode });
      await a.client.waitForError('CANNOT_PAIR_SELF');

      const b = await connectRegistered(publicBackend.port, '/signal', 'code-b', 'Code Bob');
      clients.push(b.client);
      a.client.send('generate-short-code', {});
      const second = await a.client.waitForPayload('short-code-generated');
      observedCodes.push(second.shortCode);
      expect(second.shortCode).not.toBe(first.shortCode);
      b.client.send('verify-short-code', { shortCode: first.shortCode });
      await b.client.waitForError('SHORT_CODE_INVALID');

      a.client.send('revoke-short-code', {});
      const revoked = await a.client.waitForPayload('short-code-revoked');
      expect(revoked.revoked).toBe(true);
      b.client.send('verify-short-code', { shortCode: second.shortCode });
      await b.client.waitForError('SHORT_CODE_INVALID');

      a.client.send('generate-short-code', {});
      const third = await a.client.waitForPayload('short-code-generated');
      observedCodes.push(third.shortCode);
      const c = await connectRegistered(publicBackend.port, '/signal', 'code-c', 'Code Carol');
      clients.push(c.client);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        c.client.send('verify-short-code', { shortCode: validButUnknownCode(attempt) });
        const payload = await c.client.waitForError();
        expect(payload.code).toBe('SHORT_CODE_INVALID');
      }
      c.client.send('verify-short-code', { shortCode: validButUnknownCode(9) });
      await c.client.waitForError('MAX_ATTEMPTS_REACHED');

      const concurrentB = await connectRegistered(
        publicBackend.port,
        '/signal',
        'race-b',
        'Race Bob'
      );
      const concurrentC = await connectRegistered(
        publicBackend.port,
        '/signal',
        'race-c',
        'Race Carol'
      );
      clients.push(concurrentB.client, concurrentC.client);
      concurrentB.client.send('verify-short-code', { shortCode: third.shortCode });
      concurrentC.client.send('verify-short-code', { shortCode: third.shortCode });
      const raceResults = await Promise.all([
        concurrentB.client.waitFor(
          (message) => message.type === 'short-code-verified' || message.type === 'error'
        ),
        concurrentC.client.waitFor(
          (message) => message.type === 'short-code-verified' || message.type === 'error'
        ),
      ]);
      const successes = raceResults.filter((message) => message.type === 'short-code-verified');
      const failures = raceResults.filter((message) => message.type === 'error');
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect((failures[0].payload as any).code).toBe('SHORT_CODE_USED');
      const winnerPayload = successes[0].payload as Record<string, unknown>;
      const winner =
        raceResults[0] === successes[0] ? concurrentB.client : concurrentC.client;
      const loser =
        raceResults[0] === successes[0] ? concurrentC.client : concurrentB.client;
      const winnerDeviceId = raceResults[0] === successes[0] ? 'race-b' : 'race-c';
      expect(loser).not.toBe(winner);
      const established = await a.client.waitForPayload('pair-established');
      expect(established.sessionId).toBe(winnerPayload.sessionId);
      expect(established.role).toBe('generator');
      expect(established.reason).toBe('short-code');
      expect(winnerPayload.role).toBe('verifier');
      expect((winnerPayload.peer as Record<string, unknown>).deviceId).toBe('code-a');
      expect((established.peer as Record<string, unknown>).deviceId).toBe(winnerDeviceId);
      expect(a.client.hasQueued('pair-established')).toBe(false);

      const fresh = await connectRegistered(publicBackend.port, '/signal', 'replay-d', 'Replay');
      clients.push(fresh.client);
      fresh.client.send('verify-short-code', { shortCode: third.shortCode });
      await fresh.client.waitForError('SHORT_CODE_USED');

      a.client.send('generate-short-code', {});
      await a.client.waitForError('ALREADY_PAIRED');

      winner.send('offer', {
        sessionId: winnerPayload.sessionId,
        from: winnerDeviceId,
        to: 'code-a',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      const offer = await a.client.waitForPayload('offer');
      expect(offer.sessionId).toBe(winnerPayload.sessionId);
      expect(offer.from).toBe(winnerDeviceId);
      a.client.send('peer-disconnect', {
        sessionId: winnerPayload.sessionId,
        from: 'code-a',
        to: offer.from,
      });
      const disconnect = await winner.waitForPayload('peer-disconnect');
      expect(disconnect.sessionId).toBe(winnerPayload.sessionId);
      winner.send('offer', {
        sessionId: winnerPayload.sessionId,
        from: offer.from,
        to: 'code-a',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      await winner.waitForError('NOT_PAIRED');

      a.client.send('generate-short-code', {});
      const fourth = await a.client.waitForPayload('short-code-generated');
      observedCodes.push(fourth.shortCode);
      expect(fourth.shortCode).not.toBe(third.shortCode);
      fresh.client.send('verify-short-code', { shortCode: fourth.shortCode });
      const replayed = await fresh.client.waitForPayload('short-code-verified');
      const reconnected = await a.client.waitForPayload('pair-established');
      expect(replayed.sessionId).toBe(reconnected.sessionId);
      expect(reconnected.sessionId).not.toBe(winnerPayload.sessionId);

      const expA = await connectRegistered(shortTtlBackend.port, '/signal', 'ttl-a', 'TTL Alice');
      const expB = await connectRegistered(shortTtlBackend.port, '/signal', 'ttl-b', 'TTL Bob');
      clients.push(expA.client, expB.client);
      expA.client.send('generate-short-code', {});
      const shortCode = await expA.client.waitForPayload('short-code-generated');
      observedCodes.push(shortCode.shortCode);
      expect(shortCode.ttlMs).toBe(1000);
      expect(shortCode.expiresAt - Date.now()).toBeLessThanOrEqual(1100);
      await sleep(1250);
      expB.client.send('verify-short-code', { shortCode: shortCode.shortCode });
      await expB.client.waitForError('SHORT_CODE_EXPIRED');
      expB.client.send('verify-short-code', { shortCode: shortCode.shortCode });
      await expB.client.waitForError('SHORT_CODE_INVALID');
      expect(expA.client.hasQueued('pair-established')).toBe(false);
      expA.client.send('generate-short-code', {});
      const freshShort = await expA.client.waitForPayload('short-code-generated');
      observedCodes.push(freshShort.shortCode);
      expB.client.send('verify-short-code', { shortCode: freshShort.shortCode });
      const [ttlVerified, ttlEstablished] = await Promise.all([
        expB.client.waitForPayload('short-code-verified'),
        expA.client.waitForPayload('pair-established'),
      ]);
      expect(ttlVerified.sessionId).toBe(ttlEstablished.sessionId);

      test.info().annotations.push({
        type: 'pairing-code-controls',
        description: JSON.stringify({
          codeFormat: 'XXXXXX-YY',
          defaultTtlMs: 120000,
          shortTtlMs: 1000,
          maxAttemptsPerConnection: 3,
          concurrentAttempts: 2,
          concurrentSuccesses: successes.length,
          concurrentFailure: (failures[0].payload as any).code,
          replayResult: 'SHORT_CODE_USED',
          expiredResult: 'SHORT_CODE_EXPIRED',
          codesLoggedInServerOutput: false,
        }),
      });
      expect(publicBackend.logs()).not.toContain(third.shortCode);
      expect(shortTtlBackend.logs()).not.toContain(shortCode.shortCode);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('paired sessions reject forged signaling and relay messages, enforce file lifecycle, and clean up on disconnect/reconnect', async () => {
    const clients: RawClient[] = [];
    try {
      const a = await connectRegistered(publicBackend.port, '/signal', 'auth-a', 'Auth Alice');
      const b = await connectRegistered(publicBackend.port, '/signal', 'auth-b', 'Auth Bob');
      const c = await connectRegistered(publicBackend.port, '/signal', 'auth-c', 'Auth Carol');
      clients.push(a.client, b.client, c.client);
      const p2pPair = await pairByCode(a.client, b.client);
      observedCodes.push(p2pPair.code);
      expect(p2pPair.code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);

      c.client.send('offer', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      await c.client.waitForError('NOT_PAIRED');
      a.client.send('offer', {
        sessionId: 'wrong-session',
        from: 'auth-a',
        to: 'auth-b',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      await a.client.waitForError('FORBIDDEN_SESSION');
      a.client.send('offer', {
        sessionId: p2pPair.sessionId,
        from: 'auth-c',
        to: 'auth-b',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      await a.client.waitForError('FORBIDDEN_SOURCE');
      a.client.send('offer', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-c',
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      await a.client.waitForError('FORBIDDEN_TARGET');
      await sleep(120);
      expect(b.client.hasQueued('offer')).toBe(false);

      b.client.send('answer', {
        sessionId: p2pPair.sessionId,
        from: 'auth-b',
        to: 'auth-a',
        sdp: { type: 'answer', sdp: 'v=0' },
      });
      const answer = await a.client.waitForPayload('answer');
      expect(answer.from).toBe('auth-b');
      expect(answer.to).toBe('auth-a');
      expect(answer.sessionId).toBe(p2pPair.sessionId);

      a.client.send('ice-candidate', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
        candidate: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 5000 typ host' },
      });
      const ice = await b.client.waitForPayload('ice-candidate');
      expect(ice.from).toBe('auth-a');
      expect(ice.sessionId).toBe(p2pPair.sessionId);
      c.client.send('ice-candidate', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
        candidate: { candidate: 'candidate:forged' },
      });
      await c.client.waitForError('NOT_PAIRED');
      await sleep(100);
      expect(b.client.hasQueued('ice-candidate')).toBe(false);

      a.client.send('peer-disconnect', {
        sessionId: p2pPair.sessionId,
        from: 'auth-c',
        to: 'auth-b',
      });
      await a.client.waitForError('FORBIDDEN_SOURCE');
      c.client.send('peer-disconnect', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
      });
      await c.client.waitForError('NOT_PAIRED');
      a.client.send('offer', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
        sdp: { type: 'offer', sdp: 'v=session-still-valid' },
      });
      const stillForwarded = await b.client.waitForPayload('offer');
      expect(stillForwarded.sessionId).toBe(p2pPair.sessionId);
      a.client.send('peer-disconnect', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
      });
      const p2pDisconnect = await b.client.waitForPayload('peer-disconnect');
      expect(p2pDisconnect.sessionId).toBe(p2pPair.sessionId);
      a.client.send('offer', {
        sessionId: p2pPair.sessionId,
        from: 'auth-a',
        to: 'auth-b',
        sdp: { type: 'offer', sdp: 'v=after-disconnect' },
      });
      await a.client.waitForError('NOT_PAIRED');
      c.client.send('verify-short-code', { shortCode: p2pPair.code });
      await c.client.waitForError('SHORT_CODE_USED');

      const ra = await connectRegistered(publicBackend.port, '/ws', 'relay-auth-a', 'Relay A');
      const rb = await connectRegistered(publicBackend.port, '/ws', 'relay-auth-b', 'Relay B');
      const rc = await connectRegistered(publicBackend.port, '/ws', 'relay-auth-c', 'Relay C');
      clients.push(ra.client, rb.client, rc.client);
      const relayPair = await pairByCode(ra.client, rb.client);
      observedCodes.push(relayPair.code);
      const relaySession = {
        sessionId: relayPair.sessionId,
        from: 'relay-auth-a',
        to: 'relay-auth-b',
      };

      for (const [type, extra] of [
        ['text', { text: 'forged' }],
        ['file-meta', { transferId: 'forged', fileName: 'f.bin', fileSize: 1, fileType: 'application/octet-stream' }],
        ['file-chunk', { transferId: 'forged', chunk: Buffer.from('x').toString('base64'), chunkIndex: 0, totalChunks: 1 }],
        ['file-end', { transferId: 'forged' }],
        ['file-cancel', { transferId: 'forged' }],
        ['peer-disconnect', {}],
      ] as Array<[string, Record<string, unknown>]>) {
        rc.client.send(type, { ...relaySession, ...extra });
        await rc.client.waitForError('NOT_PAIRED');
      }
      ra.client.send('text', { ...relaySession, from: 'relay-auth-c', text: 'forged source' });
      await ra.client.waitForError('FORBIDDEN_SOURCE');
      ra.client.send('text', { ...relaySession, to: 'relay-auth-c', text: 'forged target' });
      await ra.client.waitForError('FORBIDDEN_TARGET');
      ra.client.send('text', { ...relaySession, sessionId: 'wrong-session', text: 'wrong session' });
      await ra.client.waitForError('FORBIDDEN_SESSION');
      ra.client.send('file-meta', {
        ...relaySession,
        from: 'relay-auth-c',
        transferId: 'forged-meta',
        fileName: 'f.bin',
        fileSize: 1,
        fileType: 'application/octet-stream',
      });
      await ra.client.waitForError('FORBIDDEN_SOURCE');
      await sleep(150);
      expect(rb.client.hasQueued('text')).toBe(false);
      expect(rb.client.hasQueued('file-meta')).toBe(false);
      expect(rb.client.hasQueued('file-chunk')).toBe(false);

      const syntheticText = `paired text ${Date.now()} 中文 <img src="data:image/png;base64,iVBORw0KGgo=" />`;
      ra.client.send('text', { ...relaySession, text: syntheticText });
      const textMessage = await rb.client.waitForPayload('text');
      expect(textMessage.text).toBe(syntheticText);
      expect(textMessage.from).toBe('relay-auth-a');
      expect(textMessage.sessionId).toBe(relayPair.sessionId);

      const payloadAtoB = makeBytes(180 * 1024 + 17, 0xabcd);
      const transferAtoB = await relaySendFile(
        ra.client,
        rb.client,
        relaySession,
        'relay-ab-1',
        'synthetic-a-to-b.bin',
        payloadAtoB
      );
      expect(transferAtoB.sha256).toBe(transferAtoB.expectedSha256);

      const payloadBtoA = makeBytes(96 * 1024 + 23, 0xbeef);
      const transferBtoA = await relaySendFile(
        rb.client,
        ra.client,
        { sessionId: relaySession.sessionId, from: relaySession.to, to: relaySession.from },
        'relay-ba-1',
        'synthetic-b-to-a.bin',
        payloadBtoA
      );
      expect(transferBtoA.sha256).toBe(transferBtoA.expectedSha256);

      ra.client.send('file-meta', {
        ...relaySession,
        transferId: 'bad-lifecycle',
        fileName: 'bad.bin',
        fileSize: 10,
        fileType: 'application/octet-stream',
      });
      await rb.client.waitForPayload('file-meta');
      ra.client.send('file-chunk', {
        ...relaySession,
        transferId: 'bad-lifecycle',
        chunk: Buffer.from('12345').toString('base64'),
        chunkIndex: 1,
        totalChunks: 2,
      });
      await ra.client.waitForError('INVALID_FORMAT');
      rb.client.send('file-chunk', {
        ...relaySession,
        from: relaySession.to,
        to: relaySession.from,
        transferId: 'bad-lifecycle',
        chunk: Buffer.from('12345').toString('base64'),
        chunkIndex: 0,
        totalChunks: 2,
      });
      await rb.client.waitForError('FORBIDDEN_TRANSFER');
      ra.client.send('file-end', { ...relaySession, transferId: 'bad-lifecycle' });
      await ra.client.waitForError('INCOMPLETE_TRANSFER');
      ra.client.send('file-cancel', { ...relaySession, transferId: 'bad-lifecycle', reason: 'test' });
      const cancelled = await rb.client.waitForPayload('file-cancel');
      expect(cancelled.transferId).toBe('bad-lifecycle');
      ra.client.send('file-chunk', {
        ...relaySession,
        transferId: 'bad-lifecycle',
        chunk: Buffer.from('12345').toString('base64'),
        chunkIndex: 0,
        totalChunks: 1,
      });
      await ra.client.waitForError('TRANSFER_NOT_FOUND');

      ra.client.send('file-meta', {
        ...relaySession,
        transferId: 'inflight',
        fileName: 'inflight.bin',
        fileSize: 100,
        fileType: 'application/octet-stream',
      });
      await rb.client.waitForPayload('file-meta');
      ra.client.send('file-chunk', {
        ...relaySession,
        transferId: 'inflight',
        chunk: makeBytes(50, 7).toString('base64'),
        chunkIndex: 0,
        totalChunks: 2,
      });
      await rb.client.waitForPayload('file-chunk');
      ra.client.send('peer-disconnect', { ...relaySession });
      const relayDisconnect = await rb.client.waitForPayload('peer-disconnect');
      expect(relayDisconnect.sessionId).toBe(relayPair.sessionId);
      ra.client.send('text', { ...relaySession, text: 'after disconnect' });
      await ra.client.waitForError('NOT_PAIRED');
      rb.client.send('file-end', { ...relaySession, transferId: 'inflight' });
      await rb.client.waitForError('NOT_PAIRED');
      rc.client.send('verify-short-code', { shortCode: relayPair.code });
      await rc.client.waitForError('SHORT_CODE_USED');

      const reconnectPair = await pairByCode(rb.client, ra.client);
      observedCodes.push(reconnectPair.code);
      expect(reconnectPair.sessionId).not.toBe(relayPair.sessionId);
      ra.client.send('text', {
        sessionId: reconnectPair.sessionId,
        from: 'relay-auth-a',
        to: 'relay-auth-b',
        text: 'reconnected text',
      });
      const reconnectedText = await rb.client.waitForPayload('text');
      expect(reconnectedText.text).toBe('reconnected text');
      ra.client.send('text', { ...relaySession, text: 'old session' });
      await ra.client.waitForError('FORBIDDEN_SESSION');
      ra.client.send('file-chunk', {
        sessionId: reconnectPair.sessionId,
        from: 'relay-auth-a',
        to: 'relay-auth-b',
        transferId: 'inflight',
        chunk: Buffer.from('x').toString('base64'),
        chunkIndex: 0,
        totalChunks: 1,
      });
      await ra.client.waitForError('TRANSFER_NOT_FOUND');

      await rb.client.close();
      const closedDisconnect = await ra.client.waitForPayload('peer-disconnect');
      expect(closedDisconnect.reason).toBe('peer-disconnected');
      ra.client.send('text', {
        sessionId: reconnectPair.sessionId,
        from: 'relay-auth-a',
        to: 'relay-auth-b',
        text: 'after peer close',
      });
      await ra.client.waitForError('NOT_PAIRED');
      ra.client.send('generate-short-code', {});
      const pending = await ra.client.waitForPayload('short-code-generated');
      observedCodes.push(pending.shortCode);
      await ra.client.close();
      const verifier = await connectRegistered(publicBackend.port, '/ws', 'relay-late', 'Late');
      clients.push(verifier.client);
      verifier.client.send('verify-short-code', { shortCode: pending.shortCode });
      await verifier.client.waitForError('SHORT_CODE_INVALID');

      test.info().annotations.push({
        type: 'session-authorization',
        description: JSON.stringify({
          p2pForgedRejections: [
            'NOT_PAIRED',
            'FORBIDDEN_SESSION',
            'FORBIDDEN_SOURCE',
            'FORBIDDEN_TARGET',
            'FORBIDDEN_SOURCE',
          ],
          relayForgedRejections: [
            'NOT_PAIRED',
            'FORBIDDEN_SOURCE',
            'FORBIDDEN_TARGET',
            'FORBIDDEN_SESSION',
            'FORBIDDEN_TRANSFER',
            'INVALID_FORMAT',
            'INCOMPLETE_TRANSFER',
            'TRANSFER_NOT_FOUND',
          ],
          relayAtoBSha256Match: transferAtoB.sha256 === transferAtoB.expectedSha256,
          relayBtoASha256Match: transferBtoA.sha256 === transferBtoA.expectedSha256,
          oldSessionRejectedAfterReconnect: 'FORBIDDEN_SESSION',
          oldTransferCleared: 'TRANSFER_NOT_FOUND',
          pendingCodeClearedOnClose: 'SHORT_CODE_INVALID',
        }),
      });
      expect(publicBackend.logs()).not.toContain(relayPair.code);
      expect(publicBackend.logs()).not.toContain(reconnectPair.code);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('trusted LAN discovery is explicit-only; discovery, LAN pairing, and forged-message checks', async () => {
    const clients: RawClient[] = [];
    try {
      const publicA = await connectRegistered(publicBackend.port, '/signal', 'lan-off-a', 'Off A');
      const publicB = await connectRegistered(publicBackend.port, '/signal', 'lan-off-b', 'Off B');
      clients.push(publicA.client, publicB.client);
      publicA.client.send('lan-connect', { to: 'lan-off-b' });
      await publicA.client.waitForError('DISCOVERY_DISABLED');

      const a = await connectRegistered(lanBackend.port, '/signal', 'lan-a', 'LAN Alice');
      const b = await connectRegistered(lanBackend.port, '/signal', 'lan-b', 'LAN Bob');
      const c = await connectRegistered(lanBackend.port, '/signal', 'lan-c', 'LAN Carol');
      clients.push(a.client, b.client, c.client);
      expect(a.hello.publicMode).toBe(false);
      expect(a.hello.discoveryEnabled).toBe(true);

      const waitForTwoDevices = async (client: RawClient) => {
        const started = Date.now();
        while (Date.now() - started < 4000) {
          const candidates = [
            ...client.messages.filter((message) => message.type === 'device-list'),
            ...client.all.filter((message) => message.type === 'device-list'),
          ];
          for (const candidate of candidates) {
            const devices = (candidate.payload as any)?.devices || [];
            if (devices.length >= 2) {
              return (candidate.payload as any).devices as Array<Record<string, any>>;
            }
          }
          await sleep(50);
        }
        throw new Error('device-list with two peers did not arrive');
      };
      const devicesA = await waitForTwoDevices(a.client);
      await waitForTwoDevices(b.client);
      await waitForTwoDevices(c.client);
      const serialized = JSON.stringify(devicesA);
      expect(serialized).toContain('lan-b');
      expect(serialized).toContain('LAN Bob');
      expect(serialized).toContain('lan-c');
      expect(serialized).not.toContain('lan-a');
      for (const device of devicesA) {
        expect(Object.keys(device).sort()).toEqual(
          ['deviceId', 'displayName', 'lastSeenAt', 'status']
        );
      }
      a.client.messages.length = 0;
      a.client.send('discover', {});
      const explicit = await a.client.waitForPayload('device-list');
      expect(explicit.devices).toHaveLength(2);

      a.client.send('lan-connect', { to: 'lan-b' });
      const [initiator, responder] = await Promise.all([
        a.client.waitForPayload('pair-established'),
        b.client.waitForPayload('pair-established'),
      ]);
      expect(initiator.sessionId).toBe(responder.sessionId);
      expect(initiator.role).toBe('initiator');
      expect(responder.role).toBe('responder');
      expect(initiator.reason).toBe('trusted-lan');
      expect(initiator.peer.deviceId).toBe('lan-b');
      expect(responder.peer.deviceId).toBe('lan-a');
      c.client.send('lan-connect', { to: 'lan-a' });
      await c.client.waitForError('PAIRING_UNAVAILABLE');

      a.client.send('offer', {
        sessionId: initiator.sessionId,
        from: 'lan-c',
        to: 'lan-b',
        sdp: { type: 'offer', sdp: 'v=forged' },
      });
      await a.client.waitForError('FORBIDDEN_SOURCE');
      c.client.send('offer', {
        sessionId: initiator.sessionId,
        from: 'lan-c',
        to: 'lan-b',
        sdp: { type: 'offer', sdp: 'v=unpaired' },
      });
      await c.client.waitForError('NOT_PAIRED');
      await sleep(100);
      expect(b.client.hasQueued('offer')).toBe(false);
      a.client.send('offer', {
        sessionId: initiator.sessionId,
        from: 'lan-a',
        to: 'lan-b',
        sdp: { type: 'offer', sdp: 'v=lan-valid' },
      });
      const lanOffer = await b.client.waitForPayload('offer');
      expect(lanOffer.from).toBe('lan-a');
      expect(lanOffer.to).toBe('lan-b');
      a.client.send('peer-disconnect', {
        sessionId: initiator.sessionId,
        from: 'lan-a',
        to: 'lan-b',
      });
      await b.client.waitForPayload('peer-disconnect');
      a.client.send('offer', {
        sessionId: initiator.sessionId,
        from: 'lan-a',
        to: 'lan-b',
        sdp: { type: 'offer', sdp: 'v=old-session' },
      });
      await a.client.waitForError('NOT_PAIRED');
      a.client.send('lan-connect', { to: 'lan-b' });
      const [reInit, reResp] = await Promise.all([
        a.client.waitForPayload('pair-established'),
        b.client.waitForPayload('pair-established'),
      ]);
      expect(reInit.sessionId).toBe(reResp.sessionId);
      expect(reInit.sessionId).not.toBe(initiator.sessionId);

      const ra = await connectRegistered(lanBackend.port, '/ws', 'lan-relay-a', 'LAN Relay A');
      const rb = await connectRegistered(lanBackend.port, '/ws', 'lan-relay-b', 'LAN Relay B');
      const rc = await connectRegistered(lanBackend.port, '/ws', 'lan-relay-c', 'LAN Relay C');
      clients.push(ra.client, rb.client, rc.client);
      const waitForRelayList = async (client: RawClient) => {
        const started = Date.now();
        while (Date.now() - started < 4000) {
          const candidates = client.all.filter((message) => message.type === 'client-list');
          for (const candidate of candidates) {
            const list = (candidate.payload as any)?.clients || [];
            if (list.length >= 2) {
              return list as Array<Record<string, any>>;
            }
          }
          await sleep(50);
        }
        throw new Error('relay client-list broadcast did not arrive');
      };
      const relayList = await waitForRelayList(ra.client);
      await waitForRelayList(rb.client);
      await waitForRelayList(rc.client);
      expect(JSON.stringify(relayList)).toContain('lan-relay-b');
      expect(JSON.stringify(relayList)).not.toContain('lan-relay-a');
      for (const item of relayList) {
        expect(Object.keys(item).sort()).toEqual(['clientId', 'connectedAt', 'name']);
      }

      ra.client.send('lan-connect', { to: 'lan-relay-b' });
      const [relayInit, relayResp] = await Promise.all([
        ra.client.waitForPayload('pair-established'),
        rb.client.waitForPayload('pair-established'),
      ]);
      expect(relayInit.sessionId).toBe(relayResp.sessionId);
      ra.client.send('text', {
        sessionId: relayInit.sessionId,
        from: 'lan-relay-a',
        to: 'lan-relay-b',
        text: 'lan relay text',
      });
      const text = await rb.client.waitForPayload('text');
      expect(text.text).toBe('lan relay text');
      rc.client.send('text', {
        sessionId: relayInit.sessionId,
        from: 'lan-relay-a',
        to: 'lan-relay-b',
        text: 'forged',
      });
      await rc.client.waitForError('NOT_PAIRED');
      ra.client.send('text', {
        sessionId: relayInit.sessionId,
        from: 'lan-relay-c',
        to: 'lan-relay-b',
        text: 'forged source',
      });
      await ra.client.waitForError('FORBIDDEN_SOURCE');
      ra.client.send('peer-disconnect', {
        sessionId: relayInit.sessionId,
        from: 'lan-relay-a',
        to: 'lan-relay-b',
      });
      await rb.client.waitForPayload('peer-disconnect');
      rb.client.send('text', {
        sessionId: relayInit.sessionId,
        from: 'lan-relay-b',
        to: 'lan-relay-a',
        text: 'after',
      });
      await rb.client.waitForError('NOT_PAIRED');

      test.info().annotations.push({
        type: 'trusted-lan-discovery',
        description: JSON.stringify({
          publicDefaultRejectsLanConnect: 'DISCOVERY_DISABLED',
          lanPublicMode: a.hello.publicMode,
          lanDiscoveryEnabled: a.hello.discoveryEnabled,
          lanP2PDeviceListCount: devicesA.length,
          lanRelayClientListCount: relayList.length,
          lanPairingReason: initiator.reason,
          lanForgedRejection: 'FORBIDDEN_SOURCE',
          lanReconnectNewSession: reInit.sessionId !== initiator.sessionId,
        }),
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
