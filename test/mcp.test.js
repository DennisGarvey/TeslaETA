import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import { Store } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { Viewers } from '../server/viewers.js';
import { createShareService } from '../server/share-service.js';
import { createMcpMiddleware, MCP_SCOPES } from '../server/mcp.js';

const VIN_ONE = '5YJ3E1EA7KF000001';
const VIN_TWO = '5YJ3E1EA7KF000002';
const MODERN_VERSION = '2026-07-28';
const ALL_SCOPES = Object.values(MCP_SCOPES);

function authInfo(token, scopes) {
  return {
    token, clientId: 'test-client', scopes,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL('https://eta.example.com/mcp')
  };
}

async function createFixture({ savedOrigin = 'https://share.example.com', publicOrigin = 'https://admin.example.com' } = {}) {
  const store = new Store(':memory:'), telemetry = new Telemetry(), viewers = new Viewers();
  if (savedOrigin) store.saveSharingOrigin(savedOrigin);
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from(VIN_ONE));
  telemetry.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":40.7128,"longitude":-74.006}'));
  telemetry.ingest('teslamate/cars/2/vin', Buffer.from(VIN_TWO));
  telemetry.ingest('teslamate/cars/2/location', Buffer.from('{"latitude":34.0522,"longitude":-118.2437}'));
  const shareService = createShareService({ store, telemetry, viewers, sharingOrigin: () => store.sharingOrigin() || publicOrigin });
  const tokens = new Map([
    ['all', authInfo('all', ALL_SCOPES)],
    ['vehicles', authInfo('vehicles', [MCP_SCOPES.vehiclesRead])],
    ['shares-read', authInfo('shares-read', [MCP_SCOPES.sharesRead])],
    ['shares-create', authInfo('shares-create', [MCP_SCOPES.sharesCreate])],
    ['none', authInfo('none', [])]
  ]);
  const onError = [];
  const mcp = createMcpMiddleware({ shareService, onError: error => onError.push(error) });
  const app = express();
  app.all('/mcp', requireBearerAuth({
    verifier: { async verifyAccessToken(token) {
      const info = tokens.get(token);
      if (!info) throw new Error('Unknown token');
      return info;
    } },
    expectedResource: new URL('https://eta.example.com/mcp')
  }), mcp);
  app.use(express.json());
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    store, telemetry, viewers, shareService, base, onError,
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
  if (type.includes('application/json')) {
    return { status: response.status, headers: response.headers, message: await response.json() };
  }
  if (type.includes('text/event-stream')) {
    const text = await response.text();
    const messages = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data) messages.push(JSON.parse(data));
    }
    return { status: response.status, headers: response.headers, message: messages.find(message => message && ('result' in message || 'error' in message)) ?? messages.at(-1) };
  }
  return { status: response.status, headers: response.headers, message: await response.text() };
}

async function send(fixture, { token = 'all', method = 'POST', headers = {}, body } = {}) {
  const response = await fetch(`${fixture.base}/mcp`, {
    method,
    headers: {
      Accept: 'application/json, text/event-stream',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return parseMcpResponse(response);
}

function legacy(fixture, token, method, params) {
  return send(fixture, { token, body: { jsonrpc: '2.0', id: 1, method, ...(params !== undefined ? { params } : {}) } });
}

function legacyTool(fixture, token, name, args = {}) {
  return legacy(fixture, token, 'tools/call', { name, arguments: args });
}

function modern(fixture, token, method, params = {}) {
  const headers = { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': method };
  if (typeof params.name === 'string') headers['Mcp-Name'] = params.name;
  return send(fixture, {
    token, headers,
    body: {
      jsonrpc: '2.0', id: 1, method,
      params: {
        ...params,
        _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} }
      }
    }
  });
}

function assertNoSecrets(value, secrets) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!serialized.includes(secret), `response leaked ${secret}`);
  for (const key of ['token_hash', 'encrypted_token', 'vin', 'location']) assert.ok(!serialized.includes(`"${key}"`), `response exposed ${key}`);
}

test('MCP lists only the four scoped tools for legacy and modern clients', async () => {
  const fixture = await createFixture();
  try {
    const initialized = await legacy(fixture, 'all', 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' }
    });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.message.result.serverInfo.name, 'TeslaETA');
    assert.ok(initialized.message.result.capabilities.tools);

    for (const response of [
      await legacy(fixture, 'all', 'tools/list'),
      await modern(fixture, 'all', 'tools/list')
    ]) {
      assert.equal(response.status, 200);
      const tools = response.message.result.tools;
      assert.deepEqual(tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);
      const create = tools.find(tool => tool.name === 'create_share');
      const identify = tools.find(tool => tool.name === 'identify_vehicle');
      const listVehicles = tools.find(tool => tool.name === 'list_vehicles');
      const listShares = tools.find(tool => tool.name === 'list_shares');
      assert.equal(create.annotations.readOnlyHint, false);
      assert.equal(create.annotations.idempotentHint, false);
      assert.equal(identify.annotations.readOnlyHint, true);
      assert.equal(identify.annotations.destructiveHint, false);
      assert.equal(identify.annotations.idempotentHint, true);
      assert.equal(identify.annotations.openWorldHint, false);
      assert.equal(identify.title, 'Identify vehicle');
      assert.equal(listVehicles.annotations.readOnlyHint, true);
      assert.equal(listShares.annotations.readOnlyHint, true);
      assert.deepEqual(Object.keys(create.inputSchema.properties).sort(), ['carId', 'durationMinutes', 'label']);
      assert.equal(create.inputSchema.properties.label.maxLength, 100);
      assert.equal(create.inputSchema.properties.durationMinutes.default, 240);
      assert.equal(create.inputSchema.properties.durationMinutes.minimum, 1);
      assert.equal(create.inputSchema.properties.durationMinutes.maximum, 10080);
      assert.deepEqual(create.inputSchema.required, ['carId']);
      assert.ok(create.description.includes('shares:create'));
      assert.ok(identify.description.includes('vehicles:read'));
      assert.ok(listVehicles.description.includes('vehicles:read'));
      assert.ok(listShares.description.includes('shares:read'));
      assert.match(listShares.description, /active viewer tabs/i);
      assert.deepEqual(Object.keys(identify.inputSchema.properties).sort(), [
        'destinationLatitude', 'destinationLongitude', 'latitude', 'longitude'
      ]);
      assert.deepEqual(identify.inputSchema.required, ['latitude', 'longitude']);
      assert.equal(identify.inputSchema.properties.latitude.minimum, -90);
      assert.equal(identify.inputSchema.properties.latitude.maximum, 90);
      assert.equal(identify.inputSchema.properties.longitude.minimum, -180);
      assert.equal(identify.inputSchema.properties.longitude.maximum, 180);
      assert.equal(identify.inputSchema.properties.destinationLatitude.minimum, -90);
      assert.equal(identify.inputSchema.properties.destinationLatitude.maximum, 90);
      assert.equal(identify.inputSchema.properties.destinationLongitude.minimum, -180);
      assert.equal(identify.inputSchema.properties.destinationLongitude.maximum, 180);
      assert.equal(Object.hasOwn(identify.inputSchema.properties, 'accuracy'), false);
      assert.ok(Array.isArray(identify.outputSchema.oneOf));
    }
    assert.equal(fixture.onError.length, 0);
  } finally { await fixture.close(); }
});

test('list_vehicles returns minimal vehicle data and requires vehicles:read', async () => {
  const fixture = await createFixture();
  try {
    const response = await legacyTool(fixture, 'all', 'list_vehicles');
    assert.equal(response.status, 200);
    assert.notEqual(response.message.result.isError, true);
    assert.deepEqual(response.message.result.structuredContent, {
      vehicles: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }]
    });
    assert.match(response.message.result.content[0].text, /"Roadster" \("1"\)/);
    assert.match(response.message.result.content[0].text, /"Tesla 2" \("2"\)/);
    assertNoSecrets(response.message.result, [VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437']);

    const modernResponse = await modern(fixture, 'vehicles', 'tools/call', { name: 'list_vehicles', arguments: {} });
    assert.equal(modernResponse.status, 200);
    assert.deepEqual(modernResponse.message.result.structuredContent.vehicles, [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }]);

    const denied = await legacyTool(fixture, 'shares-read', 'list_vehicles');
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('www-authenticate'), /error="insufficient_scope"/);
    assert.match(denied.headers.get('www-authenticate'), /scope="vehicles:read"/);
    assert.equal(denied.message.error, 'insufficient_scope');
  } finally { await fixture.close(); }
});

test('create_share uses defaults, sharing origin, validation, and strips tokens from structured output', async () => {
  const fixture = await createFixture();
  try {
    const created = await legacyTool(fixture, 'all', 'create_share', { carId: '1' });
    assert.equal(created.status, 200);
    const result = created.message.result;
    assert.notEqual(result.isError, true);
    const share = result.structuredContent;
    assert.deepEqual(Object.keys(share).sort(), ['createdAt', 'expiresAt', 'id', 'label', 'url', 'vehicle']);
    assert.equal(share.label, 'Link 1');
    assert.deepEqual(share.vehicle, { id: '1', name: 'Roadster' });
    assert.ok(Number.isSafeInteger(share.createdAt));
    assert.equal(share.expiresAt - share.createdAt, 240 * 60000);
    assert.equal(share.url, `https://share.example.com/s/${share.url.split('/s/')[1]}`);
    assert.equal(fixture.store.recover(share.id), share.url.split('/s/')[1]);
    assert.match(result.content[0].text, /read-only.*cannot control the vehicle.*expires/i);
    assert.ok(!Object.hasOwn(share, 'token'));
    assertNoSecrets(result, [VIN_ONE, VIN_TWO, '40.7128', '-74.006', 'Tesla 2']);
    assert.ok(!JSON.stringify(result).includes('"token"'));
    assert.ok(!JSON.stringify(result).includes('"car_id"'));
    assert.ok(!JSON.stringify(result).includes('"created_at"'));

    const custom = await legacyTool(fixture, 'shares-create', 'create_share', { carId: '1', label: '  Weekend trip  ', durationMinutes: 90 });
    assert.equal(custom.status, 200);
    const customShare = custom.message.result.structuredContent;
    assert.equal(customShare.label, 'Weekend trip');
    assert.equal(customShare.expiresAt - customShare.createdAt, 90 * 60000);

    const before = fixture.store.list().length;
    const invalid = [
      [{ carId: 'missing' }, /Choose a vehicle/],
      [{}, /carId|Choose a vehicle/],
      [{ carId: '1', label: 'x'.repeat(101) }, /100 characters/],
      [{ carId: '1', label: 7 }, /label/i],
      [{ carId: '1', durationMinutes: 0 }, /at least 1 minute/],
      [{ carId: '1', durationMinutes: 10081 }, /7 days/],
      [{ carId: '1', durationMinutes: 1.5 }, /integer|int/i]
    ];
    for (const [args, pattern] of invalid) {
      const failed = await legacyTool(fixture, 'all', 'create_share', args);
      assert.equal(failed.status, 200, JSON.stringify(args));
      assert.equal(failed.message.result.isError, true, JSON.stringify(args));
      assert.match(failed.message.result.content[0].text, pattern, JSON.stringify(args));
    }
    assert.equal(fixture.store.list().length, before);

    const denied = await legacyTool(fixture, 'shares-read', 'create_share', { carId: '1' });
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('www-authenticate'), /scope="shares:create"/);
    assert.equal(fixture.store.list().length, before);
  } finally { await fixture.close(); }
});

test('list_shares reports active and recently expired links, viewer tabs, and scoped URLs', async () => {
  const fixture = await createFixture();
  let leaveOne, leaveTwo, leaveLegacy;
  try {
    const now = Date.now();
    const active = fixture.shareService.createShare({ carId: '1', label: 'Active', durationMinutes: 60 }, now);
    const legacyShare = fixture.store.create('1', 'Legacy', 1, now);
    fixture.store.db.prepare('UPDATE shares SET encrypted_token = NULL WHERE id = ?').run(legacyShare.id);
    const otherCar = fixture.shareService.createShare({ carId: '2', label: 'Other car', durationMinutes: 60 }, now);
    const recent = fixture.store.create('1', 'Recent', 1, now - 2 * 3600000);
    const old = fixture.store.create('1', 'Old', 1, now - 26 * 3600000);
    leaveOne = fixture.viewers.join(active.id);
    leaveTwo = fixture.viewers.join(active.id);
    leaveLegacy = fixture.viewers.join(legacyShare.id);

    const response = await legacyTool(fixture, 'shares-read', 'list_shares');
    assert.equal(response.status, 200);
    const result = response.message.result;
    assert.notEqual(result.isError, true);
    const shares = result.structuredContent.shares;
    assert.deepEqual(shares.map(share => share.id).sort(), [active.id, legacyShare.id, otherCar.id].sort());
    for (const share of shares) {
      assert.deepEqual(Object.keys(share).sort(), Object.hasOwn(share, 'url')
        ? ['activeViewerCount', 'carId', 'createdAt', 'expiresAt', 'id', 'label', 'status', 'url', 'vehicleName']
        : ['activeViewerCount', 'carId', 'createdAt', 'expiresAt', 'id', 'label', 'status', 'vehicleName']);
      assert.equal(share.status, 'active');
    }
    const activeRow = shares.find(share => share.id === active.id);
    assert.equal(activeRow.url, active.url);
    assert.equal(activeRow.vehicleName, 'Roadster');
    assert.equal(activeRow.activeViewerCount, 2);
    assert.equal(activeRow.carId, '1');
    const legacyRow = shares.find(share => share.id === legacyShare.id);
    assert.equal(Object.hasOwn(legacyRow, 'url'), false);
    assert.equal(legacyRow.activeViewerCount, 1);
    const otherRow = shares.find(share => share.id === otherCar.id);
    assert.equal(otherRow.vehicleName, 'Tesla 2');
    assert.equal(otherRow.carId, '2');
    assert.match(result.content[0].text, /active viewer tabs/);
    assertNoSecrets(result, [VIN_ONE, VIN_TWO, '40.7128', '-74.006', '34.0522', '-118.2437']);

    const withExpired = await legacyTool(fixture, 'all', 'list_shares', { includeExpired: true });
    const all = withExpired.message.result.structuredContent.shares;
    assert.ok(all.some(share => share.id === recent.id));
    assert.ok(!all.some(share => share.id === old.id));
    const recentRow = all.find(share => share.id === recent.id);
    assert.equal(recentRow.status, 'expired');
    assert.equal(Object.hasOwn(recentRow, 'url'), false);
    assert.ok(!JSON.stringify(withExpired.message.result).includes(recent.token));

    leaveOne(); leaveOne = null;
    const updated = await modern(fixture, 'shares-read', 'tools/call', { name: 'list_shares', arguments: {} });
    assert.equal(updated.status, 200);
    const updatedRow = updated.message.result.structuredContent.shares.find(share => share.id === active.id);
    assert.equal(updatedRow.activeViewerCount, 1);
    leaveTwo(); leaveTwo = null; leaveLegacy(); leaveLegacy = null;
    const none = await legacyTool(fixture, 'shares-read', 'list_shares');
    assert.equal(none.message.result.structuredContent.shares.find(share => share.id === active.id).activeViewerCount, 0);

    const denied = await legacyTool(fixture, 'vehicles', 'list_shares');
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('www-authenticate'), /scope="shares:read"/);
  } finally {
    leaveOne?.(); leaveTwo?.(); leaveLegacy?.();
    await fixture.close();
  }
});

test('MCP rejects unknown tools and enforces per-tool scopes on modern requests', async () => {
  const fixture = await createFixture();
  try {
    const unknown = await legacyTool(fixture, 'all', 'revoke_share', { id: 'anything' });
    assert.equal(unknown.status, 200);
    assert.ok(unknown.message.error);
    assert.match(unknown.message.error.message, /revoke_share/);

    const modernCreate = await modern(fixture, 'shares-create', 'tools/call', { name: 'create_share', arguments: { carId: '1', label: 'Modern', durationMinutes: 60 } });
    assert.equal(modernCreate.status, 200);
    assert.equal(modernCreate.message.result.structuredContent.label, 'Modern');
    assert.equal(modernCreate.message.result.structuredContent.expiresAt - modernCreate.message.result.structuredContent.createdAt, 60 * 60000);

    const denied = await modern(fixture, 'shares-read', 'tools/call', { name: 'create_share', arguments: { carId: '1' } });
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('www-authenticate'), /error="insufficient_scope"/);
    assert.match(denied.headers.get('www-authenticate'), /scope="shares:create"/);

    const unauthenticated = await send(fixture, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.message.error, 'invalid_token');
  } finally { await fixture.close(); }
});
