import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { loadConfig } from '../../server/index.js';

type WireMessage = {
  type: string;
  payload?: Record<string, any>;
  [key: string]: unknown;
};

const PROXY_TOKEN = 'phase2-test-proxy-token-0123456789abcdef';
const TOKEN_HEADER = 'X-FastShare-Proxy-Token';
const USER_HEADER = 'Remote-User';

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

  static async connect(
    port: number,
    requestPath = '/signal',
    headers?: Record<string, string | string[]>
  ): Promise<RawClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${requestPath}`, {
      ...(headers ? { headers } : {}),
    });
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

  clear(): void {
    this.messages.length = 0;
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

async function runFailingConfig(env: Record<string, string>): Promise<{
  exitCode: number | null;
  output: string;
}> {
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
  const exitCode = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, 5000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  return { exitCode, output };
}

function accountHeaders(account: string, token = PROXY_TOKEN): Record<string, string> {
  return {
    [USER_HEADER]: account,
    [TOKEN_HEADER]: token,
  };
}

async function connectRegistered(
  port: number,
  requestPath: string,
  displayName: string,
  headers?: Record<string, string | string[]>
): Promise<{
  client: RawClient;
  hello: Record<string, any>;
  ack: Record<string, any>;
  deviceId: string;
}> {
  const client = await RawClient.connect(port, requestPath, headers);
  const hello = await client.waitForPayload('hello');
  client.send('register', {
    deviceId: 'ignored-client-id',
    displayName,
    capabilities: ['file-transfer', 'short-code'],
  });
  const ack = await client.waitForPayload(
    requestPath === '/signal' ? 'register-ack' : 'registered'
  );
  expect(ack.deviceId).toMatch(/^peer-[a-f0-9]{24}$/);
  return { client, hello, ack, deviceId: ack.deviceId as string };
}

async function waitForOwnList(
  client: RawClient,
  requestPath: string,
  predicate: (entries: any[]) => boolean,
  timeout = 5000
): Promise<{ entries: any[]; payload: Record<string, any> }> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const message = await client
      .waitFor(
        (candidate) => {
          if (candidate.type !== (requestPath === '/signal' ? 'device-list' : 'client-list')) {
            return false;
          }
          const payload = candidate.payload || {};
          const entries =
            requestPath === '/signal' ? payload.devices || [] : payload.clients || [];
          return predicate(entries as any[]);
        },
        1000
      )
      .catch(() => null);
    if (message) {
      const payload = message.payload || {};
      const entries =
        requestPath === '/signal' ? payload.devices || [] : payload.clients || [];
      return { entries: entries as any[], payload };
    }
  }
  throw new Error('Timed out waiting for expected account list');
}

const observedSecrets: string[] = [];
const observedAccounts = ['phase2-alice', 'phase2-bob', 'phase2-cap'];

let headerBackend: Backend;
let offBackend: Backend;
let capBackend: Backend;

test.describe('Phase 2: same-account header identity, discovery, click-to-connect', () => {
  test.describe.configure({ mode: 'serial', timeout: 120000 });

  test.beforeAll(async () => {
    headerBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      IDENTITY_MODE: 'header',
      PROXY_TOKEN,
      DISCONNECT_GRACE_SECONDS: '5',
      TRANSFER_PRUNE_INTERVAL_MS: '100',
    });
    offBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      IDENTITY_MODE: 'off',
      PROXY_TOKEN,
      PAIRING_CODE_TTL_SECONDS: '1',
    });
    capBackend = await startBackend({
      PUBLIC_MODE: 'true',
      TRUSTED_LAN_DISCOVERY: 'false',
      IDENTITY_MODE: 'header',
      PROXY_TOKEN,
      ACCOUNT_MAX_DEVICES_PER_ENDPOINT: '4',
      ACCOUNT_MAX_SESSIONS_PER_ENDPOINT: '1',
    });
  });

  test.afterAll(async () => {
    await Promise.all([headerBackend?.stop(), offBackend?.stop(), capBackend?.stop()]);
    for (const backend of [headerBackend, offBackend, capBackend]) {
      const logs = backend?.logs() || '';
      expect(logs).not.toContain(PROXY_TOKEN);
      for (const secret of observedSecrets) {
        expect(logs).not.toContain(secret);
      }
      for (const account of observedAccounts) {
        expect(logs).not.toContain(account);
      }
      expect(logs).not.toMatch(/[A-Z2-7]{6}-[A-Z2-7]{2}/);
    }
  });

  test('config: IDENTITY_MODE=header fails startup on missing/short/invalid PROXY_TOKEN without logging it', async () => {
    expect(loadConfig({}).identityMode).toBe('off');
    expect(loadConfig({}).proxyToken).toBeNull();
    expect(loadConfig({ IDENTITY_MODE: 'off', PROXY_TOKEN: 'ignored' }).identityMode).toBe('off');
    const headerConfig = loadConfig({
      IDENTITY_MODE: 'header',
      PROXY_TOKEN,
      ACCOUNT_MAX_DEVICES_PER_ENDPOINT: '2',
      ACCOUNT_MAX_SESSIONS_PER_ENDPOINT: '1',
    });
    expect(headerConfig.identityMode).toBe('header');
    expect(headerConfig.proxyToken).toBe(PROXY_TOKEN);
    expect(headerConfig.accountLimits.maxDevicesPerEndpoint).toBe(2);
    expect(headerConfig.accountLimits.maxSessionsPerEndpoint).toBe(1);

    expect(() => loadConfig({ IDENTITY_MODE: 'header' })).toThrow(/PROXY_TOKEN/);
    expect(() => loadConfig({ IDENTITY_MODE: 'header', PROXY_TOKEN: '' })).toThrow(/PROXY_TOKEN/);
    const shortSecret = 'too-short-secret-123';
    expect(() =>
      loadConfig({ IDENTITY_MODE: 'header', PROXY_TOKEN: shortSecret })
    ).toThrow(/at least 32/);
    expect(() =>
      loadConfig({ IDENTITY_MODE: 'header', PROXY_TOKEN: `${PROXY_TOKEN} ` })
    ).toThrow(/whitespace/);
    expect(() =>
      loadConfig({ IDENTITY_MODE: 'header', PROXY_TOKEN: 'a'.repeat(32) + '\n' })
    ).toThrow(/whitespace/);
    expect(() => loadConfig({ IDENTITY_MODE: 'cookie', PROXY_TOKEN })).toThrow(/IDENTITY_MODE/);
    expect(() =>
      loadConfig({
        IDENTITY_MODE: 'header',
        PROXY_TOKEN,
        TRUSTED_LAN_DISCOVERY: 'true',
        PUBLIC_MODE: 'false',
      })
    ).toThrow(/Conflicting configuration/);
    try {
      loadConfig({ IDENTITY_MODE: 'header', PROXY_TOKEN: shortSecret });
    } catch (error) {
      expect(String(error)).not.toContain(shortSecret);
    }

    const missing = await runFailingConfig({ IDENTITY_MODE: 'header' });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.output).toMatch(/PROXY_TOKEN/);
    const short = await runFailingConfig({ IDENTITY_MODE: 'header', PROXY_TOKEN: shortSecret });
    expect(short.exitCode).not.toBe(0);
    expect(short.output).toMatch(/at least 32/);
    expect(short.output).not.toContain(shortSecret);
    const invalidMode = await runFailingConfig({ IDENTITY_MODE: 'cookie', PROXY_TOKEN });
    expect(invalidMode.exitCode).not.toBe(0);
    expect(invalidMode.output).toMatch(/IDENTITY_MODE/);
    expect(invalidMode.output).not.toContain(PROXY_TOKEN);
  });

  test('header identity is ignored when IDENTITY_MODE is off (default/Phase 1 behavior)', async () => {
    const headers = accountHeaders('phase2-off-user');
    const a = await connectRegistered(offBackend.port, '/signal', 'Off A', headers);
    const b = await connectRegistered(offBackend.port, '/signal', 'Off B', headers);
    try {
      for (const item of [a, b]) {
        expect(item.hello.identity).toEqual({
          mode: 'off',
          authenticated: false,
          account: null,
        });
        expect(item.ack.identity).toEqual({
          mode: 'off',
          authenticated: false,
          account: null,
        });
        expect(item.ack.accountDiscoveryEnabled).toBe(false);
      }
      await sleep(200);
      for (const item of [a, b]) {
        expect(item.client.all.map((message) => message.type)).toEqual(['hello', 'register-ack']);
        const text = JSON.stringify(item.client.all);
        const other = item === a ? b : a;
        expect(text).not.toContain(other.deviceId);
        expect(text).not.toContain(item === a ? 'Off B' : 'Off A');
      }
      a.client.send('discover', {});
      const list = await a.client.waitForPayload('device-list');
      expect(list.devices).toEqual([]);
      expect(list.discoveryEnabled).toBe(false);
      expect(list.publicMode).toBe(true);
      a.client.send('account-connect', { to: b.deviceId });
      await a.client.waitForError('IDENTITY_REQUIRED');
      const relay = await connectRegistered(offBackend.port, '/ws', 'Off Relay', headers);
      try {
        expect(relay.hello.identity).toEqual({
          mode: 'off',
          authenticated: false,
          account: null,
        });
        expect(relay.ack.identity).toEqual({
          mode: 'off',
          authenticated: false,
          account: null,
        });
        expect(relay.ack.accountDiscoveryEnabled).toBe(false);
        relay.client.send('clients', {});
        const relayList = await relay.client.waitForPayload('client-list');
        expect(relayList.clients).toEqual([]);
        expect(relayList.publicMode).toBe(true);
        relay.client.send('account-connect', { to: a.deviceId });
        await relay.client.waitForError('IDENTITY_REQUIRED');
      } finally {
        await relay.client.close();
      }
    } finally {
      await a.client.close();
      await b.client.close();
    }
  });

  test('trust boundary: only valid token + sane single Remote-User yields identity; spoof/malformed headers are anonymous', async () => {
    const validAccount = 'cup';
    observedAccounts.push(validAccount);
    const valid = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Valid Header',
      accountHeaders(validAccount)
    );
    try {
      expect(valid.hello.identity).toEqual({
        mode: 'header',
        authenticated: true,
        account: validAccount,
      });
      expect(valid.ack.identity).toEqual({
        mode: 'header',
        authenticated: true,
        account: validAccount,
      });
      expect(valid.ack.accountDiscoveryEnabled).toBe(true);
    } finally {
      await valid.client.close();
    }

    const validRelay = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Valid Relay Header',
      accountHeaders(validAccount)
    );
    try {
      expect(validRelay.hello.identity.authenticated).toBe(true);
      expect(validRelay.ack.accountDiscoveryEnabled).toBe(true);
    } finally {
      await validRelay.client.close();
    }

    const wrongToken = `${PROXY_TOKEN.slice(0, -1)}0`;
    const cases: Array<[string, Record<string, string | string[]> | undefined]> = [
      ['missing headers', undefined],
      ['Remote-User without token', { [USER_HEADER]: validAccount }],
      ['wrong token', { [USER_HEADER]: validAccount, [TOKEN_HEADER]: wrongToken }],
      ['short wrong token', { [USER_HEADER]: validAccount, [TOKEN_HEADER]: 'short' }],
      ['token without Remote-User', { [TOKEN_HEADER]: PROXY_TOKEN }],
      ['empty Remote-User', { [USER_HEADER]: '', [TOKEN_HEADER]: PROXY_TOKEN }],
      ['comma multi-value Remote-User', { [USER_HEADER]: 'cup,other', [TOKEN_HEADER]: PROXY_TOKEN }],
      ['space Remote-User', { [USER_HEADER]: 'cu p', [TOKEN_HEADER]: PROXY_TOKEN }],
      ['path Remote-User', { [USER_HEADER]: '../cup', [TOKEN_HEADER]: PROXY_TOKEN }],
      ['leading dash Remote-User', { [USER_HEADER]: '-cup', [TOKEN_HEADER]: PROXY_TOKEN }],
      ['non-ascii Remote-User', { [USER_HEADER]: 'cüp', [TOKEN_HEADER]: PROXY_TOKEN }],
      ['too long Remote-User', { [USER_HEADER]: 'a'.repeat(65), [TOKEN_HEADER]: PROXY_TOKEN }],
      [
        'duplicate Remote-User',
        { [USER_HEADER]: ['cup', 'other'], [TOKEN_HEADER]: PROXY_TOKEN },
      ],
      [
        'duplicate token',
        { [USER_HEADER]: validAccount, [TOKEN_HEADER]: [PROXY_TOKEN, PROXY_TOKEN] },
      ],
      [
        'spoofed forwarded headers only',
        {
          'X-Forwarded-User': validAccount,
          'X-Forwarded-For': '127.0.0.1',
          'Cf-Access-Authenticated-User-Email': `${validAccount}@example.test`,
        },
      ],
    ];
    for (const [label, headers] of cases) {
      const conn = await connectRegistered(
        headerBackend.port,
        '/signal',
        `Anon ${label}`,
        headers
      );
      try {
        expect(conn.hello.identity, label).toEqual({
          mode: 'header',
          authenticated: false,
          account: null,
        });
        expect(conn.ack.identity, label).toEqual({
          mode: 'header',
          authenticated: false,
          account: null,
        });
        expect(conn.ack.accountDiscoveryEnabled, label).toBe(false);
        conn.client.send('account-connect', { to: 'peer-000000000000000000000000' });
        await conn.client.waitForError('IDENTITY_REQUIRED');
      } finally {
        await conn.client.close();
      }
    }

    const spoofAllowed = await connectRegistered(headerBackend.port, '/signal', 'Spoof Extras', {
      ...accountHeaders(validAccount),
      'X-Forwarded-User': 'other',
      'X-Forwarded-For': '203.0.113.9',
      'Cf-Connecting-Ip': '203.0.113.9',
    });
    try {
      expect(spoofAllowed.hello.identity).toEqual({
        mode: 'header',
        authenticated: true,
        account: validAccount,
      });
    } finally {
      await spoofAllowed.client.close();
    }
  });

  test('same-account discovery and broadcasts are exact-account scoped on /signal and /ws; anonymous list is empty', async () => {
    const alice = 'phase2-alice';
    const bob = 'phase2-bob';
    const alice1 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Alice One',
      accountHeaders(alice)
    );
    const alice2 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Alice Two',
      accountHeaders(alice)
    );
    const alice3 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Alice Three',
      accountHeaders(alice)
    );
    const bob1 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Bob One',
      accountHeaders(bob)
    );
    const bob2 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Bob Two',
      accountHeaders(bob)
    );
    const anon = await connectRegistered(headerBackend.port, '/signal', 'Anon Signal');
    const clients = [alice1, alice2, alice3, bob1, bob2, anon];
    try {
      expect(anon.hello.identity.authenticated).toBe(false);
      await sleep(300);
      alice1.client.clear();
      alice1.client.send('discover', {});
      const aliceList = await waitForOwnList(
        alice1.client,
        '/signal',
        (entries) => entries.length === 2
      );
      expect(aliceList.payload.scope).toBe('account');
      expect(aliceList.payload.accountDiscoveryEnabled).toBe(true);
      expect(aliceList.entries.map((entry) => entry.deviceId).sort()).toEqual(
        [alice2.deviceId, alice3.deviceId].sort()
      );
      for (const entry of aliceList.entries) {
        expect(Object.keys(entry).sort()).toEqual([
          'deviceId',
          'displayName',
          'lastSeenAt',
          'status',
        ]);
        expect(entry.status).toBe('online');
        expect(entry.displayName).toMatch(/^Alice /);
      }
      const aliceSerialized = JSON.stringify(aliceList.entries);
      expect(aliceSerialized).not.toContain(alice1.deviceId);
      expect(aliceSerialized).not.toContain(bob1.deviceId);
      expect(aliceSerialized).not.toContain('Bob');
      expect(aliceSerialized).not.toContain('127.0.0.1');

      bob1.client.clear();
      bob1.client.send('discover', {});
      const bobList = await waitForOwnList(
        bob1.client,
        '/signal',
        (entries) => entries.length === 1
      );
      expect(bobList.entries.map((entry) => entry.deviceId)).toEqual([bob2.deviceId]);
      expect(JSON.stringify(bobList.entries)).not.toContain(alice2.deviceId);

      anon.client.clear();
      anon.client.send('discover', {});
      const anonList = await anon.client.waitForPayload('device-list');
      expect(anonList.devices).toEqual([]);
      expect(anonList.discoveryEnabled).toBe(false);
      expect(anonList.publicMode).toBe(true);

      await alice2.client.close();
      const afterClose = await waitForOwnList(
        alice1.client,
        '/signal',
        (entries) => entries.length === 1 && entries[0].deviceId === alice3.deviceId
      );
      expect(JSON.stringify(afterClose.entries)).not.toContain(alice2.deviceId);

      const alice4 = await connectRegistered(
        headerBackend.port,
        '/signal',
        'Alice Four',
        accountHeaders(alice)
      );
      try {
        const afterJoin = await waitForOwnList(
          alice1.client,
          '/signal',
          (entries) =>
            entries.length === 2 &&
            entries.some((entry) => entry.deviceId === alice4.deviceId)
        );
        expect(afterJoin.entries.some((entry) => entry.deviceId === alice3.deviceId)).toBe(true);
      } finally {
        await alice4.client.close();
      }

      const allAcrossAccounts = JSON.stringify([bob1.client.all, bob2.client.all]);
      expect(allAcrossAccounts).not.toContain(alice2.deviceId);
      expect(allAcrossAccounts).not.toContain(alice3.deviceId);
      expect(allAcrossAccounts).not.toContain('Alice Two');
      expect(
        anon.client.all.every((message) =>
          ['hello', 'register-ack', 'device-list'].includes(message.type)
        )
      ).toBe(true);
      for (const message of anon.client.all.filter((item) => item.type === 'device-list')) {
        expect(message.payload?.devices).toEqual([]);
      }
      const anonAllText = JSON.stringify(anon.client.all);
      expect(anonAllText).not.toContain(alice1.deviceId);
      expect(anonAllText).not.toContain(alice2.deviceId);
      expect(anonAllText).not.toContain('Alice ');

      await sleep(1100);
      alice1.client.clear();
      for (let i = 0; i < 10; i += 1) {
        alice1.client.send('discover', {});
      }
      const start = Date.now();
      while (Date.now() - start < 2000) {
        if (alice1.client.messages.filter((message) => message.type === 'device-list').length >= 10) {
          break;
        }
        await sleep(10);
      }
      alice1.client.send('discover', {});
      const rateError = await alice1.client.waitForError('RATE_LIMITED');
      expect(rateError.originalType).toBe('discover');
    } finally {
      await Promise.all(clients.map((client) => client.client.close()));
    }

    const ra1 = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Relay Alice One',
      accountHeaders(alice)
    );
    const ra2 = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Relay Alice Two',
      accountHeaders(alice)
    );
    const rb1 = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Relay Bob One',
      accountHeaders(bob)
    );
    const rAnon = await connectRegistered(headerBackend.port, '/ws', 'Relay Anon');
    const relayClients = [ra1, ra2, rb1, rAnon];
    try {
      await sleep(300);
      ra1.client.clear();
      ra1.client.send('clients', {});
      const relayList = await waitForOwnList(
        ra1.client,
        '/ws',
        (entries) => entries.length === 1
      );
      expect(relayList.payload.scope).toBe('account');
      expect(relayList.payload.accountDiscoveryEnabled).toBe(true);
      expect(relayList.entries[0].clientId).toBe(ra2.deviceId);
      expect(Object.keys(relayList.entries[0]).sort()).toEqual([
        'clientId',
        'connectedAt',
        'name',
      ]);
      expect(JSON.stringify(relayList.entries)).not.toContain(rb1.deviceId);

      rb1.client.clear();
      rb1.client.send('clients', {});
      const bobRelayList = await waitForOwnList(rb1.client, '/ws', (entries) => entries.length === 0);
      expect(bobRelayList.entries).toEqual([]);

      rAnon.client.clear();
      rAnon.client.send('clients', {});
      const anonRelayList = await rAnon.client.waitForPayload('client-list');
      expect(anonRelayList.clients).toEqual([]);
      expect(anonRelayList.publicMode).toBe(true);

      await ra2.client.close();
      const afterRelayClose = await waitForOwnList(
        ra1.client,
        '/ws',
        (entries) => entries.length === 0
      );
      expect(afterRelayClose.entries).toEqual([]);
      const relayCrossAccount = JSON.stringify(rb1.client.all);
      expect(relayCrossAccount).not.toContain(ra2.deviceId);
      expect(relayCrossAccount).not.toContain('Relay Alice');
      expect(
        rAnon.client.all.every((message) =>
          ['hello', 'registered', 'client-list'].includes(message.type)
        )
      ).toBe(true);
      for (const message of rAnon.client.all.filter((item) => item.type === 'client-list')) {
        expect(message.payload?.clients).toEqual([]);
      }
      const rAnonAllText = JSON.stringify(rAnon.client.all);
      expect(rAnonAllText).not.toContain(ra1.deviceId);
      expect(rAnonAllText).not.toContain(ra2.deviceId);
      expect(rAnonAllText).not.toContain('Relay Alice');
    } finally {
      await Promise.all(relayClients.map((client) => client.client.close()));
    }
  });

  test('click-to-connect creates server-bound session with per-message auth, no auto-pairing, explicit unpair revokes', async () => {
    const alice = 'phase2-alice-click';
    const bob = 'phase2-bob-click';
    observedAccounts.push(alice, bob);
    const alice1 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Click Alice One',
      accountHeaders(alice)
    );
    const alice2 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Click Alice Two',
      accountHeaders(alice)
    );
    const bob1 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Click Bob One',
      accountHeaders(bob)
    );
    const anon = await connectRegistered(headerBackend.port, '/signal', 'Click Anon');
    const clients = [alice1, alice2, bob1, anon];
    try {
      await sleep(300);
      for (const item of clients) {
        expect(item.client.hasQueued('pair-established')).toBe(false);
      }

      anon.client.send('account-connect', { to: alice2.deviceId });
      await anon.client.waitForError('IDENTITY_REQUIRED');
      bob1.client.send('account-connect', { to: alice2.deviceId });
      await bob1.client.waitForError('PAIRING_UNAVAILABLE');
      alice1.client.send('account-connect', { to: bob1.deviceId });
      await alice1.client.waitForError('PAIRING_UNAVAILABLE');
      alice1.client.send('account-connect', { to: alice1.deviceId });
      await alice1.client.waitForError('PAIRING_UNAVAILABLE');
      alice1.client.send('account-connect', { to: 'not a valid id!' });
      await alice1.client.waitForError('INVALID_FORMAT');

      alice1.client.send('account-connect', { to: alice2.deviceId });
      const [initiator, responder] = await Promise.all([
        alice1.client.waitForPayload('pair-established'),
        alice2.client.waitForPayload('pair-established'),
      ]);
      expect(initiator.sessionId).toBe(responder.sessionId);
      expect(initiator.reason).toBe('account');
      expect(responder.reason).toBe('account');
      expect(initiator.role).toBe('initiator');
      expect(responder.role).toBe('responder');
      expect(initiator.peer.deviceId).toBe(alice2.deviceId);
      expect(responder.peer.deviceId).toBe(alice1.deviceId);
      expect(typeof initiator.resumeToken).toBe('string');
      expect(typeof responder.resumeToken).toBe('string');
      expect(initiator.resumeToken).not.toBe(responder.resumeToken);
      observedSecrets.push(initiator.resumeToken, responder.resumeToken);
      const sessionId = initiator.sessionId as string;

      alice1.client.send('account-connect', { to: alice2.deviceId });
      await alice1.client.waitForError('ALREADY_PAIRED');

      alice1.client.send('offer', {
        sessionId,
        from: alice1.deviceId,
        to: alice2.deviceId,
        sdp: { type: 'offer', sdp: 'v=account' },
      });
      const offer = await alice2.client.waitForPayload('offer');
      expect(offer.sessionId).toBe(sessionId);
      expect(offer.from).toBe(alice1.deviceId);
      expect(offer.to).toBe(alice2.deviceId);

      alice1.client.send('offer', {
        sessionId: 'forged-session',
        from: alice1.deviceId,
        to: alice2.deviceId,
        sdp: { type: 'offer', sdp: 'v=forged' },
      });
      await alice1.client.waitForError('FORBIDDEN_SESSION');
      alice1.client.send('offer', {
        sessionId,
        from: bob1.deviceId,
        to: alice2.deviceId,
        sdp: { type: 'offer', sdp: 'v=forged' },
      });
      await alice1.client.waitForError('FORBIDDEN_SOURCE');
      alice1.client.send('offer', {
        sessionId,
        from: alice1.deviceId,
        to: bob1.deviceId,
        sdp: { type: 'offer', sdp: 'v=forged' },
      });
      await alice1.client.waitForError('FORBIDDEN_TARGET');
      bob1.client.send('offer', {
        sessionId,
        from: bob1.deviceId,
        to: alice2.deviceId,
        sdp: { type: 'offer', sdp: 'v=forged' },
      });
      await bob1.client.waitForError('NOT_PAIRED');
      expect(alice2.client.hasQueued('offer')).toBe(false);

      alice1.client.send('peer-disconnect', {
        sessionId,
        from: alice1.deviceId,
        to: alice2.deviceId,
        reason: 'unpair',
      });
      const peerDisconnect = await alice2.client.waitForPayload('peer-disconnect');
      expect(peerDisconnect.sessionRetained).toBe(false);
      await sleep(150);
      alice1.client.send('offer', {
        sessionId,
        from: alice1.deviceId,
        to: alice2.deviceId,
        sdp: { type: 'offer', sdp: 'v=old' },
      });
      await alice1.client.waitForError('NOT_PAIRED');
      const replay = await connectRegistered(
        headerBackend.port,
        '/signal',
        'Replay Token',
        accountHeaders(alice)
      );
      replay.client.send('resume-session', { resumeToken: responder.resumeToken });
      await replay.client.waitForError('RESUME_TOKEN_INVALID');
      await replay.client.close();
      await sleep(300);
      expect(alice1.client.hasQueued('pair-established')).toBe(false);
      expect(alice2.client.hasQueued('pair-established')).toBe(false);

      alice1.client.send('account-connect', { to: alice2.deviceId });
      const [reInit, reResp] = await Promise.all([
        alice1.client.waitForPayload('pair-established'),
        alice2.client.waitForPayload('pair-established'),
      ]);
      expect(reInit.sessionId).toBe(reResp.sessionId);
      expect(reInit.sessionId).not.toBe(sessionId);
      observedSecrets.push(reInit.resumeToken, reResp.resumeToken);
    } finally {
      await Promise.all(clients.map((client) => client.client.close()));
    }

    const ra1 = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Click Relay Alice One',
      accountHeaders(alice)
    );
    const ra2 = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Click Relay Alice Two',
      accountHeaders(alice)
    );
    const rb1 = await connectRegistered(
      headerBackend.port,
      '/ws',
      'Click Relay Bob One',
      accountHeaders(bob)
    );
    const rAnon = await connectRegistered(headerBackend.port, '/ws', 'Click Relay Anon');
    const relayClients = [ra1, ra2, rb1, rAnon];
    try {
      rb1.client.send('account-connect', { to: ra2.deviceId });
      await rb1.client.waitForError('PAIRING_UNAVAILABLE');
      rAnon.client.send('account-connect', { to: ra2.deviceId });
      await rAnon.client.waitForError('IDENTITY_REQUIRED');

      ra1.client.send('account-connect', { to: ra2.deviceId });
      const [relayInit, relayResp] = await Promise.all([
        ra1.client.waitForPayload('pair-established'),
        ra2.client.waitForPayload('pair-established'),
      ]);
      expect(relayInit.sessionId).toBe(relayResp.sessionId);
      expect(relayInit.reason).toBe('account');
      observedSecrets.push(relayInit.resumeToken, relayResp.resumeToken);
      const relaySession = relayInit.sessionId as string;

      ra1.client.send('text', {
        sessionId: relaySession,
        from: ra1.deviceId,
        to: ra2.deviceId,
        text: 'hello account relay',
      });
      const text = await ra2.client.waitForPayload('text');
      expect(text.sessionId).toBe(relaySession);
      expect(text.from).toBe(ra1.deviceId);
      expect(text.text).toBe('hello account relay');

      ra1.client.send('text', {
        sessionId: relaySession,
        from: rb1.deviceId,
        to: ra2.deviceId,
        text: 'forged',
      });
      await ra1.client.waitForError('FORBIDDEN_SOURCE');
      rb1.client.send('text', {
        sessionId: relaySession,
        from: rb1.deviceId,
        to: ra2.deviceId,
        text: 'forged',
      });
      await rb1.client.waitForError('NOT_PAIRED');
      expect(ra2.client.hasQueued('text')).toBe(false);

      ra1.client.send('peer-disconnect', {
        sessionId: relaySession,
        from: ra1.deviceId,
        to: ra2.deviceId,
      });
      const relayDisconnect = await ra2.client.waitForPayload('peer-disconnect');
      expect(relayDisconnect.sessionRetained).toBe(false);
      await sleep(100);
      ra1.client.send('text', {
        sessionId: relaySession,
        from: ra1.deviceId,
        to: ra2.deviceId,
        text: 'after unpair',
      });
      await ra1.client.waitForError('NOT_PAIRED');
    } finally {
      await Promise.all(relayClients.map((client) => client.client.close()));
    }
  });

  test('header-authenticated reconnect resumes via token; missing-header reconnect falls back to anonymous; device presence cleans up', async () => {
    const alice = 'phase2-alice-resume';
    observedAccounts.push(alice);
    const alice1 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Resume Alice One',
      accountHeaders(alice)
    );
    const alice2 = await connectRegistered(
      headerBackend.port,
      '/signal',
      'Resume Alice Two',
      accountHeaders(alice)
    );
    let alice2New: Awaited<ReturnType<typeof connectRegistered>> | null = null;
    let anonResume: Awaited<ReturnType<typeof connectRegistered>> | null = null;
    try {
      alice1.client.send('account-connect', { to: alice2.deviceId });
      const [owner, peer] = await Promise.all([
        alice1.client.waitForPayload('pair-established'),
        alice2.client.waitForPayload('pair-established'),
      ]);
      const sessionId = owner.sessionId as string;
      observedSecrets.push(owner.resumeToken, peer.resumeToken);

      await alice2.client.close();
      const waiting = await alice1.client.waitForPayload('peer-disconnect');
      expect(waiting.sessionId).toBe(sessionId);
      expect(waiting.sessionRetained).toBe(true);
      expect(waiting.peerConnected).toBe(false);
      const withoutAlice2 = await waitForOwnList(
        alice1.client,
        '/signal',
        (entries) => entries.length === 0
      );
      expect(withoutAlice2.entries).toEqual([]);

      alice2New = await connectRegistered(
        headerBackend.port,
        '/signal',
        'Resume Alice Two Reconnected',
        accountHeaders(alice)
      );
      expect(alice2New.hello.identity).toEqual({
        mode: 'header',
        authenticated: true,
        account: alice,
      });
      alice2New.client.send('resume-session', { resumeToken: peer.resumeToken });
      const resumed = await alice2New.client.waitForPayload('pair-resumed');
      expect(resumed.sessionId).toBe(sessionId);
      expect(resumed.deviceId).toBe(alice2.deviceId);
      expect(resumed.peerConnected).toBe(true);
      expect(typeof resumed.resumeToken).toBe('string');
      expect(resumed.resumeToken).not.toBe(peer.resumeToken);
      observedSecrets.push(resumed.resumeToken);
      const peerResumed = await alice1.client.waitForPayload('peer-resumed');
      expect(peerResumed.sessionId).toBe(sessionId);
      expect(peerResumed.peer.deviceId).toBe(alice2.deviceId);
      const listedAgain = await waitForOwnList(
        alice1.client,
        '/signal',
        (entries) => entries.length === 1 && entries[0].deviceId === alice2.deviceId
      );
      expect(listedAgain.entries[0].displayName).toBe('Resume Alice Two');

      await alice1.client.close();
      await alice2New.client.close();
      alice2New = null;

      anonResume = await connectRegistered(headerBackend.port, '/signal', 'Anon Resume');
      expect(anonResume.hello.identity.authenticated).toBe(false);
      anonResume.client.clear();
      anonResume.client.send('discover', {});
      const anonList = await anonResume.client.waitForPayload('device-list');
      expect(anonList.devices).toEqual([]);

      anonResume.client.send('resume-session', { resumeToken: owner.resumeToken });
      const anonPairResumed = await anonResume.client.waitForPayload('pair-resumed');
      expect(anonPairResumed.sessionId).toBe(sessionId);
      expect(anonPairResumed.deviceId).toBe(alice1.deviceId);
      expect(anonPairResumed.peerConnected).toBe(false);
      observedSecrets.push(anonPairResumed.resumeToken);
    } finally {
      await Promise.all([
        alice1.client.close(),
        alice2.client.close(),
        alice2New?.client.close(),
        anonResume?.client.close(),
      ]);
    }
  });

  test('per-account device and session caps are enforced and freed on cleanup/unpair', async () => {
    const alice = 'phase2-cap';
    const anonClients: RawClient[] = [];
    const aliceClients: Array<Awaited<ReturnType<typeof connectRegistered>>> = [];
    try {
      for (let i = 1; i <= 4; i += 1) {
        aliceClients.push(
          await connectRegistered(
            capBackend.port,
            '/signal',
            `Cap Alice ${i}`,
            accountHeaders(alice)
          )
        );
      }
      const overflow = await RawClient.connect(
        capBackend.port,
        '/signal',
        accountHeaders(alice)
      );
      anonClients.push(overflow);
      await overflow.waitForPayload('hello');
      overflow.send('register', { displayName: 'Cap Alice Overflow' });
      await overflow.waitForError('ACCOUNT_LIMIT_REACHED');

      const bob = await connectRegistered(
        capBackend.port,
        '/ws',
        'Cap Bob Relay',
        accountHeaders('phase2-cap-bob')
      );
      expect(bob.ack.accountDiscoveryEnabled).toBe(true);
      await bob.client.close();

      await aliceClients[3].client.close();
      await sleep(150);
      const replacement = await connectRegistered(
        capBackend.port,
        '/signal',
        'Cap Alice 5',
        accountHeaders(alice)
      );
      aliceClients[3] = replacement;

      aliceClients[0].client.send('account-connect', { to: aliceClients[1].deviceId });
      const [capInit, capResp] = await Promise.all([
        aliceClients[0].client.waitForPayload('pair-established'),
        aliceClients[1].client.waitForPayload('pair-established'),
      ]);
      expect(capInit.sessionId).toBe(capResp.sessionId);

      aliceClients[2].client.send('account-connect', { to: aliceClients[3].deviceId });
      await aliceClients[2].client.waitForError('ACCOUNT_LIMIT_REACHED');

      const anonOwner = await connectRegistered(capBackend.port, '/signal', 'Cap Anon Owner');
      anonClients.push(anonOwner.client);
      anonOwner.client.send('generate-short-code', {});
      const generated = await anonOwner.client.waitForPayload('short-code-generated');
      observedSecrets.push(generated.shortCode);
      aliceClients[2].client.send('verify-short-code', { shortCode: generated.shortCode });
      await aliceClients[2].client.waitForError('PAIRING_UNAVAILABLE');

      aliceClients[0].client.send('peer-disconnect', {
        sessionId: capInit.sessionId,
        from: aliceClients[0].deviceId,
        to: aliceClients[1].deviceId,
      });
      await aliceClients[1].client.waitForPayload('peer-disconnect');
      await sleep(100);
      aliceClients[2].client.send('account-connect', { to: aliceClients[3].deviceId });
      const [afterCapInit, afterCapResp] = await Promise.all([
        aliceClients[2].client.waitForPayload('pair-established'),
        aliceClients[3].client.waitForPayload('pair-established'),
      ]);
      expect(afterCapInit.sessionId).toBe(afterCapResp.sessionId);
    } finally {
      await Promise.all([
        ...aliceClients.map((item) => item.client.close()),
        ...anonClients.map((client) => client.close()),
      ]);
    }
  });
});
