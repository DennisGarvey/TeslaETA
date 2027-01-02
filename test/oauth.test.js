import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Telemetry } from '../server/telemetry.js';
import { Store, hash } from '../server/store.js';
import { createApp } from '../server/app.js';
import {
  createOAuth, MCP_SCOPES, ACCESS_TOKEN_TTL, GRANT_TTL, validateRedirectUri,
  normalizeDcrMetadata, isAllowedCimdUrl, createSafeCimdFetch, isValidGrantId
} from '../server/oauth.js';
import { createOAuthAdapter } from '../server/oauth-adapter.js';
import { createCloudflareAccessVerifier, cloudflareIdentity } from '../server/access-auth.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';

const noopLogger = { info() {}, warn() {}, error() {} };
const defaultOrigin = 'http://localhost:3000';
const defaultRedirect = 'http://127.0.0.1:9999/callback';

function createAgent(base, origin) {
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
    const headers = { ...(init.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const res = await fetch(url, { ...init, headers, redirect: 'manual' });
    remember(res);
    return res;
  }
  return { request, jar };
}

function createPathAwareAgent(base, origin) {
  const jar = new Map();
  const matchesPath = (cookiePath, requestPath) => cookiePath === '/'
    || requestPath === cookiePath
    || requestPath.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
  const remember = res => {
    for (const cookie of res.headers.getSetCookie?.() || []) {
      const [pair, ...attrs] = cookie.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      const pathAttr = attrs.find(attr => /^\s*path=/i.test(attr));
      const path = pathAttr ? pathAttr.slice(pathAttr.indexOf('=') + 1).trim() : '/';
      const expired = attrs.some(attr => /max-age=0/i.test(attr) || /expires=Thu, 01 Jan 1970/i.test(attr));
      if (expired || value === '') jar.delete(name); else jar.set(name, { value, path });
    }
  };
  const agent = {
    jar,
    lastRequestHeaders: null,
    async request(pathOrUrl, init = {}) {
      const target = /^https?:\/\//.test(pathOrUrl) ? new URL(pathOrUrl) : new URL(pathOrUrl, origin);
      if (/^https?:\/\//.test(pathOrUrl) && target.origin !== origin) throw new Error(`unexpected external request ${pathOrUrl}`);
      const url = /^https?:\/\//.test(pathOrUrl) ? base + target.pathname + target.search : new URL(pathOrUrl, base).href;
      const headers = { ...(init.headers || {}) };
      const cookieHeader = headers.cookie ?? [...jar]
        .filter(([, cookie]) => matchesPath(cookie.path, target.pathname))
        .map(([name, cookie]) => `${name}=${cookie.value}`).join('; ');
      if (cookieHeader) headers.cookie = cookieHeader;
      agent.lastRequestHeaders = headers;
      const res = await fetch(url, { ...init, headers, redirect: 'manual' });
      remember(res);
      return res;
    }
  };
  return agent;
}

function createFakeHttpsRequest({ body = '{}', status = 200, hang = false } = {}) {
  const calls = [];
  const requestFn = (options, callback) => {
    calls.push(options);
    const request = new EventEmitter();
    let finished = false;
    request.destroy = error => {
      if (finished) return;
      finished = true;
      request.emit('error', error || new Error('Client metadata request aborted'));
    };
    request.end = () => {
      if (hang) {
        options.signal?.addEventListener('abort', () => request.destroy(options.signal.reason), { once: true });
        return;
      }
      const response = Readable.from([Buffer.from(body)]);
      response.statusCode = status;
      response.headers = { 'content-type': 'application/json' };
      setImmediate(() => { if (!finished) callback(response); });
    };
    return request;
  };
  return { requestFn, calls };
}

async function startApp(options = {}) {
  const origin = options.origin || defaultOrigin;
  const store = options.store || new Store(':memory:');
  const config = { publicOrigin: origin, localPreview: true, mcpEnabled: true, ...(options.config || {}) };
  const app = createApp({
    telemetry: new Telemetry(), store, config,
    verifyOAuthAccess: options.verifyOAuthAccess,
    verifyAdmin: options.verifyAdmin,
    logger: noopLogger
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = createAgent(base, origin);
  agent.approvalHeaders = options.approvalHeaders || {};
  return {
    origin, base, app, store, agent,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      store.db.close();
    }
  };
}

async function startDirectOAuth(options = {}) {
  const origin = options.origin || defaultOrigin;
  const store = options.store || new Store(':memory:');
  const oauth = createOAuth({
    store, logger: options.logger || noopLogger, fetch: options.fetch, clients: options.clients, now: options.now,
    maxDynamicClients: options.maxDynamicClients, registrationLimits: options.registrationLimits,
    identitySessionLimit: options.identitySessionLimit,
    config: { publicOrigin: origin, localPreview: true, ...(options.config || {}) },
    verifyOAuthAccess: options.verifyOAuthAccess,
    verifyCloudflareAccess: options.verifyCloudflareAccess
  });
  const app = express();
  oauth.mount(app);
  app.get('/admin/mcp/authorize', (req, res) => oauth.adminAuthorize(req, res));
  app.get('/mcp', oauth.bearerAuth, (req, res) => res.json({ ...req.auth, resource: req.auth.resource.href }));
  app.get('/scoped', oauth.requireBearerAuth({ requiredScopes: ['shares:create'] }), (req, res) => res.json({ scopes: req.auth.scopes }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = createAgent(base, origin);
  agent.approvalHeaders = options.approvalHeaders || {};
  let closed = false;
  return {
    origin, base, store, oauth, agent,
    async close({ closeStore = true } = {}) {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      if (closeStore && store.db.isOpen) store.db.close();
    }
  };
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function setInteractionGrantId(store, uid, grantId) {
  const row = store.db.prepare("SELECT payload FROM oidc_models WHERE model = 'Interaction' AND id_hash = ?").get(hash(uid));
  assert.ok(row, `missing interaction ${uid}`);
  const payload = JSON.parse(row.payload);
  payload.grantId = grantId;
  store.db.prepare("UPDATE oidc_models SET payload = ? WHERE model = 'Interaction' AND id_hash = ?").run(JSON.stringify(payload), hash(uid));
}

async function registerClient(agent, overrides = {}) {
  const res = await agent.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'OAuth Test Client', redirect_uris: [defaultRedirect], ...overrides })
  });
  return { res, body: await res.json() };
}

async function followAuthorization(agent, authorizeUrl, { origin, decision = 'allow' } = {}) {
  let res = await agent.request(authorizeUrl);
  for (let step = 0; step < 12; step++) {
    if (![301, 302, 303, 307, 308].includes(res.status)) return { type: 'response', res };
    const location = res.headers.get('location');
    if (!location) return { type: 'response', res };
    const url = new URL(location, origin);
    if (url.origin !== origin) return { type: 'redirect', res, redirect: url };
    if (url.pathname === '/admin/mcp/authorize') {
      res = await agent.request(url.pathname + url.search, { headers: { ...(agent.approvalHeaders || {}) } });
      continue;
    }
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

function authorizeUrl({ clientId, redirectUri = defaultRedirect, scope = 'vehicles:read', resource = `${defaultOrigin}/mcp`, challenge, state = 'state-1', extra = {} }) {
  const params = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope, state, resource });
  if (challenge) { params.set('code_challenge', challenge); params.set('code_challenge_method', 'S256'); }
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `/oauth/authorize?${params}`;
}

async function exchangeCode(env, clientId, code, verifier, redirectUri = defaultRedirect, extra = {}) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, ...(verifier ? { code_verifier: verifier } : {}), ...extra });
  const res = await env.agent.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  return { res, body: await res.json() };
}

async function refresh(env, clientId, refreshToken, extra = {}) {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...extra });
  const res = await env.agent.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  return { res, body: await res.json() };
}

async function obtainTokens(env, { scope = 'vehicles:read shares:read', resource, redirectUri = defaultRedirect, verifier } = {}) {
  const client = await registerClient(env.agent, { redirect_uris: [redirectUri] });
  assert.equal(client.res.status, 201, JSON.stringify(client.body));
  const keys = pkce();
  const codeVerifier = verifier || keys.verifier;
  const result = await followAuthorization(env.agent, authorizeUrl({
    clientId: client.body.client_id, redirectUri, scope, resource: resource || `${env.origin}/mcp`, challenge: keys.challenge
  }), { origin: env.origin });
  assert.equal(result.type, 'redirect');
  const code = result.redirect.searchParams.get('code');
  assert.ok(code, `expected code in ${result.redirect.href}`);
  const token = await exchangeCode(env, client.body.client_id, code, codeVerifier, redirectUri);
  return { client: client.body, code, verifier: codeVerifier, redirect: result.redirect, ...token };
}

test('OAuth metadata uses PUBLIC_ORIGIN and not the sharing origin', async () => {
  const env = await startApp({ origin: 'https://eta.example.com' });
  try {
    env.store.saveSharingOrigin('https://share.example.com');
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await env.agent.request(path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const body = await res.json();
      assert.equal(body.resource, 'https://eta.example.com/mcp');
      assert.deepEqual(body.authorization_servers, ['https://eta.example.com/oauth']);
      assert.deepEqual(body.scopes_supported, [...MCP_SCOPES]);
      assert.ok(!JSON.stringify(body).includes('share.example.com'));
    }
    assert.equal((await env.agent.request('/.well-known/oauth-protected-resource/mcp', { method: 'POST' })).status, 405);
    assert.equal((await env.agent.request('/.well-known/oauth-protected-resource/mcp', { method: 'OPTIONS' })).status, 204);
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/oauth']) {
      const res = await env.agent.request(path);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.issuer, 'https://eta.example.com/oauth');
      assert.equal(body.authorization_endpoint, 'https://eta.example.com/oauth/authorize');
      assert.equal(body.token_endpoint, 'https://eta.example.com/oauth/token');
      assert.equal(body.registration_endpoint, 'https://eta.example.com/oauth/register');
      assert.equal(body.revocation_endpoint, 'https://eta.example.com/oauth/revoke');
      assert.deepEqual(body.code_challenge_methods_supported, ['S256']);
      assert.deepEqual(body.token_endpoint_auth_methods_supported, ['none']);
      assert.deepEqual(body.response_modes_supported, ['query']);
      assert.ok(body.grant_types_supported.includes('authorization_code'));
      assert.ok(body.grant_types_supported.includes('refresh_token'));
      assert.deepEqual(body.scopes_supported, [...MCP_SCOPES]);
      assert.ok(!JSON.stringify(body).includes('offline_access'));
      assert.ok(!JSON.stringify(body).includes('share.example.com'));
      assert.equal(body.authorization_response_iss_parameter_supported, true);
      assert.equal(body.client_id_metadata_document_supported, true);
    }
    assert.equal(env.app.locals.oauth.metadata.protectedResourceUrl, 'https://eta.example.com/.well-known/oauth-protected-resource/mcp');
    assert.equal((await env.agent.request('/.well-known/openid-configuration/oauth')).status, 200);
    const providerDiscovery = await env.agent.request('/oauth/.well-known/openid-configuration');
    assert.equal(providerDiscovery.status, 200);
    const discovery = await providerDiscovery.json();
    assert.equal(discovery.issuer, 'https://eta.example.com/oauth');
    assert.equal(discovery.authorization_endpoint, 'https://eta.example.com/oauth/authorize');
    assert.equal(discovery.token_endpoint, 'https://eta.example.com/oauth/token');
    assert.deepEqual(discovery.scopes_supported, [...MCP_SCOPES]);
    const jwks = await (await env.agent.request('/oauth/jwks')).json();
    assert.ok(jwks.keys.length >= 1);
    assert.equal(jwks.keys[0].d, undefined);
  } finally { await env.close(); }
});

test('authorization code flow enforces PKCE S256, issuer response, hashed storage, code replay', async () => {
  const env = await startApp();
  try {
    const client = await registerClient(env.agent);
    assert.equal(client.res.status, 201);
    assert.equal(client.body.client_secret, undefined);
    assert.equal(client.body.token_endpoint_auth_method, 'none');
    const noPkce = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id }), { origin: env.origin });
    assert.equal(noPkce.type, 'redirect');
    assert.equal(noPkce.redirect.searchParams.get('error'), 'invalid_request');
    assert.equal(noPkce.redirect.searchParams.get('iss'), `${env.origin}/oauth`);
    assert.equal(noPkce.redirect.searchParams.get('code'), null);
    const keys = pkce();
    const plain = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge, extra: { code_challenge_method: 'plain' } }), { origin: env.origin });
    assert.equal(plain.redirect.searchParams.get('error'), 'invalid_request');
    const tokens = await obtainTokens(env);
    assert.equal(tokens.res.status, 200);
    assert.equal(tokens.body.token_type, 'Bearer');
    assert.equal(tokens.body.expires_in, ACCESS_TOKEN_TTL);
    assert.equal(tokens.body.scope, 'vehicles:read shares:read');
    assert.equal(tokens.body.id_token, undefined);
    assert.ok(tokens.body.access_token);
    assert.ok(tokens.body.refresh_token);
    assert.equal(tokens.redirect.searchParams.get('iss'), `${env.origin}/oauth`);
    const authInfo = await env.app.locals.oauth.verifyAccessToken(tokens.body.access_token);
    assert.ok(Number.isFinite(authInfo.expiresAt));
    assert.equal(authInfo.resource.href, `${env.origin}/mcp`);
    assert.deepEqual(authInfo.scopes, ['vehicles:read', 'shares:read']);
    const payloads = env.store.db.prepare('SELECT payload FROM oidc_models').all().map(row => row.payload).join('\n');
    assert.ok(!payloads.includes(tokens.body.access_token));
    assert.ok(!payloads.includes(tokens.body.refresh_token));
    assert.ok(!payloads.includes(tokens.code));
    assert.ok(!JSON.stringify(env.store.db.prepare('SELECT * FROM oauth_grants').all()).includes(tokens.body.access_token));
    const replay = await exchangeCode(env, tokens.client.client_id, tokens.code, tokens.verifier);
    assert.equal(replay.res.status, 400);
    assert.equal(replay.body.error, 'invalid_grant');
    await assert.rejects(() => env.app.locals.oauth.verifyAccessToken(tokens.body.access_token), error => error.code === 'invalid_token');
    assert.deepEqual(env.app.locals.oauth.listGrants(), []);
  } finally { await env.close(); }
});

test('PKCE failure and refresh rotation replay revokes the grant', async () => {
  const env = await startApp();
  try {
    const client = await registerClient(env.agent);
    const keys = pkce();
    const codeResult = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge }), { origin: env.origin });
    const code = codeResult.redirect.searchParams.get('code');
    const missingVerifier = await exchangeCode(env, client.body.client_id, code, '');
    assert.equal(missingVerifier.res.status, 400);
    assert.equal(missingVerifier.body.error, 'invalid_grant');
    const wrongVerifier = await exchangeCode(env, client.body.client_id, code, pkce().verifier);
    assert.equal(wrongVerifier.res.status, 400);
    assert.equal(wrongVerifier.body.error, 'invalid_grant');
    const recovered = await exchangeCode(env, client.body.client_id, code, keys.verifier);
    assert.equal(recovered.res.status, 200);
    const tokens = { client, ...recovered, verifier: keys.verifier };
    const firstRefresh = await refresh(env, client.body.client_id, tokens.body.refresh_token);
    assert.equal(firstRefresh.res.status, 200);
    assert.ok(firstRefresh.body.refresh_token);
    assert.notEqual(firstRefresh.body.refresh_token, tokens.body.refresh_token);
    const secondInfo = await env.app.locals.oauth.verifyAccessToken(firstRefresh.body.access_token);
    assert.ok(secondInfo.expiresAt > 0);
    const reused = await refresh(env, client.body.client_id, tokens.body.refresh_token);
    assert.equal(reused.res.status, 400);
    assert.equal(reused.body.error, 'invalid_grant');
    await assert.rejects(() => env.app.locals.oauth.verifyAccessToken(firstRefresh.body.access_token), error => error.code === 'invalid_token');
    const afterRevoke = await refresh(env, client.body.client_id, firstRefresh.body.refresh_token);
    assert.equal(afterRevoke.res.status, 400);
    assert.equal(afterRevoke.body.error, 'invalid_grant');
    assert.deepEqual(env.app.locals.oauth.listGrants(), []);
  } finally { await env.close(); }
});

test('resource indicators and scopes are enforced at authorization and refresh', async () => {
  const env = await startApp();
  try {
    const client = await registerClient(env.agent);
    const keys = pkce();
    const wrongResource = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge, resource: 'https://evil.example/mcp' }), { origin: env.origin });
    assert.equal(wrongResource.type, 'redirect');
    assert.equal(wrongResource.redirect.searchParams.get('error'), 'invalid_target');
    assert.equal(wrongResource.redirect.searchParams.get('iss'), `${env.origin}/oauth`);
    const trailingResource = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge, resource: `${env.origin}/mcp/` }), { origin: env.origin });
    assert.equal(trailingResource.redirect.searchParams.get('error'), 'invalid_target');
    for (const scope of ['vehicles:write', 'openid', '']) {
      const badScope = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge, scope }), { origin: env.origin });
      assert.equal(badScope.redirect.searchParams.get('error'), 'invalid_scope');
    }
    const subset = await obtainTokens(env, { scope: 'shares:create' });
    assert.equal(subset.res.status, 200);
    assert.deepEqual(subset.body.scope.split(' '), ['shares:create']);
    const info = await env.app.locals.oauth.verifyAccessToken(subset.body.access_token);
    assert.deepEqual(info.scopes, ['shares:create']);
    assert.deepEqual(env.app.locals.oauth.listGrants()[0].scopes, ['shares:create']);
    const widened = await refresh(env, subset.client.client_id, subset.body.refresh_token, { scope: 'shares:create vehicles:read' });
    assert.equal(widened.res.status, 400);
    assert.equal(widened.body.error, 'invalid_scope');
    const wrongRefreshResource = await refresh(env, subset.client.client_id, subset.body.refresh_token, { resource: 'https://evil.example/mcp' });
    assert.equal(wrongRefreshResource.res.status, 400);
    assert.equal(wrongRefreshResource.body.error, 'invalid_target');
    const omittedResource = await obtainTokens(env, { scope: 'vehicles:read', resource: '' });
    assert.equal(omittedResource.res.status, 200);
    const omittedInfo = await env.app.locals.oauth.verifyAccessToken(omittedResource.body.access_token);
    assert.equal(omittedInfo.resource.href, `${env.origin}/mcp`);
  } finally { await env.close(); }
});

test('redirect URI matching supports loopback ports and scoped Cursor scheme without open redirects', async () => {
  assert.equal(validateRedirectUri('https://client.example.com/callback'), true);
  assert.equal(validateRedirectUri('http://127.0.0.1:54321/callback'), true);
  assert.equal(validateRedirectUri('http://localhost:3000/cb'), true);
  assert.equal(validateRedirectUri('http://[::1]:8080/cb'), true);
  assert.equal(validateRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback'), true);
  assert.equal(validateRedirectUri('http://evil.example.com/cb'), false);
  assert.equal(validateRedirectUri('javascript:alert(1)'), false);
  assert.equal(validateRedirectUri('cursor://evil.example/oauth/callback'), false);
  assert.equal(validateRedirectUri('cursor://anysphere.cursor-mcp/other'), false);
  assert.equal(validateRedirectUri('https://localhost:3000/cb'), false);
  assert.equal(validateRedirectUri('https://user:pass@client.example.com/cb'), false);
  assert.equal(validateRedirectUri('https://client.example.com/cb#frag'), false);
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'] }).metadata.application_type, 'native');
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['http://localhost:1234/cb'] }).metadata.application_type, 'native');
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['https://client.example.com/cb'] }).metadata.application_type, 'web');
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['https://client.example.com/cb'], application_type: 'web' }).metadata.application_type, 'web');
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['http://localhost:1234/cb'], application_type: 'web' }).error, 'invalid_redirect_uri');
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['javascript:alert(1)'] }).error, 'invalid_redirect_uri');
  assert.equal(normalizeDcrMetadata({ redirect_uris: [defaultRedirect], client_secret: 'x' }).error, 'invalid_client_metadata');
  assert.equal(normalizeDcrMetadata({ redirect_uris: [defaultRedirect], token_endpoint_auth_method: 'client_secret_basic' }).error, 'invalid_client_metadata');
  assert.equal(normalizeDcrMetadata({ redirect_uris: Array.from({ length: 11 }, (_, i) => `http://localhost:${1000 + i}/cb`) }).error, 'invalid_redirect_uri');
  assert.equal(normalizeDcrMetadata({ redirect_uris: [defaultRedirect], grant_types: ['implicit'] }).error, 'invalid_client_metadata');
  const env = await startApp();
  try {
    const client = await registerClient(env.agent, { redirect_uris: ['http://127.0.0.1:12345/callback'] });
    assert.equal(client.res.status, 201);
    const keys = pkce();
    const loopback = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge, redirectUri: 'http://127.0.0.1:54321/callback' }), { origin: env.origin });
    assert.equal(loopback.type, 'redirect');
    assert.equal(loopback.redirect.origin, 'http://127.0.0.1:54321');
    assert.ok(loopback.redirect.searchParams.get('code'));
    const cursor = await registerClient(env.agent, { client_name: 'Cursor', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'] });
    assert.equal(cursor.res.status, 201);
    assert.equal(cursor.body.application_type, 'native');
    const cursorKeys = pkce();
    const cursorResult = await followAuthorization(env.agent, authorizeUrl({ clientId: cursor.body.client_id, challenge: cursorKeys.challenge, redirectUri: 'cursor://anysphere.cursor-mcp/oauth/callback' }), { origin: env.origin });
    assert.equal(cursorResult.type, 'redirect');
    assert.equal(cursorResult.redirect.protocol, 'cursor:');
    assert.ok(cursorResult.redirect.searchParams.get('code'));
    const badRedirect = await env.agent.request(authorizeUrl({ clientId: client.body.client_id, challenge: pkce().challenge, redirectUri: 'https://evil.example/callback' }));
    assert.equal(badRedirect.status, 400);
    assert.equal(badRedirect.headers.get('location'), null);
    const badDcr = await env.agent.request('/oauth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://client.example.com/cb'], token_endpoint_auth_method: 'client_secret_basic' })
    });
    assert.equal(badDcr.status, 400);
    assert.equal((await badDcr.json()).error, 'invalid_client_metadata');
  } finally { await env.close(); }
});

test('CIMD works with guarded fetch and rejects SSRF targets', async () => {
  assert.equal(isAllowedCimdUrl('https://client.example.com/client.json'), true);
  assert.equal(isAllowedCimdUrl('http://client.example.com/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://localhost/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://127.0.0.1/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://[::1]/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://10.0.0.1/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://192.168.1.1/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://client.example.com:8443/client.json'), false);
  assert.equal(isAllowedCimdUrl('https://client.example.com/'), false);
  assert.equal(isAllowedCimdUrl('https://client.example.com/client.json?x=1'), false);
  assert.equal(isAllowedCimdUrl('https://user@client.example.com/client.json'), false);
  const safe = createSafeCimdFetch({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  await assert.rejects(() => safe('https://client.example.com/client.json'), /restricted address/);
  const privateLookup = createSafeCimdFetch({ lookup: async () => [{ address: '10.1.2.3', family: 4 }] });
  await assert.rejects(() => privateLookup('https://client.example.com/client.json'), /restricted address/);
  const cimdUrl = 'https://client.example.com/client.json';
  const metadata = { client_id: cimdUrl, client_name: 'CIMD Client', redirect_uris: ['http://127.0.0.1:8888/callback'], application_type: 'native', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  const calls = [];
  const env = await startDirectOAuth({
    fetch: async url => { calls.push(String(url)); return new Response(JSON.stringify(metadata), { status: 200, headers: { 'content-type': 'application/json' } }); }
  });
  try {
    const keys = pkce();
    const result = await followAuthorization(env.agent, authorizeUrl({ clientId: cimdUrl, challenge: keys.challenge, scope: 'vehicles:read' }), { origin: env.origin });
    assert.equal(result.type, 'redirect');
    assert.ok(result.redirect.searchParams.get('code'));
    assert.deepEqual(calls, [cimdUrl]);
    const noNameUrl = 'https://client.example.com/no-name.json';
    const missingName = await startDirectOAuth({
      fetch: async () => new Response(JSON.stringify({ ...metadata, client_id: noNameUrl, client_name: undefined }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    try {
      const rejected = await missingName.agent.request(authorizeUrl({ clientId: noNameUrl, challenge: pkce().challenge }));
      assert.equal(rejected.status, 400);
    } finally { await missingName.close(); }
    const ssrfCalls = [];
    const ssrf = await startDirectOAuth({
      fetch: async () => { ssrfCalls.push('unexpected'); return new Response('{}', { status: 200 }); }
    });
    try {
      const blocked = await ssrf.agent.request(authorizeUrl({ clientId: 'https://127.0.0.1/client.json', challenge: pkce().challenge }));
      assert.equal(blocked.status, 400);
      assert.deepEqual(ssrfCalls, []);
    } finally { await ssrf.close(); }
  } finally { await env.close(); }
});

test('bearer middleware populates AuthInfo, enforces scopes, revocation and grant expiry', async () => {
  const env = await startDirectOAuth();
  try {
    const missing = await env.agent.request('/mcp');
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate'), /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource\/mcp"/);
    const tokens = await obtainTokens(env, { scope: 'vehicles:read' });
    const ok = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${tokens.body.access_token}` } });
    assert.equal(ok.status, 200);
    const auth = await ok.json();
    assert.equal(auth.clientId, tokens.client.client_id);
    assert.deepEqual(auth.scopes, ['vehicles:read']);
    assert.equal(auth.resource, `${env.origin}/mcp`);
    assert.ok(Number.isFinite(auth.expiresAt));
    assert.equal(auth.expiresAt, Math.floor(auth.expiresAt));
    assert.equal(auth.resourceMetadataUrl, `${env.origin}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(auth.resourceMetadataUrl, env.oauth.metadata.protectedResourceUrl);
    const unauth = await env.agent.request('/mcp');
    assert.match(unauth.headers.get('www-authenticate'), new RegExp(`resource_metadata="${env.origin.replaceAll('/', '\\/')}\\/\\.well-known\\/oauth-protected-resource\\/mcp"`));
    assert.equal(typeof auth.extra.grantId, 'string');
    assert.equal(isValidGrantId(auth.extra.grantId), true);
    assert.equal((await env.agent.request('/scoped', { headers: { authorization: `Bearer ${tokens.body.access_token}` } })).status, 403);
    const broader = await obtainTokens(env, { scope: 'shares:create' });
    assert.equal((await env.agent.request('/scoped', { headers: { authorization: `Bearer ${broader.body.access_token}` } })).status, 200);
    const grants = env.store.listOAuthGrants();
    assert.equal(grants.length, 2);
    assert.ok(grants.some(grant => grant.lastUsedAt !== null));
    await env.oauth.revokeGrant(grants.find(grant => grant.clientId === broader.client.client_id).id);
    const revoked = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${broader.body.access_token}` } });
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.json()).error, 'invalid_token');
    const info = await env.oauth.verifyAccessToken(tokens.body.access_token);
    const grantId = info.extra.grantId;
    env.store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, grantId);
    const expired = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${tokens.body.access_token}` } });
    assert.equal(expired.status, 401);
    assert.equal((await expired.json()).error, 'invalid_token');
    const badToken = await env.agent.request('/mcp', { headers: { authorization: 'Bearer not-a-real-token' } });
    assert.equal(badToken.status, 401);
  } finally { await env.close(); }
});

test('lastUsedAt updates are throttled to about one write per minute', async () => {
  let clock = 1_600_000_000_000;
  const env = await startDirectOAuth({ now: () => clock });
  try {
    const tokens = await obtainTokens(env);
    const info = await env.oauth.verifyAccessToken(tokens.body.access_token);
    const grantId = info.extra.grantId;
    assert.equal(env.store.listOAuthGrants().find(grant => grant.id === grantId).lastUsedAt, clock);
    clock += 30_000;
    await env.oauth.verifyAccessToken(tokens.body.access_token);
    assert.equal(env.store.listOAuthGrants().find(grant => grant.id === grantId).lastUsedAt, 1_600_000_000_000);
    clock += 31_000;
    await env.oauth.verifyAccessToken(tokens.body.access_token);
    assert.equal(env.store.listOAuthGrants().find(grant => grant.id === grantId).lastUsedAt, clock);
  } finally { await env.close(); }
});

test('admin authorize handoff gates browser OAuth without CF Access on OAuth routes', async () => {
  const seen = [];
  const env = await startApp({
    origin: 'https://eta.example.com',
    config: { localPreview: false },
    verifyAdmin: async req => { if (req.get('x-test-admin') !== 'yes') throw new Error('no admin'); },
    verifyOAuthAccess: async req => {
      seen.push(req.path);
      if (req.get('x-test-user') !== 'allowed') throw new Error('no identity');
      return { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
    },
    approvalHeaders: { 'x-test-admin': 'yes', 'x-test-user': 'allowed' }
  });
  try {
    assert.equal((await env.agent.request('/.well-known/oauth-protected-resource/mcp')).status, 200);
    assert.equal((await env.agent.request('/.well-known/oauth-authorization-server')).status, 200);
    const client = await registerClient(env.agent, { redirect_uris: ['https://client.example.com/cb'] });
    assert.equal(client.res.status, 201);
    assert.equal((await env.agent.request('/oauth/.well-known/openid-configuration')).status, 200);
    const token = await env.agent.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code' });
    assert.equal(token.status, 400);
    const revocation = await env.agent.request('/oauth/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=nonexistent&client_id=${encodeURIComponent(client.body.client_id)}` });
    assert.equal(revocation.status, 200);
    assert.equal((await env.agent.request('/oauth/jwks')).status, 200);
    const keys = pkce();
    const authPath = authorizeUrl({ clientId: client.body.client_id, redirectUri: 'https://client.example.com/cb', resource: `${env.origin}/mcp`, challenge: keys.challenge });
    const initial = await env.agent.request(authPath);
    assert.equal(initial.status, 302);
    const handoff = new URL(initial.headers.get('location'));
    assert.equal(handoff.origin, env.origin);
    assert.equal(handoff.pathname, '/admin/mcp/authorize');
    assert.equal(handoff.searchParams.get('return_to'), authPath);
    const adminPath = `/admin/mcp/authorize?return_to=${encodeURIComponent(authPath)}`;
    assert.equal((await env.agent.request(adminPath)).status, 403);
    assert.equal((await env.agent.request(adminPath, { headers: { 'x-test-admin': 'yes' } })).status, 403);
    const approved = await env.agent.request(adminPath, { headers: env.agent.approvalHeaders });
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
    assert.ok(!cookieValue.includes('user-1') && !cookieValue.includes('user@example.com'));
    assert.ok(env.agent.jar.has('teslaeta_oauth_identity'));
    const fresh = createAgent(env.base, env.origin);
    for (const bad of ['https://evil.example/oauth/authorize', '//evil.example/oauth/authorize', '/oauth/../admin', '/admin', '/oauth/authorize@evil.example', '/oauth/interaction/unknown-id', '/oauth/authorize/unknown-id']) {
      const rejected = await fresh.request(`/admin/mcp/authorize?return_to=${encodeURIComponent(bad)}`, { headers: env.agent.approvalHeaders });
      assert.equal(rejected.status, 400, bad);
      assert.equal(rejected.headers.get('set-cookie'), null, bad);
      assert.equal(rejected.headers.get('location'), null, bad);
    }
    const flow = await followAuthorization(env.agent, authPath, { origin: env.origin });
    assert.equal(flow.type, 'redirect');
    assert.ok(flow.redirect.searchParams.get('code'));
    assert.ok(seen.length >= 2);
    assert.ok(seen.every(path => path === '/admin/mcp/authorize'));
    const consentKeys = pkce();
    const consent = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, redirectUri: 'https://client.example.com/cb', resource: `${env.origin}/mcp`, challenge: consentKeys.challenge }), { origin: env.origin, decision: null });
    assert.equal(consent.type, 'consent');
    const consentPath = consent.interaction.pathname;
    const grantCount = env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count;
    const activeApprove = await fresh.request(`/admin/mcp/authorize?return_to=${encodeURIComponent(consentPath)}`, { headers: env.agent.approvalHeaders });
    assert.equal(activeApprove.status, 302);
    assert.equal(activeApprove.headers.get('location'), consentPath);
    assert.ok(activeApprove.headers.getSetCookie().some(cookie => cookie.startsWith('teslaeta_oauth_identity=')));
    env.agent.jar.delete('teslaeta_oauth_identity');
    const missingGet = await env.agent.request(consentPath);
    assert.equal(missingGet.status, 302);
    const missingHandoff = new URL(missingGet.headers.get('location'));
    assert.equal(missingHandoff.pathname, '/admin/mcp/authorize');
    assert.equal(missingHandoff.searchParams.get('return_to'), consentPath);
    const missingPost = await env.agent.request(consentPath, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow'
    });
    assert.equal(missingPost.status, 403);
    assert.equal(missingPost.headers.get('location'), null);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, grantCount);
  } finally { await env.close(); }
});

test('consent is same-origin, identity-bound, and denial returns access_denied', async () => {
  const env = await startApp({
    origin: 'https://eta.example.com',
    config: { localPreview: false },
    verifyAdmin: async req => { if (req.get('x-test-admin') !== 'yes') throw new Error('no admin'); },
    verifyOAuthAccess: async () => currentIdentity,
    approvalHeaders: { 'x-test-admin': 'yes' }
  });
  let currentIdentity = { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
  try {
    const client = await registerClient(env.agent, { redirect_uris: ['https://client.example.com/cb'] });
    assert.equal(client.res.status, 201);
    const keys = pkce();
    const consent = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, redirectUri: 'https://client.example.com/cb', resource: `${env.origin}/mcp`, challenge: keys.challenge }), { origin: env.origin, decision: null });
    assert.equal(consent.type, 'consent');
    const path = consent.interaction.pathname;
    const wrongOrigin = await env.agent.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }, body: 'decision=allow' });
    assert.equal(wrongOrigin.status, 403);
    currentIdentity = { accountId: 'user-2', email: 'other@example.com', name: 'Other' };
    const reapproveOther = await env.agent.request(`/admin/mcp/authorize?return_to=${encodeURIComponent(path)}`, { headers: env.agent.approvalHeaders });
    assert.equal(reapproveOther.status, 302);
    assert.equal((await env.agent.request(path)).status, 403);
    assert.equal((await env.agent.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow' })).status, 403);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
    currentIdentity = { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
    const reapprove = await env.agent.request(`/admin/mcp/authorize?return_to=${encodeURIComponent(path)}`, { headers: env.agent.approvalHeaders });
    assert.equal(reapprove.status, 302);
    const denied = await env.agent.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=deny' });
    assert.equal(denied.status, 303);
    const resume = await env.agent.request(new URL(denied.headers.get('location')).pathname);
    assert.equal(resume.status, 303);
    const redirect = new URL(resume.headers.get('location'));
    assert.equal(redirect.origin, 'https://client.example.com');
    assert.equal(redirect.searchParams.get('error'), 'access_denied');
    assert.equal(redirect.searchParams.get('iss'), `${env.origin}/oauth`);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
  } finally { await env.close(); }
});

test('interaction routes reject a live interaction cookie presented under a mismatched route UID', async () => {
  const env = await startApp();
  try {
    const client = await registerClient(env.agent);
    assert.equal(client.res.status, 201);
    const keys = pkce();
    const consent = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, challenge: keys.challenge }), { origin: env.origin, decision: null });
    assert.equal(consent.type, 'consent');
    const realUid = consent.interaction.pathname.split('/').pop();
    const wrongUid = `${realUid.slice(0, -1)}${realUid.endsWith('A') ? 'B' : 'A'}`;
    assert.ok(env.agent.jar.has('teslaeta_oauth_interaction'));
    const wrongGet = await env.agent.request(`/oauth/interaction/${wrongUid}`);
    assert.equal(wrongGet.status, 400);
    assert.equal((await wrongGet.json()).error, 'invalid_request');
    const wrongPost = await env.agent.request(`/oauth/interaction/${wrongUid}`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow'
    });
    assert.equal(wrongPost.status, 400);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
    const validPost = await env.agent.request(consent.interaction.pathname, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow'
    });
    assert.equal(validPost.status, 303);
    const resume = await env.agent.request(new URL(validPost.headers.get('location')).pathname);
    assert.equal(resume.status, 303);
    assert.ok(new URL(resume.headers.get('location')).searchParams.get('code'));
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 1);
  } finally { await env.close(); }
});

test('reused interaction grants verify ownership and merge stored scopes without narrowing', async () => {
  const env = await startApp();
  try {
    const clientA = await registerClient(env.agent, { client_name: 'Reuse A' });
    assert.equal(clientA.res.status, 201);
    const keysA = pkce();
    const consentA = await followAuthorization(env.agent, authorizeUrl({ clientId: clientA.body.client_id, challenge: keysA.challenge, scope: 'vehicles:read' }), { origin: env.origin, decision: null });
    const allowA = await env.agent.request(consentA.interaction.pathname, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow' });
    assert.equal(allowA.status, 303);
    await env.agent.request(new URL(allowA.headers.get('location')).pathname);
    const firstGrant = env.store.db.prepare('SELECT id, scopes FROM oauth_grants WHERE client_id = ?').get(clientA.body.client_id);
    assert.deepEqual(JSON.parse(firstGrant.scopes), ['vehicles:read']);
    const keysB = pkce();
    const consentB = await followAuthorization(env.agent, authorizeUrl({ clientId: clientA.body.client_id, challenge: keysB.challenge, scope: 'shares:create' }), { origin: env.origin, decision: null });
    setInteractionGrantId(env.store, consentB.interaction.pathname.split('/').pop(), firstGrant.id);
    const allowB = await env.agent.request(consentB.interaction.pathname, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow' });
    assert.equal(allowB.status, 303);
    const mergedRows = env.store.db.prepare('SELECT id, scopes FROM oauth_grants WHERE client_id = ?').all(clientA.body.client_id);
    assert.equal(mergedRows.length, 1);
    assert.equal(mergedRows[0].id, firstGrant.id);
    assert.deepEqual(JSON.parse(mergedRows[0].scopes), ['vehicles:read', 'shares:create']);
    const resume = await env.agent.request(new URL(allowB.headers.get('location')).pathname);
    assert.equal(resume.status, 303);
    const code = new URL(resume.headers.get('location')).searchParams.get('code');
    const exchange = await exchangeCode(env, clientA.body.client_id, code, keysB.verifier);
    assert.equal(exchange.res.status, 200, JSON.stringify(exchange.body));
    const clientB = await registerClient(env.agent, { client_name: 'Reuse B' });
    const keysC = pkce();
    const consentC = await followAuthorization(env.agent, authorizeUrl({ clientId: clientB.body.client_id, challenge: keysC.challenge }), { origin: env.origin, decision: null });
    setInteractionGrantId(env.store, consentC.interaction.pathname.split('/').pop(), firstGrant.id);
    const scopesBefore = env.store.db.prepare('SELECT scopes FROM oauth_grants WHERE id = ?').get(firstGrant.id).scopes;
    const mismatch = await env.agent.request(consentC.interaction.pathname, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow' });
    assert.equal(mismatch.status, 403);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants WHERE client_id = ?').get(clientB.body.client_id).count, 0);
    assert.equal(env.store.db.prepare('SELECT scopes FROM oauth_grants WHERE id = ?').get(firstGrant.id).scopes, scopesBefore);
  } finally { await env.close(); }
});

test('admin MCP endpoints require admin authentication, expose only safe grant fields, and revoke immediately', async () => {
  const env = await startApp({
    origin: 'https://eta.example.com',
    config: { localPreview: false },
    verifyAdmin: async req => { if (req.get('x-test-admin') !== 'yes') throw new Error('no admin'); },
    verifyOAuthAccess: async req => {
      if (req.get('x-test-user') !== 'allowed') throw new Error('no user');
      return { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
    },
    approvalHeaders: { 'x-test-admin': 'yes', 'x-test-user': 'allowed' }
  });
  const asAdmin = async (path, init = {}) => {
    const headers = { ...(init.headers || {}), 'x-test-admin': 'yes' };
    return env.agent.request(path, { ...init, headers });
  };
  try {
    assert.equal((await env.agent.request('/admin/api/mcp/config')).status, 403);
    assert.equal((await env.agent.request('/admin/api/mcp/grants')).status, 403);
    const config = await asAdmin('/admin/api/mcp/config');
    assert.equal(config.status, 200);
    assert.deepEqual(await config.json(), { enabled: true, url: 'https://eta.example.com/mcp' });
    env.store.saveSharingOrigin('https://share.example.com');
    assert.deepEqual(await (await asAdmin('/admin/api/mcp/config')).json(), { enabled: true, url: 'https://eta.example.com/mcp' });
    const client = await registerClient(env.agent, { client_name: 'Admin Test Client', redirect_uris: ['https://client.example.com/cb'] });
    assert.equal(client.res.status, 201);
    const keys = pkce();
    const consent = await followAuthorization(env.agent, authorizeUrl({ clientId: client.body.client_id, redirectUri: 'https://client.example.com/cb', resource: `${env.origin}/mcp`, challenge: keys.challenge, scope: 'vehicles:read shares:read' }), { origin: env.origin, decision: null });
    assert.equal(consent.type, 'consent');
    const allow = await env.agent.request(consent.interaction.pathname, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: env.origin }, body: 'decision=allow' });
    assert.equal(allow.status, 303);
    const resume = await env.agent.request(new URL(allow.headers.get('location')).pathname);
    const code = new URL(resume.headers.get('location')).searchParams.get('code');
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: 'https://client.example.com/cb', client_id: client.body.client_id, code_verifier: keys.verifier });
    const exchangeRes = await env.agent.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    const exchange = { res: exchangeRes, body: await exchangeRes.json() };
    assert.equal(exchange.res.status, 200);
    const grantsRes = await asAdmin('/admin/api/mcp/grants');
    assert.equal(grantsRes.status, 200);
    const grants = await grantsRes.json();
    assert.equal(grants.length, 1);
    const grant = grants[0];
    assert.deepEqual(Object.keys(grant).sort(), ['approverLabel', 'clientId', 'clientName', 'createdAt', 'expiresAt', 'id', 'lastUsedAt', 'scopes', 'userEmail']);
    assert.equal(grant.clientId, client.body.client_id);
    assert.equal(grant.clientName, 'Admin Test Client');
    assert.equal(grant.userEmail, 'user@example.com');
    assert.equal(grant.approverLabel, 'user@example.com');
    assert.deepEqual(grant.scopes, ['vehicles:read', 'shares:read']);
    assert.equal(typeof grant.createdAt, 'number');
    assert.equal(grant.lastUsedAt, null);
    assert.ok(grant.expiresAt - grant.createdAt > (GRANT_TTL - 60) * 1000);
    assert.ok(grant.expiresAt - grant.createdAt <= GRANT_TTL * 1000);
    assert.ok(!JSON.stringify(grants).includes(exchange.body.access_token));
    assert.ok(!JSON.stringify(grants).includes(exchange.body.refresh_token));
    const info = await env.app.locals.oauth.verifyAccessToken(exchange.body.access_token);
    assert.equal(info.extra.grantId, grant.id);
    const used = await (await asAdmin('/admin/api/mcp/grants')).json();
    assert.equal(typeof used[0].lastUsedAt, 'number');
    assert.equal((await asAdmin('/admin/api/mcp/grants/not-valid', { method: 'DELETE', headers: { origin: env.origin, 'x-requested-with': 'TeslaETA' } })).status, 400);
    assert.equal((await asAdmin(`/admin/api/mcp/grants/${grant.id}`, { method: 'DELETE' })).status, 403);
    assert.equal((await asAdmin(`/admin/api/mcp/grants/${grant.id}`, { method: 'DELETE', headers: { origin: 'https://evil.example', 'x-requested-with': 'TeslaETA' } })).status, 403);
    assert.equal((await asAdmin(`/admin/api/mcp/grants/${grant.id}`, { method: 'DELETE', headers: { origin: env.origin } })).status, 403);
    assert.equal((await asAdmin(`/admin/api/mcp/grants/${grant.id}`, { method: 'DELETE', headers: { origin: env.origin, 'x-requested-with': 'TeslaETA' } })).status, 204);
    await assert.rejects(() => env.app.locals.oauth.verifyAccessToken(exchange.body.access_token), error => error.code === 'invalid_token');
    const revokedRefresh = await refresh(env, client.body.client_id, exchange.body.refresh_token);
    assert.equal(revokedRefresh.res.status, 400);
    assert.equal(revokedRefresh.body.error, 'invalid_grant');
    assert.deepEqual(await (await asAdmin('/admin/api/mcp/grants')).json(), []);
    assert.equal((await asAdmin(`/admin/api/mcp/grants/${'A'.repeat(43)}`, { method: 'DELETE', headers: { origin: env.origin, 'x-requested-with': 'TeslaETA' } })).status, 204);
  } finally { await env.close(); }
});

test('admin revoke marks the authoritative grant row first and retries idempotently after provider cleanup failure', async () => {
  const env = await startApp({
    origin: 'https://eta.example.com',
    config: { localPreview: false },
    verifyAdmin: async req => { if (req.get('x-test-admin') !== 'yes') throw new Error('no admin'); },
    verifyOAuthAccess: async req => {
      if (req.get('x-test-user') !== 'allowed') throw new Error('no user');
      return { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
    },
    approvalHeaders: { 'x-test-admin': 'yes', 'x-test-user': 'allowed' }
  });
  try {
    const tokens = await obtainTokens(env, { redirectUri: 'https://client.example.com/cb', scope: 'vehicles:read' });
    assert.equal(tokens.res.status, 200, JSON.stringify(tokens.body));
    const info = await env.app.locals.oauth.verifyAccessToken(tokens.body.access_token);
    const grantId = info.extra.grantId;
    const provider = env.app.locals.oauth.provider;
    const originalAccessRevoke = provider.AccessToken.revokeByGrantId.bind(provider.AccessToken);
    const cleanupCalls = [];
    let injectFailure = true;
    provider.AccessToken.revokeByGrantId = async id => {
      const row = env.store.db.prepare('SELECT revoked_at FROM oauth_grants WHERE id = ?').get(id);
      cleanupCalls.push({ id, revokedAt: row?.revoked_at ?? null, activeGrant: env.store.getOAuthGrant(id) });
      if (injectFailure) {
        injectFailure = false;
        throw new Error('Injected provider cleanup failure');
      }
      return originalAccessRevoke(id);
    };
    const adminDelete = () => env.agent.request(`/admin/api/mcp/grants/${grantId}`, {
      method: 'DELETE',
      headers: { ...env.agent.approvalHeaders, origin: env.origin, 'x-requested-with': 'TeslaETA' }
    });
    const failed = await adminDelete();
    assert.equal(failed.status, 500);
    assert.equal(cleanupCalls.length, 1);
    assert.equal(typeof cleanupCalls[0].revokedAt, 'number');
    assert.equal(cleanupCalls[0].activeGrant, null);
    await assert.rejects(() => env.app.locals.oauth.verifyAccessToken(tokens.body.access_token), error => error.code === 'invalid_token');
    const revokedRefresh = await refresh(env, tokens.client.client_id, tokens.body.refresh_token);
    assert.equal(revokedRefresh.res.status, 400);
    assert.equal(revokedRefresh.body.error, 'invalid_grant');

    const retried = await adminDelete();
    assert.equal(retried.status, 204);
    assert.ok(cleanupCalls.length >= 2);
    const remainingModels = env.store.db.prepare('SELECT COUNT(*) AS count FROM oidc_models WHERE grant_id_hash = ?').get(hash(grantId)).count;
    assert.equal(remainingModels, 0);
    const prior = env.store.db.prepare('SELECT revoked_at FROM oauth_grants WHERE id = ?').get(grantId);
    assert.equal(typeof prior.revoked_at, 'number');
    const repeated = await adminDelete();
    assert.equal(repeated.status, 204);
  } finally { await env.close(); }
});

test('OAuth identity cookie expires, is cleared, and session storage is bounded', async () => {
  let clock = Date.now();
  const identity = { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
  const env = await startDirectOAuth({
    origin: 'https://eta.example.com',
    config: { localPreview: false },
    now: () => clock,
    verifyOAuthAccess: async () => identity,
    identitySessionLimit: 1
  });
  try {
    const approved = await env.agent.request(`/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}`);
    assert.equal(approved.status, 302);
    const cookie = approved.headers.getSetCookie().find(value => value.startsWith('teslaeta_oauth_identity='));
    assert.ok(cookie);
    assert.match(cookie, /Path=\/;/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /Max-Age=600/);
    const before = await env.agent.request('/oauth/authorize?response_type=code&client_id=missing');
    assert.notEqual(before.status, 302);
    const other = createAgent(env.base, env.origin);
    const capacity = await other.request(`/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}`);
    assert.equal(capacity.status, 503);
    assert.equal(capacity.headers.get('set-cookie'), null);
    clock += 10 * 60 * 1000 + 1;
    const expired = await env.agent.request('/oauth/authorize?response_type=code&client_id=missing');
    assert.equal(expired.status, 302);
    const handoff = new URL(expired.headers.get('location'));
    assert.equal(handoff.pathname, '/admin/mcp/authorize');
    const cleared = expired.headers.getSetCookie().find(value => value.startsWith('teslaeta_oauth_identity='));
    assert.ok(cleared);
    assert.match(cleared, /Max-Age=0/);
    assert.ok(!env.agent.jar.has('teslaeta_oauth_identity'));
  } finally { await env.close(); }
});

test('identity cookie path allows admin rehandoff, invalidates the old session, and clears with the same path', async () => {
  const identity = { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
  const env = await startDirectOAuth({
    origin: 'https://eta.example.com',
    config: { localPreview: false },
    verifyOAuthAccess: async () => identity,
    identitySessionLimit: 1
  });
  try {
    const agent = createPathAwareAgent(env.base, env.origin);
    const handoffPath = `/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}`;
    const first = await agent.request(handoffPath);
    assert.equal(first.status, 302);
    const firstCookie = first.headers.getSetCookie().find(value => value.startsWith('teslaeta_oauth_identity='));
    assert.ok(firstCookie);
    assert.match(firstCookie, /Path=\/;/);
    assert.match(firstCookie, /HttpOnly/);
    assert.match(firstCookie, /SameSite=Lax/);
    assert.match(firstCookie, /Secure/);
    assert.match(firstCookie, /Max-Age=600/);
    const oldSession = firstCookie.split(';')[0].split('=')[1];
    assert.equal(agent.jar.get('teslaeta_oauth_identity')?.path, '/');

    const second = await agent.request(handoffPath);
    assert.equal(second.status, 302);
    assert.match(agent.lastRequestHeaders.cookie || '', new RegExp(`teslaeta_oauth_identity=${oldSession}`));
    const secondCookie = second.headers.getSetCookie().find(value => value.startsWith('teslaeta_oauth_identity='));
    assert.ok(secondCookie);
    assert.match(secondCookie, /Path=\/;/);
    const newSession = secondCookie.split(';')[0].split('=')[1];
    assert.notEqual(newSession, oldSession);
    assert.equal(agent.jar.get('teslaeta_oauth_identity')?.value, newSession);

    const stale = createPathAwareAgent(env.base, env.origin);
    const rejected = await stale.request('/oauth/authorize?response_type=code&client_id=missing', {
      headers: { cookie: `teslaeta_oauth_identity=${oldSession}` }
    });
    assert.equal(rejected.status, 302);
    assert.equal(new URL(rejected.headers.get('location')).pathname, '/admin/mcp/authorize');
    const cleared = rejected.headers.getSetCookie().find(value => value.startsWith('teslaeta_oauth_identity='));
    assert.ok(cleared);
    assert.match(cleared, /Max-Age=0/);
    assert.match(cleared, /Path=\/;/);
    assert.equal(cleared.match(/Path=([^;]+)/)?.[1], firstCookie.match(/Path=([^;]+)/)?.[1]);
  } finally { await env.close(); }
});

test('CIMD SSRF guards handle IPv6 mapped, compatible, NAT64, 6to4, site-local, and public addresses', async () => {
  for (const bad of [
    '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:127.0.0.1', '0:0:0:0:0:ffff:127.0.0.1',
    '::7f00:1', '0:0:0:0:0:0:7f00:1', '64:ff9b::7f00:1', '64:ff9b::127.0.0.1',
    '2002:7f00:1::1', '2002:0808:0808::1', 'fec0::1', 'fe80::1', 'fc00::1', 'ff02::1',
    '2001:db8::1', '::1', '::'
  ]) assert.equal(isAllowedCimdUrl(`https://[${bad}]/client.json`), false, bad);
  assert.equal(isAllowedCimdUrl('https://[2606:4700:4700::1111]/client.json'), true);
  assert.equal(isAllowedCimdUrl('https://[2001:4860:4860::8888]/client.json'), true);
  const mixedCalls = [];
  const mixed = createSafeCimdFetch({
    lookup: async host => {
      mixedCalls.push(host);
      return [{ address: '2606:4700:4700::1111', family: 6 }, { address: '::ffff:7f00:1', family: 6 }];
    }
  });
  await assert.rejects(() => mixed('https://client.example.com/client.json'), /restricted address/);
  assert.deepEqual(mixedCalls, ['client.example.com']);
  const literalCalls = [];
  const literal = createSafeCimdFetch({
    lookup: async host => {
      literalCalls.push(host);
      return [{ address: '2606:4700:4700::1111', family: 6 }];
    }
  });
  await assert.rejects(() => literal('https://[2606:4700:4700::1111]/client.json', { signal: AbortSignal.abort() }), /aborted/);
  assert.deepEqual(literalCalls, []);
  const publicDns = createSafeCimdFetch({
    lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }, { address: '93.184.216.34', family: 4 }]
  });
  await assert.rejects(() => publicDns('https://client.example.com/client.json', { signal: AbortSignal.abort() }), /aborted/);
  const invalidDns = createSafeCimdFetch({ lookup: async () => [{ address: 'not-an-ip', family: 4 }] });
  await assert.rejects(() => invalidDns('https://client.example.com/client.json'), /restricted address/);
});

test('CIMD IP blocklist covers IANA special-purpose IPv4 and IPv6 ranges while allowing public addresses', () => {
  for (const blocked of [
    '192.31.196.1', '192.52.193.1', '192.88.99.1', '192.175.48.1',
    '[2001:1::1]', '[2001:1::2]', '[2001:2::1]', '[2001:3::1]', '[2001:4:112::1]',
    '[2001:10::1]', '[2001:20::1]', '[2001:db8::1]', '[2620:4f:8000::1]', '[2620:4f:8000:1::1]',
    '[100:0:0:1::1]'
  ]) assert.equal(isAllowedCimdUrl(`https://${blocked}/client.json`), false, blocked);
  for (const allowed of [
    'https://93.184.216.34/client.json',
    'https://[2606:4700:4700::1111]/client.json',
    'https://[2001:4860:4860::8888]/client.json',
    'https://[2001:200::1]/client.json',
    'https://[2620:4e:8000::1]/client.json',
    'https://[100:0:0:2::1]/client.json'
  ]) assert.equal(isAllowedCimdUrl(allowed), true, allowed);
});

test('createSafeCimdFetch enforces pre-aborted signals, aborts, and a total timeout across lookup and request', async () => {
  const blocked = [];
  const preAborted = createSafeCimdFetch({
    lookup: async host => { blocked.push(host); return [{ address: '93.184.216.34', family: 4 }]; }
  });
  await assert.rejects(() => preAborted('https://client.example.com/client.json', { signal: AbortSignal.abort() }), /aborted/);
  assert.deepEqual(blocked, []);

  const neverLookup = createSafeCimdFetch({ lookup: () => new Promise(() => {}), timeoutMs: 25 });
  const started = Date.now();
  await assert.rejects(() => neverLookup('https://client.example.com/client.json'), /timed out/);
  assert.ok(Date.now() - started < 1000);

  const abortController = new AbortController();
  const abortableLookup = createSafeCimdFetch({ lookup: () => new Promise(() => {}), timeoutMs: 1000 });
  const aborted = abortableLookup('https://client.example.com/client.json', { signal: abortController.signal });
  setTimeout(() => abortController.abort(), 10);
  await assert.rejects(() => aborted, /aborted/);

  const providerTimeout = createSafeCimdFetch({
    lookup: () => new Promise(() => {}),
    timeoutMs: 1000
  });
  await assert.rejects(() => providerTimeout('https://client.example.com/client.json', { signal: AbortSignal.timeout(20) }), /aborted/);

  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const lateLookup = createSafeCimdFetch({
      lookup: () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('late lookup failure')), 30)),
      timeoutMs: 10
    });
    await assert.rejects(() => lateLookup('https://client.example.com/client.json'), /timed out/);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(unhandled, 0);
  } finally { process.off('unhandledRejection', onUnhandled); }

  const hangingRequest = createFakeHttpsRequest({ hang: true });
  const hungFetch = createSafeCimdFetch({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    timeoutMs: 25,
    request: hangingRequest.requestFn
  });
  await assert.rejects(() => hungFetch('https://client.example.com/client.json'), /timed out/);
  assert.equal(hangingRequest.calls.length, 1);
  assert.equal(hangingRequest.calls[0].signal.aborted, true);

  const callerRequest = createFakeHttpsRequest({ hang: true });
  const callerController = new AbortController();
  const callerAbortedFetch = createSafeCimdFetch({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    timeoutMs: 1000,
    request: callerRequest.requestFn
  });
  const pending = callerAbortedFetch('https://client.example.com/client.json', { signal: callerController.signal });
  setTimeout(() => callerController.abort(), 10);
  await assert.rejects(() => pending, /aborted/);
  assert.equal(callerRequest.calls[0].signal.aborted, true);
});

test('createSafeCimdFetch bounds concurrent lookups and releases slots', async () => {
  const pendingLookups = [];
  const fake = createFakeHttpsRequest({ body: '{"ok":true}' });
  const safe = createSafeCimdFetch({
    lookup: host => host.startsWith('hang-') ? new Promise((resolve, reject) => pendingLookups.push({ resolve, reject }))
      : Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    maxConcurrent: 2,
    rateLimit: { limit: 100, windowMs: 60_000 },
    timeoutMs: 1000,
    request: fake.requestFn
  });
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = safe('https://hang-one.example.com/client.json', { signal: firstController.signal });
  const second = safe('https://hang-two.example.com/client.json', { signal: secondController.signal });
  while (pendingLookups.length < 2) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(() => safe('https://hang-three.example.com/client.json'), /concurrency limit/);
  assert.equal(pendingLookups.length, 2);
  firstController.abort();
  secondController.abort();
  await assert.rejects(() => first, /aborted/);
  await assert.rejects(() => second, /aborted/);
  assert.equal(pendingLookups.length, 2);
  await assert.rejects(() => safe('https://after-abort.example.com/client.json'), /lookup concurrency limit/);
  for (const pending of pendingLookups) pending.resolve([{ address: '93.184.216.34', family: 4 }]);
  await new Promise(resolve => setImmediate(resolve));
  const response = await safe('https://client.example.com/client.json');
  assert.equal(response.status, 200);
  assert.equal(new TextDecoder().decode(await response.arrayBuffer()), '{"ok":true}');
  assert.equal(fake.calls.length, 1);
});

test('createSafeCimdFetch bounds outstanding DNS lookups independently of timed-out fetch slots', async () => {
  const url = 'https://client.example.com/client.json';
  for (const maxConcurrent of [1, 2]) {
    const pending = [];
    const fake = createFakeHttpsRequest({ body: '{"ok":true}' });
    const safe = createSafeCimdFetch({
      lookup: host => new Promise((resolve, reject) => pending.push({ host, resolve, reject })),
      timeoutMs: 15,
      maxConcurrent,
      rateLimit: { limit: 100, windowMs: 60_000 },
      request: fake.requestFn
    });
    await assert.rejects(() => safe(url), /timed out/);
    assert.equal(pending.length, 1);
    await assert.rejects(() => safe(url), /timed out/);
    assert.equal(pending.length, 2);
    await assert.rejects(() => safe(url), /lookup concurrency limit/);
    assert.equal(pending.length, 2);

    pending[0].resolve([{ address: '93.184.216.34', family: 4 }]);
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(() => safe(url), /timed out/);
    assert.equal(pending.length, 3);

    pending[1].reject(new Error('late lookup rejection'));
    await new Promise(resolve => setImmediate(resolve));
    const successful = safe(url);
    assert.equal(pending.length, 4);
    pending[3].resolve([{ address: '93.184.216.34', family: 4 }]);
    const response = await successful;
    assert.equal(response.status, 200);
    assert.equal(new TextDecoder().decode(await response.arrayBuffer()), '{"ok":true}');

    pending[2].resolve([{ address: '93.184.216.34', family: 4 }]);
    await new Promise(resolve => setImmediate(resolve));
    const next = safe(url);
    assert.equal(pending.length, 5);
    pending[4].resolve([{ address: '93.184.216.34', family: 4 }]);
    const nextResponse = await next;
    assert.equal(nextResponse.status, 200);
    await nextResponse.arrayBuffer();
    assert.equal(fake.calls.length, 2);
  }
});

test('createSafeCimdFetch rate limits cache misses and allows the next window', async () => {
  let clock = 1_700_000_000_000;
  const fake = createFakeHttpsRequest({ body: '{"ok":true}' });
  const safe = createSafeCimdFetch({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    timeoutMs: 500,
    rateLimit: { limit: 2, windowMs: 1000 },
    now: () => clock,
    request: fake.requestFn
  });
  for (let index = 0; index < 2; index += 1) {
    const response = await safe('https://client.example.com/client.json');
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  await assert.rejects(() => safe('https://client.example.com/client.json'), /rate limit/);
  assert.equal(fake.calls.length, 2);
  clock += 1000;
  const next = await safe('https://client.example.com/client.json');
  assert.equal(next.status, 200);
  await next.arrayBuffer();
  assert.equal(fake.calls.length, 3);

  const metadata = {
    client_id: 'https://cached.example.com/client.json',
    client_name: 'Cached CIMD Client',
    redirect_uris: [defaultRedirect],
    application_type: 'native',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none'
  };
  const cachedFake = createFakeHttpsRequest({ body: JSON.stringify(metadata) });
  const cachedFetch = createSafeCimdFetch({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    timeoutMs: 500,
    rateLimit: { limit: 1, windowMs: 60_000 },
    request: cachedFake.requestFn
  });
  const env = await startDirectOAuth({ fetch: cachedFetch });
  try {
    for (let index = 0; index < 2; index += 1) {
      const result = await followAuthorization(env.agent, authorizeUrl({
        clientId: metadata.client_id, redirectUri: defaultRedirect, challenge: pkce().challenge
      }), { origin: env.origin });
      assert.equal(result.type, 'redirect');
    }
    assert.equal(cachedFake.calls.length, 1);
  } finally { await env.close(); }
});

test('createSafeCimdFetch performs a normal public lookup and HTTPS request', async () => {
  const body = '{"client_id":"https://client.example.com/client.json"}';
  const fake = createFakeHttpsRequest({ body });
  const lookups = [];
  const safe = createSafeCimdFetch({
    lookup: async (host, options) => {
      lookups.push({ host, options });
      return [{ address: '93.184.216.34', family: 4 }];
    },
    timeoutMs: 500,
    rateLimit: { limit: 10, windowMs: 60_000 },
    request: fake.requestFn
  });
  const response = await safe('https://client.example.com/client.json', {
    headers: { accept: 'application/json', 'x-test': '1' }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(new TextDecoder().decode(await response.arrayBuffer()), body);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].host, 'client.example.com');
  assert.equal(lookups[0].options.all, true);
  assert.equal(fake.calls.length, 1);
  const requestOptions = fake.calls[0];
  assert.equal(requestOptions.protocol, 'https:');
  assert.equal(requestOptions.hostname, 'client.example.com');
  assert.equal(requestOptions.port, 443);
  assert.equal(requestOptions.path, '/client.json');
  assert.equal(requestOptions.headers.host, 'client.example.com');
  assert.equal(requestOptions.headers.accept, 'application/json');
  assert.equal(requestOptions.headers['x-test'], '1');
  assert.ok(requestOptions.signal instanceof AbortSignal);
  assert.equal(requestOptions.signal.aborted, false);
  let lookedUp;
  requestOptions.lookup('client.example.com', {}, (error, address, family) => {
    assert.ifError(error);
    lookedUp = { address, family };
  });
  assert.deepEqual(lookedUp, { address: '93.184.216.34', family: 4 });
});

test('DCR lifecycle pruning preserves active grants and static clients and frees capacity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-oauth-dcr-')), path = join(dir, 'eta.sqlite');
  let clock = Date.now();
  const limits = { global: { limit: 100, windowMs: 60000 }, perSource: { limit: 100, windowMs: 60000 } };
  const staticClients = [{ client_id: 'static-client', client_name: 'Static Client', redirect_uris: ['http://127.0.0.1:3000/cb'] }];
  let env = await startDirectOAuth({ store: new Store(path), clients: staticClients, now: () => clock, registrationLimits: limits });
  try {
    const first = await registerClient(env.agent, { client_name: 'Dynamic 1' });
    assert.equal(first.res.status, 201);
    assert.equal(env.store.countOAuthClients(), 1);
    await env.close();
    clock += 31 * 24 * 60 * 60 * 1000;
    env = await startDirectOAuth({ store: new Store(path), clients: staticClients, now: () => clock, registrationLimits: limits });
    assert.equal(env.store.countOAuthClients(), 1);
    assert.ok(await env.oauth.provider.Client.find('static-client'));
    assert.equal(env.store.pruneOAuthClients(clock), 1);
    assert.equal(env.store.countOAuthClients(), 0);
    assert.ok(await env.oauth.provider.Client.find('static-client'));
    const second = await registerClient(env.agent, { client_name: 'Dynamic 2' });
    assert.equal(second.res.status, 201);
    const grantId = crypto.randomBytes(32).toString('base64url');
    env.store.upsertOAuthGrant({ id: grantId, clientId: second.body.client_id, clientName: 'Dynamic 2', scopes: ['vehicles:read'], createdAt: clock, expiresAt: clock + 5 * 24 * 60 * 60 * 1000 });
    env.store.db.prepare("UPDATE oidc_models SET expires_at = ? WHERE model = 'Client' AND id_hash = ?").run(clock - 1, hash(second.body.client_id));
    assert.equal(env.store.pruneOAuthClients(clock), 0);
    assert.equal(env.store.countOAuthClients(), 1);
    env.store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(clock - 1, grantId);
    assert.equal(env.store.pruneOAuthClients(clock), 1);
    assert.equal(env.store.countOAuthClients(), 0);
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('DCR capacity evicts oldest unused dynamic clients while preserving active grants and static clients', async () => {
  let clock = 1_700_000_000_000;
  const limits = { global: { limit: 100, windowMs: 60000 }, perSource: { limit: 100, windowMs: 60000 } };
  const staticClients = [{ client_id: 'static-client', client_name: 'Static Client', redirect_uris: ['http://127.0.0.1:3000/cb'] }];
  const env = await startDirectOAuth({ clients: staticClients, now: () => clock, maxDynamicClients: 3, registrationLimits: limits });
  try {
    const a = await registerClient(env.agent, { client_name: 'Dynamic A' });
    assert.equal(a.res.status, 201);
    clock += 1000;
    const b = await registerClient(env.agent, { client_name: 'Dynamic B' });
    assert.equal(b.res.status, 201);
    clock += 1000;
    const c = await registerClient(env.agent, { client_name: 'Dynamic C' });
    assert.equal(c.res.status, 201);
    const grantId = crypto.randomBytes(32).toString('base64url');
    env.store.upsertOAuthGrant({
      id: grantId, clientId: a.body.client_id, clientName: 'Dynamic A', scopes: ['vehicles:read'],
      createdAt: clock, expiresAt: clock + 60_000
    });
    const d = await registerClient(env.agent, { client_name: 'Dynamic D' });
    assert.equal(d.res.status, 201, JSON.stringify(d.body));
    assert.equal(env.store.countOAuthClients(), 3);
    assert.equal(await env.oauth.provider.Client.find(a.body.client_id) !== undefined, true);
    assert.equal(await env.oauth.provider.Client.find(b.body.client_id), undefined);
    assert.ok(await env.oauth.provider.Client.find(c.body.client_id));
    assert.ok(await env.oauth.provider.Client.find(d.body.client_id));
    assert.ok(await env.oauth.provider.Client.find('static-client'));

    clock += 120_000;
    const e = await registerClient(env.agent, { client_name: 'Dynamic E' });
    assert.equal(e.res.status, 201, JSON.stringify(e.body));
    assert.equal(env.store.countOAuthClients(), 3);
    assert.equal(await env.oauth.provider.Client.find(a.body.client_id), undefined);
    assert.ok(await env.oauth.provider.Client.find(c.body.client_id));
    assert.ok(await env.oauth.provider.Client.find(d.body.client_id));
    assert.ok(await env.oauth.provider.Client.find(e.body.client_id));
    assert.ok(await env.oauth.provider.Client.find('static-client'));
  } finally { await env.close(); }
});

test('DCR repeated churn evicts old dynamic rows and still rejects when all slots have active grants', async () => {
  let clock = 1_700_000_000_000;
  const limits = { global: { limit: 100, windowMs: 60000 }, perSource: { limit: 100, windowMs: 60000 } };
  const staticClients = [{ client_id: 'static-client', client_name: 'Static Client', redirect_uris: ['http://127.0.0.1:3000/cb'] }];
  const env = await startDirectOAuth({ clients: staticClients, now: () => clock, maxDynamicClients: 2, registrationLimits: limits });
  try {
    const ids = [];
    for (let index = 0; index < 6; index += 1) {
      clock += 1000;
      const registered = await registerClient(env.agent, { client_name: `Churn ${index}` });
      assert.equal(registered.res.status, 201, JSON.stringify(registered.body));
      ids.push(registered.body.client_id);
      assert.ok(env.store.countOAuthClients() <= 2);
      assert.ok(await env.oauth.provider.Client.find(registered.body.client_id));
    }
    assert.equal(env.store.countOAuthClients(), 2);
    assert.equal(await env.oauth.provider.Client.find(ids[0]), undefined);
    assert.ok(await env.oauth.provider.Client.find('static-client'));

    const activeClients = ids.slice(-2);
    for (const clientId of activeClients) {
      env.store.upsertOAuthGrant({
        id: crypto.randomBytes(32).toString('base64url'), clientId, clientName: 'Active Client',
        scopes: ['vehicles:read'], createdAt: clock, expiresAt: clock + 24 * 60 * 60 * 1000
      });
    }
    const blocked = await registerClient(env.agent, { client_name: 'Blocked By Active Grants' });
    assert.equal(blocked.res.status, 400);
    assert.equal(blocked.body.error, 'invalid_client_metadata');
    assert.equal(env.store.countOAuthClients(), 2);
    for (const clientId of activeClients) assert.ok(await env.oauth.provider.Client.find(clientId));
    assert.ok(await env.oauth.provider.Client.find('static-client'));
  } finally { await env.close(); }
});

test('DCR enforces source and global rate limits and atomic capacity under concurrency', async () => {
  let clock = 1_700_000_000_000;
  const perSource = await startDirectOAuth({
    now: () => clock, maxDynamicClients: 100,
    registrationLimits: { global: { limit: 100, windowMs: 1000 }, perSource: { limit: 1, windowMs: 1000 } }
  });
  try {
    assert.equal((await registerClient(perSource.agent, { client_name: 'Rate A' })).res.status, 201);
    const blocked = await registerClient(perSource.agent, { client_name: 'Rate B' });
    assert.equal(blocked.res.status, 429);
    assert.equal(blocked.body.error, 'too_many_requests');
    assert.equal(perSource.store.countOAuthClients(), 1);
    clock += 1001;
    assert.equal((await registerClient(perSource.agent, { client_name: 'Rate C' })).res.status, 201);
  } finally { await perSource.close(); }
  const globalLimit = await startDirectOAuth({
    now: () => clock, maxDynamicClients: 100,
    registrationLimits: { global: { limit: 2, windowMs: 1000 }, perSource: { limit: 100, windowMs: 1000 } }
  });
  try {
    assert.equal((await registerClient(globalLimit.agent, { client_name: 'Global A' })).res.status, 201);
    assert.equal((await registerClient(globalLimit.agent, { client_name: 'Global B' })).res.status, 201);
    const blocked = await registerClient(globalLimit.agent, { client_name: 'Global C' });
    assert.equal(blocked.res.status, 429);
  } finally { await globalLimit.close(); }
  clock += 2000;
  const race = await startDirectOAuth({
    now: () => clock, maxDynamicClients: 2,
    registrationLimits: { global: { limit: 100, windowMs: 60000 }, perSource: { limit: 100, windowMs: 60000 } }
  });
  try {
    for (let index = 0; index < 2; index += 1) {
      const registered = await registerClient(race.agent, { client_name: `Race Active ${index}` });
      assert.equal(registered.res.status, 201);
      race.store.upsertOAuthGrant({
        id: crypto.randomBytes(32).toString('base64url'), clientId: registered.body.client_id,
        clientName: `Race Active ${index}`, scopes: ['vehicles:read'], createdAt: clock, expiresAt: clock + 24 * 60 * 60 * 1000
      });
    }
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => registerClient(race.agent, { client_name: `Race ${index}` })));
    assert.equal(results.filter(result => result.res.status === 201).length, 0);
    assert.equal(results.filter(result => result.res.status === 400).length, 6);
    assert.equal(race.store.countOAuthClients(), 2);
  } finally { await race.close(); }
});

test('last-used bookkeeping failures do not invalidate otherwise valid tokens', async () => {
  const warnings = [];
  const logger = { info() {}, error() {}, warn: (message, fields) => warnings.push({ message, fields }) };
  const env = await startDirectOAuth({ logger });
  try {
    const tokens = await obtainTokens(env, { scope: 'vehicles:read' });
    env.store.touchOAuthGrant = () => { throw Object.assign(new Error('token=secret-value'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); };
    const info = await env.oauth.verifyAccessToken(tokens.body.access_token);
    assert.equal(info.clientId, tokens.client.client_id);
    const response = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${tokens.body.access_token}` } });
    assert.equal(response.status, 200);
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every(warning => /last-used update failed/.test(warning.message)));
    const serialized = JSON.stringify(warnings);
    assert.ok(!serialized.includes('secret-value'));
    assert.ok(!serialized.includes(tokens.body.access_token));
  } finally { await env.close(); }
});

test('store-only grant expiry and revocation reject code exchange and refresh while other grants stay valid', async () => {
  const env = await startDirectOAuth();
  try {
    const expired = await obtainTokens(env, { scope: 'vehicles:read' });
    const expiredInfo = await env.oauth.verifyAccessToken(expired.body.access_token);
    env.store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expiredInfo.extra.grantId);
    assert.ok(env.store.db.prepare("SELECT 1 FROM oidc_models WHERE model = 'Grant' AND id_hash = ?").get(hash(expiredInfo.extra.grantId)));
    const expiredRefresh = await refresh(env, expired.client.client_id, expired.body.refresh_token);
    assert.equal(expiredRefresh.res.status, 400);
    assert.equal(expiredRefresh.body.error, 'invalid_grant');
    const valid = await obtainTokens(env, { scope: 'vehicles:read' });
    const validRefresh = await refresh(env, valid.client.client_id, valid.body.refresh_token);
    assert.equal(validRefresh.res.status, 200);
    assert.ok((await env.oauth.verifyAccessToken(validRefresh.body.access_token)).expiresAt > 0);
    const revokedClient = await registerClient(env.agent, { client_name: 'Revoked Code Client' });
    const revokedKeys = pkce();
    const revokedAuth = await followAuthorization(env.agent, authorizeUrl({ clientId: revokedClient.body.client_id, challenge: revokedKeys.challenge }), { origin: env.origin });
    const revokedRow = env.store.db.prepare('SELECT id FROM oauth_grants WHERE client_id = ?').get(revokedClient.body.client_id);
    env.store.revokeOAuthGrant(revokedRow.id);
    assert.ok(env.store.db.prepare("SELECT 1 FROM oidc_models WHERE model = 'Grant' AND id_hash = ?").get(hash(revokedRow.id)));
    const revokedExchange = await exchangeCode(env, revokedClient.body.client_id, revokedAuth.redirect.searchParams.get('code'), revokedKeys.verifier);
    assert.equal(revokedExchange.res.status, 400);
    assert.equal(revokedExchange.body.error, 'invalid_grant');
    const expiredClient = await registerClient(env.agent, { client_name: 'Expired Code Client' });
    const expiredKeys = pkce();
    const expiredAuth = await followAuthorization(env.agent, authorizeUrl({ clientId: expiredClient.body.client_id, challenge: expiredKeys.challenge }), { origin: env.origin });
    const expiredRow = env.store.db.prepare('SELECT id FROM oauth_grants WHERE client_id = ?').get(expiredClient.body.client_id);
    env.store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expiredRow.id);
    const expiredExchange = await exchangeCode(env, expiredClient.body.client_id, expiredAuth.redirect.searchParams.get('code'), expiredKeys.verifier);
    assert.equal(expiredExchange.res.status, 400);
    assert.equal(expiredExchange.body.error, 'invalid_grant');
  } finally { await env.close(); }
});

test('adapter consume is atomic and preserves the first consumed timestamp', async () => {
  const store = new Store(':memory:');
  try {
    const adapter = createOAuthAdapter(store, { now: () => 1_700_000_000_000 })('AuthorizationCode');
    await adapter.upsert('code-atomic', { kind: 'AuthorizationCode', jti: 'code-atomic', grantId: 'grant', clientId: 'client' }, 60);
    const results = await Promise.allSettled([adapter.consume('code-atomic'), adapter.consume('code-atomic')]);
    assert.equal(results.filter(result => result.status === 'fulfilled' && result.value === true).length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' && result.reason.error === 'invalid_grant').length, 1);
    assert.equal((await adapter.find('code-atomic')).consumed, 1_700_000_000);
  } finally { store.db.close(); }
});

test('DCR JSON parser and metadata validation return controlled errors without unsafe logging', async () => {
  const loggedErrors = [];
  const env = await startDirectOAuth({
    logger: { info() {}, warn() {}, error: (...args) => loggedErrors.push(args) },
    registrationLimits: { global: { limit: 100, windowMs: 60000 }, perSource: { limit: 100, windowMs: 60000 } }
  });
  try {
    for (const body of ['{', '123', '"hello"', '[]', 'null']) {
      const res = await env.agent.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.equal(res.status, 400, body);
      assert.equal((await res.json()).error, 'invalid_client_metadata', body);
    }
    const oversized = JSON.stringify({ client_name: 'x'.repeat(30000), redirect_uris: [defaultRedirect] });
    const big = await env.agent.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: oversized });
    assert.equal(big.status, 413);
    const bigBody = await big.json();
    assert.equal(bigBody.error, 'invalid_client_metadata');
    assert.ok(!JSON.stringify(bigBody).includes('x'.repeat(100)));
    assert.equal(loggedErrors.length, 0);
    for (const field of ['client_uri', 'logo_uri', 'policy_uri', 'tos_uri']) {
      for (const value of ['http://client.example.com/info', 'not a url', 'javascript:alert(1)']) {
        const invalid = await registerClient(env.agent, { [field]: value });
        assert.equal(invalid.res.status, 400, `${field}=${value}`);
        assert.equal(invalid.body.error, 'invalid_client_metadata');
      }
    }
    const valid = await registerClient(env.agent, {
      client_name: 'Metadata URLs', client_uri: 'https://client.example.com/', logo_uri: 'https://client.example.com/logo.png',
      contacts: ['admin@example.com']
    });
    assert.equal(valid.res.status, 201);
    assert.equal(valid.body.client_uri, 'https://client.example.com/');
    const badContacts = await registerClient(env.agent, { contacts: ['not-an-email'] });
    assert.equal(badContacts.res.status, 400);
    assert.equal(badContacts.body.error, 'invalid_client_metadata');
    assert.equal(normalizeDcrMetadata({ redirect_uris: [defaultRedirect], client_uri: 'http://client.example.com' }).error, 'invalid_client_metadata');
    assert.equal(normalizeDcrMetadata({ redirect_uris: [defaultRedirect], contacts: ['not-an-email'] }).metadata.contacts[0], 'not-an-email');
  } finally { await env.close(); }
});

test('authorization responses accept only query response mode and reject form_post', async () => {
  const env = await startApp();
  try {
    const client = await registerClient(env.agent);
    const keys = pkce();
    const result = await followAuthorization(env.agent, authorizeUrl({
      clientId: client.body.client_id, challenge: keys.challenge, extra: { response_mode: 'form_post' }
    }), { origin: env.origin });
    assert.equal(result.type, 'response');
    assert.equal(result.res.status, 400);
    assert.equal(result.res.headers.get('location'), null);
    assert.equal((await result.res.json()).error, 'invalid_request');
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
  } finally { await env.close(); }
});

test('Cloudflare Access assertion verification is reusable for admin and OAuth identities', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'access-test-key'; jwk.alg = 'RS256'; jwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const verifier = createCloudflareAccessVerifier({ issuer: 'https://team.cloudflareaccess.com', audience: 'aud-1', jwks });
  const makeToken = async (claims = {}, overrides = {}) => new SignJWT({ email: 'User@Example.com', name: 'User One', sub: 'cf-sub-1', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'access-test-key' })
    .setIssuer(overrides.issuer || 'https://team.cloudflareaccess.com')
    .setAudience(overrides.audience || 'aud-1')
    .setExpirationTime(overrides.exp || '5m')
    .sign(privateKey);
  const token = await makeToken();
  const identity = await verifier({ get: name => name.toLowerCase() === 'cf-access-jwt-assertion' ? token : undefined, headers: {} });
  assert.equal(identity.accountId, 'cf-sub-1');
  assert.equal(identity.email, 'user@example.com');
  assert.equal(identity.name, 'User One');
  assert.ok(identity.expiresAt > Date.now());
  assert.equal(cloudflareIdentity({ email: 'fallback@example.com' }).accountId, 'fallback@example.com');
  await assert.rejects(() => verifier({ get: () => undefined, headers: {} }), /Missing Cloudflare Access assertion/);
  const wrongAudience = await makeToken({}, { audience: 'other-aud' });
  await assert.rejects(() => verifier({ get: () => wrongAudience, headers: {} }));
  const expired = await makeToken({}, { exp: Math.floor(Date.now() / 1000) - 60 });
  await assert.rejects(() => verifier({ get: () => expired, headers: {} }));
  assert.equal(createCloudflareAccessVerifier({ issuer: undefined, audience: undefined, jwks }), null);
});

test('OAuth signing keys persist in encrypted SQLite settings across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-oauth-keys-')), path = join(dir, 'eta.sqlite');
  try {
    let store = new Store(path);
    createOAuth({ store, logger: noopLogger, config: { publicOrigin: defaultOrigin, localPreview: true, mcpEnabled: true } });
    const first = store.loadOAuthJwks();
    assert.equal(first.keys.length, 1);
    assert.equal(first.keys[0].alg, 'ES256');
    assert.ok(first.keys[0].d);
    assert.ok(!store.db.prepare('SELECT encrypted_value FROM settings WHERE name = ?').get('oauth_jwks').encrypted_value.includes(first.keys[0].x));
    store.db.close();
    store = new Store(path);
    createOAuth({ store, logger: noopLogger, config: { publicOrigin: defaultOrigin, localPreview: true, mcpEnabled: true } });
    assert.equal(store.loadOAuthJwks().keys[0].kid, first.keys[0].kid);
    store.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Store restricts database, WAL, SHM, and existing key permissions without changing existing parent directories', () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'eta-store-permissions-'));
  try {
    const existingParent = join(dir, 'existing-parent');
    mkdirSync(existingParent);
    chmodSync(existingParent, 0o755);
    const path = join(existingParent, 'eta.sqlite');
    const keyPath = `${path}.key`;
    writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o644 });
    chmodSync(keyPath, 0o644);
    const store = new Store(path);
    try {
      store.saveSharingOrigin('https://eta.example.com');
      assert.equal(statSync(existingParent).mode & 0o777, 0o755);
      assert.equal(statSync(keyPath).mode & 0o777, 0o600);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.ok(existsSync(`${path}-wal`) || existsSync(`${path}-shm`));
      for (const file of [path, keyPath, `${path}-wal`, `${path}-shm`]) {
        if (existsSync(file)) assert.equal(statSync(file).mode & 0o777, 0o600, file);
      }
    } finally { store.db.close(); }

    const freshPath = join(dir, 'created-parent', 'nested', 'eta.sqlite');
    const freshStore = new Store(freshPath);
    try {
      assert.equal(statSync(join(dir, 'created-parent')).mode & 0o777, 0o700);
      assert.equal(statSync(join(dir, 'created-parent', 'nested')).mode & 0o777, 0o700);
      assert.equal(statSync(freshPath).mode & 0o777, 0o600);
      assert.equal(statSync(`${freshPath}.key`).mode & 0o777, 0o600);
    } finally { freshStore.db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('external admin mode OAuth requires admin handoff cookie and ignores caller-supplied identity fields', async () => {
  const env = await startApp({
    origin: 'https://eta.example.com',
    config: { localPreview: false, adminAuthMode: 'external', mcpEnabled: true }
  });
  try {
    const client = await registerClient(env.agent, { redirect_uris: ['https://client.example.com/cb'] });
    assert.equal(client.res.status, 201, JSON.stringify(client.body));
    const redirectUri = 'https://client.example.com/cb';
    const keys = pkce();
    const authPath = authorizeUrl({ clientId: client.body.client_id, redirectUri, resource: `${env.origin}/mcp`, challenge: keys.challenge });
    const spoofHeaders = {
      'x-forwarded-user': 'attacker',
      'cf-access-authenticated-user-email': 'attacker@example.com',
      'cf-access-jwt-assertion': 'forged',
      'x-test-admin': 'yes'
    };
    const initial = await env.agent.request(authPath, { headers: spoofHeaders });
    assert.equal(initial.status, 302);
    assert.equal(new URL(initial.headers.get('location')).pathname, '/admin/mcp/authorize');
    assert.equal(initial.headers.getSetCookie().some(cookie => cookie.startsWith('teslaeta_oauth_identity=') && !/Max-Age=0/.test(cookie)), false);

    const handoffAgent = createAgent(env.base, env.origin);
    const handoff = await handoffAgent.request(
      `/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}&accountId=attacker&email=attacker%40example.com`,
      { headers: spoofHeaders }
    );
    assert.equal(handoff.status, 302);
    assert.ok(handoff.headers.getSetCookie().some(cookie => cookie.startsWith('teslaeta_oauth_identity=')));

    const consent = await followAuthorization(env.agent, authPath, { origin: env.origin, decision: null });
    assert.equal(consent.type, 'consent');
    const consentPath = consent.interaction.pathname;
    const forged = createAgent(env.base, env.origin);
    forged.jar.set('teslaeta_oauth_identity', 'forged-session-value');
    const forgedPost = await forged.request(`${consentPath}?accountId=attacker&email=attacker%40example.com`, {
      method: 'POST',
      headers: { ...spoofHeaders, 'content-type': 'application/x-www-form-urlencoded', origin: env.origin },
      body: 'decision=allow&accountId=attacker&email=attacker%40example.com'
    });
    assert.equal(forgedPost.status, 403);
    const fresh = createAgent(env.base, env.origin);
    const missingPost = await fresh.request(consentPath, {
      method: 'POST',
      headers: { ...spoofHeaders, 'content-type': 'application/x-www-form-urlencoded', origin: env.origin },
      body: 'decision=allow'
    });
    assert.equal(missingPost.status, 403);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);

    const allowed = await env.agent.request(`${consentPath}?accountId=attacker&email=attacker%40example.com`, {
      method: 'POST',
      headers: { ...spoofHeaders, 'content-type': 'application/x-www-form-urlencoded', origin: env.origin },
      body: 'decision=allow&accountId=attacker&email=attacker%40example.com'
    });
    assert.equal(allowed.status, 303);
    const resume = await env.agent.request(new URL(allowed.headers.get('location')).pathname);
    const code = new URL(resume.headers.get('location')).searchParams.get('code');
    const exchange = await exchangeCode(env, client.body.client_id, code, keys.verifier, redirectUri);
    assert.equal(exchange.res.status, 200, JSON.stringify(exchange.body));
    const grants = env.app.locals.oauth.listGrants();
    assert.equal(grants.length, 1);
    assert.equal(grants[0].userEmail, null);
    assert.equal(grants[0].approverLabel, 'Proxy-authenticated admin');
    const account = env.store.getOAuthAccount('proxy-admin');
    assert.equal(account.email, null);
    assert.equal(account.name, 'Proxy-authenticated admin');
    assert.equal(env.store.db.prepare('SELECT account_id, user_email FROM oauth_grants').get().account_id, 'proxy-admin');
  } finally { await env.close(); }
});

test('direct OAuth mount in external mode fails closed without the admin handoff identity', async () => {
  const env = await startDirectOAuth({
    origin: 'https://eta.example.com',
    config: {
      localPreview: false, adminAuthMode: 'external', mcpEnabled: true,
      accessIssuer: 'https://team.cloudflareaccess.com', accessAudience: 'admin-aud'
    },
    verifyCloudflareAccess: async () => ({ accountId: 'cf-user', email: 'cf@example.com', name: 'CF User' }),
    verifyOAuthAccess: async () => ({ accountId: 'injected-user', email: 'injected@example.com', name: 'Injected User' })
  });
  try {
    const spoofHeaders = {
      'x-forwarded-user': 'attacker',
      'cf-access-authenticated-user-email': 'attacker@example.com',
      'cf-access-jwt-assertion': 'forged'
    };
    const approved = await env.agent.request(
      `/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}&accountId=attacker`,
      { headers: spoofHeaders }
    );
    assert.equal(approved.status, 403);
    assert.equal(approved.headers.get('set-cookie'), null);
    assert.equal(approved.headers.get('location'), null);
    const body = await approved.json();
    assert.equal(body.error, 'access_denied');
    assert.match(body.error_description, /trusted admin proxy/);
    const client = await registerClient(env.agent, { redirect_uris: ['https://client.example.com/cb'] });
    assert.equal(client.res.status, 201);
    const authPath = authorizeUrl({
      clientId: client.body.client_id, redirectUri: 'https://client.example.com/cb',
      resource: `${env.origin}/mcp`, challenge: pkce().challenge
    });
    const direct = await env.agent.request(authPath, { headers: spoofHeaders });
    assert.equal(direct.status, 302);
    assert.equal(new URL(direct.headers.get('location')).pathname, '/admin/mcp/authorize');
    const forged = createAgent(env.base, env.origin);
    forged.jar.set('teslaeta_oauth_identity', 'forged-session-value');
    const forgedGet = await forged.request(authPath, { headers: spoofHeaders });
    assert.equal(forgedGet.status, 302);
    assert.equal(new URL(forgedGet.headers.get('location')).pathname, '/admin/mcp/authorize');
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
  } finally { await env.close(); }
});

test('MCP OAuth fails closed without suitable Access configuration', async () => {
  const store = new Store(':memory:');
  try {
    let configError;
    assert.throws(() => createOAuth({
      store, logger: noopLogger, config: { publicOrigin: 'https://eta.example.com', localPreview: false }
    }), error => { configError = error; return true; });
    assert.match(configError.message, /CF_ACCESS_ADMIN_AUD/);
    assert.ok(!configError.message.includes('CF_ACCESS_MCP_AUD'));
    assert.throws(() => createOAuth({
      store, logger: noopLogger, config: { publicOrigin: 'https://eta.example.com', localPreview: false, adminAuthMode: 'cloudflare' }
    }), /CF_ACCESS_ADMIN_AUD/);
    assert.ok(createOAuth({
      store, logger: noopLogger, config: { publicOrigin: 'https://eta.example.com', localPreview: false, adminAuthMode: 'external', mcpEnabled: true }
    }));
    const clients = [{ client_id: 'pre-registered', client_name: 'Pre-registered', redirect_uris: ['http://127.0.0.1:3000/cb'] }];
    const env = await startDirectOAuth({ clients });
    try {
      const keys = pkce();
      const result = await followAuthorization(env.agent, authorizeUrl({ clientId: 'pre-registered', redirectUri: 'http://127.0.0.1:3000/cb', challenge: keys.challenge }), { origin: env.origin });
      assert.equal(result.type, 'redirect');
      assert.ok(result.redirect.searchParams.get('code'));
    } finally { await env.close(); }
    assert.throws(() => createOAuth({
      store, logger: noopLogger, clients: [{ client_id: 'bad', redirect_uris: ['javascript:alert(1)'] }],
      config: { publicOrigin: 'http://localhost:3000', localPreview: true }
    }), /Invalid pre-registered OAuth client/);
  } finally { store.db.close(); }
});
