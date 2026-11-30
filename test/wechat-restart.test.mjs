import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, statSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { spawnSync } from 'node:child_process';
import { FileGatewayStore } from '../packages/wechat/state-store.mjs';
import { createWeChatGateway } from '../services/relay/wechat-server.mjs';

const now = 1800000000000;
const token = 'p'.repeat(32);
const callbackToken = 'callback-secret';
const freshEvent = () => ({ version: 1, type: 'match.found', id: randomUUID(), sessionId: randomUUID(), occurredAt: now, confidence: 1 });
function callback(scene, action = 'subscribe') {
  return `<xml><ToUserName>account</ToUserName><FromUserName>user</FromUserName><CreateTime>${now / 1000}</CreateTime><MsgType>event</MsgType><Event>${action}</Event><EventKey>${action === 'subscribe' ? 'qrscene_' : ''}${scene}</EventKey></xml>`;
}
function signature() {
  const timestamp = String(now / 1000), nonce = 'restart-test';
  return new URLSearchParams({ timestamp, nonce, signature: createHash('sha1').update([callbackToken, timestamp, nonce].sort().join('')).digest('hex') });
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gamepulse-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'wechat.json');
}
async function start(t, file, client, storeOverride) {
  const store = storeOverride ?? new FileGatewayStore({ file, accountId: 'account' });
  const server = createWeChatGateway({ client, store, publisherToken: token, callbackToken, accountId: 'account', templateId: 'template', now: () => now });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); };
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    close, base, server,
    admin: (path, method = 'GET', body) => fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }),
    callback: (scene, action) => fetch(`${base}/wechat/callback?${signature()}`, { method: 'POST', body: callback(scene, action) })
  };
}

async function slowUpload(t, gateway, path, body) {
  const entered = once(gateway.server, 'request');
  let req;
  const response = new Promise((resolve, reject) => {
    req = request(gateway.base + path, { method: 'POST', headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body)
    } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
  response.catch(() => {}); // Cleanup can abort an unfinished request after a failed assertion.
  t.after(() => req.destroy());
  req.write(body.slice(0, 1));
  await entered;
  return { finish: () => { req.end(body.slice(1)); return response; } };
}

test('restart preserves pending pairing, binding, accepted delivery deduplication and explicit unbinding', async t => {
  const file = fixture(t); let scene, sends = 0;
  const client = { createPairingQr: async value => { scene = value; return { imageUrl: 'https://example.test/qr' }; }, sendTemplate: async () => { sends++; } };
  let gateway = await start(t, file, client);
  assert.equal((await gateway.admin('/v1/wechat/pairing', 'POST')).status, 201);
  await gateway.close();
  gateway = await start(t, file, client);
  assert.equal((await gateway.callback(scene)).status, 200);
  const event = freshEvent();
  assert.equal((await gateway.admin('/v1/events', 'POST', event)).status, 202);
  await gateway.close();
  gateway = await start(t, file, client);
  assert.deepEqual(await (await gateway.admin('/v1/wechat/pairing')).json(), { bound: true });
  assert.equal((await gateway.admin('/v1/events', 'POST', event)).status, 200);
  assert.equal(sends, 1);
  assert.equal((await gateway.admin('/v1/wechat/pairing', 'DELETE')).status, 200);
  await gateway.close();
  gateway = await start(t, file, client);
  assert.deepEqual(await (await gateway.admin('/v1/wechat/pairing')).json(), { bound: false });
  assert.equal((await gateway.callback(scene)).status, 200);
  assert.deepEqual(await (await gateway.admin('/v1/wechat/pairing')).json(), { bound: false });
  assert.equal((await gateway.admin('/v1/events', 'POST', freshEvent())).status, 409);
  assert.ok(!readFileSync(file, 'utf8').includes(token));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('ambiguous deliveries remain blocked after restart, while unsubscribe is durable', async t => {
  const file = fixture(t); let scene, sends = 0;
  const client = { createPairingQr: async value => { scene = value; return {}; }, sendTemplate: async () => { sends++; throw new Error('timeout'); } };
  let gateway = await start(t, file, client);
  await gateway.admin('/v1/wechat/pairing', 'POST'); await gateway.callback(scene);
  const event = freshEvent();
  assert.equal((await gateway.admin('/v1/events', 'POST', event)).status, 502);
  await gateway.close();
  gateway = await start(t, file, client);
  assert.equal((await gateway.admin('/v1/events', 'POST', event)).status, 409);
  assert.equal(sends, 1);
  assert.equal((await gateway.callback('', 'unsubscribe')).status, 200);
  await gateway.close();
  gateway = await start(t, file, client);
  assert.deepEqual(await (await gateway.admin('/v1/wechat/pairing')).json(), { bound: false });
});

test('a crash after reserving a delivery does not cause a resend', async t => {
  const file = fixture(t), event = freshEvent();
  const store = new FileGatewayStore({ file, accountId: 'account' });
  const state = store.load(); state.pairing.openId = 'user';
  state.deliveries = [[event.id, { status: 'pending', expiresAt: now + 300000 }]];
  store.save(state); store.close();
  let sends = 0;
  const gateway = await start(t, file, { sendTemplate: async () => { sends++; } });
  const response = await gateway.admin('/v1/events', 'POST', event);
  assert.equal(response.status, 409); assert.equal((await response.json()).status, 'pending'); assert.equal(sends, 0);
});

test('state corruption, wrong account, concurrent writer and public file permissions fail closed', t => {
  const file = fixture(t);
  let store = new FileGatewayStore({ file, accountId: 'account' }); store.save(store.load());
  assert.throws(() => new FileGatewayStore({ file, accountId: 'account' }), /in use/); store.close();
  assert.throws(() => new FileGatewayStore({ file, accountId: 'other' }), /mismatched/);
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644); assert.throws(() => new FileGatewayStore({ file, accountId: 'account' }), /Unsafe/); chmodSync(file, 0o600);
  }
  writeFileSync(file, '{bad-json'); assert.throws(() => new FileGatewayStore({ file, accountId: 'account' }));
});

test('failed durable reservation never contacts WeChat and marks the gateway unavailable', async t => {
  let scene, writes = 0, sends = 0;
  const store = { load: () => undefined, close() {}, save() { if (++writes === 3) throw new Error('disk full'); } };
  const gateway = await start(t, null, { createPairingQr: async value => { scene = value; return {}; }, sendTemplate: async () => { sends++; } }, store);
  await gateway.admin('/v1/wechat/pairing', 'POST'); await gateway.callback(scene);
  assert.equal((await gateway.admin('/v1/events', 'POST', freshEvent())).status, 503);
  assert.equal(sends, 0);
  assert.equal((await gateway.admin('/health')).status, 503);
});

test('existing stale and malformed locks remain untouched until manual offline cleanup', t => {
  const file = fixture(t), lock = file + '.lock';
  const store = new FileGatewayStore({ file, accountId: 'account' });
  const state = store.load(); state.pairing.openId = 'user'; store.save(state); store.close();
  const saved = readFileSync(file, 'utf8');
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  assert.equal(child.status, 0);
  // The original owner really exited; this used to trigger the unsafe stale-lock reclaim.
  for (const contents of [child.stdout, '', 'invalid-lock', String(process.pid)]) {
    writeFileSync(lock, contents, { mode: 0o600 });
    const before = statSync(lock);
    for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => new FileGatewayStore({ file, accountId: 'account' }), /manual review/);
    assert.equal(readFileSync(lock, 'utf8'), contents);
    assert.equal(statSync(lock).ino, before.ino);
    assert.equal(readFileSync(file, 'utf8'), saved);
    unlinkSync(lock); // Simulates the documented cleanup while all gateway instances are stopped.
  }
  const restored = new FileGatewayStore({ file, accountId: 'account' });
  assert.equal(restored.load().pairing.openId, 'user'); restored.close();
});

test('a latched disk failure blocks slow in-flight event and callback bodies even if later writes could succeed', { timeout: 5000 }, async t => {
  let writes = 0, sends = 0;
  const store = { load: () => ({ pairing: { openId: 'user', pending: null, lastChange: 0 }, deliveries: [] }), close() {},
    save() { if (++writes === 1) throw new Error('temporary disk failure'); }
  };
  const gateway = await start(t, null, { sendTemplate: async () => { sends++; } }, store);
  const event = await slowUpload(t, gateway, '/v1/events', JSON.stringify(freshEvent()));
  const unsubscribe = await slowUpload(t, gateway, `/wechat/callback?${signature()}`, callback('', 'unsubscribe'));
  assert.equal((await gateway.admin('/v1/events', 'POST', freshEvent())).status, 503);
  assert.equal((await gateway.admin('/health')).status, 503);
  const results = await Promise.all([event.finish(), unsubscribe.finish()]);
  for (const result of results) { assert.equal(result.status, 503); assert.match(result.body, /storage_unavailable/); }
  assert.equal(sends, 0);
  assert.equal(writes, 1); // A recovering disk must not silently clear the gateway's failure latch.
});

test('provider responses completing after a disk failure cannot report success or persist again', { timeout: 5000 }, async t => {
  let writes = 0, sends = 0, resolveQr, resolveSend, qrStarted, sendStarted;
  const qrInFlight = new Promise(resolve => { qrStarted = resolve; });
  const sendInFlight = new Promise(resolve => { sendStarted = resolve; });
  const store = { load: () => ({ pairing: { openId: 'user', pending: null, lastChange: 0 }, deliveries: [] }), close() {},
    save() { if (++writes === 3) throw new Error('temporary disk failure'); }
  };
  const gateway = await start(t, null, {
    createPairingQr: () => { qrStarted(); return new Promise(resolve => { resolveQr = resolve; }); },
    sendTemplate: () => { sends++; sendStarted(); return new Promise(resolve => { resolveSend = resolve; }); }
  }, store);
  const qrResponse = gateway.admin('/v1/wechat/pairing', 'POST'); await qrInFlight;
  const sendResponse = gateway.admin('/v1/events', 'POST', freshEvent()); await sendInFlight;
  assert.equal((await gateway.admin('/v1/wechat/pairing', 'DELETE')).status, 503);
  resolveQr({ imageUrl: 'https://example.test/qr' }); resolveSend();
  assert.equal((await qrResponse).status, 503);
  const sent = await sendResponse; assert.equal(sent.status, 503);
  assert.equal((await sent.json()).error, 'storage_unavailable_delivery_unknown');
  assert.equal(sends, 1); // This request had already reached the provider before the disk failed.
  assert.equal(writes, 3);
});
