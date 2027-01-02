import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Telemetry } from '../server/telemetry.js';
import { Store } from '../server/store.js';
import { createApp } from '../server/app.js';
import { createLogger } from '../server/logger.js';
import { PROXY_ADMIN_IDENTITY } from '../server/oauth.js';

const noopLogger = { info() {}, warn() {}, error() {} };
const defaultOrigin = 'https://eta.example.com';
const defaultRedirect = 'http://127.0.0.1:9999/callback';
const MODERN_VERSION = '2026-07-28';
const ALL_SCOPES = 'vehicles:read shares:read shares:create';
const CANONICAL_RESOURCE_METADATA_URL = 'https://eta.example.com/.well-known/oauth-protected-resource/mcp';

function captureLogs() {
  const lines = [];
  return { lines, logger: createLogger({ now: () => new Date('2026-10-26T16:04:12Z'), write: line => lines.push(line) }) };
}

function createAgent(base, origin, defaultHeaders = {}) {
  const jar = new Map();
  const remember = res => {
    for (const cookie of res.headers.getSetCookie?.() || []) {
      const [pair, ...attrs] = cookie.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      const expired = attrs.some(attr => /max-age=0/i.test(attr) || /expires=Thu, 01 Jan 1970/i.test(attr));
      if (expired || value === '') jar.delete(name); else jar.set(name, value);
    }
  };
  async function request(pathOrUrl, init = {}) {
    const target = /^https?:\/\//.test(pathOrUrl) ? new URL(pathOrUrl) : new URL(pathOrUrl, origin);
    if (/^https?:\/\//.test(pathOrUrl) && target.origin !== origin) throw new Error(`unexpected external request ${pathOrUrl}`);
    const url = /^https?:\/\//.test(pathOrUrl) ? base + target.pathname + target.search : new URL(pathOrUrl, base).href;
    const headers = { ...defaultHeaders, ...(init.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const res = await fetch(url, { ...init, headers, redirect: 'manual' });
    remember(res);
    return res;
  }
  return { request, jar };
}

async function startApp({ origin = defaultOrigin, logger = noopLogger, external = false, agentHeaders = {} } = {}) {
  const store = new Store(':memory:');
  const telemetry = new Telemetry();
  store.saveSharingOrigin('https://share.example.com');
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from('5YJ3E1EA7KF000001'));
  telemetry.ingest('teslamate/cars/2/display_name', Buffer.from('Model 3'));
  telemetry.ingest('teslamate/cars/2/vin', Buffer.from('5YJ3E1EA7KF000002'));
  const identity = { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
  const app = createApp({
    telemetry, store, logger,
    ...(external ? {
      config: { publicOrigin: origin, localPreview: false, adminAuthMode: 'external', mcpEnabled: true }
    } : {
      config: {
        publicOrigin: origin, localPreview: false, adminAuthMode: 'cloudflare', mcpEnabled: true,
        accessIssuer: 'https://team.cloudflareaccess.com', accessAudience: 'admin-aud'
      },
      verifyAdmin: async req => {
        if (req.get('x-test-admin') !== 'yes') throw new Error('no admin');
        req.accessIdentity = identity;
      },
      verifyOAuthAccess: async req => {
        if (req.get('x-test-admin') !== 'yes') throw new Error('no admin identity');
        return identity;
      }
    })
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, base, app, store, telemetry,
    agent: createAgent(base, origin, agentHeaders),
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      await app.locals.mcp?.close?.();
      store.db.close();
    }
  };
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

async function registerClient(agent, overrides = {}) {
  const res = await agent.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Integration Test Client', redirect_uris: [defaultRedirect], ...overrides })
  });
  return { res, body: await res.json() };
}

async function followAuthorization(agent, authorizeUrl, { origin } = {}) {
  let res = await agent.request(authorizeUrl);
  for (let step = 0; step < 12; step++) {
    if (![301, 302, 303, 307, 308].includes(res.status)) return { type: 'response', res };
    const location = res.headers.get('location');
    if (!location) return { type: 'response', res };
    const url = new URL(location, origin);
    if (url.origin !== origin) return { type: 'redirect', res, redirect: url };
    if (url.pathname.startsWith('/oauth/interaction/')) {
      const page = await agent.request(url.pathname + url.search);
      if (page.status === 200) {
        const posted = await agent.request(url.pathname, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
          body: 'decision=allow'
        });
        res = posted;
        continue;
      }
      res = page;
      continue;
    }
    const adminHandoff = url.pathname === '/admin/mcp/authorize';
    res = await agent.request(url.pathname + url.search, adminHandoff ? { headers: { 'x-test-admin': 'yes' } } : {});
  }
  throw new Error('authorization redirect loop');
}

function authorizeUrl(env, { clientId, scope, challenge }) {
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: defaultRedirect,
    scope, state: 'state-1', resource: `${env.origin}/mcp`,
    code_challenge: challenge, code_challenge_method: 'S256'
  });
  return `/oauth/authorize?${params}`;
}

async function obtainToken(env, scope) {
  const client = await registerClient(env.agent);
  assert.equal(client.res.status, 201, JSON.stringify(client.body));
  const keys = pkce();
  const result = await followAuthorization(env.agent, authorizeUrl(env, {
    clientId: client.body.client_id, scope, challenge: keys.challenge
  }), { origin: env.origin });
  assert.equal(result.type, 'redirect');
  const code = result.redirect.searchParams.get('code');
  assert.ok(code, `expected code in ${result.redirect.href}`);
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: defaultRedirect,
    client_id: client.body.client_id, code_verifier: keys.verifier
  });
  const tokenRes = await env.agent.request('/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString()
  });
  const token = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(token));
  assert.ok(token.access_token);
  return { client: client.body, ...token };
}

async function parseMcpResponse(response) {
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    const text = await response.text();
    return { status: response.status, headers: response.headers, message: text ? JSON.parse(text) : '' };
  }
  if (type.includes('text/event-stream')) {
    const text = await response.text();
    const messages = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data) messages.push(JSON.parse(data));
    }
    return {
      status: response.status, headers: response.headers,
      message: messages.find(message => message && ('result' in message || 'error' in message)) ?? messages.at(-1)
    };
  }
  return { status: response.status, headers: response.headers, message: await response.text() };
}

async function sendMcp(env, { token, method = 'POST', headers = {}, body, raw } = {}) {
  const hasBody = raw !== undefined || body !== undefined;
  const response = await fetch(`${env.base}/mcp`, {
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

function legacy(env, token, method, params) {
  return sendMcp(env, { token, body: { jsonrpc: '2.0', id: 1, method, ...(params !== undefined ? { params } : {}) } });
}

function legacyTool(env, token, name, args = {}) {
  return legacy(env, token, 'tools/call', { name, arguments: args });
}

function modern(env, token, method, params = {}) {
  const headers = { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': method };
  if (typeof params.name === 'string') headers['Mcp-Name'] = params.name;
  return sendMcp(env, {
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

function adminHeaders(extra = {}) {
  return { 'x-test-admin': 'yes', ...extra };
}

test('only the admin MCP handoff is admin-protected while OAuth, metadata, and MCP endpoints stay public', async () => {
  const env = await startApp();
  try {
    const returnTo = '/oauth/authorize?client_id=example&state=handoff';
    const protectedHandoff = await fetch(`${env.base}/admin/mcp/authorize?return_to=${encodeURIComponent(returnTo)}`, { redirect: 'manual' });
    assert.equal(protectedHandoff.status, 403);

    const handoff = await fetch(`${env.base}/admin/mcp/authorize?return_to=${encodeURIComponent(returnTo)}`, {
      headers: { 'x-test-admin': 'yes' }, redirect: 'manual'
    });
    assert.ok(handoff.status >= 300 && handoff.status < 400, String(handoff.status));
    assert.equal(new URL(handoff.headers.get('location'), env.origin).pathname + new URL(handoff.headers.get('location'), env.origin).search, returnTo);
    assert.match(handoff.headers.get('set-cookie') || '', /HttpOnly/i);

    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) {
      assert.equal((await fetch(`${env.base}${path}`)).status, 200, path);
    }
    const client = await registerClient(env.agent);
    assert.equal(client.res.status, 201);
    const authorizePath = authorizeUrl(env, {
      clientId: client.body.client_id, scope: 'vehicles:read', challenge: pkce().challenge
    });
    const authorize = await env.agent.request(authorizePath);
    assert.ok(authorize.status >= 300 && authorize.status < 400, String(authorize.status));
    const redirect = new URL(authorize.headers.get('location'), env.origin);
    assert.equal(redirect.origin, env.origin);
    assert.equal(redirect.pathname, '/admin/mcp/authorize');
    assert.equal(redirect.searchParams.get('return_to'), authorizePath);

    const mcpUnauthenticated = await sendMcp(env, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(mcpUnauthenticated.status, 401);
  } finally { await env.close(); }
});

test('external admin mode completes full MCP OAuth flow, tools, and grant management without Cloudflare Access', async () => {
  const spoofHeaders = {
    'x-forwarded-user': 'attacker',
    'x-forwarded-email': 'attacker@example.com',
    'cf-access-authenticated-user-email': 'attacker@example.com',
    'cf-access-jwt-assertion': 'forged'
  };
  const env = await startApp({ external: true, agentHeaders: spoofHeaders });
  try {
    const tokens = await obtainToken(env, ALL_SCOPES);
    const listed = await legacyTool(env, tokens.access_token, 'list_vehicles');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.message.result.structuredContent, {
      vehicles: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Model 3' }]
    });
    const created = await legacyTool(env, tokens.access_token, 'create_share', { carId: '1', label: 'External MCP', durationMinutes: 60 });
    assert.equal(created.status, 200);
    assert.equal(created.message.result.structuredContent.label, 'External MCP');

    const grantsRes = await fetch(`${env.base}/admin/api/mcp/grants`, { headers: spoofHeaders });
    assert.equal(grantsRes.status, 200);
    const grants = await grantsRes.json();
    const grant = grants.find(entry => entry.clientId === tokens.client.client_id);
    assert.ok(grant);
    assert.equal(grant.userEmail, null);
    assert.equal(grant.approverLabel, 'Proxy-authenticated admin');
    assert.deepEqual(Object.keys(grant).sort(), [
      'approverLabel', 'clientId', 'clientName', 'createdAt', 'expiresAt', 'id', 'lastUsedAt', 'scopes', 'userEmail'
    ]);
    assert.deepEqual(grant.scopes, ['vehicles:read', 'shares:read', 'shares:create']);
    const grantRow = env.store.db.prepare('SELECT account_id, user_email FROM oauth_grants WHERE id = ?').get(grant.id);
    assert.equal(grantRow.account_id, PROXY_ADMIN_IDENTITY.accountId);
    assert.equal(grantRow.user_email, null);
    const account = env.store.getOAuthAccount(PROXY_ADMIN_IDENTITY.accountId);
    assert.equal(account.email, null);
    assert.equal(account.name, 'Proxy-authenticated admin');
    assert.equal(PROXY_ADMIN_IDENTITY.name, 'Proxy-authenticated admin');

    const noOrigin = await fetch(`${env.base}/admin/api/mcp/grants/${grant.id}`, {
      method: 'DELETE', headers: { 'X-Requested-With': 'TeslaETA' }
    });
    assert.equal(noOrigin.status, 403);
    const revoked = await fetch(`${env.base}/admin/api/mcp/grants/${grant.id}`, {
      method: 'DELETE', headers: { origin: env.origin, 'X-Requested-With': 'TeslaETA' }
    });
    assert.equal(revoked.status, 204);
    const afterRevoke = await legacy(env, tokens.access_token, 'tools/list');
    assert.equal(afterRevoke.status, 401);
    assert.equal(afterRevoke.message.error, 'invalid_token');
  } finally { await env.close(); }
});

test('app-mounted MCP uses real OAuth bearer auth, metadata challenge, and rejects wrong or revoked tokens', async () => {
  const env = await startApp();
  try {
    const missing = await sendMcp(env, { token: null, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(missing.status, 401);
    assert.equal(missing.message.error, 'invalid_token');
    const challenge = missing.headers.get('www-authenticate');
    assert.match(challenge, /Bearer/);
    assert.ok(challenge.includes(`resource_metadata="${CANONICAL_RESOURCE_METADATA_URL}"`), challenge);
    assert.ok(!challenge.includes('resource_metadata="https://eta.example.com/.well-known/oauth-protected-resource"'), challenge);
    assert.equal(missing.headers.get('cache-control'), 'no-store');

    const wrong = await sendMcp(env, { token: 'not-a-real-token', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.message.error, 'invalid_token');
    assert.ok(!JSON.stringify(wrong.message).includes('not-a-real-token'));
    assert.ok(!String(wrong.headers.get('www-authenticate')).includes('not-a-real-token'));

    const tokens = await obtainToken(env, ALL_SCOPES);
    const allowed = await legacy(env, tokens.access_token, 'tools/list');
    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.message.result.tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);

    const grantsRes = await fetch(`${env.base}/admin/api/mcp/grants`, { headers: adminHeaders() });
    assert.equal(grantsRes.status, 200);
    const grants = await grantsRes.json();
    const grant = grants.find(entry => entry.clientId === tokens.client.client_id);
    assert.ok(grant);
    const revokeRes = await fetch(`${env.base}/admin/api/mcp/grants/${grant.id}`, {
      method: 'DELETE',
      headers: adminHeaders({ origin: env.origin, 'X-Requested-With': 'TeslaETA' })
    });
    assert.equal(revokeRes.status, 204);

    const revoked = await legacy(env, tokens.access_token, 'tools/list');
    assert.equal(revoked.status, 401);
    assert.equal(revoked.message.error, 'invalid_token');
    assert.ok(!JSON.stringify(revoked.message).includes(tokens.access_token));
  } finally { await env.close(); }
});

test('app-mounted MCP enforces tool scopes for partial tokens and serves legacy and modern full-scope requests', async () => {
  const env = await startApp();
  try {
    const partial = await obtainToken(env, 'vehicles:read');
    const vehicles = await legacyTool(env, partial.access_token, 'list_vehicles');
    assert.equal(vehicles.status, 200);
    assert.deepEqual(vehicles.message.result.structuredContent, {
      vehicles: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Model 3' }]
    });
    const denied = await legacyTool(env, partial.access_token, 'create_share', { carId: '1' });
    assert.equal(denied.status, 403);
    assert.equal(denied.message.error, 'insufficient_scope');
    assert.match(denied.headers.get('www-authenticate'), /scope="shares:create"/);
    assert.ok(denied.headers.get('www-authenticate').includes(`resource_metadata="${CANONICAL_RESOURCE_METADATA_URL}"`));
    assert.equal(env.store.list().length, 0);

    const full = await obtainToken(env, ALL_SCOPES);
    const initialized = await legacy(env, full.access_token, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'integration', version: '1.0.0' }
    });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.message.result.serverInfo.name, 'TeslaETA');

    const legacyTools = await legacy(env, full.access_token, 'tools/list');
    assert.equal(legacyTools.status, 200);
    assert.deepEqual(legacyTools.message.result.tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);

    const created = await legacyTool(env, full.access_token, 'create_share', { carId: '1', label: 'Trip', durationMinutes: 90 });
    assert.equal(created.status, 200);
    const share = created.message.result.structuredContent;
    assert.equal(share.label, 'Trip');
    assert.ok(share.url.startsWith('https://share.example.com/s/'));
    assert.equal(share.expiresAt - share.createdAt, 90 * 60000);

    const modernTools = await modern(env, full.access_token, 'tools/list');
    assert.equal(modernTools.status, 200);
    assert.deepEqual(modernTools.message.result.tools.map(tool => tool.name).sort(), ['create_share', 'identify_vehicle', 'list_shares', 'list_vehicles']);
    const modernList = await modern(env, full.access_token, 'tools/call', { name: 'list_shares', arguments: {} });
    assert.equal(modernList.status, 200);
    assert.equal(modernList.message.result.structuredContent.shares.find(entry => entry.id === share.id).url, share.url);

    const modernDenied = await modern(env, partial.access_token, 'tools/call', { name: 'create_share', arguments: { carId: '1' } });
    assert.equal(modernDenied.status, 403);
    assert.match(modernDenied.headers.get('www-authenticate'), /scope="shares:create"/);
    assert.ok(modernDenied.headers.get('www-authenticate').includes(`resource_metadata="${CANONICAL_RESOURCE_METADATA_URL}"`));
  } finally { await env.close(); }
});

test('app-mounted MCP consumes raw bodies and handles malformed, oversized, and non-JSON bodies as MCP JSON responses', { timeout: 20000 }, async () => {
  const env = await startApp();
  try {
    const tokens = await obtainToken(env, ALL_SCOPES);

    // Larger than the 24kb global admin parser limit, proving /mcp is mounted
    // before express.json() and the raw request stream is consumed by MCP.
    const padded = await sendMcp(env, {
      token: tokens.access_token,
      raw: ' '.repeat(30000) + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    assert.equal(padded.status, 200);
    assert.equal(padded.message.result.tools.length, 4);

    const malformed = await sendMcp(env, {
      token: tokens.access_token,
      raw: '{"secret":"private-malformed-token",'
    });
    assert.equal(malformed.status, 400);
    assert.match(malformed.headers.get('content-type') || '', /application\/json/);
    assert.ok(malformed.message.error);
    assert.equal(malformed.message.error.code, -32700);
    assert.ok(!JSON.stringify(malformed.message).includes('private-malformed-token'));

    const oversized = await sendMcp(env, {
      token: tokens.access_token,
      raw: 'x'.repeat(4 * 1024 * 1024 + 1)
    });
    assert.equal(oversized.status, 413);
    assert.match(oversized.headers.get('content-type') || '', /application\/json/);
    assert.ok(oversized.message.error);
    assert.equal(oversized.message.error.code, -32000);
    assert.match(oversized.message.error.message, /Payload Too Large/);

    const wrongType = await sendMcp(env, {
      token: tokens.access_token,
      raw: '{}',
      headers: { 'Content-Type': 'text/plain' }
    });
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.message.error.code, -32000);
  } finally { await env.close(); }
});

test('admin share routes retain validation, restore/remove, link recovery, and sharing-origin behavior', async () => {
  const env = await startApp();
  const headers = adminHeaders({ origin: env.origin, 'X-Requested-With': 'TeslaETA', 'Content-Type': 'application/json' });
  try {
    const createdRes = await fetch(`${env.base}/admin/api/shares`, {
      method: 'POST', headers, body: JSON.stringify({ carId: '1', label: 'Admin Trip', hours: 1 })
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    assert.ok(created.id);
    assert.ok(created.url.startsWith('https://share.example.com/s/'));
    assert.equal(created.label, 'Admin Trip');
    assert.equal(created.expiresAt - created.createdAt, 3600000);

    const invalidRes = await fetch(`${env.base}/admin/api/shares`, {
      method: 'POST', headers, body: JSON.stringify({ carId: 'missing', label: 'x', hours: 1 })
    });
    assert.equal(invalidRes.status, 400);
    assert.deepEqual(await invalidRes.json(), { error: 'Choose a vehicle. Link names must be 100 characters or fewer.' });

    const invalidExpiryRes = await fetch(`${env.base}/admin/api/shares`, {
      method: 'POST', headers, body: JSON.stringify({ carId: '1', hours: 0 })
    });
    assert.equal(invalidExpiryRes.status, 400);
    assert.deepEqual(await invalidExpiryRes.json(), { error: 'Enter a duration of at least 1 minute.' });

    const recentExpired = env.store.create('1', 'Expired recent', 1, Date.now() - 2 * 3600000);
    const oldExpired = env.store.create('1', 'Expired old', 1, Date.now() - 26 * 3600000);

    const listRes = await fetch(`${env.base}/admin/api/shares`, { headers: adminHeaders() });
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.ok(list.some(share => share.id === created.id && share.recoverable === true && share.viewers === 0));
    assert.ok(list.some(share => share.id === recentExpired.id && share.recoverable === true));
    assert.ok(!list.some(share => share.id === oldExpired.id));

    const expiredLink = await fetch(`${env.base}/admin/api/shares/${recentExpired.id}/link`, { headers: adminHeaders() });
    assert.equal(expiredLink.status, 404);
    assert.deepEqual(await expiredLink.json(), { error: 'This link is expired, revoked, or was created before link recovery was available.' });

    const restoreRes = await fetch(`${env.base}/admin/api/shares/${recentExpired.id}/expiration`, {
      method: 'PATCH', headers, body: JSON.stringify({ hours: 1 })
    });
    assert.equal(restoreRes.status, 200);
    const restored = await restoreRes.json();
    assert.equal(restored.id, recentExpired.id);
    assert.ok(restored.expiresAt > Date.now());
    const restoredLink = await fetch(`${env.base}/admin/api/shares/${recentExpired.id}/link`, { headers: adminHeaders() });
    assert.equal(restoredLink.status, 200);
    assert.ok((await restoredLink.json()).url.startsWith('https://share.example.com/s/'));

    const missingRestore = await fetch(`${env.base}/admin/api/shares/not-a-link/expiration`, {
      method: 'PATCH', headers, body: JSON.stringify({ hours: 1 })
    });
    assert.equal(missingRestore.status, 404);
    assert.deepEqual(await missingRestore.json(), { error: 'This link was removed or is no longer available to restore.' });

    const invalidPatch = await fetch(`${env.base}/admin/api/shares/${created.id}/expiration`, {
      method: 'PATCH', headers, body: JSON.stringify({ hours: 0 })
    });
    assert.equal(invalidPatch.status, 400);
    assert.deepEqual(await invalidPatch.json(), { error: 'Enter a duration of at least 1 minute.' });

    const deleteRes = await fetch(`${env.base}/admin/api/shares/${created.id}`, { method: 'DELETE', headers });
    assert.equal(deleteRes.status, 204);
    const deletedLink = await fetch(`${env.base}/admin/api/shares/${created.id}/link`, { headers: adminHeaders() });
    assert.equal(deletedLink.status, 404);
    const deleteMissing = await fetch(`${env.base}/admin/api/shares/${created.id}`, { method: 'DELETE', headers });
    assert.equal(deleteMissing.status, 204);

    const crossOrigin = await fetch(`${env.base}/admin/api/shares`, {
      method: 'POST', headers: adminHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ carId: '1', hours: 1 })
    });
    assert.equal(crossOrigin.status, 403);
    const unauthenticated = await fetch(`${env.base}/admin/api/shares`);
    assert.equal(unauthenticated.status, 403);

    const configRes = await fetch(`${env.base}/admin/api/mcp/config`, { headers: adminHeaders() });
    assert.equal(configRes.status, 200);
    assert.deepEqual(await configRes.json(), { enabled: true, url: `${env.origin}/mcp` });
  } finally { await env.close(); }
});

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitForListening(child, output) {
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (output.stdout.includes('Tesla ETA listening')) resolve(); });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited before listening (${code}): ${output.stderr}`)));
  });
}

test('shutdown closes the listener before closing MCP exactly once, then closes the database', { timeout: 10000 }, async t => {
  const port = await freePort();
  const preload = `
import { writeSync } from 'node:fs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
const originalCreateServer = http.createServer;
http.createServer = function (...args) {
  const server = originalCreateServer.apply(this, args);
  const originalServerClose = server.close;
  server.close = function (...closeArgs) {
    writeSync(2, '@@event:server-close\\n');
    return originalServerClose.apply(this, closeArgs);
  };
  const mcp = args[0]?.locals?.mcp;
  if (mcp && typeof mcp.close === 'function') {
    const close = mcp.close;
    mcp.close = function (...closeArgs) {
      writeSync(2, '@@event:mcp-close listening=' + server.listening + '\\n');
      return close.apply(this, closeArgs);
    };
  }
  return server;
};
const originalClose = DatabaseSync.prototype.close;
DatabaseSync.prototype.close = function (...args) {
  writeSync(2, '@@event:db-close\\n');
  return originalClose.apply(this, args);
};
`;
  const preloadUrl = `data:text/javascript,${encodeURIComponent(preload)}`;
  const child = spawn(process.execPath, ['--import', preloadUrl, fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: { ...process.env, PORT: String(port), LOCAL_PREVIEW: 'true', MCP_ENABLED: 'true', DATABASE_PATH: ':memory:' }
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { output.stdout += chunk; });
  child.stderr.on('data', chunk => { output.stderr += chunk; });
  const exited = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await waitForListening(child, output);
  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 0, output.stderr);
  const events = output.stderr.split(/\r?\n/).filter(line => line.startsWith('@@event:')).map(line => line.slice('@@event:'.length));
  assert.deepEqual(events, ['server-close', 'mcp-close listening=false', 'db-close']);
});

test('shutdown does not hang on an open SSE connection', { timeout: 15000 }, async t => {
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: { ...process.env, PORT: String(port), LOCAL_PREVIEW: 'true', MCP_ENABLED: 'true', DATABASE_PATH: ':memory:' }
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { output.stdout += chunk; });
  child.stderr.on('data', chunk => { output.stderr += chunk; });
  const exited = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await waitForListening(child, output);
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/admin/api/viewers/events`, { signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const firstChunk = await reader.read();
  assert.ok(firstChunk.value?.length > 0);
  child.kill('SIGTERM');
  let timer;
  try {
    const code = await Promise.race([
      exited.then(([exitCode]) => exitCode),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('shutdown timed out')), 5000); })
    ]);
    assert.equal(code, 0, output.stderr);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader.cancel().catch(() => {});
  }
});

test('MCP errors are logged safely without raw messages or secrets', async () => {
  const { lines, logger } = captureLogs();
  const env = await startApp({ logger });
  try {
    const tokens = await obtainToken(env, ALL_SCOPES);
    const secret = 'private-malformed-body-secret';
    const response = await sendMcp(env, {
      token: tokens.access_token,
      raw: `{"secret":"${secret}"`,
      headers: { 'Content-Type': 'text/plain' }
    });
    assert.equal(response.status, 415);
    assert.ok(lines.some(line => /ERROR MCP request failed operation="mcp" reason="Unexpected error" source="server\/mcp\.js:\d+"$/.test(line)), lines.join('\n'));
    assert.ok(!lines.join('\n').includes(secret));
    assert.ok(!lines.join('\n').includes(tokens.access_token));
    assert.ok(!lines.join('\n').includes('Unsupported Media Type'));
  } finally { await env.close(); }
});
