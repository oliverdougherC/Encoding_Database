import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';

process.env.DATABASE_URL ||= 'postgresql://app:app@localhost:5432/benchmarks?schema=public';
process.env.INGEST_MODE = 'signed';
process.env.INGEST_HMAC_SECRET = 'test-signed-secret';
process.env.SKIP_SERVER_START = '1';

const { app } = await import('../dist/index.js');
const CAN_BIND_LOOPBACK = await new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '127.0.0.1', () => probe.close(() => resolve(true)));
});

test('signed mode rejects tokens and accepts only a valid HMAC', async (t) => {
  if (!CAN_BIND_LOOPBACK) return t.skip('Loopback listen is unavailable in this runtime');
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const tokenResponse = await fetch(`${baseUrl}/submit-token`);
    const { token } = await tokenResponse.json();
    const tokenOnly = await fetch(`${baseUrl}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ingest-token': token },
      body: '{}',
    });
    assert.equal(tokenOnly.status, 401);

    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', process.env.INGEST_HMAC_SECRET)
      .update(`${timestamp}.`).update('{}').digest('hex');
    const signed = await fetch(`${baseUrl}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': signature },
      body: '{}',
    });
    assert.equal(signed.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HMAC replay protection binds digest bytes, rejects malformed hex, and covers future timestamps', async (t) => {
  if (!CAN_BIND_LOOPBACK) return t.skip('Loopback listen is unavailable in this runtime');
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const timestamp = String(Math.floor(now / 1000) + 290);
    const body = '{"replayRegression":true}';
    const signature = crypto.createHmac('sha256', process.env.INGEST_HMAC_SECRET)
      .update(`${timestamp}.`).update(body).digest('hex');
    const post = sig => fetch(`${baseUrl}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': sig }, body,
    });
    const malformed = await post(`${signature}zz`);
    assert.equal(malformed.status, 401, 'non-hex suffix must not be silently discarded');
    assert.equal((await post(signature)).status, 400, 'valid signature reaches payload validation');
    const uppercase = await post(signature.toUpperCase());
    assert.equal(uppercase.status, 409, 'hex spelling must not create a fresh replay key');
    assert.equal((await uppercase.json()).error, 'replay_detected');
    now += 301_000;
    const lateReplay = await post(signature);
    assert.equal(lateReplay.status, 409, 'retain replay key for the entire allowed timestamp window');
  } finally {
    Date.now = originalNow;
    await new Promise(resolve => server.close(resolve));
  }
});
