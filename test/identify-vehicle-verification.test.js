import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { Viewers } from '../server/viewers.js';
import { createShareService } from '../server/share-service.js';
import { createApp } from '../server/app.js';
import { createLogger } from '../server/logger.js';
import { MCP_SCOPES } from '../server/mcp.js';

const earthRadiusMeters = 6371000;
const base = { latitude: 37.7749, longitude: -122.4194 };

function setup() {
  const store = new Store(':memory:');
  const telemetry = new Telemetry();
  const viewers = new Viewers();
  const shareService = createShareService({
    store, telemetry, viewers,
    sharingOrigin: () => 'https://admin.example.com'
  });
  return { store, telemetry, viewers, shareService };
}

function withSetup(callback) {
  const fixture = setup();
  try {
    return callback(fixture);
  } finally {
    fixture.store.db.close();
  }
}

function ingestLocation(telemetry, id, location, options = {}) {
  telemetry.ingest(`teslamate/cars/${id}/location`, Buffer.from(JSON.stringify(location)), options.retained ?? false, options.now ?? Date.now());
}

function ingestRoute(telemetry, id, location, options = {}) {
  telemetry.ingest(
    `teslamate/cars/${id}/active_route`,
    Buffer.from(JSON.stringify({ location, destination: 'Destination', minutes_to_arrival: 8, miles_to_arrival: 3 })),
    options.retained ?? false,
    options.now ?? Date.now()
  );
}

function northMeters(latitude, meters) {
  return latitude + (meters / earthRadiusMeters) * (180 / Math.PI);
}

function eastMeters(latitude, longitude, meters) {
  return longitude + (meters / (earthRadiusMeters * Math.cos(latitude * Math.PI / 180))) * (180 / Math.PI);
}

test('identifyVehicle handles antimeridian, polar, and exact-radius Haversine boundaries', () => {
  withSetup(({ telemetry, shareService }) => {
    telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Across Date Line'));
    ingestLocation(telemetry, '1', { latitude: 0, longitude: eastMeters(0, 180, -95) });
    assert.deepEqual(
      shareService.identifyVehicle({ latitude: 0, longitude: -180 }),
      { status: 'matched', vehicle: { id: '1', name: 'Across Date Line' } }
    );
    ingestLocation(telemetry, '1', { latitude: 0, longitude: eastMeters(0, 180, -105) });
    assert.equal(shareService.identifyVehicle({ latitude: 0, longitude: -180 }).status, 'no_match');

    telemetry.ingest('teslamate/cars/2/display_name', Buffer.from('North Pole'));
    ingestLocation(telemetry, '2', { latitude: northMeters(90, -95), longitude: 120 });
    assert.deepEqual(
      shareService.identifyVehicle({ latitude: 90, longitude: -60 }),
      { status: 'matched', vehicle: { id: '2', name: 'North Pole' } }
    );
    ingestLocation(telemetry, '2', { latitude: northMeters(90, -105), longitude: 120 });
    assert.equal(shareService.identifyVehicle({ latitude: 90, longitude: -60 }).status, 'no_match');

    telemetry.ingest('teslamate/cars/3/display_name', Buffer.from('South Pole'));
    ingestLocation(telemetry, '3', { latitude: northMeters(-90, 95), longitude: -30 });
    assert.deepEqual(
      shareService.identifyVehicle({ latitude: -90, longitude: 150 }),
      { status: 'matched', vehicle: { id: '3', name: 'South Pole' } }
    );
  });

  withSetup(({ telemetry, shareService }) => {
    telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Near One'));
    telemetry.ingest('teslamate/cars/2/display_name', Buffer.from('Near Two'));
    ingestLocation(telemetry, '1', base);
    ingestLocation(telemetry, '2', { latitude: base.latitude, longitude: eastMeters(base.latitude, base.longitude, 20) });
    const destination = { latitude: 0, longitude: 180 };
    ingestRoute(telemetry, '1', { latitude: 0, longitude: eastMeters(0, 180, -495) });
    ingestRoute(telemetry, '2', { latitude: 0, longitude: eastMeters(0, 180, -505) });
    assert.deepEqual(
      shareService.identifyVehicle({
        ...base,
        destinationLatitude: destination.latitude,
        destinationLongitude: destination.longitude
      }),
      { status: 'matched', vehicle: { id: '1', name: 'Near One' } }
    );
    ingestRoute(telemetry, '1', { latitude: 0, longitude: eastMeters(0, 180, -505) });
    assert.deepEqual(
      shareService.identifyVehicle({
        ...base,
        destinationLatitude: destination.latitude,
        destinationLongitude: destination.longitude
      }),
      {
        status: 'ambiguous',
        candidates: [{ id: '1', name: 'Near One' }, { id: '2', name: 'Near Two' }]
      }
    );
  });
});

test('identifyVehicle destination tie-breaking follows the current active route and ignores far vehicles', () => {
  withSetup(({ telemetry, shareService }) => {
    telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('One'));
    telemetry.ingest('teslamate/cars/2/display_name', Buffer.from('Two'));
    telemetry.ingest('teslamate/cars/3/display_name', Buffer.from('Far'));
    ingestLocation(telemetry, '1', base);
    ingestLocation(telemetry, '2', { latitude: base.latitude, longitude: eastMeters(base.latitude, base.longitude, 20) });
    ingestLocation(telemetry, '3', { latitude: base.latitude + 0.01, longitude: base.longitude });
    ingestRoute(telemetry, '3', base);
    ingestRoute(telemetry, '2', { latitude: base.latitude, longitude: eastMeters(base.latitude, base.longitude, 400) });
    const destination = { latitude: base.latitude, longitude: eastMeters(base.latitude, base.longitude, 450) };

    const query = { ...base, destinationLatitude: destination.latitude, destinationLongitude: destination.longitude };
    assert.deepEqual(
      shareService.identifyVehicle(query),
      { status: 'matched', vehicle: { id: '2', name: 'Two' } }
    );

    telemetry.ingest('teslamate/cars/2/active_route', Buffer.from('null'));
    assert.deepEqual(
      shareService.identifyVehicle(query),
      { status: 'ambiguous', candidates: [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }] }
    );

    ingestRoute(telemetry, '1', destination);
    assert.deepEqual(
      shareService.identifyVehicle(query),
      { status: 'matched', vehicle: { id: '1', name: 'One' } }
    );
  });
});

test('identifyVehicle candidate sorting is deterministic across insertion orders for large and zero-padded IDs', () => {
  const ids = ['10', '2', '010', '100000000000000000000', '1', '02', '9'];
  const expected = [
    { id: '1', name: 'Tesla 1' },
    { id: '02', name: 'Tesla 02' },
    { id: '2', name: 'Tesla 2' },
    { id: '9', name: 'Tesla 9' },
    { id: '010', name: 'Tesla 010' },
    { id: '10', name: 'Tesla 10' },
    { id: '100000000000000000000', name: 'Tesla 100000000000000000000' }
  ];
  const orders = [ids, [...ids].reverse(), ['9', '010', '1', '100000000000000000000', '2', '10', '02']];
  for (const order of orders) {
    withSetup(({ telemetry, shareService }) => {
      for (const id of order) telemetry.ingest(`teslamate/cars/${id}/state`, Buffer.from('parked'));
      assert.deepEqual(shareService.identifyVehicle(base), { status: 'no_match', candidates: expected });
      for (const id of ['10', '2', '1', '02']) ingestLocation(telemetry, id, base);
      assert.deepEqual(
        shareService.identifyVehicle(base),
        {
          status: 'ambiguous',
          candidates: expected.filter(candidate => ['1', '02', '2', '10'].includes(candidate.id))
        }
      );
    });
  }
});

const EXPECTED_INSTRUCTIONS = 'Manage TeslaETA vehicle sharing links. Links provide read-only trip information such as destination, location, and estimated time to arrival; they cannot control or modify the vehicle. Whenever a request needs a vehicle and none is named, use identify_vehicle first. If Grok is running in the user\'s Tesla, assume the matched vehicle is the car being discussed unless the user specifies another. If Grok is running in the user\'s Tesla, avoid reading sharing URLs aloud unless the user specifically asks; they are long and random. If identification is ambiguous, retry with fresh location coordinates when available; if it is still ambiguous or returns no match, ask the user to choose from the returned candidates.';

const EXPECTED_DESCRIPTIONS = {
  identify_vehicle: 'Identify which Tesla the user is currently in or near using the user\'s location. Pass latitude and longitude from available client location context. Optionally include destination coordinates to break a tie between nearby vehicles; destination telemetry may lag behind location telemetry. Vehicle state does not matter. Call this before any action that needs a vehicle when none is named. Returns status "matched" with one vehicle, or "ambiguous"/"no_match" with candidate vehicles. If Grok is running in the user\'s Tesla, assume the matched vehicle is the one being discussed unless the user specifies otherwise. If the result is ambiguous, try again with fresh coordinates when possible; if it remains ambiguous or returns no_match, ask the user to choose from candidates. Requires the vehicles:read scope.',
  create_share: 'Create a read-only vehicle sharing link that shows trip information such as the vehicle\'s destination, location, and estimated time to arrival until the link expires. The link cannot control or modify the vehicle. When a request needs a vehicle and none is named, use identify_vehicle first and use the matched vehicle ID; ask the user if identification is ambiguous or returns no match. If Grok is running in a user\'s Tesla and the user does not specify an expiration, use the vehicle\'s current remaining minutes to arrival from the local vehicle tools: set durationMinutes to the remaining minutes rounded up, plus 30 minutes. If remaining time is unavailable, omit durationMinutes to use the 4-hour default. Use an explicit duration when the user requests one. If Grok is running in the user\'s Tesla, avoid reading the sharing URL aloud unless the user specifically asks; it is long and random. Requires the shares:create scope.',
  list_shares: 'List TeslaETA sharing links, active by default. Set includeExpired to include links that expired in the last 24 hours. A URL is returned only for active recoverable links. activeViewerCount counts currently connected active viewer tabs (live streams), not unique or historical viewers. When no vehicle is named and the request concerns the user\'s own links, use identify_vehicle first and select entries matching the returned vehicle ID. If Grok is running in the user\'s Tesla, avoid reading sharing URLs aloud unless the user specifically asks; they are long and random. Requires the shares:read scope.',
  list_vehicles: 'List all vehicles available for sharing links. Returns only vehicle IDs and display names, never VINs or location. Use this when the user asks which vehicles are available or needs to choose a vehicle by name. Requires the vehicles:read scope.'
};

async function parseMcpResponse(response) {
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    const text = await response.text();
    return text ? JSON.parse(text) : '';
  }
  if (type.includes('text/event-stream')) {
    const text = await response.text();
    const messages = text.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => JSON.parse(line.slice(5).trim()));
    return messages.find(entry => 'result' in entry || 'error' in entry) ?? messages.at(-1);
  }
  return response.text();
}

test('identify_vehicle exposes exact contract metadata, enforces scope, and never logs coordinates in the app', async () => {
  const store = new Store(':memory:');
  const telemetry = new Telemetry();
  const lines = [];
  const logger = createLogger({ write: line => lines.push(line) });
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":40.7128,"longitude":-74.006}'));
  const app = createApp({
    telemetry, store, logger,
    config: { publicOrigin: 'https://eta.example.com', localPreview: true, adminAuthMode: 'external', mcpEnabled: true }
  });
  const authInfo = {
    token: 'test', clientId: 'test-client', scopes: Object.values(MCP_SCOPES),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL('https://eta.example.com/mcp')
  };
  const send = async (body, { scopes = Object.values(MCP_SCOPES), raw } = {}) => {
    const response = await app.locals.mcp.handler.fetch(new Request('https://eta.example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: raw ?? JSON.stringify(body)
    }), { authInfo: { ...authInfo, scopes } });
    return { status: response.status, headers: response.headers, message: await parseMcpResponse(response) };
  };
  try {
    const initialized = await send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'verify', version: '1.0.0' } }
    });
    assert.equal(initialized.message.result.instructions, EXPECTED_INSTRUCTIONS);

    const listed = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    for (const tool of listed.message.result.tools) {
      assert.equal(tool.description, EXPECTED_DESCRIPTIONS[tool.name], tool.name);
    }

    const args = { latitude: 40.7128, longitude: -74.006, accuracy: 15 };
    for (const scopes of [[], [MCP_SCOPES.sharesRead], [MCP_SCOPES.sharesCreate]]) {
      const denied = await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'identify_vehicle', arguments: args } }, { scopes });
      assert.equal(denied.status, 403);
      assert.equal(denied.message.error, 'insufficient_scope');
      assert.match(denied.headers.get('www-authenticate'), /scope="vehicles:read"/);
    }

    const matched = await send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'identify_vehicle', arguments: args } });
    assert.equal(matched.status, 200);
    assert.deepEqual(matched.message.result.structuredContent, { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });
    assert.ok(!JSON.stringify(matched.message).includes('40.7128'));
    assert.ok(!JSON.stringify(matched.message).includes('-74.006'));

    const invalid = await send({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'identify_vehicle', arguments: { latitude: 99.123456, longitude: -98.7654321 } }
    });
    assert.equal(invalid.message.result.isError, true);
    assert.ok(!JSON.stringify(invalid.message).includes('99.123456'));
    assert.ok(!JSON.stringify(invalid.message).includes('-98.7654321'));
    const malformed = await send(null, { raw: '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"identify_vehicle","arguments":{"latitude":11.111111,"longitude":"not-a-number"}}}' });
    assert.equal(malformed.message.result.isError, true);
    assert.ok(!JSON.stringify(malformed.message).includes('11.111111'));
    assert.equal(lines.length, 0, lines.join('\n'));
  } finally {
    await app.locals.mcp.close();
    store.db.close();
  }
});
