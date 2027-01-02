import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import { Store } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { Viewers } from '../server/viewers.js';
import { createShareService, ShareServiceError } from '../server/share-service.js';
import { createMcpMiddleware, MCP_SCOPES } from '../server/mcp.js';

const VIN_ONE = '5YJ3E1EA7KF000001';
const VIN_TWO = '5YJ3E1EA7KF000002';
const MODERN_VERSION = '2026-07-28';
const ALL_SCOPES = Object.values(MCP_SCOPES);

const EXPECTED_INSTRUCTIONS = 'Manage TeslaETA vehicle sharing links. Links provide read-only trip information such as destination, location, and estimated time to arrival; they cannot control or modify the vehicle. Whenever a request needs a vehicle and none is named, use identify_vehicle first. If Grok is running in the user\'s Tesla, assume the matched vehicle is the car being discussed unless the user specifies another. If Grok is running in the user\'s Tesla, avoid reading sharing URLs aloud unless the user specifically asks; they are long and random. If identification is ambiguous, retry with fresh location coordinates when available; if it is still ambiguous or returns no match, ask the user to choose from the returned candidates.';

const EXPECTED_DESCRIPTIONS = {
  list_vehicles: 'List all vehicles available for sharing links. Returns only vehicle IDs and display names, never VINs or location. Use this when the user asks which vehicles are available or needs to choose a vehicle by name. Requires the vehicles:read scope.',
  identify_vehicle: 'Identify which Tesla the user is currently in or near using the user\'s location. Pass latitude and longitude from available client location context. Optionally include destination coordinates to break a tie between nearby vehicles; destination telemetry may lag behind location telemetry. Vehicle state does not matter. Call this before any action that needs a vehicle when none is named. Returns status "matched" with one vehicle, or "ambiguous"/"no_match" with candidate vehicles. If Grok is running in the user\'s Tesla, assume the matched vehicle is the one being discussed unless the user specifies otherwise. If the result is ambiguous, try again with fresh coordinates when possible; if it remains ambiguous or returns no_match, ask the user to choose from candidates. Requires the vehicles:read scope.',
  create_share: 'Create a read-only vehicle sharing link that shows trip information such as the vehicle\'s destination, location, and estimated time to arrival until the link expires. The link cannot control or modify the vehicle. When a request needs a vehicle and none is named, use identify_vehicle first and use the matched vehicle ID; ask the user if identification is ambiguous or returns no match. If Grok is running in a user\'s Tesla and the user does not specify an expiration, use the vehicle\'s current remaining minutes to arrival from the local vehicle tools: set durationMinutes to the remaining minutes rounded up, plus 30 minutes. If remaining time is unavailable, omit durationMinutes to use the 4-hour default. Use an explicit duration when the user requests one. If Grok is running in the user\'s Tesla, avoid reading the sharing URL aloud unless the user specifically asks; it is long and random. Requires the shares:create scope.',
  list_shares: 'List TeslaETA sharing links, active by default. Set includeExpired to include links that expired in the last 24 hours. A URL is returned only for active recoverable links. activeViewerCount counts currently connected active viewer tabs (live streams), not unique or historical viewers. When no vehicle is named and the request concerns the user\'s own links, use identify_vehicle first and select entries matching the returned vehicle ID. If Grok is running in the user\'s Tesla, avoid reading sharing URLs aloud unless the user specifically asks; they are long and random. Requires the shares:read scope.'
};

const EXPECTED_TITLES = {
  list_vehicles: 'List vehicles',
  identify_vehicle: 'Identify vehicle',
  create_share: 'Create sharing link',
  list_shares: 'List sharing links'
};

function authInfo(token, scopes) {
  return {
    token, clientId: 'test-client', scopes,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL('https://eta.example.com/mcp')
  };
}

async function createFixture() {
  const store = new Store(':memory:'), telemetry = new Telemetry(), viewers = new Viewers();
  store.saveSharingOrigin('https://share.example.com');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from(VIN_ONE));
  telemetry.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":40.7128,"longitude":-74.006}'));
  telemetry.ingest('teslamate/cars/2/display_name', Buffer.from('Tesla 2'));
  telemetry.ingest('teslamate/cars/2/vin', Buffer.from(VIN_TWO));
  telemetry.ingest('teslamate/cars/2/location', Buffer.from('{"latitude":34.0522,"longitude":-118.2437}'));
  const shareService = createShareService({
    store, telemetry, viewers,
    sharingOrigin: () => store.sharingOrigin() || 'https://admin.example.com'
  });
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
    store, telemetry, viewers, shareService, base, onError, mcp,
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
  return { status: response.status, headers: response.headers, message };
}

async function send(fixture, { token = 'all', method = 'POST', headers = {}, body, raw } = {}) {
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

function modernTool(fixture, token, name, args = {}) {
  return modern(fixture, token, 'tools/call', { name, arguments: args });
}

function quotedText(value) {
  return JSON.stringify(String(value)).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function assertNoIdentifyExtras(result) {
  const serialized = JSON.stringify(result);
  for (const forbidden of ['distance', 'state', 'reason', 'confidence', 'coordinates', 'destination', 'route', 'accuracy', 'vin', 'location']) {
    assert.ok(!serialized.includes(`"${forbidden}"`), `response exposed ${forbidden}`);
  }
}

test('MCP exposes exact instructions, titles, descriptions, schemas, and four tools in deterministic order', async () => {
  const fixture = await createFixture();
  try {
    const initialized = await legacy(fixture, 'all', 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' }
    });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.message.result.instructions, EXPECTED_INSTRUCTIONS);
    assert.equal(initialized.message.result.serverInfo.name, 'TeslaETA');
    assert.equal(initialized.message.result.serverInfo.version, '1.0.0');

    for (const response of [
      await legacy(fixture, 'all', 'tools/list'),
      await modern(fixture, 'all', 'tools/list')
    ]) {
      assert.equal(response.status, 200);
      const tools = response.message.result.tools;
      const expectedOrder = ['list_vehicles', 'create_share', 'list_shares', 'identify_vehicle'];
      assert.deepEqual(tools.map(tool => tool.name), expectedOrder);
      for (const tool of tools) {
        assert.equal(tool.title, EXPECTED_TITLES[tool.name]);
        assert.equal(tool.description, EXPECTED_DESCRIPTIONS[tool.name]);
      }

      const identify = tools.find(tool => tool.name === 'identify_vehicle');
      assert.deepEqual(identify.annotations, {
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false
      });

      const input = identify.inputSchema;
      assert.deepEqual(Object.keys(input.properties).sort(), [
        'destinationLatitude', 'destinationLongitude', 'latitude', 'longitude'
      ]);
      assert.deepEqual(input.required, ['latitude', 'longitude']);
      for (const [name, minimum, maximum] of [
        ['latitude', -90, 90], ['longitude', -180, 180],
        ['destinationLatitude', -90, 90], ['destinationLongitude', -180, 180]
      ]) {
        assert.equal(input.properties[name].type, 'number');
        assert.equal(input.properties[name].minimum, minimum);
        assert.equal(input.properties[name].maximum, maximum);
      }
      assert.equal(Object.hasOwn(input.properties, 'accuracy'), false);

      const output = identify.outputSchema;
      assert.ok(Array.isArray(output.oneOf));
      assert.deepEqual(output.oneOf.map(branch => branch.properties.status.const), ['matched', 'ambiguous', 'no_match']);
      const [matched, ambiguous, noMatch] = output.oneOf;
      assert.deepEqual(matched.required, ['status', 'vehicle']);
      assert.deepEqual(Object.keys(matched.properties).sort(), ['status', 'vehicle']);
      assert.deepEqual(matched.properties.vehicle.required, ['id', 'name']);
      assert.deepEqual(Object.keys(matched.properties.vehicle.properties).sort(), ['id', 'name']);
      assert.equal(matched.properties.vehicle.additionalProperties, false);
      for (const branch of [ambiguous, noMatch]) {
        assert.deepEqual(branch.required, ['status', 'candidates']);
        assert.deepEqual(Object.keys(branch.properties).sort(), ['candidates', 'status']);
        assert.equal(branch.properties.candidates.type, 'array');
        assert.deepEqual(branch.properties.candidates.items.required, ['id', 'name']);
        assert.deepEqual(Object.keys(branch.properties.candidates.items.properties).sort(), ['id', 'name']);
        assert.equal(branch.properties.candidates.items.additionalProperties, false);
      }
      for (const branch of output.oneOf) assert.equal(branch.additionalProperties, false);
      for (const forbidden of ['distance', 'state', 'reason', 'confidence', 'coordinates', 'destination', 'route']) {
        assert.ok(!JSON.stringify(output).includes(forbidden), `output schema exposed ${forbidden}`);
      }
    }
    assert.equal(fixture.onError.length, 0);
  } finally { await fixture.close(); }
});

test('identify_vehicle returns matched, ambiguous, and no_match structured content and text for legacy and modern requests', async () => {
  const fixture = await createFixture();
  try {
    const calls = [
      ['legacy', () => legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 40.7128, longitude: -74.006 })],
      ['modern', () => modernTool(fixture, 'all', 'identify_vehicle', { latitude: 40.7128, longitude: -74.006 })]
    ];
    for (const [mode, call] of calls) {
      const response = await call();
      assert.equal(response.status, 200, mode);
      const result = response.message.result;
      assert.notEqual(result.isError, true, mode);
      assert.deepEqual(result.structuredContent, { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });
      assert.deepEqual(Object.keys(result.structuredContent).sort(), ['status', 'vehicle']);
      assert.deepEqual(Object.keys(result.structuredContent.vehicle).sort(), ['id', 'name']);
      assert.equal(result.content[0].text, `Identified vehicle ${quotedText('Roadster')} (${quotedText('1')}).`);
      assertNoIdentifyExtras(result);
      for (const value of ['40.7128', '-74.006']) assert.ok(!JSON.stringify(result).includes(value));
    }

    const modernMatchedCarTwo = await modernTool(fixture, 'all', 'identify_vehicle', { latitude: 34.0522, longitude: -118.2437 });
    assert.deepEqual(modernMatchedCarTwo.message.result.structuredContent, { status: 'matched', vehicle: { id: '2', name: 'Tesla 2' } });

    fixture.telemetry.ingest('teslamate/cars/2/location', Buffer.from('{"latitude":40.71285,"longitude":-74.00605}'));
    for (const call of [
      () => legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 40.7128, longitude: -74.006 }),
      () => modernTool(fixture, 'all', 'identify_vehicle', { latitude: 40.7128, longitude: -74.006 })
    ]) {
      const response = await call();
      assert.equal(response.status, 200);
      const result = response.message.result;
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.structuredContent, {
        status: 'ambiguous',
        candidates: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }]
      });
      assert.deepEqual(Object.keys(result.structuredContent).sort(), ['candidates', 'status']);
      for (const candidate of result.structuredContent.candidates) {
        assert.deepEqual(Object.keys(candidate).sort(), ['id', 'name']);
      }
      assert.match(result.content[0].text, /Multiple vehicles matched/);
      assert.ok(result.content[0].text.includes(`${quotedText('Roadster')} (${quotedText('1')})`));
      assert.ok(result.content[0].text.includes(`${quotedText('Tesla 2')} (${quotedText('2')})`));
      assertNoIdentifyExtras(result);
    }

    fixture.telemetry.ingest('teslamate/cars/2/active_route', Buffer.from('{"destination":"Home","location":{"latitude":41,"longitude":-75}}'));
    for (const call of [
      () => legacyTool(fixture, 'vehicles', 'identify_vehicle', {
        latitude: 40.7128, longitude: -74.006, destinationLatitude: 41, destinationLongitude: -75
      }),
      () => modernTool(fixture, 'vehicles', 'identify_vehicle', {
        latitude: 40.7128, longitude: -74.006, destinationLatitude: 41, destinationLongitude: -75
      })
    ]) {
      const response = await call();
      assert.equal(response.status, 200);
      const result = response.message.result;
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.structuredContent, { status: 'matched', vehicle: { id: '2', name: 'Tesla 2' } });
      assertNoIdentifyExtras(result);
      for (const value of ['40.7128', '-74.006', '41', '-75']) {
        assert.ok(!result.content[0].text.includes(value));
      }
    }

    for (const call of [
      () => legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 0, longitude: 0 }),
      () => modernTool(fixture, 'all', 'identify_vehicle', { latitude: 0, longitude: 0 })
    ]) {
      const response = await call();
      assert.equal(response.status, 200);
      const result = response.message.result;
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.structuredContent, {
        status: 'no_match',
        candidates: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }]
      });
      assert.deepEqual(Object.keys(result.structuredContent).sort(), ['candidates', 'status']);
      assert.match(result.content[0].text, /No matching vehicle/);
      assert.ok(result.content[0].text.includes(`${quotedText('Roadster')} (${quotedText('1')})`));
      assert.ok(result.content[0].text.includes(`${quotedText('Tesla 2')} (${quotedText('2')})`));
      assertNoIdentifyExtras(result);
    }
  } finally { await fixture.close(); }
});

test('identify_vehicle handles no candidates, strips extra service fields, and JSON-quotes untrusted names', async () => {
  const fixture = await createFixture();
  const original = fixture.shareService.identifyVehicle;
  try {
    fixture.shareService.identifyVehicle = () => ({ status: 'no_match', candidates: [] });
    const empty = await legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 0, longitude: 0 });
    assert.equal(empty.status, 200);
    assert.notEqual(empty.message.result.isError, true);
    assert.deepEqual(empty.message.result.structuredContent, { status: 'no_match', candidates: [] });
    assert.equal(empty.message.result.content[0].text, 'No matching vehicle found.');
    assertNoIdentifyExtras(empty.message.result);

    const maliciousName = 'Road\nster <b>x</b> "quote"';
    fixture.shareService.identifyVehicle = () => ({
      status: 'ambiguous',
      candidates: [
        { id: '1', name: maliciousName, distance: 5, state: 'asleep' },
        { id: '2', name: 'Tesla 2', confidence: 0.9 }
      ],
      distance: 5, state: 'asleep', reason: 'nearby', confidence: 0.9,
      coordinates: { latitude: 40.7128, longitude: -74.006 },
      destination: { latitude: 41, longitude: -75 }, route: []
    });
    const ambiguous = await modernTool(fixture, 'all', 'identify_vehicle', { latitude: 40.7128, longitude: -74.006 });
    assert.equal(ambiguous.status, 200);
    const result = ambiguous.message.result;
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, {
      status: 'ambiguous',
      candidates: [{ id: '1', name: maliciousName }, { id: '2', name: 'Tesla 2' }]
    });
    assert.equal(result.content[0].text.split('\n').length, 3);
    assert.ok(result.content[0].text.includes(`${quotedText(maliciousName)} (${quotedText('1')})`), result.content[0].text);
    assert.ok(!result.content[0].text.includes('<b>'));
    assert.ok(!result.content[0].text.includes('<y>'));
    assertNoIdentifyExtras(result);
    for (const value of ['40.7128', '-74.006', '41', '-75']) assert.ok(!JSON.stringify(result).includes(value));

    fixture.shareService.identifyVehicle = () => ({
      status: 'matched',
      vehicle: { id: '1', name: maliciousName, vin: VIN_ONE, location: { latitude: 40.7128, longitude: -74.006 } },
      distance: 5, state: 'asleep', reason: 'nearby', confidence: 0.9, coordinates: [40.7128, -74.006]
    });
    const matched = await legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 40.7128, longitude: -74.006 });
    assert.equal(matched.status, 200);
    const matchedResult = matched.message.result;
    assert.notEqual(matchedResult.isError, true);
    assert.deepEqual(matchedResult.structuredContent, { status: 'matched', vehicle: { id: '1', name: maliciousName } });
    assert.equal(matchedResult.content[0].text, `Identified vehicle ${quotedText(maliciousName)} (${quotedText('1')}).`);
    assert.ok(!JSON.stringify(matchedResult).includes(VIN_ONE));
    assertNoIdentifyExtras(matchedResult);
  } finally {
    fixture.shareService.identifyVehicle = original;
    await fixture.close();
  }
});

test('identify_vehicle validates coordinate types, ranges, destination pairs, raw infinities, and omits accuracy', async () => {
  const fixture = await createFixture();
  const original = fixture.shareService.identifyVehicle;
  let calls = 0, lastInput;
  try {
    fixture.shareService.identifyVehicle = input => {
      calls++;
      lastInput = input;
      return original(input);
    };

    const invalid = [
      [{}, /latitude|longitude/i],
      [{ latitude: 40 }, /longitude/i],
      [{ longitude: -74 }, /latitude/i],
      [{ latitude: -90.01, longitude: 0 }, /latitude/i],
      [{ latitude: 90.01, longitude: 0 }, /latitude/i],
      [{ latitude: 0, longitude: -180.01 }, /longitude/i],
      [{ latitude: 0, longitude: 180.01 }, /longitude/i],
      [{ latitude: '40', longitude: -74 }, /latitude/i],
      [{ latitude: 40, longitude: '-74' }, /longitude/i],
      [{ latitude: null, longitude: -74 }, /latitude/i],
      [{ latitude: true, longitude: -74 }, /latitude/i],
      [{ latitude: [], longitude: -74 }, /latitude/i],
      [{ latitude: {}, longitude: -74 }, /latitude/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: 40 }, /destinationLatitude|destinationLongitude|both/i],
      [{ latitude: 40, longitude: -74, destinationLongitude: -74 }, /destinationLatitude|destinationLongitude|both/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: 91, destinationLongitude: -74 }, /destinationLatitude/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: -91, destinationLongitude: -74 }, /destinationLatitude/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: 40, destinationLongitude: 181 }, /destinationLongitude/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: 40, destinationLongitude: -181 }, /destinationLongitude/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: '40', destinationLongitude: -74 }, /destinationLatitude/i],
      [{ latitude: 40, longitude: -74, destinationLatitude: 40, destinationLongitude: null }, /destinationLongitude/i]
    ];
    for (const [args, pattern] of invalid) {
      const response = await legacyTool(fixture, 'all', 'identify_vehicle', args);
      assert.equal(response.status, 200, JSON.stringify(args));
      assert.equal(response.message.result.isError, true, JSON.stringify(args));
      assert.match(response.message.result.content[0].text, pattern, JSON.stringify(args));
      assertNoIdentifyExtras(response.message.result);
    }
    assert.equal(calls, 0);

    const rawInfinity = await send(fixture, {
      token: 'all',
      raw: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"identify_vehicle","arguments":{"latitude":1e999,"longitude":0}}}'
    });
    assert.equal(rawInfinity.status, 200);
    assert.equal(rawInfinity.message.result.isError, true);
    assert.match(rawInfinity.message.result.content[0].text, /latitude/i);
    assert.equal(calls, 0);

    for (const args of [[], 'x', 3, null]) {
      const response = await legacyTool(fixture, 'all', 'identify_vehicle', args);
      assert.equal(response.status, 200, JSON.stringify(args));
      assert.ok(response.message.error, JSON.stringify(args));
      assert.equal(response.message.error.code, -32602);
    }
    assert.equal(calls, 0);

    for (const args of [
      { latitude: -90, longitude: -180 },
      { latitude: 90, longitude: 180 },
      { latitude: 0, longitude: 0, destinationLatitude: -90, destinationLongitude: 180 },
      { latitude: 40, longitude: -74, destinationLatitude: 90, destinationLongitude: -180 }
    ]) {
      const before = calls;
      const response = await legacyTool(fixture, 'all', 'identify_vehicle', args);
      assert.equal(response.status, 200, JSON.stringify(args));
      assert.notEqual(response.message.result.isError, true, JSON.stringify(args));
      assert.equal(calls, before + 1);
      assert.deepEqual(lastInput, args);
    }

    const withAccuracy = await legacyTool(fixture, 'all', 'identify_vehicle', {
      latitude: 40.7128, longitude: -74.006, accuracy: 25
    });
    assert.equal(withAccuracy.status, 200);
    assert.notEqual(withAccuracy.message.result.isError, true);
    assert.deepEqual(lastInput, { latitude: 40.7128, longitude: -74.006 });
    assert.equal(Object.hasOwn(lastInput, 'accuracy'), false);
  } finally {
    fixture.shareService.identifyVehicle = original;
    await fixture.close();
  }
});

test('identify_vehicle enforces vehicles:read with 401 and 403 challenges in legacy and modern requests', async () => {
  const fixture = await createFixture();
  const original = fixture.shareService.identifyVehicle;
  let calls = 0;
  try {
    fixture.shareService.identifyVehicle = input => {
      calls++;
      return original(input);
    };
    const args = { latitude: 40.7128, longitude: -74.006 };

    const unauthenticated = await send(fixture, {
      token: null,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'identify_vehicle', arguments: args } }
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.message.error, 'invalid_token');
    assert.match(unauthenticated.headers.get('www-authenticate'), /Bearer/);

    for (const token of ['shares-read', 'shares-create', 'none']) {
      const denied = await legacyTool(fixture, token, 'identify_vehicle', args);
      assert.equal(denied.status, 403, token);
      assert.equal(denied.message.error, 'insufficient_scope', token);
      assert.match(denied.headers.get('www-authenticate'), /error="insufficient_scope"/, token);
      assert.match(denied.headers.get('www-authenticate'), /scope="vehicles:read"/, token);
      assert.match(denied.headers.get('www-authenticate'), /resource_metadata="https:\/\/eta\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/, token);
      assert.equal(calls, 0, token);
    }

    const modernDenied = await modernTool(fixture, 'shares-read', 'identify_vehicle', args);
    assert.equal(modernDenied.status, 403);
    assert.equal(modernDenied.message.error, 'insufficient_scope');
    assert.match(modernDenied.headers.get('www-authenticate'), /scope="vehicles:read"/);
    assert.equal(calls, 0);

    for (const response of [
      await legacyTool(fixture, 'vehicles', 'identify_vehicle', args),
      await modernTool(fixture, 'vehicles', 'identify_vehicle', args)
    ]) {
      assert.equal(response.status, 200);
      assert.notEqual(response.message.result.isError, true);
      assert.deepEqual(response.message.result.structuredContent, { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });
    }
    assert.equal(calls, 2);

    const directRequest = () => new Request('https://eta.example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'identify_vehicle', arguments: args } })
    });
    const directNoAuth = await parseMcpResponse(await fixture.mcp.handler.fetch(directRequest()));
    assert.equal(directNoAuth.status, 200);
    assert.equal(directNoAuth.message.result.isError, true);
    assert.match(directNoAuth.message.result.content[0].text, /Authentication is required/);
    const directBadScopes = await parseMcpResponse(await fixture.mcp.handler.fetch(directRequest(), {
      authInfo: {
        token: 'vehicles', clientId: 'direct', scopes: null,
        expiresAt: Math.floor(Date.now() / 1000) + 3600, resource: new URL('https://eta.example.com/mcp')
      }
    }));
    assert.equal(directBadScopes.status, 403);
    assert.match(directBadScopes.headers.get('www-authenticate'), /scope="vehicles:read"/);
    assert.equal(calls, 2);
  } finally {
    fixture.shareService.identifyVehicle = original;
    await fixture.close();
  }
});

test('identify_vehicle maps ShareServiceError safely and hides unexpected service failures', async () => {
  const fixture = await createFixture();
  const original = fixture.shareService.identifyVehicle;
  try {
    fixture.shareService.identifyVehicle = () => { throw new ShareServiceError('Safe identification failure.', 400); };
    const expected = await legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 0, longitude: 0 });
    assert.equal(expected.status, 200);
    assert.equal(expected.message.result.isError, true);
    assert.equal(expected.message.result.content[0].text, 'Safe identification failure.');
    assert.equal(fixture.onError.length, 0);

    fixture.shareService.identifyVehicle = () => { throw new Error(`${VIN_ONE} private-identify-failure`); };
    const failed = await legacyTool(fixture, 'all', 'identify_vehicle', { latitude: 0, longitude: 0 });
    assert.equal(failed.status, 200);
    assert.equal(failed.message.result.isError, true);
    assert.equal(failed.message.result.content[0].text, 'Unable to complete the request.');
    assert.equal(fixture.onError.length, 1);
    assert.ok(fixture.onError[0] instanceof Error);
    assert.ok(fixture.onError[0].message.includes(VIN_ONE));
    const serialized = JSON.stringify(failed.message);
    assert.ok(!serialized.includes(VIN_ONE));
    assert.ok(!serialized.includes('private-identify-failure'));
    assert.ok(!String(failed.headers.get('www-authenticate') || '').includes(VIN_ONE));
  } finally {
    fixture.shareService.identifyVehicle = original;
    await fixture.close();
  }
});
