import { test, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import WebSocket from 'ws';
import { loadConfig } from '../../server/index.js';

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
    const client = new RawClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return client;
  }

  send(type: string, payload: Record<string, unknown> = {}): void {
    this.ws.send(JSON.stringify({ type, payload }));
  }

  async waitFor(
    predicate: string | ((message: WireMessage) => boolean),
    timeout = 5000
  ): Promise<WireMessage> {
    const matcher =
      typeof predicate === 'string'
        ? (message: WireMessage) => message.type === predicate
        : predicate;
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

  async waitForPayload<T = Record<string, any>>(type: string, timeout = 5000): Promise<T> {
    const message = await this.waitFor(type, timeout);
    return message.payload as T;
  }

  async waitForError(code?: string, timeout = 5000): Promise<Record<string, any>> {
    const payload = await this.waitForPayload<Record<string, any>>('error', timeout);
    if (code) {
      expect(payload.code, `error code for ${payload.originalType || 'message'}`).toBe(code);
    }
    return payload;
  }

  hasQueued(type: string): boolean {
    return this.messages.some((message) => message.type === type);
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
  deviceId: string;
}> {
  const client = await RawClient.connect(port, requestPath);
  const hello = await client.waitForPayload('hello');
  client.send('register', { deviceId, displayName, capabilities: ['file-transfer', 'short-code'] });
  const ack = await client.waitForPayload(
    requestPath === '/signal' ? 'register-ack' : 'registered'
  );
  expect(ack.deviceId).toMatch(/^peer-[a-f0-9]{24}$/);
  return { client, hello, ack, deviceId: ack.deviceId as string };
}

async function pairByCode(
  owner: RawClient,
  verifier: RawClient
): Promise<{
  sessionId: string;
  code: string;
  ownerToken: string;
  verifierToken: string;
}> {
  owner.send('generate-short-code', {});
  const generated = await owner.waitForPayload('short-code-generated');
  verifier.send('verify-short-code', { shortCode: generated.shortCode });
  const [verified, established] = await Promise.all([
    verifier.waitForPayload('short-code-verified'),
    owner.waitForPayload('pair-established'),
  ]);
  expect(verified.sessionId).toBe(established.sessionId);
  expect(typeof established.resumeToken).toBe('string');
  expect(typeof verified.resumeToken).toBe('string');
  expect(established.resumeToken).not.toBe(verified.resumeToken);
  expect(JSON.stringify(established)).not.toContain(verified.resumeToken);
  expect(JSON.stringify(verified)).not.toContain(established.resumeToken);
  return {
    sessionId: verified.sessionId as string,
    code: generated.shortCode as string,
    ownerToken: established.resumeToken as string,
    verifierToken: verified.resumeToken as string,
  };
}

async function resumeFromFreshConnection(
  port: number,
  requestPath: string,
  token: string,
  deviceId = 'resume-client',
  displayName = 'Resume Client'
): Promise<{
  client: RawClient;
  deviceId: string;
  result?: Record<string, any>;
  error?: Record<string, any>;
}> {
  const connected = await connectRegistered(port, requestPath, deviceId, displayName);
  connected.client.send('resume-session', { resumeToken: token });
  const message = await connected.client.waitFor(
    (candidate) => candidate.type === 'pair-resumed' || candidate.type === 'error'
  );
  if (message.type === 'pair-resumed') {
    return { ...connected, result: message.payload as Record<string, any> };
  }
  return { ...connected, error: message.payload as Record<string, any> };
}

let graceBackend: Backend;
let graceZeroBackend: Backend;
const observedCodes: string[] = [];
const observedTokens: string[] = [];

test.describe('Phase 1: TTL semantics, reconnect grace, resume tokens, QR payload', () => {
  test.describe.configure({ mode: 'serial', timeout: 120000 });

  test.beforeAll(async () => {
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });
    graceBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '1',
      PAIRING_CODE_MAX_ATTEMPTS: '5',
      PAIRING_VERIFY_WINDOW_SECONDS: '10',
      RELAY_TRANSFER_IDLE_TTL_SECONDS: '1',
      DISCONNECT_GRACE_SECONDS: '2',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
    graceZeroBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      PAIRING_CODE_TTL_SECONDS: '120',
      PAIRING_CODE_MAX_ATTEMPTS: '5',
      PAIRING_VERIFY_WINDOW_SECONDS: '60',
      DISCONNECT_GRACE_SECONDS: '0',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
  });

  test.afterAll(async () => {
    await Promise.all([graceBackend?.stop(), graceZeroBackend?.stop()]);
    for (const code of observedCodes) {
      expect(graceBackend?.logs().includes(code)).toBe(false);
      expect(graceZeroBackend?.logs().includes(code)).toBe(false);
    }
    for (const token of observedTokens) {
      expect(graceBackend?.logs().includes(token)).toBe(false);
      expect(graceZeroBackend?.logs().includes(token)).toBe(false);
    }
  });

  test('config bounds and TTL semantics: active sessions never expire from code or transfer idle TTL', async () => {
    const defaults = loadConfig({});
    expect(defaults.disconnectGraceMs).toBe(300000);
    expect(defaults.pairing.codeTtlMs).toBe(120000);
    expect(defaults.relayTransferIdleTtlMs).toBe(300000);
    expect(loadConfig({ DISCONNECT_GRACE_SECONDS: '0' }).disconnectGraceMs).toBe(0);
    expect(loadConfig({ DISCONNECT_GRACE_SECONDS: '3600' }).disconnectGraceMs).toBe(3600000);
    expect(loadConfig({ DISCONNECT_GRACE_SECONDS: '9999' }).disconnectGraceMs).toBe(3600000);
    expect(loadConfig({ DISCONNECT_GRACE_SECONDS: '-5' }).disconnectGraceMs).toBe(0);
    expect(loadConfig({ DISCONNECT_GRACE_SECONDS: 'abc' }).disconnectGraceMs).toBe(300000);
    expect(loadConfig({ PAIRING_CODE_TTL_SECONDS: '1' }).pairing.codeTtlMs).toBe(1000);
    expect(loadConfig({ PAIRING_CODE_TTL_SECONDS: '999' }).pairing.codeTtlMs).toBe(300000);
    expect(loadConfig({ RELAY_TRANSFER_IDLE_TTL_SECONDS: '1' }).relayTransferIdleTtlMs).toBe(1000);

    const clients: RawClient[] = [];
    try {
      const a = await connectRegistered(graceBackend.port, '/signal', 'ttl-a', 'TTL A');
      const b = await connectRegistered(graceBackend.port, '/signal', 'ttl-b', 'TTL B');
      clients.push(a.client, b.client);
      expect(a.hello.disconnectGraceMs).toBe(2000);
      expect(a.hello.pairing.codeTtlMs).toBe(1000);
      expect(a.ack.disconnectGraceMs).toBe(2000);

      const pair = await pairByCode(a.client, b.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);

      // T1: code TTL is 1s; established session must remain active well past it.
      await sleep(1400);
      a.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=after-code-ttl' },
      });
      const offer = await b.client.waitForPayload('offer');
      expect(offer.sessionId).toBe(pair.sessionId);
      expect(offer.from).toBe(a.deviceId);
      b.client.send('answer', {
        sessionId: pair.sessionId,
        from: b.deviceId,
        to: a.deviceId,
        sdp: { type: 'answer', sdp: 'v=after-code-ttl' },
      });
      const answer = await a.client.waitForPayload('answer');
      expect(answer.sessionId).toBe(pair.sessionId);

      // T4: relay transfer idle TTL prunes only the idle transfer, never the session.
      const ra = await connectRegistered(graceBackend.port, '/ws', 'ttl-ra', 'TTL Relay A');
      const rb = await connectRegistered(graceBackend.port, '/ws', 'ttl-rb', 'TTL Relay B');
      clients.push(ra.client, rb.client);
      const relayPair = await pairByCode(ra.client, rb.client);
      observedCodes.push(relayPair.code);
      observedTokens.push(relayPair.ownerToken, relayPair.verifierToken);
      const relaySession = { sessionId: relayPair.sessionId, from: ra.deviceId, to: rb.deviceId };
      ra.client.send('file-meta', {
        ...relaySession,
        transferId: 'idle-transfer',
        fileName: 'idle.bin',
        fileSize: 10,
        fileType: 'application/octet-stream',
      });
      await rb.client.waitForPayload('file-meta');
      ra.client.send('file-chunk', {
        ...relaySession,
        transferId: 'idle-transfer',
        chunk: Buffer.from('12345').toString('base64'),
        chunkIndex: 0,
        totalChunks: 2,
      });
      await rb.client.waitForPayload('file-chunk');
      await sleep(1400);
      // Transfer was idle longer than T4 and pruned...
      ra.client.send('file-chunk', {
        ...relaySession,
        transferId: 'idle-transfer',
        chunk: Buffer.from('67890').toString('base64'),
        chunkIndex: 1,
        totalChunks: 2,
      });
      await ra.client.waitForError('TRANSFER_NOT_FOUND');
      // ...but the paired session itself is still alive and forwards messages.
      ra.client.send('text', { ...relaySession, text: 'session survives idle ttl' });
      const text = await rb.client.waitForPayload('text');
      expect(text.text).toBe('session survives idle ttl');
      expect(text.sessionId).toBe(relayPair.sessionId);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('one peer disconnect keeps waiting without grace expiry; both disconnect starts T3; resume rotates and rejects replay', async () => {
    const clients: RawClient[] = [];
    try {
      const a = await connectRegistered(graceBackend.port, '/signal', 'resume-a', 'Resume A');
      const b = await connectRegistered(graceBackend.port, '/signal', 'resume-b', 'Resume B');
      clients.push(a.client, b.client);
      const pair = await pairByCode(a.client, b.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);
      expect(pair.ownerToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(pair.verifierToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // One peer disconnects; remaining peer is notified and session waits with NO grace deadline.
      await a.client.close();
      const waiting = await b.client.waitForPayload('peer-disconnect');
      expect(waiting.sessionId).toBe(pair.sessionId);
      expect(waiting.reason).toBe('peer-disconnected');
      expect(waiting.sessionRetained).toBe(true);
      expect(waiting.peerConnected).toBe(false);
      expect(waiting.graceUntil).toBeNull();

      // Old session messages are rejected while the peer is offline.
      b.client.send('offer', {
        sessionId: pair.sessionId,
        from: b.deviceId,
        to: a.deviceId,
        sdp: { type: 'offer', sdp: 'v=while-waiting' },
      });
      await b.client.waitForError('NOT_PAIRED');

      // Stay past the 2s grace window while B remains connected: session must NOT expire.
      await sleep(2400);
      const aResumed = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.ownerToken,
        'resume-a-new',
        'Resume A'
      );
      clients.push(aResumed.client);
      expect(aResumed.error).toBeUndefined();
      expect(aResumed.result?.sessionId).toBe(pair.sessionId);
      expect(aResumed.result?.role).toBe('generator');
      expect(aResumed.result?.deviceId).toBe(a.deviceId);
      expect(aResumed.result?.peer.deviceId).toBe(b.deviceId);
      expect(aResumed.result?.peerConnected).toBe(true);
      expect(aResumed.result?.resumeToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(aResumed.result?.resumeToken).not.toBe(pair.ownerToken);
      observedTokens.push(aResumed.result!.resumeToken);
      const rotatedOwnerToken = aResumed.result!.resumeToken as string;

      const peerResumed = await b.client.waitForPayload('peer-resumed');
      expect(peerResumed.sessionId).toBe(pair.sessionId);
      expect(peerResumed.peer.deviceId).toBe(a.deviceId);
      expect(peerResumed.role).toBe('verifier');
      expect(JSON.stringify(peerResumed)).not.toContain(rotatedOwnerToken);

      // Session forwards again with the restored server-issued identity.
      aResumed.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=resumed' },
      });
      const resumedOffer = await b.client.waitForPayload('offer');
      expect(resumedOffer.sessionId).toBe(pair.sessionId);
      expect(resumedOffer.from).toBe(a.deviceId);
      b.client.send('answer', {
        sessionId: pair.sessionId,
        from: b.deviceId,
        to: a.deviceId,
        sdp: { type: 'answer', sdp: 'v=resumed' },
      });
      const resumedAnswer = await aResumed.client.waitForPayload('answer');
      expect(resumedAnswer.sessionId).toBe(pair.sessionId);

      // Replay of the consumed token is rejected.
      const replay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.ownerToken,
        'replay-a',
        'Replay A'
      );
      clients.push(replay.client);
      expect(replay.result).toBeUndefined();
      expect(replay.error?.code).toBe('RESUME_TOKEN_INVALID');

      // Wrong endpoint: signal token cannot resume on relay endpoint.
      const wrongEndpoint = await resumeFromFreshConnection(
        graceBackend.port,
        '/ws',
        rotatedOwnerToken,
        'wrong-endpoint',
        'Wrong Endpoint'
      );
      clients.push(wrongEndpoint.client);
      expect(wrongEndpoint.result).toBeUndefined();
      expect(wrongEndpoint.error?.code).toBe('RESUME_TOKEN_INVALID');

      // Both peers disconnect -> grace starts; reconnect A within grace, peer still offline.
      await aResumed.client.close();
      await b.client.close();
      await sleep(150);
      const aAfterBoth = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        rotatedOwnerToken,
        'resume-a-both',
        'Resume A'
      );
      clients.push(aAfterBoth.client);
      expect(aAfterBoth.result?.sessionId).toBe(pair.sessionId);
      expect(aAfterBoth.result?.peerConnected).toBe(false);
      expect(aAfterBoth.result?.deviceId).toBe(a.deviceId);
      const rotatedOwnerToken2 = aAfterBoth.result!.resumeToken as string;
      observedTokens.push(rotatedOwnerToken2);
      expect(rotatedOwnerToken2).not.toBe(rotatedOwnerToken);

      // Old token replay rejected after rotation.
      const replay2 = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        rotatedOwnerToken,
        'replay-a2',
        'Replay A2'
      );
      clients.push(replay2.client);
      expect(replay2.error?.code).toBe('RESUME_TOKEN_INVALID');

      // Reconnecting the other peer within grace restores the pair.
      const bAfterBoth = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.verifierToken,
        'resume-b-both',
        'Resume B'
      );
      clients.push(bAfterBoth.client);
      expect(bAfterBoth.result?.sessionId).toBe(pair.sessionId);
      expect(bAfterBoth.result?.peerConnected).toBe(true);
      expect(bAfterBoth.result?.deviceId).toBe(b.deviceId);
      expect(bAfterBoth.result?.role).toBe('verifier');
      const rotatedVerifierToken = bAfterBoth.result!.resumeToken as string;
      observedTokens.push(rotatedVerifierToken);
      expect(rotatedVerifierToken).not.toBe(pair.verifierToken);
      const peerResumed2 = await aAfterBoth.client.waitForPayload('peer-resumed');
      expect(peerResumed2.peer.deviceId).toBe(b.deviceId);

      // A current token presented while its slot is already attached is rejected without consumption.
      const attached = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        rotatedVerifierToken,
        'attached-probe',
        'Attached Probe'
      );
      clients.push(attached.client);
      expect(attached.error?.code).toBe('RESUME_ALREADY_ATTACHED');

      aAfterBoth.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=after-both-resume' },
      });
      const finalOffer = await bAfterBoth.client.waitForPayload('offer');
      expect(finalOffer.sessionId).toBe(pair.sessionId);
      expect(finalOffer.from).toBe(a.deviceId);
      // The rejected attached probe did not consume the token: B can still resume with it.
      await bAfterBoth.client.close();
      await aAfterBoth.client.waitForPayload('peer-disconnect');
      const bAgain = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        rotatedVerifierToken,
        'resume-b-again',
        'Resume B'
      );
      clients.push(bAgain.client);
      expect(bAgain.result?.sessionId).toBe(pair.sessionId);
      expect(bAgain.result?.peerConnected).toBe(true);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('grace expiry cleans session/transfers/tokens and rejects old token/session; invalid tokens leak nothing', async () => {
    const clients: RawClient[] = [];
    try {
      const ra = await connectRegistered(graceBackend.port, '/ws', 'exp-ra', 'Exp RA');
      const rb = await connectRegistered(graceBackend.port, '/ws', 'exp-rb', 'Exp RB');
      clients.push(ra.client, rb.client);
      const pair = await pairByCode(ra.client, rb.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);
      const relaySession = { sessionId: pair.sessionId, from: ra.deviceId, to: rb.deviceId };

      // Leave an in-flight relay transfer in the session before both peers disconnect.
      ra.client.send('file-meta', {
        ...relaySession,
        transferId: 'grace-transfer',
        fileName: 'grace.bin',
        fileSize: 100,
        fileType: 'application/octet-stream',
      });
      await rb.client.waitForPayload('file-meta');
      ra.client.send('file-chunk', {
        ...relaySession,
        transferId: 'grace-transfer',
        chunk: Buffer.alloc(50, 1).toString('base64'),
        chunkIndex: 0,
        totalChunks: 2,
      });
      await rb.client.waitForPayload('file-chunk');

      // Invalid/malformed tokens are rejected without session/peer metadata.
      const invalid = await resumeFromFreshConnection(
        graceBackend.port,
        '/ws',
        'not-a-valid-token',
        'invalid-token',
        'Invalid Token'
      );
      clients.push(invalid.client);
      expect(invalid.error?.code).toBe('RESUME_TOKEN_INVALID');
      expect(JSON.stringify(invalid.error)).not.toContain(pair.sessionId);
      expect(JSON.stringify(invalid.error)).not.toContain(rb.deviceId);

      // Unregistered resume attempt rejected.
      const unregistered = await RawClient.connect(graceBackend.port, '/ws');
      clients.push(unregistered);
      await unregistered.waitForPayload('hello');
      unregistered.send('resume-session', { resumeToken: pair.ownerToken });
      const unregisteredError = await unregistered.waitForError('NOT_REGISTERED');
      expect(unregisteredError.code).toBe('NOT_REGISTERED');

      // Both disconnect -> grace starts.
      await ra.client.close();
      await rb.client.close();
      await sleep(150);

      // Old session id is rejected while the session is in grace (no forwarding).
      const probe = await connectRegistered(graceBackend.port, '/ws', 'probe-old', 'Probe Old');
      clients.push(probe.client);
      probe.client.send('text', { ...relaySession, text: 'old session during grace' });
      await probe.client.waitForError('NOT_PAIRED');

      // Wait past grace (2s) plus prune interval (100ms): state is cleaned.
      await sleep(2400);
      const expiredA = await resumeFromFreshConnection(
        graceBackend.port,
        '/ws',
        pair.ownerToken,
        'expired-a',
        'Expired A'
      );
      clients.push(expiredA.client);
      expect(expiredA.result).toBeUndefined();
      expect(['RESUME_TOKEN_INVALID', 'RESUME_EXPIRED']).toContain(expiredA.error?.code);
      expect(JSON.stringify(expiredA.error)).not.toContain(pair.sessionId);

      const expiredB = await resumeFromFreshConnection(
        graceBackend.port,
        '/ws',
        pair.verifierToken,
        'expired-b',
        'Expired B'
      );
      clients.push(expiredB.client);
      expect(expiredB.result).toBeUndefined();
      expect(['RESUME_TOKEN_INVALID', 'RESUME_EXPIRED']).toContain(expiredB.error?.code);

      // Old session/transfer messages remain rejected after cleanup.
      expiredA.client.send('text', { ...relaySession, text: 'after grace expiry' });
      await expiredA.client.waitForError('NOT_PAIRED');
      expiredA.client.send('file-chunk', {
        ...relaySession,
        transferId: 'grace-transfer',
        chunk: Buffer.from('x').toString('base64'),
        chunkIndex: 1,
        totalChunks: 2,
      });
      await expiredA.client.waitForError('NOT_PAIRED');
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('explicit unpair revokes immediately with no grace, including while peer offline; new code abandons waiting session', async () => {
    const clients: RawClient[] = [];
    try {
      // Explicit unpair while both connected.
      const a = await connectRegistered(graceBackend.port, '/signal', 'unpair-a', 'Unpair A');
      const b = await connectRegistered(graceBackend.port, '/signal', 'unpair-b', 'Unpair B');
      clients.push(a.client, b.client);
      const pair = await pairByCode(a.client, b.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);
      a.client.send('peer-disconnect', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        reason: 'user-disconnect',
      });
      const notified = await b.client.waitForPayload('peer-disconnect');
      expect(notified.sessionId).toBe(pair.sessionId);
      expect(notified.reason).toBe('user-disconnect');
      expect(notified.sessionRetained).toBe(false);
      a.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=after-unpair' },
      });
      await a.client.waitForError('NOT_PAIRED');
      const tokenAReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.ownerToken,
        'replay-unpair-a',
        'Replay Unpair A'
      );
      clients.push(tokenAReplay.client);
      expect(tokenAReplay.error?.code).toBe('RESUME_TOKEN_INVALID');
      const tokenBReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.verifierToken,
        'replay-unpair-b',
        'Replay Unpair B'
      );
      clients.push(tokenBReplay.client);
      expect(tokenBReplay.error?.code).toBe('RESUME_TOKEN_INVALID');

      // Explicit unpair from the remaining peer while the other peer is offline.
      const pair2 = await pairByCode(a.client, b.client);
      observedCodes.push(pair2.code);
      observedTokens.push(pair2.ownerToken, pair2.verifierToken);
      await b.client.close();
      const waiting = await a.client.waitForPayload('peer-disconnect');
      expect(waiting.sessionRetained).toBe(true);
      a.client.send('peer-disconnect', {
        sessionId: pair2.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        reason: 'user-unpair-offline',
      });
      a.client.send('offer', {
        sessionId: pair2.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=after-waiting-unpair' },
      });
      await a.client.waitForError('NOT_PAIRED');
      const offlineReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair2.verifierToken,
        'replay-offline-b',
        'Replay Offline B'
      );
      clients.push(offlineReplay.client);
      expect(offlineReplay.error?.code).toBe('RESUME_TOKEN_INVALID');

      // Generating a new code from a retained waiting session explicitly abandons it.
      const c = await connectRegistered(graceBackend.port, '/signal', 'abandon-c', 'Abandon C');
      clients.push(c.client);
      const pair3 = await pairByCode(a.client, c.client);
      observedCodes.push(pair3.code);
      observedTokens.push(pair3.ownerToken, pair3.verifierToken);
      await c.client.close();
      const waiting3 = await a.client.waitForPayload('peer-disconnect');
      expect(waiting3.sessionRetained).toBe(true);
      a.client.send('generate-short-code', {});
      const newCode = await a.client.waitForPayload('short-code-generated');
      observedCodes.push(newCode.shortCode);
      const abandonedReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair3.verifierToken,
        'replay-abandoned-c',
        'Replay Abandoned C'
      );
      clients.push(abandonedReplay.client);
      expect(abandonedReplay.error?.code).toBe('RESUME_TOKEN_INVALID');
      // The new code still works with another device.
      const d = await connectRegistered(graceBackend.port, '/signal', 'abandon-d', 'Abandon D');
      clients.push(d.client);
      d.client.send('verify-short-code', { shortCode: newCode.shortCode });
      const [verifiedD, establishedA] = await Promise.all([
        d.client.waitForPayload('short-code-verified'),
        a.client.waitForPayload('pair-established'),
      ]);
      observedTokens.push(verifiedD.resumeToken, establishedA.resumeToken);
      expect(verifiedD.sessionId).toBe(establishedA.sessionId);
      expect(verifiedD.sessionId).not.toBe(pair3.sessionId);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('wrong-endpoint code attempts do not burn codes; waiting attached client can verify a new code', async () => {
    const clients: RawClient[] = [];
    try {
      const owner = await connectRegistered(graceBackend.port, '/signal', 'ep-owner', 'EP Owner');
      clients.push(owner.client);
      owner.client.send('generate-short-code', {});
      const generated = await owner.client.waitForPayload('short-code-generated');
      observedCodes.push(generated.shortCode);

      // Repeated wrong-endpoint submissions of a valid code are rejected as
      // invalid without counting per-code failures or burning the code.
      for (let index = 0; index < 5; index += 1) {
        const wrongEndpoint = await connectRegistered(
          graceBackend.port,
          '/ws',
          `ep-wrong-${index}`,
          `EP Wrong ${index}`
        );
        clients.push(wrongEndpoint.client);
        wrongEndpoint.client.send('verify-short-code', { shortCode: generated.shortCode });
        const error = await wrongEndpoint.client.waitForError();
        expect(error.code).toBe('SHORT_CODE_INVALID');
        expect(wrongEndpoint.client.hasQueued('short-code-verified')).toBe(false);
      }

      // The valid code is still usable on its own endpoint.
      const verifier = await connectRegistered(graceBackend.port, '/signal', 'ep-verifier', 'EP Verifier');
      clients.push(verifier.client);
      verifier.client.send('verify-short-code', { shortCode: generated.shortCode });
      const [verified, established] = await Promise.all([
        verifier.client.waitForPayload('short-code-verified'),
        owner.client.waitForPayload('pair-established'),
      ]);
      observedTokens.push(verified.resumeToken, established.resumeToken);
      expect(verified.sessionId).toBe(established.sessionId);

      // Wrong-endpoint replay of a used code does not count as a per-code
      // failure; the same-endpoint replay still returns SHORT_CODE_USED.
      const wrongReplay = await connectRegistered(graceBackend.port, '/ws', 'ep-wrong-used', 'EP Wrong Used');
      clients.push(wrongReplay.client);
      wrongReplay.client.send('verify-short-code', { shortCode: generated.shortCode });
      const wrongReplayError = await wrongReplay.client.waitForError();
      expect(wrongReplayError.code).toBe('SHORT_CODE_INVALID');
      const rightReplay = await connectRegistered(
        graceBackend.port,
        '/signal',
        'ep-right-used',
        'EP Right Used'
      );
      clients.push(rightReplay.client);
      rightReplay.client.send('verify-short-code', { shortCode: generated.shortCode });
      await rightReplay.client.waitForError('SHORT_CODE_USED');

      // Old-client fallback: a connection still attached to a retained waiting
      // session (no resume token available) can verify a new code; this
      // abandons the waiting session and establishes a new one.
      const pairOwner = await connectRegistered(graceBackend.port, '/signal', 'ep-pair-owner', 'EP Pair Owner');
      const pairVerifier = await connectRegistered(
        graceBackend.port,
        '/signal',
        'ep-pair-verifier',
        'EP Pair Verifier'
      );
      clients.push(pairOwner.client, pairVerifier.client);
      const pair = await pairByCode(pairOwner.client, pairVerifier.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);
      await pairOwner.client.close();
      const waiting = await pairVerifier.client.waitForPayload('peer-disconnect');
      expect(waiting.sessionRetained).toBe(true);

      const freshOwner = await connectRegistered(graceBackend.port, '/signal', 'ep-fresh-owner', 'EP Fresh Owner');
      clients.push(freshOwner.client);
      freshOwner.client.send('generate-short-code', {});
      const freshCode = await freshOwner.client.waitForPayload('short-code-generated');
      observedCodes.push(freshCode.shortCode);
      pairVerifier.client.send('verify-short-code', { shortCode: freshCode.shortCode });
      const [freshVerified, freshEstablished] = await Promise.all([
        pairVerifier.client.waitForPayload('short-code-verified'),
        freshOwner.client.waitForPayload('pair-established'),
      ]);
      observedTokens.push(freshVerified.resumeToken, freshEstablished.resumeToken);
      expect(freshVerified.sessionId).toBe(freshEstablished.sessionId);
      expect(freshVerified.sessionId).not.toBe(pair.sessionId);

      // The abandoned session and its tokens are gone.
      const oldOwnerReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.ownerToken,
        'ep-old-owner-replay',
        'EP Old Owner Replay'
      );
      clients.push(oldOwnerReplay.client);
      expect(oldOwnerReplay.error?.code).toBe('RESUME_TOKEN_INVALID');
      const oldVerifierReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.verifierToken,
        'ep-old-verifier-replay',
        'EP Old Verifier Replay'
      );
      clients.push(oldVerifierReplay.client);
      expect(oldVerifierReplay.error?.code).toBe('RESUME_TOKEN_INVALID');
      pairVerifier.client.send('offer', {
        sessionId: pair.sessionId,
        from: pairVerifier.deviceId,
        to: pairOwner.deviceId,
        sdp: { type: 'offer', sdp: 'v=old-waiting-session' },
      });
      await pairVerifier.client.waitForError('FORBIDDEN_SESSION');
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('failed verification from a waiting attached client preserves the waiting session and tokens', async () => {
    const clients: RawClient[] = [];
    try {
      const owner = await connectRegistered(graceBackend.port, '/signal', 'wv-owner', 'WV Owner');
      const verifier = await connectRegistered(graceBackend.port, '/signal', 'wv-verifier', 'WV Verifier');
      clients.push(owner.client, verifier.client);
      const pair = await pairByCode(owner.client, verifier.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);

      await owner.client.close();
      const waiting = await verifier.client.waitForPayload('peer-disconnect');
      expect(waiting.sessionRetained).toBe(true);

      // A wrong code from the waiting client is rejected and must NOT abandon
      // the waiting session or invalidate its resume tokens.
      verifier.client.send('verify-short-code', { shortCode: 'AAAAAA-AA' });
      await verifier.client.waitForError('SHORT_CODE_INVALID');

      verifier.client.send('offer', {
        sessionId: pair.sessionId,
        from: verifier.deviceId,
        to: owner.deviceId,
        sdp: { type: 'offer', sdp: 'v=still-waiting-after-wrong-code' },
      });
      await verifier.client.waitForError('NOT_PAIRED');

      const resumedOwner = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.ownerToken,
        'wv-owner-resumed',
        'WV Owner'
      );
      clients.push(resumedOwner.client);
      expect(resumedOwner.result?.sessionId).toBe(pair.sessionId);
      expect(resumedOwner.result?.peerConnected).toBe(true);
      observedTokens.push(resumedOwner.result!.resumeToken);
      const peerResumed = await verifier.client.waitForPayload('peer-resumed');
      expect(peerResumed.sessionId).toBe(pair.sessionId);
      expect(peerResumed.peer.deviceId).toBe(owner.deviceId);

      // After resume, signaling works again on the preserved session.
      resumedOwner.client.send('offer', {
        sessionId: pair.sessionId,
        from: owner.deviceId,
        to: verifier.deviceId,
        sdp: { type: 'offer', sdp: 'v=resumed-after-wrong-code' },
      });
      const forwarded = await verifier.client.waitForPayload('offer');
      expect(forwarded.sessionId).toBe(pair.sessionId);
      expect(forwarded.from).toBe(owner.deviceId);

      // The verifier's own token was not revoked by the failed verification.
      await verifier.client.close();
      await resumedOwner.client.waitForPayload('peer-disconnect');
      const verifierReplay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.verifierToken,
        'wv-verifier-resumed',
        'WV Verifier'
      );
      clients.push(verifierReplay.client);
      expect(verifierReplay.result?.sessionId).toBe(pair.sessionId);
      expect(verifierReplay.result?.peerConnected).toBe(true);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('transport-lost marks P2P session waiting without revoking tokens; explicit unpair still revokes immediately', async () => {
    const clients: RawClient[] = [];
    try {
      const a = await connectRegistered(graceBackend.port, '/signal', 'tl-a', 'Transport A');
      const b = await connectRegistered(graceBackend.port, '/signal', 'tl-b', 'Transport B');
      clients.push(a.client, b.client);
      const pair = await pairByCode(a.client, b.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);

      // Wrong endpoint / invalid payloads are rejected.
      const relayProbe = await RawClient.connect(graceBackend.port, '/ws');
      clients.push(relayProbe);
      await relayProbe.waitForPayload('hello');
      relayProbe.send('transport-lost', {});
      await relayProbe.waitForError('INVALID_FORMAT');

      a.client.send('transport-lost', {
        sessionId: 'wrong-session',
        from: a.deviceId,
        to: b.deviceId,
        reason: 'webrtc-disconnected',
      });
      await a.client.waitForError('FORBIDDEN_SESSION');
      a.client.send('transport-lost', {
        sessionId: pair.sessionId,
        from: b.deviceId,
        to: b.deviceId,
        reason: 'webrtc-disconnected',
      });
      await a.client.waitForError('FORBIDDEN_SOURCE');
      a.client.send('transport-lost', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: a.deviceId,
        reason: 'webrtc-disconnected',
      });
      await a.client.waitForError('FORBIDDEN_TARGET');

      // Valid transport-lost: peer is notified and session waits without
      // forwarding or revoking tokens; grace does not start while WS stays up.
      a.client.send('transport-lost', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        reason: 'webrtc-disconnected',
      });
      const peerWaiting = await b.client.waitForPayload('peer-disconnect');
      expect(peerWaiting.sessionId).toBe(pair.sessionId);
      expect(peerWaiting.from).toBe(a.deviceId);
      expect(peerWaiting.to).toBe(b.deviceId);
      expect(peerWaiting.reason).toBe('webrtc-disconnected');
      expect(peerWaiting.sessionRetained).toBe(true);
      expect(peerWaiting.peerConnected).toBe(false);
      expect(peerWaiting.graceUntil).toBeNull();

      a.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=transport-waiting' },
      });
      await a.client.waitForError('NOT_PAIRED');
      b.client.send('offer', {
        sessionId: pair.sessionId,
        from: b.deviceId,
        to: a.deviceId,
        sdp: { type: 'offer', sdp: 'v=transport-waiting' },
      });
      await b.client.waitForError('NOT_PAIRED');

      // Stay past the 2s grace window while both WebSockets remain attached:
      // the session must not expire and tokens remain valid.
      await sleep(2400);
      a.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=still-waiting' },
      });
      await a.client.waitForError('NOT_PAIRED');

      // One WebSocket drops, then resumes with its token: transportWaiting is
      // cleared and signaling works again.
      await a.client.close();
      const closedWaiting = await b.client.waitForPayload('peer-disconnect');
      expect(closedWaiting.sessionRetained).toBe(true);
      const resumedA = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        pair.ownerToken,
        'tl-a-resumed',
        'Transport A'
      );
      clients.push(resumedA.client);
      expect(resumedA.result?.sessionId).toBe(pair.sessionId);
      expect(resumedA.result?.peerConnected).toBe(true);
      observedTokens.push(resumedA.result!.resumeToken);
      const peerResumed = await b.client.waitForPayload('peer-resumed');
      expect(peerResumed.sessionId).toBe(pair.sessionId);
      resumedA.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=after-transport-resume' },
      });
      const forwarded = await b.client.waitForPayload('offer');
      expect(forwarded.sessionId).toBe(pair.sessionId);
      expect(forwarded.from).toBe(a.deviceId);

      // Explicit unpair still revokes immediately (no grace) and kills tokens.
      resumedA.client.send('peer-disconnect', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        reason: 'user-unpair',
      });
      const explicit = await b.client.waitForPayload('peer-disconnect');
      expect(explicit.sessionRetained).toBe(false);
      const replay = await resumeFromFreshConnection(
        graceBackend.port,
        '/signal',
        resumedA.result!.resumeToken,
        'tl-a-replay',
        'Transport A Replay'
      );
      clients.push(replay.client);
      expect(replay.error?.code).toBe('RESUME_TOKEN_INVALID');
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });

  test('grace=0 disables reconnect grace once both peers are disconnected', async () => {
    const clients: RawClient[] = [];
    try {
      const a = await connectRegistered(graceZeroBackend.port, '/signal', 'gz-a', 'Grace Zero A');
      const b = await connectRegistered(graceZeroBackend.port, '/signal', 'gz-b', 'Grace Zero B');
      clients.push(a.client, b.client);
      expect(a.hello.disconnectGraceMs).toBe(0);
      const pair = await pairByCode(a.client, b.client);
      observedCodes.push(pair.code);
      observedTokens.push(pair.ownerToken, pair.verifierToken);

      // One peer offline while the other stays connected: session waits and can still resume.
      await a.client.close();
      const waiting = await b.client.waitForPayload('peer-disconnect');
      expect(waiting.sessionRetained).toBe(true);
      const aResumed = await resumeFromFreshConnection(
        graceZeroBackend.port,
        '/signal',
        pair.ownerToken,
        'gz-a-resume',
        'Grace Zero A'
      );
      clients.push(aResumed.client);
      expect(aResumed.result?.sessionId).toBe(pair.sessionId);
      expect(aResumed.result?.peerConnected).toBe(true);
      const rotatedToken = aResumed.result!.resumeToken as string;
      observedTokens.push(rotatedToken);

      // Both disconnect: with grace=0 the session and tokens are cleaned immediately.
      await aResumed.client.close();
      await b.client.close();
      await sleep(400);
      const replayA = await resumeFromFreshConnection(
        graceZeroBackend.port,
        '/signal',
        rotatedToken,
        'gz-a-replay',
        'Grace Zero A Replay'
      );
      clients.push(replayA.client);
      expect(replayA.result).toBeUndefined();
      expect(['RESUME_TOKEN_INVALID', 'RESUME_EXPIRED']).toContain(replayA.error?.code);
      const replayB = await resumeFromFreshConnection(
        graceZeroBackend.port,
        '/signal',
        pair.verifierToken,
        'gz-b-replay',
        'Grace Zero B Replay'
      );
      clients.push(replayB.client);
      expect(replayB.result).toBeUndefined();
      expect(['RESUME_TOKEN_INVALID', 'RESUME_EXPIRED']).toContain(replayB.error?.code);
      replayA.client.send('offer', {
        sessionId: pair.sessionId,
        from: a.deviceId,
        to: b.deviceId,
        sdp: { type: 'offer', sdp: 'v=after-grace-zero' },
      });
      await replayA.client.waitForError('NOT_PAIRED');

      // Also confirm default behavior remains public mode (no discovery/broadcast leak on resume).
      const c = await connectRegistered(graceZeroBackend.port, '/ws', 'gz-c', 'Grace Zero C');
      const d = await connectRegistered(graceZeroBackend.port, '/ws', 'gz-d', 'Grace Zero D');
      clients.push(c.client, d.client);
      const pairCD = await pairByCode(c.client, d.client);
      observedCodes.push(pairCD.code);
      observedTokens.push(pairCD.ownerToken, pairCD.verifierToken);
      await c.client.close();
      await d.client.close();
      await sleep(400);
      const replayed = await resumeFromFreshConnection(
        graceZeroBackend.port,
        '/ws',
        pairCD.ownerToken,
        'gz-c-replay',
        'Grace Zero C Replay'
      );
      clients.push(replayed.client);
      expect(replayed.result).toBeUndefined();
      expect(['RESUME_TOKEN_INVALID', 'RESUME_EXPIRED']).toContain(replayed.error?.code);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  });
});
