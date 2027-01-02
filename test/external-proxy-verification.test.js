import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { Telemetry } from '../server/telemetry.js';
import { Store } from '../server/store.js';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { createOAuth, presentOAuthGrants, PROXY_ADMIN_IDENTITY } from '../server/oauth.js';

const noopLogger = { info() {}, warn() {}, error() {} };
const defaultOrigin = 'https://eta.example.com';
const defaultRedirect = 'http://127.0.0.1:9999/callback';
const ALL_SCOPES = 'vehicles:read shares:read shares:create';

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

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

async function registerClient(agent, overrides = {}) {
  const res = await agent.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'External Verification Client', redirect_uris: [defaultRedirect], ...overrides })
  });
  return { res, body: await res.json() };
}

function authorizePath({ clientId, redirectUri = defaultRedirect, scope = ALL_SCOPES, challenge, resource = `${defaultOrigin}/mcp` }) {
  return `/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope, state: 'state-1', resource,
    code_challenge: challenge, code_challenge_method: 'S256'
  })}`;
}

async function followAuthorization(agent, authorizeUrl, { origin, decision = 'allow' } = {}) {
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
        if (decision === null) return { type: 'consent', res: page, interaction: url };
        const posted = await agent.request(url.pathname, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
          body: `decision=${encodeURIComponent(decision)}`
        });
        res = posted;
        continue;
      }
      res = page;
      continue;
    }
    res = await agent.request(url.pathname + url.search);
  }
  throw new Error('authorization redirect loop');
}

async function parseMcpResponse(response) {
  const type = response.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    const text = await response.text();
    return { status: response.status, message: text ? JSON.parse(text) : '' };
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
      status: response.status,
      message: messages.find(message => message && ('result' in message || 'error' in message)) ?? messages.at(-1)
    };
  }
  return { status: response.status, message: await response.text() };
}

test('minimal external config completes the real app MCP flow without Cloudflare assertions and ignores spoofed identities', async () => {
  const config = loadConfig({
    PUBLIC_ORIGIN: defaultOrigin,
    PORT: '3001',
    ADMIN_AUTH_MODE: 'external',
    MCP_ENABLED: 'true'
  });
  assert.equal(config.adminAuthMode, 'external');
  assert.equal(config.localPreview, false);
  assert.equal(config.mcpEnabled, true);
  assert.equal(config.publicOrigin, defaultOrigin);
  assert.equal(config.mcpResource, `${defaultOrigin}/mcp`);
  assert.equal(config.accessIssuer, undefined);
  assert.equal(config.accessAudience, undefined);

  const store = new Store(':memory:');
  const telemetry = new Telemetry();
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  const app = createApp({ telemetry, store, config, logger: noopLogger });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = createAgent(base, defaultOrigin);
  try {
    const client = await registerClient(agent);
    assert.equal(client.res.status, 201, JSON.stringify(client.body));
    const keys = pkce();
    const authPath = authorizePath({ clientId: client.body.client_id, challenge: keys.challenge });

    const initial = await agent.request(authPath);
    assert.equal(initial.status, 302);
    const handoffLocation = new URL(initial.headers.get('location'), defaultOrigin);
    assert.equal(handoffLocation.origin, defaultOrigin);
    assert.equal(handoffLocation.pathname, '/admin/mcp/authorize');
    assert.equal(handoffLocation.searchParams.get('return_to'), authPath);
    assert.equal(initial.headers.getSetCookie().some(cookie => cookie.startsWith('teslaeta_oauth_identity=')), false);

    const spoofHeaders = {
      'x-forwarded-user': 'attacker',
      'x-forwarded-email': 'attacker@example.com',
      'x-auth-request-email': 'attacker@example.com',
      'cf-access-authenticated-user-email': 'attacker@example.com',
      'cf-access-jwt-assertion': 'forged'
    };
    const unattributed = createAgent(base, defaultOrigin, spoofHeaders);
    const spoofedAuthorize = await unattributed.request(`${authPath}&accountId=attacker&email=attacker%40example.com&user=attacker`);
    assert.equal(spoofedAuthorize.status, 302);
    assert.equal(new URL(spoofedAuthorize.headers.get('location'), defaultOrigin).pathname, '/admin/mcp/authorize');
    assert.equal(spoofedAuthorize.headers.getSetCookie().some(cookie => cookie.startsWith('teslaeta_oauth_identity=')), false);

    // The successful flow sends no Cf-Access-Jwt-Assertion; the proxy is trusted directly.
    const proxyAgent = createAgent(base, defaultOrigin, { 'x-forwarded-user': 'attacker', 'x-forwarded-email': 'attacker@example.com' });
    const approved = await proxyAgent.request(
      `/admin/mcp/authorize?return_to=${encodeURIComponent(authPath)}&accountId=attacker&email=attacker%40example.com&user=attacker`
    );
    assert.equal(approved.status, 302);
    assert.equal(approved.headers.get('location'), authPath);
    const identityCookie = approved.headers.getSetCookie().find(cookie => cookie.startsWith('teslaeta_oauth_identity='));
    assert.ok(identityCookie);
    assert.match(identityCookie, /Path=\/;/);
    assert.match(identityCookie, /HttpOnly/);
    assert.match(identityCookie, /SameSite=Lax/);
    assert.match(identityCookie, /Secure/);
    const cookieValue = identityCookie.split(';')[0].split('=')[1];
    assert.ok(cookieValue.length >= 43);
    assert.ok(!cookieValue.includes('attacker') && !cookieValue.includes('proxy-admin') && !cookieValue.includes('@'));

    const consent = await followAuthorization(proxyAgent, authPath, { origin: defaultOrigin, decision: null });
    assert.equal(consent.type, 'consent');
    const consentPage = await consent.res.text();
    assert.match(consentPage, /Proxy-authenticated admin/);
    const consentPath = consent.interaction.pathname;

    const forged = createAgent(base, defaultOrigin, spoofHeaders);
    forged.jar.set('teslaeta_oauth_identity', 'forged-session-value');
    const forgedPost = await forged.request(`${consentPath}?accountId=attacker&email=attacker%40example.com`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: defaultOrigin },
      body: 'decision=allow&accountId=attacker&email=attacker%40example.com'
    });
    assert.equal(forgedPost.status, 403);
    const missingPost = await unattributed.request(consentPath, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: defaultOrigin },
      body: 'decision=allow'
    });
    assert.equal(missingPost.status, 403);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);

    const allowed = await proxyAgent.request(`${consentPath}?accountId=attacker&email=attacker%40example.com`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: defaultOrigin },
      body: 'decision=allow&accountId=attacker&email=attacker%40example.com'
    });
    assert.equal(allowed.status, 303);
    const resume = await proxyAgent.request(new URL(allowed.headers.get('location'), defaultOrigin).pathname);
    assert.equal(resume.status, 303);
    const redirect = new URL(resume.headers.get('location'));
    assert.equal(redirect.origin, 'http://127.0.0.1:9999');
    assert.equal(redirect.searchParams.get('iss'), `${defaultOrigin}/oauth`);
    const code = redirect.searchParams.get('code');
    assert.ok(code);

    const tokenRes = await proxyAgent.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: defaultRedirect,
        client_id: client.body.client_id, code_verifier: keys.verifier
      }).toString()
    });
    const tokens = await tokenRes.json();
    assert.equal(tokenRes.status, 200, JSON.stringify(tokens));
    assert.ok(tokens.access_token);

    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens.access_token}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_vehicles', arguments: {} } })
    });
    const mcp = await parseMcpResponse(mcpRes);
    assert.equal(mcp.status, 200);
    assert.deepEqual(mcp.message.result.structuredContent, { vehicles: [{ id: '1', name: 'Roadster' }] });

    const grantsRes = await fetch(`${base}/admin/api/mcp/grants`);
    assert.equal(grantsRes.status, 200);
    const grants = await grantsRes.json();
    const grant = grants.find(entry => entry.clientId === client.body.client_id);
    assert.ok(grant);
    assert.equal(grant.approverLabel, 'Proxy-authenticated admin');
    assert.equal(grant.userEmail, null);
    assert.deepEqual(grant.scopes, ['vehicles:read', 'shares:read', 'shares:create']);
    assert.deepEqual(Object.keys(grant).sort(), [
      'approverLabel', 'clientId', 'clientName', 'createdAt', 'expiresAt', 'id', 'lastUsedAt', 'scopes', 'userEmail'
    ]);
    const grantRow = store.db.prepare('SELECT account_id, user_email FROM oauth_grants WHERE id = ?').get(grant.id);
    assert.equal(grantRow.account_id, 'proxy-admin');
    assert.equal(grantRow.user_email, null);
    const account = store.getOAuthAccount('proxy-admin');
    assert.equal(account.email, null);
    assert.equal(account.name, 'Proxy-authenticated admin');
    assert.equal(store.getOAuthAccount('attacker'), undefined);

    const missingOrigin = await fetch(`${base}/admin/api/mcp/grants/${grant.id}`, {
      method: 'DELETE', headers: { 'X-Requested-With': 'TeslaETA' }
    });
    assert.equal(missingOrigin.status, 403);
    const wrongOrigin = await fetch(`${base}/admin/api/mcp/grants/${grant.id}`, {
      method: 'DELETE', headers: { origin: 'https://evil.example', 'X-Requested-With': 'TeslaETA' }
    });
    assert.equal(wrongOrigin.status, 403);
    const revoked = await fetch(`${base}/admin/api/mcp/grants/${grant.id}`, {
      method: 'DELETE', headers: { origin: defaultOrigin, 'X-Requested-With': 'TeslaETA' }
    });
    assert.equal(revoked.status, 204);
    const afterRevoke = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        Authorization: `Bearer ${tokens.access_token}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await app.locals.mcp?.close?.();
    store.db.close();
  }
});

test('grant labels are deterministic for shared proxy, Cloudflare, and local preview identities while keeping API fields compatible', () => {
  const now = 1_700_000_000_000;
  const store = new Store(':memory:');
  try {
    store.upsertOAuthAccount('proxy-admin', { email: null, name: 'Tampered Label' }, now);
    store.upsertOAuthAccount('cf-sub', { email: null, name: 'Cloudflare Name' }, now);
    store.upsertOAuthAccount('local-preview', { email: null, name: 'Local preview' }, now);
    const common = { clientId: 'client-1', clientName: 'Client', scopes: ['vehicles:read'], createdAt: now, expiresAt: now + 60_000 };
    store.upsertOAuthGrant({ id: 'A'.repeat(43), accountId: 'proxy-admin', userEmail: null, ...common });
    store.upsertOAuthGrant({ id: 'B'.repeat(43), accountId: 'cf-sub', userEmail: 'user@example.com', ...common });
    store.upsertOAuthGrant({ id: 'C'.repeat(43), accountId: 'cf-sub', userEmail: null, ...common });
    store.upsertOAuthGrant({ id: 'D'.repeat(43), accountId: 'local-preview', userEmail: null, ...common });
    const grants = presentOAuthGrants(store, store.listOAuthGrants(now), now);
    const byId = new Map(grants.map(grant => [grant.id, grant]));
    assert.equal(byId.get('A'.repeat(43)).approverLabel, 'Proxy-authenticated admin');
    assert.equal(byId.get('B'.repeat(43)).approverLabel, 'user@example.com');
    assert.equal(byId.get('C'.repeat(43)).approverLabel, 'Cloudflare Name');
    assert.equal(byId.get('D'.repeat(43)).approverLabel, 'Local preview');
    for (const grant of grants) {
      assert.deepEqual(Object.keys(grant).sort(), [
        'approverLabel', 'clientId', 'clientName', 'createdAt', 'expiresAt', 'id', 'lastUsedAt', 'scopes', 'userEmail'
      ]);
    }
    assert.deepEqual(PROXY_ADMIN_IDENTITY, { accountId: 'proxy-admin', email: null, name: 'Proxy-authenticated admin' });
    assert.ok(Object.isFrozen(PROXY_ADMIN_IDENTITY));
  } finally {
    store.db.close();
  }
});

test('local preview MCP flow keeps its deterministic label and skips admin sign-in', async () => {
  const config = loadConfig({ LOCAL_PREVIEW: 'true', MCP_ENABLED: 'true' });
  assert.equal(config.localPreview, true);
  assert.equal(config.mcpEnabled, true);
  assert.equal(config.publicOrigin, 'http://localhost:3001');
  assert.equal(config.accessIssuer, undefined);
  assert.equal(config.accessAudience, undefined);
  const previewOrigin = config.publicOrigin;
  const store = new Store(':memory:');
  const app = createApp({ telemetry: new Telemetry(), store, config, logger: noopLogger });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = createAgent(base, previewOrigin);
  try {
    const client = await registerClient(agent);
    assert.equal(client.res.status, 201, JSON.stringify(client.body));
    const keys = pkce();
    const authPath = authorizePath({
      clientId: client.body.client_id, challenge: keys.challenge, resource: `${previewOrigin}/mcp`
    });
    const result = await followAuthorization(agent, authPath, { origin: previewOrigin });
    assert.equal(result.type, 'redirect');
    const code = result.redirect.searchParams.get('code');
    assert.ok(code);
    const tokenRes = await agent.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: defaultRedirect,
        client_id: client.body.client_id, code_verifier: keys.verifier
      }).toString()
    });
    assert.equal(tokenRes.status, 200);
    const grants = await (await fetch(`${base}/admin/api/mcp/grants`)).json();
    assert.equal(grants.length, 1);
    assert.equal(grants[0].approverLabel, 'Local preview');
    assert.equal(grants[0].userEmail, null);
    const account = store.getOAuthAccount('local-preview');
    assert.equal(account.email, null);
    assert.equal(account.name, 'Local preview');
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await app.locals.mcp?.close?.();
    store.db.close();
  }
});

test('external-mode direct OAuth mount does not fall back to a Cloudflare verifier without admin handoff identity', async () => {
  const store = new Store(':memory:');
  const oauth = createOAuth({
    store,
    logger: noopLogger,
    config: { publicOrigin: defaultOrigin, localPreview: false, adminAuthMode: 'external', mcpEnabled: true },
    verifyCloudflareAccess: async () => ({ accountId: 'cf-user', email: 'cf@example.com', name: 'CF User' })
  });
  const app = express();
  oauth.mount(app);
  app.get('/admin/mcp/authorize', (req, res) => oauth.adminAuthorize(req, res));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const approved = await fetch(
      `${base}/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}&accountId=attacker`,
      { redirect: 'manual', headers: { 'cf-access-jwt-assertion': 'forged', 'x-forwarded-user': 'attacker' } }
    );
    assert.equal(approved.status, 403);
    assert.equal(approved.headers.get('set-cookie'), null);
    assert.equal(approved.headers.get('location'), null);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  }
});

test('docs and config examples expose only MCP_ENABLED and document the shared proxy identity', () => {
  const files = ['README.md', '.env.example', 'render.yaml', 'compose.yaml'];
  const textByFile = Object.fromEntries(files.map(file => [file, readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')]));
  const retired = ['MCP_OAUTH_ENABLED', 'MCP_OAUTH_CLIENTS', 'CF_ACCESS_MCP_AUD'];
  for (const [file, text] of Object.entries(textByFile)) {
    for (const name of retired) assert.ok(!text.includes(name), `${file} mentions retired ${name}`);
  }
  assert.equal(textByFile['.env.example'].match(/\bMCP_[A-Z0-9_]+\b/g)?.every(name => name === 'MCP_ENABLED'), true);
  assert.match(textByFile['README.md'], /ADMIN_AUTH_MODE=external/);
  assert.match(textByFile['README.md'], /Proxy-authenticated admin/);
  assert.match(textByFile['README.md'], /requires no Cloudflare Access settings/);
  assert.doesNotMatch(textByFile['README.md'], /per-user/i);
});
