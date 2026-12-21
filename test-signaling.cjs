#!/usr/bin/env node

/**
 * Smoke test for the FastShare signaling/relay server.
 * Verifies public-mode defaults, one-time pairing, and unpaired rejection.
 * Short codes are intentionally never printed or logged.
 */

const WebSocket = require('ws');

const PORTS = [8459];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findServer() {
  return new Promise((resolve) => {
    let pending = PORTS.length;
    let found = null;
    for (const port of PORTS) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`);
      const done = () => {
        pending -= 1;
        if (pending === 0) {
          resolve(found);
        }
      };
      ws.on('open', () => {
        found = port;
        ws.close();
      });
      ws.on('error', done);
      ws.on('close', done);
    }
  });
}

function connect(port, path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    const messages = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()));
    });
    ws.once('open', () => {
      const send = (type, payload = {}) => ws.send(JSON.stringify({ type, payload }));
      const waitFor = async (matcher, timeoutMs = 3000) => {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
          const index = messages.findIndex((message) =>
            typeof matcher === 'string' ? message.type === matcher : matcher(message)
          );
          if (index !== -1) {
            return messages.splice(index, 1)[0];
          }
          await sleep(20);
        }
        throw new Error(`Timed out waiting for ${String(matcher)}`);
      };
      resolve({ ws, send, waitFor });
    });
    ws.once('error', reject);
  });
}

async function main() {
  console.log('=== FastShare Signaling/Relay Smoke Test ===\n');
  const port = await findServer();
  if (!port) {
    console.error('Could not find server on port 8459. Start it with: npm run server');
    process.exit(1);
  }
  console.log(`Found server on port ${port}\n`);

  const a = await connect(port, '/signal');
  const b = await connect(port, '/signal');
  const c = await connect(port, '/signal');
  try {
    const hello = await a.waitFor('hello');
    if (!hello.payload.publicMode || hello.payload.discoveryEnabled !== false) {
      throw new Error('Expected public mode with discovery disabled by default');
    }
    console.log('✓ Public mode defaults: discovery disabled');

    const deviceIds = {};
    for (const [client, id, name] of [
      [a, 'smoke-a', 'Smoke A'],
      [b, 'smoke-b', 'Smoke B'],
      [c, 'smoke-c', 'Smoke C'],
    ]) {
      client.send('register', { deviceId: id, displayName: name });
      const ack = await client.waitFor('register-ack');
      if (!/^peer-[a-f0-9]{24}$/.test(ack.payload.deviceId || '')) {
        throw new Error('Server did not assign a random opaque deviceId');
      }
      if (ack.payload.deviceId === id) {
        throw new Error('Client-supplied deviceId was accepted as identity');
      }
      deviceIds[id] = ack.payload.deviceId;
    }
    const [idA, idB, idC] = [deviceIds['smoke-a'], deviceIds['smoke-b'], deviceIds['smoke-c']];
    await sleep(150);
    a.send('discover', {});
    const list = await a.waitFor('device-list');
    if (list.payload.devices.length !== 0) {
      throw new Error('Public mode leaked devices in discover response');
    }
    console.log('✓ Discovery/broadcast leak check: PASS');

    a.send('generate-short-code', {});
    const generated = await a.waitFor('short-code-generated');
    if (!/^[A-Z2-7]{6}-[A-Z2-7]{2}$/.test(generated.payload.shortCode)) {
      throw new Error('Unexpected code format');
    }
    if (!Number.isFinite(generated.payload.ttlMs) || generated.payload.ttlMs > 300000) {
      throw new Error('Pairing TTL is not short/explicit');
    }
    console.log(`✓ One-time code generated (format OK, TTL ${generated.payload.ttlMs}ms; value not logged)`);

    c.send('offer', {
      sessionId: 'unpaired',
      from: idC,
      to: idA,
      sdp: { type: 'offer', sdp: 'v=0' },
    });
    const unpairedError = await c.waitFor('error');
    if (unpairedError.payload.code !== 'NOT_PAIRED') {
      throw new Error(`Expected NOT_PAIRED, got ${unpairedError.payload.code}`);
    }
    console.log('✓ Unpaired signaling rejected: PASS');

    b.send('verify-short-code', { shortCode: generated.payload.shortCode });
    const verified = await b.waitFor('short-code-verified');
    const established = await a.waitFor('pair-established');
    if (verified.payload.sessionId !== established.payload.sessionId) {
      throw new Error('Pairing session mismatch');
    }
    console.log('✓ One-time pairing bound both connections: PASS');

    b.send('offer', {
      sessionId: verified.payload.sessionId,
      from: idC,
      to: idA,
      sdp: { type: 'offer', sdp: 'v=forged' },
    });
    const forged = await b.waitFor('error');
    if (forged.payload.code !== 'FORBIDDEN_SOURCE') {
      throw new Error(`Expected FORBIDDEN_SOURCE, got ${forged.payload.code}`);
    }
    console.log('✓ Forged source rejected: PASS');

    a.send('peer-disconnect', {
      sessionId: verified.payload.sessionId,
      from: idA,
      to: idB,
    });
    const disconnect = await b.waitFor('peer-disconnect');
    if (disconnect.payload.sessionId !== verified.payload.sessionId) {
      throw new Error('Disconnect session mismatch');
    }
    console.log('✓ Disconnect cleanup observed by peer: PASS');
    console.log('\nAll smoke checks passed.');
  } finally {
    a.ws.close();
    b.ws.close();
    c.ws.close();
  }
}

main().catch((error) => {
  console.error('Test failed:', error.message);
  process.exit(1);
});
