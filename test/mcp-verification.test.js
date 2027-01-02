import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import { Store } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { Viewers } from '../server/viewers.js';
import { createShareService, ShareServiceError, MAX_ACTIVE_SHARES, MAX_RETAINED_SHARES } from '../server/share-service.js';
import { createMcpHttpHandler, createMcpMiddleware, MCP_MAX_REQUEST_BODY_BYTES, MCP_SCOPES } from '../server/mcp.js';
import { createApp } from '../server/app.js';

const VIN_ONE = '5YJ3E1EA7KF000001';
const VIN_TWO = '5YJ3E1EA7KF000002';
const MODERN_VERSION = '2026-07-28';
const ALL_SCOPES = Object.values(MCP_SCOPES);

const TOKEN_ALL = 'secret-access-all-token';
const TOKEN_VEHICLES = 'secret-access-vehicles-token';
const TOKEN_SHARES_READ = 'secret-access-shares-read-token';
const TOKEN_SHARES_CREATE = 'secret-access-shares-create-token';
const TOKEN_READ_ONLY = 'secret-access-read-only-token';
const TOKEN_UPPERCASE = 'secret-access-uppercase-token';
const TOKEN_NONE = 'secret-access-none-token';
const TOKEN_WRONG_RESOURCE = 'secret-access-wrong-resource-token';
const TOKEN_EXPIRED = 'secret-access-expired-token';

function authInfo(token, scopes, overrides = {}) {
  return {
    token, clientId: 'test-client', scopes,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL('https://eta.example.com/mcp'),
    ...overrides
  };
}

function createServiceFixture({ savedOrigin = 'https://share.example.com' } = {}) {
  const store = new Store(':memory:'), telemetry = new Telemetry(), viewers = new Viewers();
  if (savedOrigin) store.saveSharingOrigin(savedOrigin);
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from(VIN_ONE));
  telemetry.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":40.7128,"longitude":-74.006}'));
  telemetry.ingest('teslamate/cars/2/vin', Buffer.from(VIN_TWO));
  telemetry.ingest('teslamate/cars/2/location', Buffer.from('{"latitude":34.0522,"longitude":-118.2437}'));
  const shareService = createShareService({
    store, telemetry, viewers,
    sharingOrigin: () => store.sharingOrigin() || 'https://admin.example.com'
  });
  return { store, telemetry, viewers, shareService };
}

async function createFixture({ savedOrigin = 'https://share.example.com', publicOrigin = 'https://admin.example.com', onError: customOnError, parsedBody = false } = {}) {
  const store = new Store(':memory:'), telemetry = new Telemetry(), viewers = new Viewers();
  if (savedOrigin) store.saveSharingOrigin(savedOrigin);
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from(VIN_ONE));
  telemetry.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":40.7128,"longitude":-74.006}'));
  telemetry.ingest('teslamate/cars/2/vin', Buffer.from(VIN_TWO));
  telemetry.ingest('teslamate/cars/2/location', Buffer.from('{"latitude":34.0522,"longitude":-118.2437}'));
  const shareService = createShareService({ store, telemetry, viewers, sharingOrigin: () => store.sharingOrigin() || publicOrigin });
  const tokens = new Map([
    [TOKEN_ALL, authInfo(TOKEN_ALL, ALL_SCOPES)],
    [TOKEN_VEHICLES, authInfo(TOKEN_VEHICLES, [MCP_SCOPES.vehiclesRead])],
    [TOKEN_SHARES_READ, authInfo(TOKEN_SHARES_READ, [MCP_SCOPES.sharesRead])],
    [TOKEN_SHARES_CREATE, authInfo(TOKEN_SHARES_CREATE, [MCP_SCOPES.sharesCreate])],
    [TOKEN_READ_ONLY, authInfo(TOKEN_READ_ONLY, [MCP_SCOPES.vehiclesRead, MCP_SCOPES.sharesRead])],
    [TOKEN_UPPERCASE, authInfo(TOKEN_UPPERCASE, ALL_SCOPES.map(scope => scope.toUpperCase()))],
    [TOKEN_NONE, authInfo(TOKEN_NONE, [])],
    [TOKEN_WRONG_RESOURCE, authInfo(TOKEN_WRONG_RESOURCE, ALL_SCOPES, { resource: new URL('https://other.example.com/mcp') })],
    [TOKEN_EXPIRED, authInfo(TOKEN_EXPIRED, ALL_SCOPES, { expiresAt: Math.floor(Date.now() / 1000) - 60 })]
  ]);
  const onError = [];
  const reportError = customOnError ?? (error => onError.push(error));
  const mcp = createMcpMiddleware({ shareService, onError: reportError });
  const app = express();
  const bearerAuth = requireBearerAuth({
    verifier: { async verifyAccessToken(token) {
      const info = tokens.get(token);
      if (!info) throw new Error('Unknown token');
      return info;
    } },
    expectedResource: new URL('https://eta.example.com/mcp')
  });
  if (parsedBody) {
    app.use(express.json());
    app.all('/mcp', bearerAuth, mcp);
  } else {
    app.all('/mcp', bearerAuth, mcp);
    app.use(express.json());
  }
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    store, telemetry, viewers, shareService, base, onError, tokens, mcp,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await mcp.close();
      store.db.close();
    }
  };
}

async function parseMcpResponse(response) {
  const type = response.headers.get('content-type') || '';
  let message;
  if (type.includes('application/json')) {
    const text = await response.text();
    message = text ? JSON.parse(text) : '';
  } else if (type.includes('text/event-stream')) {
    const text = await response.text();
    const messages = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data) messages.push(JSON.parse(data));
    }
    message = messages.find(entry => entry && ('result' in entry || 'error' in entry)) ?? messages.at(-1);
  } else {
    message = await response.text();
  }
  return { status: response.status, statusText: response.statusText, headers: response.headers, message };
}

async function send(fixture, { token = TOKEN_ALL, method = 'POST', headers = {}, body, raw } = {}) {
  const hasBody = raw !== undefined || body !== undefined;
  const response = await fetch(`${fixture.base}/mcp`, {
    method,
    headers: {
      Accept: 'application/json, text/event-stream',
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return parseMcpResponse(response);
}

async function sendBatch(fixture, token, body) {
  const response = await fetch(`${fixture.base}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
  const type = response.headers.get('content-type') || '';
  const messages = [];
  if (type.includes('application/json')) {
    const text = await response.text();
    const value = text ? JSON.parse(text) : '';
    if (Array.isArray(value)) messages.push(...value);
    else messages.push(value);
  } else if (type.includes('text/event-stream')) {
    const text = await response.text();
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    }
  }
  return { status: response.status, headers: response.headers, messages };
}

function quotedText(value) {
  return JSON.stringify(String(value)).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function legacy(fixture, token, method, params) {
  return send(fixture, { token, body: { jsonrpc: '2.0', id: 1, method, ...(params !== undefined ? { params } : {}) } });
}

function legacyTool(fixture, token, name, args = {}) {
  return legacy(fixture, token, 'tools/call', { name, arguments: args });
}

function modernBody(method, params = {}) {
  return {
    jsonrpc: '2.0', id: 1, method,
    params: {
      ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} }
    }
  };
}

function modern(fixture, token, method, params = {}) {
  const headers = { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': method };
  if (typeof params.name === 'string') headers['Mcp-Name'] = params.name;
  return send(fixture, { token, headers, body: modernBody(method, params) });
}

function assertNoSecrets(value, secrets) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!serialized.includes(secret), `response leaked ${secret}`);
  for (const key of ['token_hash', 'encrypted_token', 'vin', 'location']) assert.ok(!serialized.includes(`"${key}"`), `response exposed ${key}`);
}

function assertNoSensitiveResponse(response, secrets) {
  const headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join('\n');
  const body = typeof response.message === 'string' ? response.message : JSON.stringify(response.message);
  for (const secret of secrets) {
    assert.ok(!headers.includes(secret), `headers leaked ${secret}`);
    assert.ok(!body.includes(secret), `response leaked ${secret}`);
    assert.ok(!String(response.statusText || '').includes(secret), `status text leaked ${secret}`);
  }
}

test('createShare rejects malformed durationMinutes instead of coercing values', () => {
  const { store, shareService } = createServiceFixture();
  const now = 1_700_000_000_000;
  try {
    for (const durationMinutes of [true, '1', '60', [1], [60], { valueOf: () => 60 }, NaN, Infinity, null, undefined, 1.5, 0, -1]) {
      assert.throws(
        () => shareService.createShare({ carId: '1', durationMinutes }, now),
        error => error instanceof ShareServiceError && error.status === 400,
        `accepted ${String(durationMinutes)}`
      );
    }
    assert.equal(store.list().length, 0);
  } finally { store.db.close(); }
});

test('listShares omits URLs for active links whose token recovery fails', () => {
  const { store, shareService } = createServiceFixture();
  const now = 1_700_000_000_000;
  try {
    const good = shareService.createShare({ carId: '1', label: 'Good', durationMinutes: 60 }, now);
    const corrupt = store.create('1', 'Corrupt', 1, now);
    store.db.prepare('UPDATE shares SET encrypted_token = ? WHERE id = ?').run('not-valid-ciphertext', corrupt.id);
    const tampered = store.create('1', 'Tampered', 1, now);
    store.db.prepare('UPDATE shares SET token_hash = ? WHERE id = ?').run('deadbeef', tampered.id);

    const rows = shareService.listShares({ now });
    assert.deepEqual(rows.map(row => row.id).sort(), [good.id, corrupt.id, tampered.id].sort());
    assert.equal(rows.find(row => row.id === good.id).url, good.url);
    for (const id of [corrupt.id, tampered.id]) {
      const row = rows.find(entry => entry.id === id);
      assert.equal(row.status, 'active');
      assert.equal(Object.hasOwn(row, 'url'), false);
      assert.equal(Object.hasOwn(row, 'encrypted_token'), false);
      assert.equal(Object.hasOwn(row, 'token_hash'), false);
    }
  } finally { store.db.close(); }
});

test('getShareLink treats unrecoverable links as unavailable', () => {
  const { store, shareService } = createServiceFixture();
  const now = 1_700_000_000_000;
  try {
    const corrupt = store.create('1', 'Corrupt', 1, now);
    store.db.prepare('UPDATE shares SET encrypted_token = ? WHERE id = ?').run('not-valid-ciphertext', corrupt.id);
    const tampered = store.create('1', 'Tampered', 1, now);
    store.db.prepare('UPDATE shares SET token_hash = ? WHERE id = ?').run('deadbeef', tampered.id);
    const empty = store.create('1', 'Empty', 1, now);
    store.db.prepare('UPDATE shares SET encrypted_token = NULL WHERE id = ?').run(empty.id);

    for (const id of [corrupt.id, tampered.id, empty.id]) {
      assert.doesNotThrow(() => assert.equal(shareService.getShareLink(id, now), null));
    }
  } finally { store.db.close(); }
});

test('MCP create_share enforces minute boundaries and rejects malformed inputs', async () => {
  const fixture = await createFixture();
  try {
    for (const minutes of [1, 10080]) {
      const response = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', durationMinutes: minutes });
      assert.equal(response.status, 200);
      const result = response.message.result;
      assert.notEqual(result.isError, true);
      const share = result.structuredContent;
      assert.equal(share.expiresAt - share.createdAt, minutes * 60000);
      const row = fixture.store.list().find(entry => entry.id === share.id);
      assert.equal(row.expires_at, share.expiresAt);
      assert.equal(share.url, `https://share.example.com/s/${fixture.store.recover(share.id, share.createdAt)}`);
      assertNoSecrets(result, [VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437']);
    }

    const before = fixture.store.list().length;
    const invalid = [
      { carId: '1', durationMinutes: 0.5 },
      { carId: '1', durationMinutes: 10080.5 },
      { carId: '1', durationMinutes: -1 },
      { carId: '1', durationMinutes: null },
      { carId: '1', durationMinutes: '60' },
      { carId: '1', durationMinutes: true },
      { carId: '1', durationMinutes: [] },
      { carId: '1', durationMinutes: {} },
      { carId: '1', label: 'x'.repeat(101) },
      { carId: '1', label: 5 },
      { carId: '1', label: null },
      { carId: '1', label: [] },
      { carId: 1 },
      { carId: null }
    ];
    for (const args of invalid) {
      const response = await legacyTool(fixture, TOKEN_ALL, 'create_share', args);
      assert.equal(response.status, 200, JSON.stringify(args));
      assert.equal(response.message.result.isError, true, JSON.stringify(args));
    }
    const rawInfinity = await send(fixture, {
      token: TOKEN_ALL,
      raw: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_share","arguments":{"carId":"1","durationMinutes":1e999}}}'
    });
    assert.equal(rawInfinity.status, 200);
    assert.equal(rawInfinity.message.result.isError, true);
    assert.match(rawInfinity.message.result.content[0].text, /durationMinutes/);
    assert.equal(fixture.store.list().length, before);

    for (const args of [[], 'x', 3, null]) {
      const response = await legacyTool(fixture, TOKEN_ALL, 'create_share', args);
      assert.equal(response.status, 200, JSON.stringify(args));
      assert.ok(response.message.error, JSON.stringify(args));
      assert.equal(response.message.error.code, -32602);
    }
    assert.equal(fixture.store.list().length, before);
  } finally { await fixture.close(); }
});

test('MCP serves stateless legacy and modern requests and rejects mismatched headers', async () => {
  const fixture = await createFixture();
  try {
    const initialized = await legacy(fixture, TOKEN_ALL, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' }
    });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.headers.get('mcp-session-id'), null);
    assert.equal(initialized.message.result.serverInfo.name, 'TeslaETA');
    assert.equal(initialized.message.result.serverInfo.version, '1.0.0');
    assert.equal(initialized.message.result.protocolVersion, '2025-11-25');

    const notification = await send(fixture, { token: TOKEN_ALL, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(notification.status, 202);
    assert.equal(notification.message, '');

    for (const response of [
      await legacy(fixture, TOKEN_ALL, 'tools/list'),
      await modern(fixture, TOKEN_ALL, 'tools/list')
    ]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('mcp-session-id'), null);
      assert.deepEqual(response.message.result.tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);
    }

    for (const method of ['GET', 'DELETE']) {
      const response = await send(fixture, { token: TOKEN_ALL, method });
      assert.equal(response.status, 405, method);
      assert.equal(response.message.error.code, -32000);
      assert.match(response.message.error.message, /Method not allowed/);
    }

    const missingVersion = await send(fixture, { token: TOKEN_ALL, body: modernBody('tools/list') });
    assert.equal(missingVersion.status, 400);
    assert.equal(missingVersion.message.error.code, -32020);
    assert.match(missingVersion.message.error.message, /MCP-Protocol-Version/);

    const nameMismatch = await send(fixture, {
      token: TOKEN_ALL,
      headers: { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'list_vehicles' },
      body: modernBody('tools/call', { name: 'create_share', arguments: { carId: '1' } })
    });
    assert.equal(nameMismatch.status, 400);
    assert.equal(nameMismatch.message.error.code, -32020);
    assert.match(nameMismatch.message.error.message, /Mcp-Name/);
    assert.equal(fixture.store.list().length, 0);

    const methodMismatch = await send(fixture, {
      token: TOKEN_ALL,
      headers: { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': 'tools/list' },
      body: modernBody('tools/call', { name: 'create_share', arguments: { carId: '1' } })
    });
    assert.equal(methodMismatch.status, 400);
    assert.equal(methodMismatch.message.error.code, -32020);
    assert.equal(fixture.store.list().length, 0);

    const badContentType = await send(fixture, { token: TOKEN_ALL, raw: '{}', headers: { 'Content-Type': 'text/plain' } });
    assert.equal(badContentType.status, 415);
    assert.equal(badContentType.message.error.code, -32000);
    assertNoSensitiveResponse(nameMismatch, [VIN_ONE, VIN_TWO]);
  } finally { await fixture.close(); }
});

test('MCP enforces authInfo resources and scopes and handles missing authentication safely', async () => {
  const fixture = await createFixture();
  const request = (name, args = {}) => new Request('https://eta.example.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  });
  try {
    const wrongResource = await legacyTool(fixture, TOKEN_WRONG_RESOURCE, 'list_vehicles');
    assert.equal(wrongResource.status, 401);
    assert.equal(wrongResource.message.error, 'invalid_token');
    assert.match(wrongResource.headers.get('www-authenticate'), /error="invalid_token"/);
    assert.match(wrongResource.headers.get('www-authenticate'), /Token was not issued for this resource/);
    assertNoSensitiveResponse(wrongResource, [TOKEN_WRONG_RESOURCE]);

    const expired = await legacyTool(fixture, TOKEN_EXPIRED, 'list_vehicles');
    assert.equal(expired.status, 401);
    assert.equal(expired.message.error, 'invalid_token');
    assert.match(expired.headers.get('www-authenticate'), /Token has expired/);
    assertNoSensitiveResponse(expired, [TOKEN_EXPIRED]);

    const missingAuth = await send(fixture, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_vehicles', arguments: {} } } });
    assert.equal(missingAuth.status, 401);
    assert.equal(missingAuth.message.error, 'invalid_token');
    assertNoSensitiveResponse(missingAuth, [TOKEN_ALL, TOKEN_WRONG_RESOURCE]);

    const noScopes = await legacyTool(fixture, TOKEN_NONE, 'list_vehicles');
    assert.equal(noScopes.status, 403);
    assert.equal(noScopes.message.error, 'insufficient_scope');
    assert.match(noScopes.headers.get('www-authenticate'), /error="insufficient_scope"/);
    assert.match(noScopes.headers.get('www-authenticate'), /scope="vehicles:read"/);
    assert.match(noScopes.headers.get('www-authenticate'), /resource_metadata="https:\/\/eta\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
    assertNoSensitiveResponse(noScopes, [TOKEN_NONE]);

    const uppercaseScopes = await legacyTool(fixture, TOKEN_UPPERCASE, 'list_vehicles');
    assert.equal(uppercaseScopes.status, 403);
    assert.equal(uppercaseScopes.message.error, 'insufficient_scope');

    const readOnlyVehicles = await legacyTool(fixture, TOKEN_READ_ONLY, 'list_vehicles');
    assert.equal(readOnlyVehicles.status, 200);
    assert.notEqual(readOnlyVehicles.message.result.isError, true);
    const readOnlyShares = await legacyTool(fixture, TOKEN_READ_ONLY, 'list_shares');
    assert.equal(readOnlyShares.status, 200);
    assert.notEqual(readOnlyShares.message.result.isError, true);
    const readOnlyCreate = await legacyTool(fixture, TOKEN_READ_ONLY, 'create_share', { carId: '1' });
    assert.equal(readOnlyCreate.status, 403);
    assert.equal(readOnlyCreate.message.error, 'insufficient_scope');
    assert.match(readOnlyCreate.headers.get('www-authenticate'), /scope="shares:create"/);
    assert.equal(fixture.store.list().length, 0);

    const createOnlyRead = await legacyTool(fixture, TOKEN_SHARES_CREATE, 'list_shares');
    assert.equal(createOnlyRead.status, 403);
    assert.match(createOnlyRead.headers.get('www-authenticate'), /scope="shares:read"/);
    const createOnlyCreate = await legacyTool(fixture, TOKEN_SHARES_CREATE, 'create_share', { carId: '1' });
    assert.equal(createOnlyCreate.status, 200);
    assert.notEqual(createOnlyCreate.message.result.isError, true);

    const beforeDirect = fixture.store.list().length;
    const handlerNoAuth = await parseMcpResponse(await fixture.mcp.handler.fetch(request('create_share', { carId: '1' })));
    assert.equal(handlerNoAuth.status, 200);
    assert.equal(handlerNoAuth.message.result.isError, true);
    assert.match(handlerNoAuth.message.result.content[0].text, /Authentication is required/);
    assert.equal(fixture.store.list().length, beforeDirect);

    const badScopes = await parseMcpResponse(await fixture.mcp.handler.fetch(request('list_vehicles'), {
      authInfo: { token: TOKEN_VEHICLES, clientId: 'direct', scopes: null, expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: new URL('https://eta.example.com/mcp') }
    }));
    assert.equal(badScopes.status, 403);
    assert.match(badScopes.headers.get('www-authenticate'), /scope="vehicles:read"/);
    assertNoSensitiveResponse(badScopes, [TOKEN_VEHICLES]);
  } finally { await fixture.close(); }
});

test('MCP create_share preserves special and unicode labels within existing length limits', async () => {
  const fixture = await createFixture();
  try {
    const labels = [
      ['   ', 'Link 1'],
      ['😀'.repeat(50), '😀'.repeat(50)],
      ['中文 🚗 <b>x</b> "quote" \\ slash', '中文 🚗 <b>x</b> "quote" \\ slash'],
      ['line1\nline2\tمرحبا 🚗', 'line1\nline2\tمرحبا 🚗'],
      ['  padded  ', 'padded'],
      ['a'.repeat(100), 'a'.repeat(100)]
    ];
    for (const [label, expected] of labels) {
      const response = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label, durationMinutes: 60 });
      assert.equal(response.status, 200, JSON.stringify(label));
      assert.notEqual(response.message.result.isError, true, JSON.stringify(label));
      const share = response.message.result.structuredContent;
      assert.equal(share.label, expected);
      const row = fixture.store.list().find(entry => entry.id === share.id);
      assert.equal(row.label, expected);
      const lines = response.message.result.content[0].text.split('\n');
      assert.equal(lines.length, 2, JSON.stringify(label));
      assert.ok(lines[0].startsWith(`Created sharing link ${quotedText(expected)} for ${quotedText('Roadster')}: `), lines[0]);
      assert.match(lines[1], /read-only.*cannot control the vehicle/i);
      assert.ok(!lines[0].includes('<b>'));
      assertNoSecrets(response.message.result, [VIN_ONE, VIN_TWO, '40.7128', '-74.006']);
    }

    const before = fixture.store.list().length;
    for (const label of ['😀'.repeat(50) + 'a', 'x'.repeat(101)]) {
      const response = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label });
      assert.equal(response.status, 200);
      assert.equal(response.message.result.isError, true);
      assert.match(response.message.result.content[0].text, /100 characters/);
    }
    assert.equal(fixture.store.list().length, before);
  } finally { await fixture.close(); }
});

test('MCP responses exclude vehicle secrets, other-car data, token hashes, and encrypted tokens', async () => {
  const fixture = await createFixture();
  try {
    const createdOne = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: 'Car one', durationMinutes: 60 });
    const createdTwo = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '2', label: 'Car two', durationMinutes: 60 });
    const shareOne = createdOne.message.result.structuredContent;
    const shareTwo = createdTwo.message.result.structuredContent;
    assert.equal(shareOne.vehicle.name, 'Roadster');
    assert.equal(shareTwo.vehicle.name, 'Tesla 2');
    assert.ok(!JSON.stringify(createdOne.message.result).includes('Tesla 2'));
    assert.ok(!JSON.stringify(createdTwo.message.result).includes('Roadster'));
    assert.ok(!JSON.stringify(createdOne.message.result).includes(shareTwo.url.split('/s/')[1]));
    assert.ok(!JSON.stringify(createdTwo.message.result).includes(shareOne.url.split('/s/')[1]));
    assert.ok(!JSON.stringify(createdOne.message.result).includes('"token"'));
    assert.ok(!JSON.stringify(createdTwo.message.result).includes('"token"'));

    const shareRows = fixture.store.db.prepare('SELECT token_hash, encrypted_token FROM shares ORDER BY created_at').all();
    assert.equal(shareRows.length, 2);
    assert.ok(shareRows.every(row => row.token_hash && row.encrypted_token));
    const sensitive = [
      VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437',
      ...shareRows.map(row => row.token_hash),
      ...shareRows.map(row => row.encrypted_token),
      shareOne.url.split('/s/')[1],
      shareTwo.url.split('/s/')[1]
    ];

    const vehicles = await legacyTool(fixture, TOKEN_ALL, 'list_vehicles');
    assert.equal(vehicles.status, 200);
    assert.deepEqual(vehicles.message.result.structuredContent, {
      vehicles: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }]
    });
    assertNoSecrets(vehicles.message.result, sensitive.filter(secret => !shareOne.url.includes(secret) && !shareTwo.url.includes(secret)));
    assert.ok(!JSON.stringify(vehicles.message.result).includes('"token"'));
    assert.ok(!JSON.stringify(vehicles.message.result).includes('"car_id"'));

    const listed = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    assert.equal(listed.status, 200);
    const shares = listed.message.result.structuredContent.shares;
    assert.equal(shares.length, 2);
    assert.equal(shares.find(share => share.id === shareOne.id).url, shareOne.url);
    assert.equal(shares.find(share => share.id === shareTwo.id).url, shareTwo.url);
    assert.equal(shares.find(share => share.id === shareOne.id).vehicleName, 'Roadster');
    assert.equal(shares.find(share => share.id === shareTwo.id).vehicleName, 'Tesla 2');
    const secretValuesWithoutExpectedUrls = [
      VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437',
      ...shareRows.map(row => row.token_hash),
      ...shareRows.map(row => row.encrypted_token)
    ];
    assertNoSecrets(listed.message.result, secretValuesWithoutExpectedUrls);
    for (const forbidden of ['"token"', '"token_hash"', '"encrypted_token"', '"vin"', '"location"', '"recoverable"', '"car_id"', '"created_at"', '"expires_at"']) {
      assert.ok(!JSON.stringify(listed.message.result).includes(forbidden), `list_shares exposed ${forbidden}`);
    }
    for (const share of shares) {
      assert.deepEqual(Object.keys(share).sort(), ['activeViewerCount', 'carId', 'createdAt', 'expiresAt', 'id', 'label', 'status', 'url', 'vehicleName']);
    }
    assertNoSensitiveResponse(createdOne, [VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437']);
    assertNoSensitiveResponse(listed, secretValuesWithoutExpectedUrls);
  } finally { await fixture.close(); }
});

test('MCP list_shares counts active viewer tabs and hides expired, old, revoked, and legacy tokens', async () => {
  const fixture = await createFixture();
  const leaves = [];
  try {
    const now = Date.now();
    const active = fixture.shareService.createShare({ carId: '1', label: 'Active', durationMinutes: 60 }, now);
    const other = fixture.shareService.createShare({ carId: '2', label: 'Other', durationMinutes: 60 }, now);
    const legacyShare = fixture.store.create('1', 'Legacy', 1, now);
    fixture.store.db.prepare('UPDATE shares SET encrypted_token = NULL WHERE id = ?').run(legacyShare.id);
    const recent = fixture.store.create('1', 'Recent', 1, now - 2 * 3600000);
    const old = fixture.store.create('1', 'Old', 1, now - 26 * 3600000);
    const revoked = fixture.shareService.createShare({ carId: '1', label: 'Revoked', durationMinutes: 60 }, now);
    const revokedToken = revoked.url.split('/s/')[1];
    assert.ok(fixture.store.revoke(revoked.id));

    leaves.push(fixture.viewers.join(active.id), fixture.viewers.join(active.id), fixture.viewers.join(other.id), fixture.viewers.join(legacyShare.id));
    const listed = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    assert.equal(listed.status, 200);
    const result = listed.message.result;
    const shares = result.structuredContent.shares;
    assert.deepEqual(shares.map(share => share.id).sort(), [active.id, other.id, legacyShare.id].sort());
    assert.equal(shares.find(share => share.id === active.id).activeViewerCount, 2);
    assert.equal(shares.find(share => share.id === other.id).activeViewerCount, 1);
    assert.equal(shares.find(share => share.id === legacyShare.id).activeViewerCount, 1);
    assert.equal(shares.find(share => share.id === active.id).url, active.url);
    assert.equal(shares.find(share => share.id === other.id).url, other.url);
    assert.equal(Object.hasOwn(shares.find(share => share.id === legacyShare.id), 'url'), false);
    assert.match(result.content[0].text, /URL unavailable/);
    assert.match(result.content[0].text, /active viewer tabs/);
    const serialized = JSON.stringify(result);
    for (const secret of [recent.token, old.token, revokedToken]) assert.ok(!serialized.includes(secret));

    const leaveOne = leaves[0];
    leaveOne();
    leaveOne();
    const afterOneLeave = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    assert.equal(afterOneLeave.message.result.structuredContent.shares.find(share => share.id === active.id).activeViewerCount, 1);
    leaves[1]();
    leaves[2]();
    const afterMoreLeaves = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    assert.equal(afterMoreLeaves.message.result.structuredContent.shares.find(share => share.id === active.id).activeViewerCount, 0);
    assert.equal(afterMoreLeaves.message.result.structuredContent.shares.find(share => share.id === other.id).activeViewerCount, 0);
    assert.equal(afterMoreLeaves.message.result.structuredContent.shares.find(share => share.id === legacyShare.id).activeViewerCount, 1);
    leaves[3]();
    const afterAllLeaves = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    assert.equal(afterAllLeaves.message.result.structuredContent.shares.find(share => share.id === legacyShare.id).activeViewerCount, 0);

    fixture.store.saveSharingOrigin('https://new.example.com');
    const relocated = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    const activeToken = active.url.split('/s/')[1];
    const otherToken = other.url.split('/s/')[1];
    assert.equal(relocated.message.result.structuredContent.shares.find(share => share.id === active.id).url, `https://new.example.com/s/${activeToken}`);
    assert.equal(relocated.message.result.structuredContent.shares.find(share => share.id === other.id).url, `https://new.example.com/s/${otherToken}`);

    const withExpired = await legacyTool(fixture, TOKEN_ALL, 'list_shares', { includeExpired: true });
    const allShares = withExpired.message.result.structuredContent.shares;
    assert.deepEqual(allShares.map(share => share.id).sort(), [active.id, other.id, legacyShare.id, recent.id].sort());
    const recentRow = allShares.find(share => share.id === recent.id);
    assert.equal(recentRow.status, 'expired');
    assert.equal(Object.hasOwn(recentRow, 'url'), false);
    assert.ok(!allShares.some(share => share.id === old.id || share.id === revoked.id));
    assert.ok(!JSON.stringify(withExpired.message.result).includes(recent.token));
    assert.ok(!JSON.stringify(withExpired.message.result).includes(revokedToken));
    assertNoSecrets(withExpired.message.result, [VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437']);
  } finally {
    for (const leave of leaves) leave();
    await fixture.close();
  }
});

test('MCP exposes no revocation or expiry mutation tools and leaves shares intact', async () => {
  const fixture = await createFixture();
  try {
    const created = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: 'Keep', durationMinutes: 60 });
    const share = created.message.result.structuredContent;
    const token = fixture.store.recover(share.id);
    assert.ok(token);

    for (const name of ['revoke_share', 'delete_share', 'update_share_expiration', 'restore_share']) {
      const response = await legacyTool(fixture, TOKEN_ALL, name, { id: share.id, expiresAt: Date.now() + 3600000, hours: 1 });
      assert.equal(response.status, 200);
      assert.ok(response.message.error);
      assert.match(response.message.error.message, new RegExp(name));
      assert.equal(fixture.store.recover(share.id), token);
    }
    const modernAttempt = await modern(fixture, TOKEN_ALL, 'tools/call', { name: 'revoke_share', arguments: { id: share.id } });
    assert.equal(modernAttempt.status, 200);
    assert.ok(modernAttempt.message.error);
    assert.match(modernAttempt.message.error.message, /revoke_share/);
    assert.equal(fixture.store.recover(share.id), token);

    const listed = await legacyTool(fixture, TOKEN_SHARES_READ, 'list_shares');
    assert.ok(listed.message.result.structuredContent.shares.some(entry => entry.id === share.id));
  } finally { await fixture.close(); }
});

test('share expiry boundaries, 24h retention, restoration, and snapshot time are deterministic', () => {
  const { store, shareService } = createServiceFixture();
  const now = 1_700_000_000_000;
  try {
    const minute = shareService.createShare({ carId: '1', label: 'Minute', durationMinutes: 1 }, now);
    const week = shareService.createShare({ carId: '1', label: 'Week', durationMinutes: 10080 }, now);
    assert.equal(minute.expiresAt, now + 60000);
    assert.equal(store.list().find(row => row.id === minute.id).expires_at, minute.expiresAt);
    assert.equal(week.expiresAt, now + 7 * 86400000);
    assert.equal(store.recover(week.id, now + 7 * 86400000 - 1), week.url.split('/s/')[1]);
    assert.equal(store.recover(week.id, now + 7 * 86400000), null);

    const minuteToken = minute.url.split('/s/')[1];
    assert.equal(store.recover(minute.id, now + 59999), minuteToken);
    assert.ok(store.resolve(minuteToken, now + 59999));
    assert.equal(store.recover(minute.id, now + 60000), null);
    assert.equal(store.resolve(minuteToken, now + 60000), undefined);
    assert.equal(shareService.getShareLink(minute.id, now + 59999), minute.url);
    assert.equal(shareService.getShareLink(minute.id, now + 60000), null);

    const activeAtBoundary = shareService.listShares({ now: now + 59999 });
    assert.equal(activeAtBoundary.find(row => row.id === minute.id).status, 'active');
    assert.equal(activeAtBoundary.find(row => row.id === minute.id).url, minute.url);
    const atExpiry = shareService.listShares({ now: now + 60000 });
    assert.ok(!atExpiry.some(row => row.id === minute.id));
    const expired = shareService.listShares({ includeExpired: true, now: now + 60000 });
    const expiredMinute = expired.find(row => row.id === minute.id);
    assert.equal(expiredMinute.status, 'expired');
    assert.equal(Object.hasOwn(expiredMinute, 'url'), false);
    assert.ok(!JSON.stringify(expiredMinute).includes(minuteToken));
    assert.ok(expired.some(row => row.id === week.id && row.status === 'active'));

    const cutoff = now + 60000 - 24 * 3600000;
    const insideCutoff = store.create('1', 'Inside cutoff', 1, cutoff + 1 - 3600000);
    const atCutoff = store.create('1', 'At cutoff', 1, cutoff - 3600000);
    const boundaryList = shareService.listShares({ includeExpired: true, now: now + 60000 });
    assert.ok(boundaryList.some(row => row.id === insideCutoff.id));
    assert.ok(!boundaryList.some(row => row.id === atCutoff.id));

    const restored = shareService.updateShareExpiration(minute.id, { hours: 1 }, now + 60000);
    assert.deepEqual(restored, { id: minute.id, expiresAt: now + 60000 + 3600000, restored: true });
    assert.ok(shareService.getShareLink(minute.id, now + 60000));
    assert.equal(shareService.updateShareExpiration(atCutoff.id, { hours: 1 }, now + 60000), null);
    assert.equal(shareService.updateShareExpiration(insideCutoff.id, { hours: 1 }, now + 60000).restored, true);

    const realNow = Date.now;
    // Explicit snapshot times must win over the wall clock while listing.
    Date.now = () => now;
    try {
      const snapshot = shareService.listShares({ now: now + 1000 }).find(row => row.id === week.id);
      assert.equal(snapshot.status, 'active');
      assert.equal(snapshot.url, week.url);
      const weekBeforeExpiry = shareService.listShares({ now: week.expiresAt - 1 }).find(row => row.id === week.id);
      assert.equal(weekBeforeExpiry.status, 'active');
      assert.equal(weekBeforeExpiry.url, week.url);
      const weekAtExpiry = shareService.listShares({ includeExpired: true, now: week.expiresAt }).find(row => row.id === week.id);
      assert.equal(weekAtExpiry.status, 'expired');
      assert.equal(Object.hasOwn(weekAtExpiry, 'url'), false);
      assert.equal(shareService.getShareLink(week.id, week.expiresAt - 1), week.url);
      assert.equal(shareService.getShareLink(week.id, week.expiresAt), null);
    } finally {
      Date.now = realNow;
    }
  } finally { store.db.close(); }
});

test('share service keeps admin-compatible shapes for create, list, update, link, and revoke', () => {
  const { store, shareService } = createServiceFixture();
  const now = 1_700_000_000_000;
  try {
    const created = shareService.createShare({ carId: '1', label: 'Admin shape', hours: 1 }, now);
    assert.deepEqual(Object.keys(created).sort(), ['carId', 'createdAt', 'expiresAt', 'id', 'label', 'token', 'url']);
    assert.equal(created.carId, '1');
    assert.equal(created.createdAt, now);
    assert.equal(created.expiresAt, now + 3600000);
    assert.equal(created.url, `https://share.example.com/s/${created.token}`);
    assert.equal(store.recover(created.id, now), created.token);

    const explicit = shareService.createShare({ carId: '1', label: 'Explicit', hours: 5, expiresAt: now + 2 * 3600000 }, now);
    assert.equal(explicit.expiresAt, now + 2 * 3600000);

    const row = shareService.listShares({ now }).find(entry => entry.id === created.id);
    assert.deepEqual(Object.keys(row).sort(), ['car_id', 'created_at', 'expires_at', 'id', 'label', 'recoverable', 'status', 'url', 'vehicleName', 'viewers']);
    assert.equal(row.car_id, '1');
    assert.equal(row.url, created.url);
    assert.equal(row.recoverable, true);
    assert.equal(shareService.getShareLink(created.id, now), created.url);

    const patched = shareService.updateShareExpiration(created.id, { expiresAt: now + 3 * 3600000 }, now);
    assert.deepEqual(patched, { id: created.id, expiresAt: now + 3 * 3600000, restored: false });
    assert.throws(() => shareService.updateShareExpiration(created.id, { hours: 0 }, now), error => error instanceof ShareServiceError && error.status === 400);
    assert.throws(() => shareService.updateShareExpiration(created.id, { hours: 169 }, now), error => error instanceof ShareServiceError && error.status === 400);
    assert.equal(shareService.updateShareExpiration('missing', { hours: 1 }, now), null);
    assert.equal(shareService.getShareLink('missing', now), null);

    const revoked = shareService.revokeShare(created.id);
    assert.equal(revoked.id, created.id);
    assert.equal(shareService.getShareLink(created.id, now), null);
    assert.equal(store.recover(created.id, now), null);
    assert.equal(shareService.updateShareExpiration(created.id, { hours: 1 }, now), null);
    assert.equal(shareService.revokeShare(created.id), undefined);
    assert.ok(!shareService.listShares({ now }).some(entry => entry.id === created.id));

    const before = store.list().length;
    for (const input of [
      null, [], 'x',
      { carId: '1', label: 'x'.repeat(101), hours: 1 },
      { carId: '1', hours: 0 }, { carId: '1', hours: 169 },
      { carId: '1', expiresAt: now - 1 }, { carId: '9', hours: 1 }
    ]) {
      assert.throws(
        () => shareService.createShare(input, now),
        error => error instanceof ShareServiceError && error.status === 400,
        JSON.stringify(input)
      );
    }
    assert.equal(store.list().length, before);
  } finally { store.db.close(); }
});

test('MCP maps service failures to safe tool errors, reports once, and survives throwing onError callbacks', async () => {
  const fixture = await createFixture();
  try {
    const originalListVehicles = fixture.shareService.listVehicles;
    const underlyingSecret = `${VIN_ONE} private-failure-token`;
    fixture.shareService.listVehicles = () => { throw new Error(underlyingSecret); };
    try {
      const failed = await legacyTool(fixture, TOKEN_ALL, 'list_vehicles');
      assert.equal(failed.status, 200);
      assert.equal(failed.message.result.isError, true);
      assert.equal(failed.message.result.content[0].text, 'Unable to complete the request.');
      assert.equal(fixture.onError.length, 1);
      assert.ok(fixture.onError[0] instanceof Error);
      assert.ok(fixture.onError[0].message.includes(underlyingSecret));
      assertNoSensitiveResponse(failed, [VIN_ONE, 'private-failure-token']);
    } finally { fixture.shareService.listVehicles = originalListVehicles; }

    const originalCreate = fixture.shareService.createShare;
    fixture.shareService.createShare = () => { throw new ShareServiceError('Safe validation failure.', 400); };
    try {
      const expected = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1' });
      assert.equal(expected.status, 200);
      assert.equal(expected.message.result.isError, true);
      assert.equal(expected.message.result.content[0].text, 'Safe validation failure.');
      assert.equal(fixture.onError.length, 1);
    } finally { fixture.shareService.createShare = originalCreate; }

    const throwingFixture = await createFixture({ onError: () => { throw new Error('callback broken'); } });
    try {
      throwingFixture.shareService.listShares = () => { throw new Error('private failure'); };
      const response = await legacyTool(throwingFixture, TOKEN_ALL, 'list_shares');
      assert.equal(response.status, 200);
      assert.equal(response.message.result.isError, true);
      assert.equal(response.message.result.content[0].text, 'Unable to complete the request.');
      assertNoSensitiveResponse(response, [VIN_ONE, VIN_TWO, 'private failure']);
    } finally { await throwingFixture.close(); }
  } finally { await fixture.close(); }
});

test('MCP middleware supports parsed request bodies when mounted after express.json', async () => {
  const fixture = await createFixture({ parsedBody: true });
  try {
    const listed = await legacy(fixture, TOKEN_ALL, 'tools/list');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.message.result.tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);
    const created = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: 'Parsed body', durationMinutes: 60 });
    assert.equal(created.status, 200);
    assert.equal(created.message.result.structuredContent.label, 'Parsed body');
  } finally { await fixture.close(); }
});

test('MCP human text JSON-quotes untrusted vehicle names and labels without changing structuredContent', async () => {
  const fixture = await createFixture();
  const maliciousName = 'Road\nster <b>x</b> "quote"';
  const maliciousLabel = 'Trip\n- [active] Forged <script>\t\u0001';
  try {
    fixture.telemetry.ingest('teslamate/cars/1/display_name', Buffer.from(maliciousName));

    const vehicles = await legacyTool(fixture, TOKEN_ALL, 'list_vehicles');
    assert.equal(vehicles.status, 200);
    const vehicleResult = vehicles.message.result;
    assert.deepEqual(vehicleResult.structuredContent.vehicles[0], { id: '1', name: maliciousName });
    const vehicleText = vehicleResult.content[0].text;
    assert.equal(vehicleText.split('\n').length, 2);
    assert.ok(vehicleText.includes(`${quotedText(maliciousName)} (${quotedText('1')})`), vehicleText);
    assert.ok(!vehicleText.includes('<b>'));
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(vehicleText));

    const created = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: maliciousLabel, durationMinutes: 60 });
    assert.equal(created.status, 200);
    const createResult = created.message.result;
    assert.equal(createResult.structuredContent.label, maliciousLabel);
    assert.equal(createResult.structuredContent.vehicle.name, maliciousName);
    const createText = createResult.content[0].text;
    assert.equal(createText.split('\n').length, 2);
    assert.ok(createText.startsWith(`Created sharing link ${quotedText(maliciousLabel)} for ${quotedText(maliciousName)}: `), createText);
    assert.ok(!createText.includes('<script>'));

    const listed = await legacyTool(fixture, TOKEN_ALL, 'list_shares');
    assert.equal(listed.status, 200);
    const listResult = listed.message.result;
    assert.equal(listResult.structuredContent.shares[0].label, maliciousLabel);
    assert.equal(listResult.structuredContent.shares[0].vehicleName, maliciousName);
    const listText = listResult.content[0].text;
    assert.equal(listText.split('\n').length, 1);
    assert.ok(listText.includes(quotedText(maliciousLabel)), listText);
    assert.ok(listText.includes(quotedText(maliciousName)), listText);
    assert.ok(!listText.includes('<script>'));
  } finally { await fixture.close(); }
});

test('MCP enforces the active share cap and JSON-RPC batches cannot bypass it', async () => {
  const fixture = await createFixture();
  const now = Date.now();
  try {
    fixture.store.create('1', 'Seed', 1, now);
    const batch = Array.from({ length: 100 }, (_, i) => ({
      jsonrpc: '2.0', id: i + 1, method: 'tools/call',
      params: { name: 'create_share', arguments: { carId: '1', label: `Batch ${i}`, durationMinutes: 60 } }
    }));
    const batched = await sendBatch(fixture, TOKEN_ALL, batch);
    assert.equal(batched.status, 200);
    const responses = batched.messages.filter(message => message && ('result' in message || 'error' in message));
    assert.equal(responses.length, 100);
    const successes = responses.filter(message => message.result && message.result.isError !== true);
    const failures = responses.filter(message => message.result?.isError === true);
    assert.equal(successes.length, MAX_ACTIVE_SHARES - 1);
    assert.equal(failures.length, 1);
    assert.match(failures[0].result.content[0].text, /maximum of 100 active/i);
    assert.equal(fixture.store.list().length, MAX_ACTIVE_SHARES);

    const tooLarge = await sendBatch(fixture, TOKEN_ALL, [...batch, { jsonrpc: '2.0', id: 101, method: 'tools/list' }]);
    assert.equal(tooLarge.status, 400);
    const tooLargeResponse = tooLarge.messages.find(message => message && 'error' in message);
    assert.equal(tooLargeResponse.error.code, -32600);
    assert.match(tooLargeResponse.error.message, /Batch must not exceed 100/i);
    assert.equal(fixture.store.list().length, MAX_ACTIVE_SHARES);

    const direct = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: 'Direct over cap', durationMinutes: 60 });
    assert.equal(direct.status, 200);
    assert.equal(direct.message.result.isError, true);
    assert.match(direct.message.result.content[0].text, /maximum of 100 active/i);
    assert.equal(fixture.store.list().length, MAX_ACTIVE_SHARES);

    const revoked = fixture.store.list()[0];
    assert.ok(fixture.shareService.revokeShare(revoked.id));
    const allowed = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: 'After revoke', durationMinutes: 60 });
    assert.notEqual(allowed.message.result.isError, true);
    assert.equal(fixture.store.list().length, MAX_ACTIVE_SHARES);
  } finally { await fixture.close(); }
});

test('MCP create_share returns a safe tool error at the retained row cap', async () => {
  const fixture = await createFixture();
  const now = Date.now();
  try {
    for (let i = 0; i < MAX_RETAINED_SHARES; i++) {
      if (i < 50) fixture.store.create('1', `Active ${i}`, 1, now);
      else fixture.store.create('1', `Expired ${i}`, 1, now - 2 * 3600000);
    }
    assert.equal(fixture.store.list().length, MAX_RETAINED_SHARES);
    const response = await legacyTool(fixture, TOKEN_ALL, 'create_share', { carId: '1', label: 'Over retained', durationMinutes: 60 });
    assert.equal(response.status, 200);
    assert.equal(response.message.result.isError, true);
    assert.match(response.message.result.content[0].text, /maximum of 500 retained/i);
    assert.equal(fixture.store.list().length, MAX_RETAINED_SHARES);
  } finally { await fixture.close(); }
});

test('admin share route returns 409 at the shared active cap and keeps the admin create shape', async () => {
  const store = new Store(':memory:'), telemetry = new Telemetry();
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  const app = createApp({ telemetry, store, config: { publicOrigin: 'https://eta.example.com', localPreview: true } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const now = Date.now();
    const seeds = [];
    for (let i = 0; i < MAX_ACTIVE_SHARES; i++) seeds.push(store.create('1', `Seed ${i}`, 1, now));
    const headers = { 'Content-Type': 'application/json' };
    const denied = await fetch(`${base}/admin/api/shares`, {
      method: 'POST', headers, body: JSON.stringify({ carId: '1', label: 'Over cap', hours: 1 })
    });
    assert.equal(denied.status, 409);
    assert.match((await denied.json()).error, /maximum of 100 active/i);
    assert.equal(store.list().length, MAX_ACTIVE_SHARES);

    assert.ok(store.revoke(seeds[0].id));
    const createdRes = await fetch(`${base}/admin/api/shares`, {
      method: 'POST', headers, body: JSON.stringify({ carId: '1', label: 'Admin shape', hours: 1 })
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    assert.deepEqual(Object.keys(created).sort(), ['carId', 'createdAt', 'expiresAt', 'id', 'label', 'token', 'url']);
    assert.equal(created.label, 'Admin shape');
    assert.ok(created.url.startsWith('https://eta.example.com/s/'));
    assert.equal(store.list().length, MAX_ACTIVE_SHARES);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  }
});

test('MCP raw request bodies allow the exact 128 KiB boundary and reject larger bodies', async () => {
  const fixture = await createFixture();
  try {
    assert.equal(MCP_MAX_REQUEST_BODY_BYTES, 128 * 1024);
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const exact = payload + ' '.repeat(MCP_MAX_REQUEST_BODY_BYTES - Buffer.byteLength(payload));
    assert.equal(Buffer.byteLength(exact), MCP_MAX_REQUEST_BODY_BYTES);
    const accepted = await send(fixture, { token: TOKEN_ALL, raw: exact });
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.message.result.tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);

    const over = exact + ' ';
    assert.equal(Buffer.byteLength(over), MCP_MAX_REQUEST_BODY_BYTES + 1);
    const rejected = await send(fixture, { token: TOKEN_ALL, raw: over });
    assert.equal(rejected.status, 413);
    assert.match(rejected.headers.get('content-type') || '', /application\/json/);
    assert.equal(rejected.message.error.code, -32000);
    assert.match(rejected.message.error.message, /Payload Too Large/);
    assert.match(rejected.message.error.message, new RegExp(String(MCP_MAX_REQUEST_BODY_BYTES)));

    const direct = await parseMcpResponse(await fixture.mcp.handler.fetch(new Request('https://eta.example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: over
    }), { authInfo: fixture.tokens.get(TOKEN_ALL) }));
    assert.equal(direct.status, 413);
    assert.equal(direct.message.error.code, -32000);
    assert.match(direct.message.error.message, /Payload Too Large/);
    assert.match(direct.message.error.message, new RegExp(String(MCP_MAX_REQUEST_BODY_BYTES)));

    const malformed = await send(fixture, { token: TOKEN_ALL, raw: '{"secret":"private",' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.message.error.code, -32700);
    assert.ok(!JSON.stringify(malformed.message).includes('private'));
    for (const method of ['GET', 'DELETE']) {
      const response = await send(fixture, { token: TOKEN_ALL, method });
      assert.equal(response.status, 405, method);
      assert.match(response.message.error.message, /Method not allowed/);
    }
  } finally { await fixture.close(); }
});

test('MCP middleware validates options and closes idempotently', async () => {
  assert.throws(() => createMcpHttpHandler(), /shareService is required/);
  assert.throws(() => createMcpMiddleware(), /shareService is required/);

  const fixture = await createFixture();
  try {
    const before = await legacy(fixture, TOKEN_ALL, 'tools/list');
    assert.equal(before.status, 200);
    const firstClose = fixture.mcp.close();
    const secondClose = fixture.mcp.close();
    assert.equal(typeof firstClose?.then, 'function');
    assert.equal(typeof secondClose?.then, 'function');
    await Promise.all([firstClose, secondClose]);

    const after = await legacy(fixture, TOKEN_ALL, 'tools/list');
    assert.equal(after.status, 500);
    assert.deepEqual(after.message, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    assert.equal(fixture.onError.length, 1);
    assert.match(fixture.onError[0].message, /closed/i);
    assertNoSensitiveResponse(after, [VIN_ONE, VIN_TWO, '40.7128', '-74.006']);

    const afterAgain = await legacy(fixture, TOKEN_ALL, 'tools/list');
    assert.equal(afterAgain.status, 500);
    assert.equal(fixture.onError.length, 2);
    await fixture.mcp.close();
  } finally { await fixture.close(); }
});
