import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Telemetry } from '../server/telemetry.js';
import { Store } from '../server/store.js';
import { createApp } from '../server/app.js';
const route = { destination: 'Home', minutes_to_arrival: 20, miles_to_arrival: 5, location: { latitude: 40, longitude: -74 } };
test('VIN updates remain scoped to the vehicle and private to administration', () => {
  const telemetry = new Telemetry();
  const vin = '5YJ3E1EA7KF000001';
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from(` ${vin.toLowerCase()} `), true);
  assert.equal(telemetry.adminSnapshot('1').vin, vin);
  assert.equal(telemetry.adminSnapshot('2').vin, null);
  assert.equal(Object.hasOwn(telemetry.snapshot('1'), 'vin'), false);
  telemetry.ingest('teslamate/cars/1/vin', Buffer.alloc(0));
  assert.equal(telemetry.adminSnapshot('1').vin, null);
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from('<invalid>'));
  assert.equal(telemetry.adminSnapshot('1').vin, null);
});
test('retained data is not live; ETA anchored to route update; clear route and stale handling', () => {
  const t = new Telemetry(); t.connected = true;
  t.ingest('teslamate/cars/1/active_route', Buffer.from(JSON.stringify(route)), true, 1000);
  assert.equal(t.snapshot('1', 2000).arrivalAt, null);
  t.ingest('teslamate/cars/1/active_route', Buffer.from(JSON.stringify(route)), false, 3000);
  assert.equal(t.snapshot('1', 5000).arrivalAt, 1203000);
  assert.equal(t.snapshot('1', 130000).arrivalAt, null);
  t.ingest('teslamate/cars/1/active_route', Buffer.from('{"error":"No active route available"}'));
  assert.equal(t.snapshot('1').route, null);
  t.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":999,"longitude":0}'));
  assert.equal(t.snapshot('1').location, null);
});
test('share token hashed, expiry enforced, revocation immediate', () => {
  const store = new Store(':memory:');
  const share = store.create('1', 'Trip', 1, 1000);
  assert.equal(store.resolve(share.token, 1001).car_id, '1');
  assert.equal(store.resolve(share.token, 3601000), undefined);
  assert.ok(!JSON.stringify(store.list()).includes(share.token));
  store.revoke(share.id); assert.equal(store.resolve(share.token, 1001), undefined); store.db.close();
});
test('admin fails closed and public sharing scopes data to the selected car', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Car one'));
  telemetry.ingest('teslamate/cars/2/display_name', Buffer.from('Private car'));
  const config = { demo: false, publicOrigin: 'https://eta.example.com' };
  const app = createApp({ telemetry, store, config });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/admin', '/admin/', '/admin/api/status', '/admin/api/shares', '/admin/api/shares/example/link', '/admin/api/connection', '/admin/api/sharing-settings', '/admin/api/viewers/events', '/admin/api/mcp/config', '/admin/api/mcp/grants', '/admin/app.js']) assert.equal((await fetch(base + path)).status, 403);
    const share = store.create('1', 'Trip', 1);
    const response = await fetch(`${base}/s/${share.token}/data`);
    const data = await response.json(); assert.equal(data.name, 'Car one'); assert.ok(!JSON.stringify(data).includes('Private car'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    store.revoke(share.id); assert.equal((await fetch(`${base}/s/${share.token}/data`)).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); store.db.close(); }
});
test('admin mutations reject cross-origin requests, then allow create and revoke', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Car'));
  const app = createApp({ telemetry, store, config: { demo: false, publicOrigin: 'https://eta.example.com' }, verifyAdmin: async () => {} });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const body = JSON.stringify({ carId: '1', label: 'Trip', hours: 1 });
    assert.equal((await fetch(base + '/admin/api/shares', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 403);
    const headers = { 'Content-Type': 'application/json', origin: 'https://eta.example.com', 'X-Requested-With': 'TeslaETA' };
    const response = await fetch(base + '/admin/api/shares', { method: 'POST', headers, body }); assert.equal(response.status, 201);
    const share = await response.json(); assert.ok(share.url.startsWith('https://eta.example.com/s/'));
    const recovered = await fetch(base + `/admin/api/shares/${share.id}/link`);
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).url, share.url);
    assert.equal((await fetch(base + `/admin/api/shares/${share.id}`, { method: 'DELETE', headers })).status, 204);
    assert.equal((await fetch(base + `/s/${share.token}/data`)).status, 404);
    assert.equal((await fetch(base + `/admin/api/shares/${share.id}/link`)).status, 404);
  } finally { await new Promise(resolve => server.close(resolve)); store.db.close(); }
});

test('external admin authentication trusts the proxy while retaining origin checks', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Car'));
  const app = createApp({ telemetry, store, config: { adminAuthMode: 'external', publicOrigin: 'https://eta.example.com', mcpEnabled: true } });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/admin')).status, 200);
    const body = JSON.stringify({ carId: '1', hours: 1 });
    assert.equal((await fetch(base + '/admin/api/shares', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 403);
    for (const headers of [
      { 'Content-Type': 'application/json', origin: 'https://eta.example.com' },
      { 'Content-Type': 'application/json', origin: 'https://eta.example.com', 'X-Requested-With': 'Wrong' },
      { 'Content-Type': 'application/json', origin: 'https://evil.example', 'X-Requested-With': 'TeslaETA' }
    ]) assert.equal((await fetch(base + '/admin/api/shares', { method: 'POST', headers, body })).status, 403);
    const headers = { 'Content-Type': 'application/json', origin: 'https://eta.example.com', 'X-Requested-With': 'TeslaETA' };
    assert.equal((await fetch(base + '/admin/api/shares', { method: 'POST', headers, body })).status, 201);

    const returnTo = '/oauth/authorize?client_id=example';
    const handoff = await fetch(`${base}/admin/mcp/authorize?return_to=${encodeURIComponent(returnTo)}&accountId=attacker`, {
      headers: { 'x-forwarded-user': 'attacker', 'cf-access-authenticated-user-email': 'attacker@example.com', 'cf-access-jwt-assertion': 'forged' },
      redirect: 'manual'
    });
    assert.equal(handoff.status, 302);
    assert.equal(handoff.headers.get('location'), returnTo);
    const identityCookie = handoff.headers.getSetCookie().find(cookie => cookie.startsWith('teslaeta_oauth_identity='));
    assert.ok(identityCookie);
    assert.match(identityCookie, /Path=\/;/);
    assert.match(identityCookie, /HttpOnly/);
    assert.match(identityCookie, /SameSite=Lax/);
    assert.match(identityCookie, /Secure/);
    const cookieValue = identityCookie.split(';')[0].split('=')[1];
    assert.ok(cookieValue.length >= 43);
    assert.ok(!cookieValue.includes('attacker') && !cookieValue.includes('proxy-admin'));
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await app.locals.mcp?.close?.();
    store.db.close();
  }
});

import { enforceReadOnly } from '../server/read-only.js';
test('admin MCP config and grants inherit admin auth and mutation origin checks', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  const config = { demo: false, publicOrigin: 'https://eta.example.com' };
  const open = createApp({ telemetry, store, config });
  const openServer = open.listen(0, '127.0.0.1'); await new Promise(resolve => openServer.once('listening', resolve));
  const openBase = `http://127.0.0.1:${openServer.address().port}`;
  try {
    assert.equal((await fetch(`${openBase}/admin/api/mcp/config`)).status, 403);
    assert.equal((await fetch(`${openBase}/admin/api/mcp/grants`)).status, 403);
  } finally { await new Promise(resolve => openServer.close(resolve)); }
  const app = createApp({ telemetry, store, config, verifyAdmin: async () => {} });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/admin/api/mcp/config`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { enabled: false, url: null });
    store.saveSharingOrigin('https://share.example.com');
    assert.deepEqual(await (await fetch(`${base}/admin/api/mcp/config`)).json(), { enabled: false, url: null });
    const grants = await fetch(`${base}/admin/api/mcp/grants`);
    assert.equal(grants.status, 200);
    assert.deepEqual(await grants.json(), []);
    const id = 'A'.repeat(43);
    assert.equal((await fetch(`${base}/admin/api/mcp/grants/${id}`, { method: 'DELETE' })).status, 403);
    const headers = { origin: 'https://eta.example.com', 'X-Requested-With': 'TeslaETA' };
    assert.equal((await fetch(`${base}/admin/api/mcp/grants/not-valid`, { method: 'DELETE', headers })).status, 400);
    assert.equal((await fetch(`${base}/admin/api/mcp/grants/${id}`, { method: 'DELETE', headers })).status, 204);
  } finally { await new Promise(resolve => server.close(resolve)); store.db.close(); }
});

test('admin MCP config reports enabled state and the admin UI guards disabled MCP access', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  const disabled = createApp({ telemetry, store, config: { demo: false, publicOrigin: 'https://eta.example.com' }, verifyAdmin: async () => {} });
  const disabledServer = disabled.listen(0, '127.0.0.1'); await new Promise(resolve => disabledServer.once('listening', resolve));
  const enabled = createApp({ telemetry, store, config: { demo: false, publicOrigin: 'https://eta.example.com', localPreview: true, mcpEnabled: true } });
  const enabledServer = enabled.listen(0, '127.0.0.1'); await new Promise(resolve => enabledServer.once('listening', resolve));
  try {
    const disabledBase = `http://127.0.0.1:${disabledServer.address().port}`;
    const enabledBase = `http://127.0.0.1:${enabledServer.address().port}`;
    assert.deepEqual(await (await fetch(`${disabledBase}/admin/api/mcp/config`)).json(), { enabled: false, url: null });
    assert.deepEqual(await (await fetch(`${enabledBase}/admin/api/mcp/config`)).json(), { enabled: true, url: 'https://eta.example.com/mcp' });

    const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    assert.match(html, /id="mcp-disabled"[^>]*>MCP is disabled\. Set MCP_ENABLED=true and restart TeslaETA to enable MCP\./);
    assert.match(html, /id="mcp-enabled-content"/);
    const adminJs = readFileSync(new URL('../public/admin.js', import.meta.url), 'utf8');
    const loadMcp = adminJs.slice(adminJs.indexOf('async function loadMcp'), adminJs.indexOf('async function revokeMcpGrant'));
    const configFetch = loadMcp.indexOf("api('mcp/config')");
    const disabledGuard = loadMcp.indexOf('if (!enabled)');
    const grantsFetch = loadMcp.indexOf("api('mcp/grants')");
    assert.ok(configFetch >= 0 && disabledGuard > configFetch && grantsFetch > disabledGuard);
    assert.match(loadMcp.slice(disabledGuard, grantsFetch), /return;/);
    assert.match(adminJs, /function renderMcpConfig\(enabled, url\)/);
    assert.match(adminJs, /\$\('mcp-disabled'\)\.hidden = enabled/);
    assert.match(adminJs, /\$\('mcp-enabled-content'\)\.hidden = !enabled/);
  } finally {
    await new Promise(resolve => disabledServer.close(resolve));
    await new Promise(resolve => enabledServer.close(resolve));
    await enabled.locals.mcp?.close?.();
    store.db.close();
  }
});

test('read-only client rejects publish, async publish, and last wills', async () => {
  const client = enforceReadOnly({ options: {} });
  assert.throws(() => client.publish('anything', 'payload'), /read-only/);
  await assert.rejects(() => client.publishAsync('anything', 'payload'), /read-only/);
  assert.throws(() => enforceReadOnly({ options: { will: { topic: 'anything' } } }), /last will/);
});

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
test('encrypted links recover after restart, expire, and migrate legacy records safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-recovery-')), path = join(dir, 'eta.sqlite');
  const now = Date.now();
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec('CREATE TABLE shares (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, car_id TEXT NOT NULL, label TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)');
    legacy.prepare('INSERT INTO shares VALUES (?, ?, ?, ?, ?, ?)').run('old', 'old-hash', '1', 'Older link', 9999999, 1000); legacy.close();
    let store = new Store(path);
    assert.equal(store.recover('old', 1001), null);
    const share = store.create('1', 'New link', 1, now);
    assert.equal(store.recover(share.id, now + 1), share.token);
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM shares').all()).includes(share.token));
    store.db.close();
    assert.ok(!readFileSync(path).includes(Buffer.from(share.token)));
    store = new Store(path);
    assert.equal(store.recover(share.id, now + 1000), share.token);
    assert.equal(store.recover(share.id, now + 3600000), null);
    store.revoke(share.id); assert.equal(store.recover(share.id, now + 1000), null);
    store.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('expired links remain removable for 24 hours, then are pruned', () => {
  const store = new Store(':memory:');
  const now = Date.now(), hour = 60 * 60 * 1000;
  try {
    const old = store.create('1', 'Old', 1, now - 25 * hour - 1);
    const boundary = store.create('1', 'Boundary', 1, now - 25 * hour);
    const recent = store.create('1', 'Recent', 1, now - 25 * hour + 1);
    const active = store.create('1', 'Active', 1, now);
    assert.equal(store.pruneExpired(now - 1), 1);
    assert.deepEqual(store.list().map(share => share.id).sort(), [boundary.id, recent.id, active.id].sort());
    assert.equal(store.pruneExpired(now), 1);
    assert.deepEqual(store.list().map(share => share.id).sort(), [recent.id, active.id].sort());
    assert.equal(store.pruneExpired(now + 1), 1);
    assert.deepEqual(store.list().map(share => share.id), [active.id]);
    assert.ok(!store.list().some(share => share.id === old.id));
  } finally { store.db.close(); }
});

test('startup removes links more than 24 hours past expiry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-prune-')), path = join(dir, 'eta.sqlite');
  const now = Date.now(), hour = 60 * 60 * 1000;
  let store;
  try {
    store = new Store(path);
    const old = store.create('1', 'Old', 1, now - 25 * hour - 1000);
    const recent = store.create('1', 'Recent', 1, now - 25 * hour + 60_000);
    store.db.close();
    store = new Store(path);
    assert.deepEqual(store.list().map(share => share.id), [recent.id]);
    assert.ok(!store.list().some(share => share.id === old.id));
  } finally { store?.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('generic sequence persists while numbered links remain active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-names-')), path = join(dir, 'eta.sqlite');
  try {
    let store = new Store(path);
    assert.equal(store.nextLinkName(), 'Link 1');
    const first = store.create('1', '', 1); assert.equal(first.label, 'Link 1');
    assert.equal(store.create('1', '   ', 1).label, 'Link 2');
    store.revoke(first.id); store.db.close();
    store = new Store(path);
    assert.equal(store.nextLinkName(), 'Link 3');
    assert.equal(store.create('1', undefined, 1).label, 'Link 3');
    assert.equal(store.create('1', 'Family', 1).label, 'Family');
    store.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('numbering resets after all generic links are revoked or expired, ignoring custom names', () => {
  const store = new Store(':memory:');
  try {
    store.create('1', 'Family', 24, 1000);
    const first = store.create('1', '', 1, 1000);
    const second = store.create('1', '', 1, 1000);
    assert.equal(first.label, 'Link 1'); assert.equal(second.label, 'Link 2');
    store.revoke(first.id);
    assert.equal(store.nextLinkName(2000), 'Link 3');
    store.revoke(second.id);
    assert.equal(store.nextLinkName(2000), 'Link 1');
    assert.equal(store.create('1', '', 1, 2000).label, 'Link 1');
    assert.equal(store.create('1', '', 1, 3602000).label, 'Link 1');
    assert.equal(store.create('1', '', 1, 3602001).label, 'Link 2');
  } finally { store.db.close(); }
});


function rawRequest(base, path, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('external admin rejects noncanonical admin paths before routing while canonical routes still work', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Car'));
  const app = createApp({ telemetry, store, config: { adminAuthMode: 'external', publicOrigin: 'https://eta.example.com', mcpEnabled: true } });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify({ carId: '1', hours: 1 });
  try {
    const noncanonical = [
      '/ADMIN', '/Admin', '/ADMIN/', '/ADMIN/api/status', '/Admin/mcp/authorize?return_to=%2Foauth%2Fauthorize',
      '/ADMIN/app.js', '/%41DMIN/api/status', '/%61dmin/api/status', '/admin%2fapi%2fstatus',
      '//admin/api/status', '/admin//api/status', '/ADMIN/api/shares'
    ];
    for (const path of noncanonical) {
      const response = await fetch(base + path, { redirect: 'manual' });
      assert.ok([400, 403, 404].includes(response.status), `${path} returned ${response.status}`);
      assert.equal(response.headers.getSetCookie?.().length || 0, 0, `${path} set cookies`);
      assert.equal(response.headers.get('location'), null, `${path} redirected`);
      assert.match(response.headers.get('content-type') || '', /application\/json/, path);
      assert.ok(!(await response.text()).includes('<!DOCTYPE html>'), path);
    }
    const malformed = await rawRequest(base, '/%E0%A4%A', { headers: { Host: `127.0.0.1:${server.address().port}` } });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.headers.location, undefined);
    assert.equal(malformed.headers['set-cookie'], undefined);
    assert.ok(!malformed.body.includes('<!DOCTYPE html>'));
    const post = await fetch(base + '/Admin/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: 'https://eta.example.com', 'X-Requested-With': 'TeslaETA' },
      body
    });
    assert.equal(post.status, 403);
    assert.equal(store.list().length, 0);

    for (const path of ['/admin', '/admin/', '/admin/api/status', '/admin/api/mcp/config', '/admin/app.js']) {
      assert.equal((await fetch(base + path)).status, 200, path);
    }
    const handoff = await fetch(`${base}/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}`, { redirect: 'manual' });
    assert.equal(handoff.status, 302);
    assert.ok(handoff.headers.getSetCookie().some(cookie => cookie.startsWith('teslaeta_oauth_identity=')));
  } finally { await new Promise(resolve => server.close(resolve)); store.db.close(); }
});

test('local preview rejects non-loopback Host headers and cross-origin mutations while allowing loopback UI requests', async () => {
  const telemetry = new Telemetry(), store = new Store(':memory:');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Car'));
  const app = createApp({ telemetry, store, config: { localPreview: true, publicOrigin: 'http://localhost:3001' } });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ carId: '1', hours: 1 });
  try {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`, `::1:${port}`, 'localhost']) {
      const response = await rawRequest(base, '/healthz', { headers: { Host: host } });
      assert.equal(response.status, 200, host);
    }
    for (const host of [`evil.example`, `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `localhost.evil.example`, '127.0.0.2', 'localhost:0', 'localhost:65536', 'localhost:abc', '[::2]', 'localhost.']) {
      for (const path of ['/healthz', '/admin']) {
        const response = await rawRequest(base, path, { headers: { Host: host } });
        assert.equal(response.status, 403, `${host} ${path}`);
        assert.equal(response.headers.location, undefined);
        assert.equal(response.headers['set-cookie'], undefined);
        assert.ok(!response.body.includes('<!DOCTYPE html>'), `${host} ${path}`);
      }
    }
    const spoofedWrite = await rawRequest(base, '/admin/api/shares', {
      method: 'POST', headers: { Host: 'evil.example', 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body
    });
    assert.equal(spoofedWrite.status, 403);
    assert.equal(store.list().length, 0);

    const sameOriginHeaders = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` };
    assert.equal((await rawRequest(base, '/admin/api/shares', { method: 'POST', headers: sameOriginHeaders, body })).status, 201);
    const localhostPort = `http://localhost:${port}`;
    assert.equal((await rawRequest(base, '/admin/api/shares', { method: 'POST', headers: { ...sameOriginHeaders, Host: `localhost:${port}`, Origin: localhostPort }, body })).status, 201);
    assert.equal((await rawRequest(base, '/admin/api/shares', { method: 'POST', headers: { ...sameOriginHeaders, Origin: 'http://localhost:3001' }, body })).status, 201);
    assert.equal((await rawRequest(base, '/admin/api/shares', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 201);
    const before = store.list().length;
    for (const origin of ['http://evil.example', `http://127.0.0.1:${port + 1}`, `https://127.0.0.1:${port}`, 'null', 'not-an-origin']) {
      const response = await rawRequest(base, '/admin/api/shares', { method: 'POST', headers: { ...sameOriginHeaders, Origin: origin }, body });
      assert.equal(response.status, 403, origin);
    }
    assert.equal(store.list().length, before);
    const deleteCrossOrigin = await rawRequest(base, `/admin/api/shares/${store.list()[0].id}`, {
      method: 'DELETE', headers: { Origin: 'http://evil.example' }
    });
    assert.equal(deleteCrossOrigin.status, 403);
  } finally { await new Promise(resolve => server.close(resolve)); store.db.close(); }
});
