import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, hash } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { createApp } from '../server/app.js';
import {
  createOAuth, MCP_SCOPES, ACCESS_TOKEN_TTL, GRANT_TTL, validateRedirectUri, normalizeDcrMetadata
} from '../server/oauth.js';

const noopLogger = { info() {}, warn() {}, error() {} };
const defaultOrigin = 'http://localhost:3000';
const defaultRedirect = 'http://127.0.0.1:9999/callback';
const secureOrigin = 'https://eta.example.com';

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

async function startOAuthEnv(options = {}) {
  const origin = options.origin || defaultOrigin;
  const store = options.store || new Store(':memory:');
  const identityRef = { current: options.identity || { accountId: 'user-1', email: 'user@example.com', name: 'User One' } };
  const verifyOAuthAccess = options.verifyOAuthAccess || (async () => identityRef.current);
  const oauth = createOAuth({
    store, logger: noopLogger, fetch: options.fetch, clients: options.clients, now: options.now,
    config: { publicOrigin: origin, localPreview: true, ...(options.config || {}) },
    verifyOAuthAccess
  });
  const app = express();
  oauth.mount(app);
  app.get('/admin/mcp/authorize', (req, res) => oauth.adminAuthorize(req, res));
  app.get('/mcp', oauth.bearerAuth, (req, res) => res.json({
    clientId: req.auth.clientId, scopes: req.auth.scopes,
    resource: req.auth.resource.href, extra: req.auth.extra
  }));
  app.get('/scoped', oauth.requireBearerAuth({ requiredScopes: ['shares:create'] }), (req, res) => res.json({ scopes: req.auth.scopes }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let closed = false;
  return {
    origin, base, app, store, oauth, identityRef,
    agent: createAgent(base, origin),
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

async function registerClient(env, overrides = {}) {
  const res = await env.agent.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Verification Client', redirect_uris: [defaultRedirect], ...overrides })
  });
  return { res, body: await res.json() };
}

function authorizeUrl({
  clientId, redirectUri = defaultRedirect, scope = 'vehicles:read', resource,
  challenge, method = 'S256', state = 'state-1', responseType = 'code', extra = {}
}) {
  const params = new URLSearchParams({ response_type: responseType, client_id: clientId, redirect_uri: redirectUri, scope });
  if (resource !== undefined && resource !== null) params.set('resource', resource);
  if (state !== undefined && state !== null) params.set('state', state);
  if (challenge) {
    params.set('code_challenge', challenge);
    if (method !== null) params.set('code_challenge_method', method);
  }
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `/oauth/authorize?${params}`;
}

async function followAuthorization(agent, authorizePath, { origin, decision = 'allow' } = {}) {
  let res = await agent.request(authorizePath);
  for (let step = 0; step < 16; step++) {
    if (![301, 302, 303, 307, 308].includes(res.status)) return { type: 'response', res };
    const location = res.headers.get('location');
    if (!location) return { type: 'response', res };
    const url = new URL(location, origin);
    if (url.origin !== origin) return { type: 'redirect', res, redirect: url };
    if (url.pathname === '/admin/mcp/authorize') {
      res = await agent.request(url.pathname + url.search);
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

async function exchangeCode(env, clientId, code, verifier, redirectUri = defaultRedirect, extra = {}) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, ...(verifier ? { code_verifier: verifier } : {}), ...extra });
  const res = await env.agent.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  return { res, body: await res.json() };
}

async function refreshTokens(env, clientId, refreshToken, extra = {}) {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...extra });
  const res = await env.agent.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  return { res, body: await res.json() };
}

async function authorizeCode(env, {
  clientId, redirectUri = defaultRedirect, scope = 'vehicles:read', resource,
  challenge, method = 'S256', state = 'state-1', decision = 'allow', extra = {}
} = {}) {
  const keys = pkce();
  const challengeValue = challenge === undefined ? keys.challenge : challenge;
  const url = authorizeUrl({
    clientId, redirectUri, scope, resource: resource === undefined ? `${env.origin}/mcp` : resource,
    challenge: challengeValue, method, state, extra
  });
  const result = await followAuthorization(env.agent, url, { origin: env.origin, decision });
  return {
    ...result, verifier: keys.verifier, challenge: challengeValue,
    code: result.type === 'redirect' ? result.redirect.searchParams.get('code') : null
  };
}

async function obtainTokens(env, {
  client, redirectUri = defaultRedirect, scope = 'vehicles:read shares:read', resource,
  state = 'state-1', exchangeExtra = {}
} = {}) {
  if (!client) {
    const registered = await registerClient(env, { redirect_uris: [redirectUri] });
    assert.equal(registered.res.status, 201, JSON.stringify(registered.body));
    client = registered.body;
  }
  const auth = await authorizeCode(env, { clientId: client.client_id, redirectUri, scope, resource, state });
  assert.equal(auth.type, 'redirect', `expected redirect, got ${auth.res?.status}`);
  assert.ok(auth.code, `expected code in ${auth.redirect?.href}`);
  const exchange = await exchangeCode(env, client.client_id, auth.code, auth.verifier, redirectUri, exchangeExtra);
  return {
    client, auth, code: auth.code, verifier: auth.verifier, redirect: auth.redirect,
    res: exchange.res, body: exchange.body
  };
}

function modelRow(store, model, id) {
  return store.db.prepare('SELECT * FROM oidc_models WHERE model = ? AND id_hash = ?').get(model, hash(id));
}

function updateModelPayload(store, model, id, mutate) {
  const row = modelRow(store, model, id);
  assert.ok(row, `missing ${model} row`);
  const payload = JSON.parse(row.payload);
  mutate(payload);
  store.db.prepare('UPDATE oidc_models SET payload = ? WHERE model = ? AND id_hash = ?')
    .run(JSON.stringify(payload), model, hash(id));
  return payload;
}

function grantRow(store, grantId) {
  return store.db.prepare('SELECT * FROM oauth_grants WHERE id = ?').get(grantId);
}

test('all discovery aliases remain canonical under hostile host and proxy headers', async () => {
  const env = await startOAuthEnv({ origin: secureOrigin, config: { localPreview: false } });
  try {
    const hostileHeaders = {
      host: 'evil.example',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http',
      forwarded: 'host=evil.example;proto=http'
    };
    const protectedPaths = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'];
    const authorizationPaths = [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/oauth',
      '/oauth/.well-known/oauth-authorization-server',
      '/oauth/.well-known/openid-configuration'
    ];
    let protectedDocument;
    for (const path of protectedPaths) {
      const res = await env.agent.request(path, { headers: hostileHeaders });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const body = await res.json();
      assert.deepEqual(body, {
        resource: `${secureOrigin}/mcp`,
        authorization_servers: [`${secureOrigin}/oauth`],
        scopes_supported: [...MCP_SCOPES],
        bearer_methods_supported: ['header'],
        resource_name: 'TeslaETA MCP'
      });
      protectedDocument ||= body;
      assert.deepEqual(body, protectedDocument);
      assert.ok(!JSON.stringify(body).includes('evil.example'));
    }
    let authorizationDocument;
    for (const path of authorizationPaths) {
      const res = await env.agent.request(path, { headers: hostileHeaders });
      assert.equal(res.status, 200, path);
      const body = await res.json();
      assert.equal(body.issuer, `${secureOrigin}/oauth`, path);
      assert.equal(body.authorization_endpoint, `${secureOrigin}/oauth/authorize`);
      assert.equal(body.token_endpoint, `${secureOrigin}/oauth/token`);
      assert.equal(body.registration_endpoint, `${secureOrigin}/oauth/register`);
      assert.equal(body.revocation_endpoint, `${secureOrigin}/oauth/revoke`);
      assert.equal(body.jwks_uri, `${secureOrigin}/oauth/jwks`);
      assert.deepEqual(body.scopes_supported, [...MCP_SCOPES]);
      assert.deepEqual(body.response_modes_supported, ['query']);
      assert.deepEqual(body.code_challenge_methods_supported, ['S256']);
      assert.equal(body.client_id_metadata_document_supported, true);
      authorizationDocument ||= body;
      assert.deepEqual(body, authorizationDocument);
      assert.ok(!JSON.stringify(body).includes('evil.example'));
    }
    const options = await env.agent.request(authorizationPaths[0], {
      method: 'OPTIONS',
      headers: { ...hostileHeaders, 'access-control-request-headers': 'authorization, mcp-protocol-version' }
    });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-headers'), 'authorization, mcp-protocol-version');
    assert.equal(options.headers.get('vary'), 'Access-Control-Request-Headers');
    const notAllowed = await env.agent.request(authorizationPaths[0], { method: 'POST', headers: hostileHeaders });
    assert.equal(notAllowed.status, 405);
    assert.equal(notAllowed.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal((await notAllowed.json()).error, 'method_not_allowed');
    const head = await env.agent.request(authorizationPaths[1], { method: 'HEAD', headers: hostileHeaders });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const jwks = await (await env.agent.request('/oauth/jwks', { headers: hostileHeaders })).json();
    assert.ok(jwks.keys.length >= 1);
    assert.equal(jwks.keys[0].d, undefined);
  } finally { await env.close(); }
});

test('DCR accepts representative public clients and validates metadata while CIMD completes a full flow', async () => {
  const cimdUrl = 'https://chatgpt.com/.well-known/oauth-client-metadata.json';
  const cimdMetadata = {
    client_id: cimdUrl,
    client_name: 'ChatGPT Connector',
    redirect_uris: [
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://platform.openai.com/apps-manage/oauth'
    ],
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: 'vehicles:read shares:read',
    client_uri: 'https://chatgpt.com/',
    policy_uri: 'https://openai.com/policies/terms-of-use',
    tos_uri: 'https://openai.com/policies/terms-of-use'
  };
  const fetchCalls = [];
  const env = await startOAuthEnv({
    fetch: async url => {
      fetchCalls.push(String(url));
      if (String(url) !== cimdUrl) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(cimdMetadata), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  try {
    const representativeClients = [
      {
        client_name: 'Cursor',
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
        application_type: 'native',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      },
      {
        client_name: 'Claude Code',
        redirect_uris: ['http://localhost:54545/callback', 'http://127.0.0.1:54545/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      },
      {
        client_name: 'OpenCode',
        redirect_uris: ['http://127.0.0.1:4096/oauth/callback'],
        application_type: 'native',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      },
      {
        client_name: 'Visual Studio Code',
        redirect_uris: ['http://127.0.0.1:33418/callback'],
        application_type: 'native',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      }
    ];
    const registered = [];
    for (const metadata of representativeClients) {
      const { res, body } = await registerClient(env, metadata);
      assert.equal(res.status, 201, `${metadata.client_name}: ${JSON.stringify(body)}`);
      assert.equal(body.client_name, metadata.client_name);
      assert.equal(body.token_endpoint_auth_method, 'none');
      assert.equal(body.client_secret, undefined);
      assert.equal(body.registration_access_token, undefined);
      assert.deepEqual(body.redirect_uris, metadata.redirect_uris);
      assert.equal(body.application_type, metadata.application_type || 'native');
      assert.ok(body.client_id);
      registered.push(body);
    }
    const claude = registered.find(client => client.client_name === 'Claude Code');
    const claudeResult = await obtainTokens(env, {
      client: claude, redirectUri: 'http://localhost:61789/callback', scope: 'vehicles:read'
    });
    assert.equal(claudeResult.res.status, 200, JSON.stringify(claudeResult.body));
    assert.equal(claudeResult.body.token_type, 'Bearer');

    const textPlain = await env.agent.request('/oauth/register', {
      method: 'POST', headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ redirect_uris: [defaultRedirect] })
    });
    assert.equal(textPlain.status, 400);
    assert.equal((await textPlain.json()).error, 'invalid_client_metadata');
    for (const invalid of [
      { redirect_uris: [defaultRedirect], client_secret: 'secret' },
      { redirect_uris: [defaultRedirect], grant_types: ['implicit'] },
      { redirect_uris: [defaultRedirect, defaultRedirect] },
      { redirect_uris: ['http://example.com/callback'] },
      { redirect_uris: ['https://localhost:3000/callback'] },
      { redirect_uris: ['vscode://example/callback'] },
      { redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback?x=1'] },
      { redirect_uris: [defaultRedirect], token_endpoint_auth_method: 'client_secret_post' },
      { redirect_uris: [defaultRedirect], scope: 'admin' }
    ]) {
      const { res, body } = await registerClient(env, invalid);
      assert.equal(res.status, 400, JSON.stringify(invalid));
      assert.ok(['invalid_client_metadata', 'invalid_redirect_uri'].includes(body.error), JSON.stringify(body));
    }

    const cimdKeys = pkce();
    const cimdConsent = await followAuthorization(env.agent, authorizeUrl({
      clientId: cimdUrl, redirectUri: cimdMetadata.redirect_uris[0], scope: 'vehicles:read shares:read',
      resource: `${env.origin}/mcp`, challenge: cimdKeys.challenge, state: 'cimd-state'
    }), { origin: env.origin });
    assert.equal(cimdConsent.type, 'redirect');
    assert.equal(cimdConsent.redirect.origin, 'https://chatgpt.com');
    assert.equal(cimdConsent.redirect.searchParams.get('state'), 'cimd-state');
    assert.equal(cimdConsent.redirect.searchParams.get('iss'), `${env.origin}/oauth`);
    const imdCode = cimdConsent.redirect.searchParams.get('code');
    const cimdExchange = await exchangeCode(env, cimdUrl, imdCode, cimdKeys.verifier, cimdMetadata.redirect_uris[0]);
    assert.equal(cimdExchange.res.status, 200, JSON.stringify(cimdExchange.body));
    assert.equal(cimdExchange.body.scope, 'vehicles:read shares:read');
    assert.ok(cimdExchange.body.refresh_token);
    const cimdInfo = await env.oauth.verifyAccessToken(cimdExchange.body.access_token);
    assert.equal(cimdInfo.clientId, cimdUrl);
    assert.deepEqual(cimdInfo.scopes, ['vehicles:read', 'shares:read']);
    assert.deepEqual(fetchCalls, [cimdUrl]);

    const badCimd = 'https://chatgpt.com/missing.json';
    const badCimdResult = await followAuthorization(env.agent, authorizeUrl({
      clientId: badCimd, challenge: pkce().challenge, resource: `${env.origin}/mcp`
    }), { origin: env.origin });
    assert.equal(badCimdResult.type, 'response');
    assert.equal(badCimdResult.res.status, 400);
  } finally { await env.close(); }
});

test('redirect URI matching is exact except loopback ports and rejects unsafe targets', async () => {
  assert.equal(validateRedirectUri('http://[::1]:41000/callback'), true);
  assert.equal(normalizeDcrMetadata({ redirect_uris: ['http://[::1]:41000/callback'] }).metadata.application_type, 'native');
  const env = await startOAuthEnv();
  try {
    const loopback = await registerClient(env, {
      client_name: 'Loopback Multi',
      redirect_uris: ['http://127.0.0.1:41000/callback', 'http://localhost:41000/callback', 'http://[::1]:41000/callback']
    });
    assert.equal(loopback.res.status, 201);
    for (const redirectUri of [
      'http://127.0.0.1:55555/callback',
      'http://localhost:55555/callback',
      'http://[::1]:55555/callback'
    ]) {
      const result = await authorizeCode(env, {
        clientId: loopback.body.client_id, redirectUri, challenge: pkce().challenge
      });
      assert.equal(result.type, 'redirect', redirectUri);
      assert.equal(result.redirect.origin, new URL(redirectUri).origin, redirectUri);
      assert.ok(result.redirect.searchParams.get('code'), redirectUri);
    }
    for (const redirectUri of [
      'http://127.0.0.1:41000/callback/',
      'http://127.0.0.1:41000/other',
      'http://127.0.0.1:41000/callback?next=1',
      'http://127.0.0.2:41000/callback',
      'https://127.0.0.1:41000/callback'
    ]) {
      const res = await env.agent.request(authorizeUrl({
        clientId: loopback.body.client_id, redirectUri, challenge: pkce().challenge, resource: `${env.origin}/mcp`
      }));
      assert.equal(res.status, 400, redirectUri);
      assert.equal(res.headers.get('location'), null, redirectUri);
    }

    const web = await registerClient(env, {
      client_name: 'Web Client',
      redirect_uris: ['https://client.example.com/callback', 'https://client.example.com/second']
    });
    assert.equal(web.res.status, 201);
    assert.equal(web.body.application_type, 'web');
    for (const redirectUri of ['https://client.example.com/callback', 'https://client.example.com/second']) {
      const result = await authorizeCode(env, { clientId: web.body.client_id, redirectUri, challenge: pkce().challenge });
      assert.equal(result.type, 'redirect', redirectUri);
      assert.equal(result.redirect.href.startsWith(`${redirectUri}?`), true, redirectUri);
    }
    for (const redirectUri of [
      'https://client.example.com:8443/callback',
      'https://client.example.com/callback/',
      'https://client.example.com/Callback',
      'https://evil.client.example.com/callback',
      'https://client.example.com.evil.example/callback',
      'http://client.example.com/callback',
      'https://client.example.com/callback?next=1'
    ]) {
      const res = await env.agent.request(authorizeUrl({
        clientId: web.body.client_id, redirectUri, challenge: pkce().challenge, resource: `${env.origin}/mcp`
      }));
      assert.equal(res.status, 400, redirectUri);
      assert.equal(res.headers.get('location'), null, redirectUri);
    }
  } finally { await env.close(); }
});

test('resource indicators and scopes reject wrong origins, schemes, ports, suffixes, and exchange mismatches', async () => {
  const env = await startOAuthEnv({ origin: secureOrigin, config: { localPreview: false } });
  try {
    const client = await registerClient(env, {
      client_name: 'Resource Client', redirect_uris: ['https://client.example.com/callback']
    });
    assert.equal(client.res.status, 201);
    const redirectUri = 'https://client.example.com/callback';
    const badResources = [
      `https://evil.example/mcp`,
      `http://eta.example.com/mcp`,
      `https://eta.example.com:8443/mcp`,
      `${secureOrigin}/mcp/`,
      `${secureOrigin}/mcp?x=1`,
      `${secureOrigin}/mcp#frag`,
      `${secureOrigin}/MCP`,
      `${secureOrigin}/mcp/../mcp`
    ];
    for (const resource of badResources) {
      const result = await authorizeCode(env, {
        clientId: client.body.client_id, redirectUri, resource, scope: 'vehicles:read', state: 'resource-state'
      });
      assert.equal(result.type, 'redirect', resource);
      assert.equal(result.redirect.searchParams.get('error'), 'invalid_target', resource);
      assert.equal(result.redirect.searchParams.get('iss'), `${secureOrigin}/oauth`, resource);
      assert.equal(result.redirect.searchParams.get('state'), 'resource-state', resource);
      assert.equal(result.redirect.searchParams.get('code'), null, resource);
    }
    const defaultResource = await authorizeCode(env, {
      clientId: client.body.client_id, redirectUri, resource: undefined, scope: 'vehicles:read'
    });
    assert.equal(defaultResource.type, 'redirect');
    const defaultExchange = await exchangeCode(env, client.body.client_id, defaultResource.code, defaultResource.verifier, redirectUri);
    assert.equal(defaultExchange.res.status, 200, JSON.stringify(defaultExchange.body));
    assert.equal((await env.oauth.verifyAccessToken(defaultExchange.body.access_token)).resource.href, `${secureOrigin}/mcp`);

    const mismatchedExchange = await authorizeCode(env, {
      clientId: client.body.client_id, redirectUri, scope: 'vehicles:read'
    });
    const wrongResourceExchange = await exchangeCode(env, client.body.client_id, mismatchedExchange.code, mismatchedExchange.verifier, redirectUri, {
      resource: 'https://evil.example/mcp'
    });
    assert.equal(wrongResourceExchange.res.status, 400);
    assert.equal(wrongResourceExchange.body.error, 'invalid_target');
    const retriedExchange = await exchangeCode(env, client.body.client_id, mismatchedExchange.code, mismatchedExchange.verifier, redirectUri);
    assert.equal(retriedExchange.res.status, 400);
    assert.equal(retriedExchange.body.error, 'invalid_grant');

    const restricted = await registerClient(env, {
      client_name: 'Restricted Client', redirect_uris: [defaultRedirect], scope: 'vehicles:read'
    });
    assert.equal(restricted.res.status, 201);
    assert.equal(restricted.body.scope, 'vehicles:read');
    const widened = await authorizeCode(env, {
      clientId: restricted.body.client_id, scope: 'shares:read'
    });
    assert.equal(widened.type, 'redirect');
    assert.equal(widened.redirect.searchParams.get('error'), 'invalid_scope');
    assert.equal(widened.redirect.searchParams.get('state'), 'state-1');
    const allowed = await authorizeCode(env, {
      clientId: restricted.body.client_id, scope: 'vehicles:read'
    });
    assert.ok(allowed.code);
  } finally { await env.close(); }
});

test('PKCE requires S256, validates challenge/verifier, and binds code exchange to client and redirect', async () => {
  const env = await startOAuthEnv();
  try {
    const client = await registerClient(env);
    assert.equal(client.res.status, 201);
    const second = await registerClient(env, { client_name: 'Second Client' });
    assert.equal(second.res.status, 201);

    const missingChallenge = await authorizeCode(env, {
      clientId: client.body.client_id, challenge: null, state: 'pkce-state'
    });
    assert.equal(missingChallenge.type, 'redirect');
    assert.equal(missingChallenge.redirect.searchParams.get('error'), 'invalid_request');
    assert.equal(missingChallenge.redirect.searchParams.get('state'), 'pkce-state');
    assert.equal(missingChallenge.redirect.searchParams.get('iss'), `${env.origin}/oauth`);

    const plain = await authorizeCode(env, {
      clientId: client.body.client_id, method: 'plain', state: 'pkce-plain'
    });
    assert.equal(plain.type, 'redirect');
    assert.equal(plain.redirect.searchParams.get('error'), 'invalid_request');
    assert.equal(plain.redirect.searchParams.get('state'), 'pkce-plain');

    const methodOmitted = await authorizeCode(env, {
      clientId: client.body.client_id, method: null, state: 'pkce-method-missing'
    });
    assert.equal(methodOmitted.type, 'redirect');
    assert.equal(methodOmitted.redirect.searchParams.get('error'), 'invalid_request');

    const shortChallenge = await authorizeCode(env, {
      clientId: client.body.client_id, challenge: 'short-challenge', state: 'pkce-short'
    });
    assert.equal(shortChallenge.type, 'redirect');
    assert.equal(shortChallenge.redirect.searchParams.get('error'), 'invalid_request');

    const mismatchFlow = await authorizeCode(env, { clientId: client.body.client_id });
    const missingVerifier = await exchangeCode(env, client.body.client_id, mismatchFlow.code, '', defaultRedirect);
    assert.equal(missingVerifier.res.status, 400);
    assert.equal(missingVerifier.body.error, 'invalid_grant');
    const wrongVerifier = await exchangeCode(env, client.body.client_id, mismatchFlow.code, pkce().verifier, defaultRedirect);
    assert.equal(wrongVerifier.res.status, 400);
    assert.equal(wrongVerifier.body.error, 'invalid_grant');
    const wrongRedirect = await exchangeCode(env, client.body.client_id, mismatchFlow.code, mismatchFlow.verifier, 'http://127.0.0.1:9999/other');
    assert.equal(wrongRedirect.res.status, 400);
    assert.equal(wrongRedirect.body.error, 'invalid_grant');
    const wrongClient = await exchangeCode(env, second.body.client_id, mismatchFlow.code, mismatchFlow.verifier, defaultRedirect);
    assert.equal(wrongClient.res.status, 400);
    assert.equal(wrongClient.body.error, 'invalid_grant');
    const recovered = await exchangeCode(env, client.body.client_id, mismatchFlow.code, mismatchFlow.verifier, defaultRedirect);
    assert.equal(recovered.res.status, 200, JSON.stringify(recovered.body));
    const replay = await exchangeCode(env, client.body.client_id, mismatchFlow.code, mismatchFlow.verifier, defaultRedirect);
    assert.equal(replay.res.status, 400);
    assert.equal(replay.body.error, 'invalid_grant');
  } finally { await env.close(); }
});

test('authorization responses carry state and iss for success, denial, errors, and form_post', async () => {
  const env = await startOAuthEnv({ origin: secureOrigin, config: { localPreview: false } });
  try {
    const redirectUri = 'https://client.example.com/callback';
    const client = await registerClient(env, { redirect_uris: [redirectUri] });
    assert.equal(client.res.status, 201);
    const success = await authorizeCode(env, {
      clientId: client.body.client_id, redirectUri, state: 'success-state'
    });
    assert.equal(success.type, 'redirect');
    assert.equal(success.redirect.searchParams.get('state'), 'success-state');
    assert.equal(success.redirect.searchParams.get('iss'), `${secureOrigin}/oauth`);
    assert.ok(success.code);

    const noState = await authorizeCode(env, {
      clientId: client.body.client_id, redirectUri, state: null
    });
    assert.equal(noState.type, 'redirect');
    assert.equal(noState.redirect.searchParams.get('state'), null);
    assert.equal(noState.redirect.searchParams.get('iss'), `${secureOrigin}/oauth`);
    assert.ok(noState.code);

    const denialClient = await registerClient(env, { client_name: 'Denial Client', redirect_uris: [redirectUri] });
    assert.equal(denialClient.res.status, 201);
    const denial = await authorizeCode(env, {
      clientId: denialClient.body.client_id, redirectUri, state: 'deny-state', decision: 'deny'
    });
    assert.equal(denial.type, 'redirect');
    assert.equal(denial.redirect.searchParams.get('error'), 'access_denied');
    assert.equal(denial.redirect.searchParams.get('state'), 'deny-state');
    assert.equal(denial.redirect.searchParams.get('iss'), `${secureOrigin}/oauth`);
    assert.equal(denial.redirect.searchParams.get('code'), null);

    const scopeError = await authorizeCode(env, {
      clientId: client.body.client_id, redirectUri, scope: 'admin', state: 'scope-state'
    });
    assert.equal(scopeError.type, 'redirect');
    assert.equal(scopeError.redirect.searchParams.get('error'), 'invalid_scope');
    assert.equal(scopeError.redirect.searchParams.get('state'), 'scope-state');
    assert.equal(scopeError.redirect.searchParams.get('iss'), `${secureOrigin}/oauth`);

    const responseTypeError = await followAuthorization(env.agent, authorizeUrl({
      clientId: client.body.client_id, redirectUri, scope: 'vehicles:read', resource: `${secureOrigin}/mcp`,
      state: 'response-type-state', responseType: 'token'
    }), { origin: secureOrigin });
    assert.equal(responseTypeError.type, 'redirect');
    const responseTypeParams = new URLSearchParams(responseTypeError.redirect.hash.slice(1));
    assert.equal(responseTypeParams.get('error'), 'invalid_request');
    assert.equal(responseTypeParams.get('state'), 'response-type-state');
    assert.equal(responseTypeParams.get('iss'), `${secureOrigin}/oauth`);

    const formClient = await registerClient(env, { client_name: 'Form Post Client', redirect_uris: [redirectUri] });
    assert.equal(formClient.res.status, 201);
    const keys = pkce();
    const formPost = await followAuthorization(env.agent, authorizeUrl({
      clientId: formClient.body.client_id, redirectUri, scope: 'vehicles:read', resource: `${secureOrigin}/mcp`,
      challenge: keys.challenge, state: 'form-post-state', extra: { response_mode: 'form_post' }
    }), { origin: secureOrigin });
    assert.equal(formPost.type, 'response');
    assert.equal(formPost.res.status, 400);
    assert.match(formPost.res.headers.get('content-type'), /application\/json/);
    assert.equal(formPost.res.headers.get('location'), null);
    const formPostBody = await formPost.res.json();
    assert.equal(formPostBody.error, 'invalid_request');
    assert.match(formPostBody.error_description, /response_mode=query/);

    const badRedirect = await env.agent.request(authorizeUrl({
      clientId: client.body.client_id, redirectUri: 'https://evil.example/callback', state: 'leak-state'
    }));
    assert.equal(badRedirect.status, 400);
    assert.equal(badRedirect.headers.get('location'), null);
  } finally { await env.close(); }
});

test('consent enforces origin, identity, form parsing, escaping, and denial without creating grants', async () => {
  const env = await startOAuthEnv({ origin: secureOrigin, config: { localPreview: false } });
  try {
    const redirectUri = 'https://client.example.com/callback';
    const client = await registerClient(env, {
      client_name: '<img src=x onerror=alert(1)>',
      redirect_uris: [redirectUri]
    });
    assert.equal(client.res.status, 201);
    const keys = pkce();
    const consent = await followAuthorization(env.agent, authorizeUrl({
      clientId: client.body.client_id, redirectUri, scope: 'vehicles:read shares:read',
      resource: `${secureOrigin}/mcp`, challenge: keys.challenge, state: 'consent-state'
    }), { origin: secureOrigin, decision: null });
    assert.equal(consent.type, 'consent');
    const consentPath = consent.interaction.pathname;
    const pageHtml = await consent.res.text();
    assert.ok(pageHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!pageHtml.includes('<img src=x onerror=alert(1)>'));
    assert.equal(grantRow(env.store, 'anything'), undefined);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);

    const freshAgent = createAgent(env.base, env.origin);
    const freshApproval = await freshAgent.request(`/admin/mcp/authorize?return_to=${encodeURIComponent('/oauth/authorize')}`);
    assert.equal(freshApproval.status, 302);
    const invalidUid = await freshAgent.request('/oauth/interaction/not-a-real-interaction');
    assert.equal(invalidUid.status, 400);
    assert.equal((await invalidUid.json()).error, 'invalid_request');

    for (const origin of [undefined, 'http://eta.example.com', 'https://evil.example']) {
      const headers = { 'content-type': 'application/x-www-form-urlencoded' };
      if (origin !== undefined) headers.origin = origin;
      const res = await env.agent.request(consentPath, { method: 'POST', headers, body: 'decision=allow' });
      assert.equal(res.status, 403, String(origin));
      assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
    }
    for (const [headers, body] of [
      [{ 'content-type': 'application/x-www-form-urlencoded', origin: secureOrigin }, 'decision=maybe'],
      [{ 'content-type': 'application/x-www-form-urlencoded', origin: secureOrigin }, ''],
      [{ 'content-type': 'application/json', origin: secureOrigin }, '{"decision":"allow"}']
    ]) {
      const res = await env.agent.request(consentPath, { method: 'POST', headers, body });
      assert.equal(res.status, 400, JSON.stringify({ headers, body }));
      assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
    }

    env.identityRef.current = { accountId: 'user-2', email: 'other@example.com', name: 'Other' };
    const reapproveOther = await env.agent.request(`/admin/mcp/authorize?return_to=${encodeURIComponent(consentPath)}`);
    assert.equal(reapproveOther.status, 302);
    assert.equal((await env.agent.request(consentPath)).status, 403);
    assert.equal((await env.agent.request(consentPath, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: secureOrigin },
      body: 'decision=allow'
    })).status, 403);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);
    env.identityRef.current = { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
    const reapproveUser = await env.agent.request(`/admin/mcp/authorize?return_to=${encodeURIComponent(consentPath)}`);
    assert.equal(reapproveUser.status, 302);

    const denied = await env.agent.request(consentPath, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', origin: secureOrigin },
      body: 'decision=deny'
    });
    assert.equal(denied.status, 303);
    const resume = await env.agent.request(new URL(denied.headers.get('location')).pathname);
    const deniedRedirect = new URL(resume.headers.get('location'));
    assert.equal(deniedRedirect.searchParams.get('error'), 'access_denied');
    assert.equal(deniedRedirect.searchParams.get('state'), 'consent-state');
    assert.equal(deniedRedirect.searchParams.get('iss'), `${secureOrigin}/oauth`);
    assert.equal(env.store.db.prepare('SELECT COUNT(*) AS count FROM oauth_grants').get().count, 0);

    const freshKeys = pkce();
    const freshConsent = await followAuthorization(env.agent, authorizeUrl({
      clientId: client.body.client_id, redirectUri, scope: 'shares:create',
      resource: `${secureOrigin}/mcp`, challenge: freshKeys.challenge, state: 'fresh-state'
    }), { origin: secureOrigin, decision: null });
    assert.equal(freshConsent.type, 'consent');
    assert.match(
      freshConsent.res.headers.get('content-security-policy'),
      new RegExp(`form-action 'self' ${new URL(redirectUri).origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:;|$)`)
    );
    const allowed = await env.agent.request(freshConsent.interaction.pathname, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', origin: secureOrigin },
      body: 'decision=%61llow&ignored=1'
    });
    assert.equal(allowed.status, 303);
    const allowedResume = await env.agent.request(new URL(allowed.headers.get('location')).pathname);
    const code = new URL(allowedResume.headers.get('location')).searchParams.get('code');
    const exchange = await exchangeCode(env, client.body.client_id, code, freshKeys.verifier, redirectUri);
    assert.equal(exchange.res.status, 200, JSON.stringify(exchange.body));
    assert.deepEqual(exchange.body.scope.split(' '), ['shares:create']);
    const grants = env.oauth.listGrants();
    assert.equal(grants.length, 1);
    assert.equal(grants[0].clientName, '<img src=x onerror=alert(1)>');
    assert.deepEqual(grants[0].scopes, ['shares:create']);
  } finally { await env.close(); }
});

test('opaque tokens enforce expiry, audience, scope, and grant state without 500s', async () => {
  let clock = Date.now();
  const env = await startOAuthEnv({ now: () => clock });
  try {
    const tokens = await obtainTokens(env, { scope: 'vehicles:read shares:read', state: 'opaque-state' });
    assert.equal(tokens.res.status, 200, JSON.stringify(tokens.body));
    assert.equal(tokens.body.token_type, 'Bearer');
    assert.equal(tokens.body.expires_in, ACCESS_TOKEN_TTL);
    assert.equal(tokens.body.id_token, undefined);
    assert.match(tokens.body.access_token, /^[A-Za-z0-9_-]+$/);
    assert.match(tokens.body.refresh_token, /^[A-Za-z0-9_-]+$/);
    assert.equal(tokens.body.access_token.includes('.'), false);
    assert.equal(tokens.body.refresh_token.includes('.'), false);
    assert.notEqual(tokens.body.access_token, tokens.body.refresh_token);
    const info = await env.oauth.verifyAccessToken(tokens.body.access_token);
    assert.deepEqual(info.scopes, ['vehicles:read', 'shares:read']);
    assert.equal(info.resource.href, `${env.origin}/mcp`);
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${tokens.body.access_token}` } })).status, 200);
    assert.equal((await env.agent.request('/scoped', { headers: { authorization: `Bearer ${tokens.body.access_token}` } })).status, 403);
    const grantId = info.extra.grantId;
    assert.ok(grantRow(env.store, grantId));

    const scopedTokens = await obtainTokens(env, { scope: 'shares:create' });
    assert.equal((await env.agent.request('/scoped', { headers: { authorization: `Bearer ${scopedTokens.body.access_token}` } })).status, 200);

    const tamperedAudience = await obtainTokens(env, { scope: 'vehicles:read' });
    updateModelPayload(env.store, 'AccessToken', tamperedAudience.body.access_token, payload => {
      payload.aud = 'https://evil.example/mcp';
    });
    await assert.rejects(() => env.oauth.verifyAccessToken(tamperedAudience.body.access_token), error => error.code === 'invalid_token');
    const badAudienceResponse = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${tamperedAudience.body.access_token}` } });
    assert.equal(badAudienceResponse.status, 401);
    assert.equal((await badAudienceResponse.json()).error, 'invalid_token');

    const tamperedScope = await obtainTokens(env, { scope: 'vehicles:read' });
    updateModelPayload(env.store, 'AccessToken', tamperedScope.body.access_token, payload => {
      payload.scope = 'vehicles:read shares:create';
    });
    await assert.rejects(() => env.oauth.verifyAccessToken(tamperedScope.body.access_token), error => error.code === 'invalid_token');
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${tamperedScope.body.access_token}` } })).status, 401);
    const unsupportedScope = await obtainTokens(env, { scope: 'vehicles:read' });
    updateModelPayload(env.store, 'AccessToken', unsupportedScope.body.access_token, payload => {
      payload.scope = 'vehicles:write';
    });
    await assert.rejects(() => env.oauth.verifyAccessToken(unsupportedScope.body.access_token), error => error.code === 'invalid_token');

    const expired = await obtainTokens(env, { scope: 'vehicles:read' });
    const expiredInfo = await env.oauth.verifyAccessToken(expired.body.access_token);
    clock = expiredInfo.expiresAt * 1000;
    await assert.rejects(() => env.oauth.verifyAccessToken(expired.body.access_token), error => error.code === 'invalid_token');
    const expiredResponse = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${expired.body.access_token}` } });
    assert.equal(expiredResponse.status, 401);
    assert.equal((await expiredResponse.json()).error, 'invalid_token');
    clock = Date.now();

    const expiredRefresh = await obtainTokens(env, { scope: 'vehicles:read' });
    updateModelPayload(env.store, 'RefreshToken', expiredRefresh.body.refresh_token, payload => {
      payload.exp = Math.floor(Date.now() / 1000) - 60;
    });
    const expiredRefreshResult = await refreshTokens(env, expiredRefresh.client.client_id, expiredRefresh.body.refresh_token);
    assert.equal(expiredRefreshResult.res.status, 400);
    assert.equal(expiredRefreshResult.body.error, 'invalid_grant');

    const expiredGrant = await obtainTokens(env, { scope: 'vehicles:read' });
    const expiredGrantInfo = await env.oauth.verifyAccessToken(expiredGrant.body.access_token);
    const expiredGrantId = expiredGrantInfo.extra.grantId;
    updateModelPayload(env.store, 'Grant', expiredGrantId, payload => {
      payload.exp = Math.floor(Date.now() / 1000) - 60;
    });
    env.store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expiredGrantId);
    const expiredGrantResponse = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${expiredGrant.body.access_token}` } });
    assert.equal(expiredGrantResponse.status, 401);
    assert.equal((await expiredGrantResponse.json()).error, 'invalid_token');
    const expiredGrantRefresh = await refreshTokens(env, expiredGrant.client.client_id, expiredGrant.body.refresh_token);
    assert.equal(expiredGrantRefresh.res.status, 400);
    assert.equal(expiredGrantRefresh.body.error, 'invalid_grant');

    const unknownToken = 'x'.repeat(128);
    await assert.rejects(() => env.oauth.verifyAccessToken(''), error => error.code === 'invalid_token');
    await assert.rejects(() => env.oauth.verifyAccessToken(unknownToken), error => error.code === 'invalid_token');
    for (const authorization of [undefined, 'Basic abc', 'Bearer', 'Bearer    ', `Bearer ${unknownToken}`, `Bearer ${tokens.body.access_token}.tampered`]) {
      const headers = authorization === undefined ? {} : { authorization };
      const res = await env.agent.request('/mcp', { headers });
      assert.equal(res.status, 401, String(authorization));
      assert.match(res.headers.get('www-authenticate'), /^Bearer /, String(authorization));
      assert.match(res.headers.get('www-authenticate'), /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource\/mcp"/);
      const body = await res.json();
      assert.equal(body.error, 'invalid_token');
    }
    const corruptToken = await obtainTokens(env, { scope: 'vehicles:read' });
    env.store.db.prepare('UPDATE oidc_models SET payload = ? WHERE model = ? AND id_hash = ?')
      .run('not-json', 'AccessToken', hash(corruptToken.body.access_token));
    const corruptResponse = await env.agent.request('/mcp', { headers: { authorization: `Bearer ${corruptToken.body.access_token}` } });
    assert.equal(corruptResponse.status, 401);
    assert.equal((await corruptResponse.json()).error, 'invalid_token');
  } finally { await env.close(); }
});

test('refresh tokens are omitted for code-only clients and rotation preserves the grant absolute TTL', async () => {
  const env = await startOAuthEnv();
  try {
    const codeOnly = await registerClient(env, {
      client_name: 'Code Only', grant_types: ['authorization_code']
    });
    assert.equal(codeOnly.res.status, 201);
    const codeOnlyTokens = await obtainTokens(env, { client: codeOnly.body, scope: 'vehicles:read' });
    assert.equal(codeOnlyTokens.res.status, 200, JSON.stringify(codeOnlyTokens.body));
    assert.equal(codeOnlyTokens.body.refresh_token, undefined);
    assert.ok(codeOnlyTokens.body.access_token);
    assert.equal((await env.oauth.verifyAccessToken(codeOnlyTokens.body.access_token)).clientId, codeOnly.body.client_id);
    const unsupportedRefresh = await refreshTokens(env, codeOnly.body.client_id, 'missing-refresh-token');
    assert.equal(unsupportedRefresh.res.status, 400);
    assert.equal(unsupportedRefresh.body.error, 'unauthorized_client');

    const tokens = await obtainTokens(env, { scope: 'vehicles:read shares:read' });
    const info = await env.oauth.verifyAccessToken(tokens.body.access_token);
    const grantId = info.extra.grantId;
    const rowBefore = grantRow(env.store, grantId);
    assert.ok(rowBefore.expires_at - rowBefore.created_at > (GRANT_TTL - 60) * 1000);
    assert.ok(rowBefore.expires_at - rowBefore.created_at <= GRANT_TTL * 1000);
    const providerGrantBefore = updateModelPayload(env.store, 'Grant', grantId, () => {});
    assert.equal(typeof providerGrantBefore.exp, 'number');

    const rotated1 = await refreshTokens(env, tokens.client.client_id, tokens.body.refresh_token);
    assert.equal(rotated1.res.status, 200, JSON.stringify(rotated1.body));
    assert.ok(rotated1.body.refresh_token);
    assert.notEqual(rotated1.body.refresh_token, tokens.body.refresh_token);
    assert.equal(rotated1.body.scope, 'vehicles:read shares:read');
    const second = await refreshTokens(env, tokens.client.client_id, rotated1.body.refresh_token);
    assert.equal(second.res.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.scope, 'vehicles:read shares:read');
    assert.deepEqual((await env.oauth.verifyAccessToken(second.body.access_token)).scopes, ['vehicles:read', 'shares:read']);
    const rowAfter = grantRow(env.store, grantId);
    assert.equal(rowAfter.created_at, rowBefore.created_at);
    assert.equal(rowAfter.expires_at, rowBefore.expires_at);
    const providerGrantAfter = updateModelPayload(env.store, 'Grant', grantId, () => {});
    assert.equal(providerGrantAfter.exp, providerGrantBefore.exp);

    const narrowFlow = await obtainTokens(env, { scope: 'vehicles:read shares:read' });
    const narrowRefresh = await refreshTokens(env, narrowFlow.client.client_id, narrowFlow.body.refresh_token, { scope: 'vehicles:read' });
    assert.equal(narrowRefresh.res.status, 200, JSON.stringify(narrowRefresh.body));
    assert.equal(narrowRefresh.body.scope, 'vehicles:read');
    assert.deepEqual((await env.oauth.verifyAccessToken(narrowRefresh.body.access_token)).scopes, ['vehicles:read']);

    const missingRefresh = await env.agent.request('/oauth/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&client_id=${encodeURIComponent(tokens.client.client_id)}`
    });
    assert.equal(missingRefresh.status, 400);
    assert.equal((await missingRefresh.json()).error, 'invalid_request');
    const unknownRefresh = await refreshTokens(env, tokens.client.client_id, 'unknown-refresh-token');
    assert.equal(unknownRefresh.res.status, 400);
    assert.equal(unknownRefresh.body.error, 'invalid_grant');

    const expiredRefreshFlow = await obtainTokens(env, { scope: 'vehicles:read' });
    const expiredInfo = await env.oauth.verifyAccessToken(expiredRefreshFlow.body.access_token);
    const expiredGrantId = expiredInfo.extra.grantId;
    updateModelPayload(env.store, 'Grant', expiredGrantId, payload => {
      payload.exp = Math.floor(Date.now() / 1000) - 60;
    });
    env.store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expiredGrantId);
    const expiredGrantRefresh = await refreshTokens(env, expiredRefreshFlow.client.client_id, expiredRefreshFlow.body.refresh_token);
    assert.equal(expiredGrantRefresh.res.status, 400);
    assert.equal(expiredGrantRefresh.body.error, 'invalid_grant');
    assert.deepEqual(env.oauth.listGrants().map(grant => grant.id).includes(expiredGrantId), false);
  } finally { await env.close(); }
});

test('admin grant API lists and revokes grants and validates the next token independently', async () => {
  const origin = secureOrigin;
  const store = new Store(':memory:');
  const config = { publicOrigin: origin, localPreview: false, mcpEnabled: true };
  const app = createApp({
    telemetry: new Telemetry(), store, config, logger: noopLogger,
    verifyAdmin: async req => { if (req.get('x-test-admin') !== 'yes') throw new Error('no admin'); },
    verifyOAuthAccess: async req => {
      if (req.get('x-test-user') !== 'allowed') throw new Error('no user');
      return { accountId: 'user-1', email: 'user@example.com', name: 'User One' };
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = createAgent(base, origin);
  const asAdmin = (path, init = {}) => agent.request(path, { ...init, headers: { ...(init.headers || {}), 'x-test-admin': 'yes' } });
  const asUser = (path, init = {}) => agent.request(path, { ...init, headers: { ...(init.headers || {}), 'x-test-user': 'allowed', 'x-test-admin': 'yes' } });
  try {
    const client = await registerClient({ agent: { request: asUser } }, { client_name: 'Admin Verification', redirect_uris: ['https://client.example.com/cb'] });
    assert.equal(client.res.status, 201);
    const redirectUri = 'https://client.example.com/cb';
    const firstKeys = pkce();
    const firstConsent = await followAuthorization({ request: asUser }, authorizeUrl({
      clientId: client.body.client_id, redirectUri, scope: 'vehicles:read',
      resource: `${origin}/mcp`, challenge: firstKeys.challenge, state: 'admin-1'
    }), { origin });
    assert.equal(firstConsent.type, 'redirect');
    const firstExchange = await exchangeCode({ agent: { request: asUser } }, client.body.client_id, firstConsent.redirect.searchParams.get('code'), firstKeys.verifier, redirectUri);
    assert.equal(firstExchange.res.status, 200, JSON.stringify(firstExchange.body));
    const initialGrants = await (await asAdmin('/admin/api/mcp/grants')).json();
    assert.equal(initialGrants.length, 1);
    const firstGrantId = initialGrants[0].id;
    assert.equal((await asAdmin(`/admin/api/mcp/grants/${firstGrantId}`, {
      method: 'DELETE', headers: { origin, 'x-requested-with': 'TeslaETA' }
    })).status, 204);
    await assert.rejects(() => app.locals.oauth.verifyAccessToken(firstExchange.body.access_token), error => error.code === 'invalid_token');
    const revokedRefresh = await refreshTokens({ agent: { request: asUser } }, client.body.client_id, firstExchange.body.refresh_token);
    assert.equal(revokedRefresh.res.status, 400);
    assert.equal(revokedRefresh.body.error, 'invalid_grant');

    const secondKeys = pkce();
    const secondConsent = await followAuthorization({ request: asUser }, authorizeUrl({
      clientId: client.body.client_id, redirectUri, scope: 'shares:read',
      resource: `${origin}/mcp`, challenge: secondKeys.challenge, state: 'admin-2'
    }), { origin });
    assert.equal(secondConsent.type, 'redirect');
    const secondExchange = await exchangeCode({ agent: { request: asUser } }, client.body.client_id, secondConsent.redirect.searchParams.get('code'), secondKeys.verifier, redirectUri);
    assert.equal(secondExchange.res.status, 200, JSON.stringify(secondExchange.body));
    const secondInfo = await app.locals.oauth.verifyAccessToken(secondExchange.body.access_token);
    assert.notEqual(secondInfo.extra.grantId, firstGrantId);
    const secondGrants = await (await asAdmin('/admin/api/mcp/grants')).json();
    assert.equal(secondGrants.length, 1);
    assert.equal(secondGrants[0].id, secondInfo.extra.grantId);
    assert.deepEqual(secondGrants[0].scopes, ['shares:read']);
    await assert.rejects(() => app.locals.oauth.verifyAccessToken(firstExchange.body.access_token), error => error.code === 'invalid_token');

    store.db.prepare('UPDATE oauth_grants SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, secondInfo.extra.grantId);
    const grantModel = store.db.prepare('SELECT payload FROM oidc_models WHERE model = ? AND id_hash = ?').get('Grant', hash(secondInfo.extra.grantId));
    assert.ok(grantModel);
    const expiredGrantPayload = JSON.parse(grantModel.payload);
    expiredGrantPayload.exp = Math.floor(Date.now() / 1000) - 60;
    store.db.prepare('UPDATE oidc_models SET payload = ? WHERE model = ? AND id_hash = ?')
      .run(JSON.stringify(expiredGrantPayload), 'Grant', hash(secondInfo.extra.grantId));
    assert.deepEqual(await (await asAdmin('/admin/api/mcp/grants')).json(), []);
    await assert.rejects(() => app.locals.oauth.verifyAccessToken(secondExchange.body.access_token), error => error.code === 'invalid_token');
    const expiredRefresh = await refreshTokens({ agent: { request: asUser } }, client.body.client_id, secondExchange.body.refresh_token);
    assert.equal(expiredRefresh.res.status, 400);
    assert.equal(expiredRefresh.body.error, 'invalid_grant');
    assert.equal((await asAdmin('/admin/api/mcp/grants/not-valid', {
      method: 'DELETE', headers: { origin, 'x-requested-with': 'TeslaETA' }
    })).status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  }
});

test('persisted restart keeps clients, grants, tokens, and consumed-code rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-oauth-restart-'));
  const path = join(dir, 'eta.sqlite');
  let env;
  try {
    let store = new Store(path);
    env = await startOAuthEnv({ store });
    const registered = await registerClient(env, { client_name: 'Persistent Client' });
    assert.equal(registered.res.status, 201);
    const client = registered.body;
    const first = await obtainTokens(env, { client, scope: 'vehicles:read shares:read' });
    assert.equal(first.res.status, 200, JSON.stringify(first.body));
    const firstInfo = await env.oauth.verifyAccessToken(first.body.access_token);
    const grantId = firstInfo.extra.grantId;
    const secondClient = await registerClient(env, { client_name: 'Persistent Client Two' });
    assert.equal(secondClient.res.status, 201);
    const second = await obtainTokens(env, { client: secondClient.body, scope: 'vehicles:read' });
    assert.equal(second.res.status, 200, JSON.stringify(second.body));
    const secondInfo = await env.oauth.verifyAccessToken(second.body.access_token);
    const secondGrantId = secondInfo.extra.grantId;
    assert.notEqual(secondGrantId, grantId);
    const jwkKid = store.loadOAuthJwks().keys[0].kid;
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${first.body.access_token}` } })).status, 200);
    await env.close();

    store = new Store(path);
    env = await startOAuthEnv({ store });
    assert.equal(store.loadOAuthJwks().keys[0].kid, jwkKid);
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${first.body.access_token}` } })).status, 200);
    const persistedInfo = await env.oauth.verifyAccessToken(first.body.access_token);
    assert.equal(persistedInfo.extra.grantId, grantId);
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${second.body.access_token}` } })).status, 200);
    assert.deepEqual(env.oauth.listGrants().map(grant => grant.id).sort(), [grantId, secondGrantId].sort());

    const rotated = await refreshTokens(env, client.client_id, first.body.refresh_token);
    assert.equal(rotated.res.status, 200, JSON.stringify(rotated.body));
    assert.notEqual(rotated.body.refresh_token, first.body.refresh_token);
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${rotated.body.access_token}` } })).status, 200);

    const replay = await exchangeCode(env, secondClient.body.client_id, second.code, second.verifier, defaultRedirect);
    assert.equal(replay.res.status, 400);
    assert.equal(replay.body.error, 'invalid_grant');
    await assert.rejects(() => env.oauth.verifyAccessToken(second.body.access_token), error => error.code === 'invalid_token');
    assert.equal((await env.agent.request('/mcp', { headers: { authorization: `Bearer ${rotated.body.access_token}` } })).status, 200);
    assert.deepEqual(env.oauth.listGrants().map(grant => grant.id), [grantId]);

    const reused = await refreshTokens(env, client.client_id, first.body.refresh_token);
    assert.equal(reused.res.status, 400);
    assert.equal(reused.body.error, 'invalid_grant');
    await assert.rejects(() => env.oauth.verifyAccessToken(rotated.body.access_token), error => error.code === 'invalid_token');
    assert.deepEqual(env.oauth.listGrants(), []);

    const nextKeys = pkce();
    const nextConsent = await followAuthorization(env.agent, authorizeUrl({
      clientId: client.client_id, scope: 'vehicles:read', resource: `${env.origin}/mcp`,
      challenge: nextKeys.challenge, state: 'restart-next'
    }), { origin: env.origin });
    assert.equal(nextConsent.type, 'redirect');
    const nextExchange = await exchangeCode(env, client.client_id, nextConsent.redirect.searchParams.get('code'), nextKeys.verifier, defaultRedirect);
    assert.equal(nextExchange.res.status, 200, JSON.stringify(nextExchange.body));
    assert.equal((await env.oauth.verifyAccessToken(nextExchange.body.access_token)).clientId, client.client_id);
    await env.close();
  } finally {
    await env?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plaintext authorization codes and opaque tokens are never stored in SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-oauth-secrets-'));
  const path = join(dir, 'eta.sqlite');
  try {
    const store = new Store(path);
    const env = await startOAuthEnv({ store });
    const tokens = await obtainTokens(env, { scope: 'vehicles:read shares:read' });
    assert.equal(tokens.res.status, 200);
    const rotated = await refreshTokens(env, tokens.client.client_id, tokens.body.refresh_token);
    assert.equal(rotated.res.status, 200, JSON.stringify(rotated.body));
    const secondRefresh = await refreshTokens(env, tokens.client.client_id, rotated.body.refresh_token);
    assert.equal(secondRefresh.res.status, 200, JSON.stringify(secondRefresh.body));
    const secrets = [
      tokens.code, tokens.verifier, tokens.body.access_token, tokens.body.refresh_token,
      rotated.body.access_token, rotated.body.refresh_token,
      secondRefresh.body.access_token, secondRefresh.body.refresh_token
    ];
    const rows = {
      oidc_models: store.db.prepare('SELECT * FROM oidc_models').all(),
      oauth_grants: store.db.prepare('SELECT * FROM oauth_grants').all(),
      oauth_accounts: store.db.prepare('SELECT * FROM oauth_accounts').all(),
      settings: store.db.prepare('SELECT * FROM settings').all(),
      shares: store.db.prepare('SELECT * FROM shares').all(),
      app_settings: store.db.prepare('SELECT * FROM app_settings').all()
    };
    const dump = JSON.stringify(rows);
    for (const secret of secrets) {
      assert.ok(secret);
      assert.equal(dump.includes(secret), false, 'secret leaked into SQLite rows');
    }
    assert.ok(modelRow(store, 'AuthorizationCode', tokens.code));
    assert.ok(modelRow(store, 'AccessToken', tokens.body.access_token));
    assert.ok(modelRow(store, 'RefreshToken', tokens.body.refresh_token));
    assert.ok(modelRow(store, 'RefreshToken', secondRefresh.body.refresh_token));
    assert.equal(modelRow(store, 'AuthorizationCode', tokens.code).id_hash, hash(tokens.code));
    assert.equal(modelRow(store, 'AccessToken', tokens.body.access_token).id_hash, hash(tokens.body.access_token));
    assert.ok(!rows.settings.find(row => row.name === 'oauth_jwks').encrypted_value.includes(store.loadOAuthJwks().keys[0].d));
    await env.close();

    for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
      if (!existsSync(candidate)) continue;
      const bytes = readFileSync(candidate).toString('latin1');
      for (const secret of secrets) {
        assert.equal(bytes.includes(secret), false, `secret leaked into ${candidate}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OAuth schema migration and cleanup retain only unexpired grants and models', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eta-oauth-migrate-'));
  const path = join(dir, 'eta.sqlite');
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE shares (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, car_id TEXT NOT NULL, label TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
    legacy.exec(`CREATE TABLE oauth_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT, user_email TEXT, scopes TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`);
    const future = Date.now() + 3600_000;
    legacy.prepare('INSERT INTO shares VALUES (?, ?, ?, ?, ?, ?)').run('legacy-share', hash('legacy-token'), 'car-1', 'Legacy', future, Date.now());
    legacy.prepare('INSERT INTO oauth_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'LegacyGrantId123456', 'client-1', 'Legacy Client', 'legacy@example.com', JSON.stringify(['vehicles:read']), Date.now(), future, null, null
    );
    legacy.close();

    let store = new Store(path);
    const shareColumns = store.db.prepare('PRAGMA table_info(shares)').all().map(column => column.name);
    const grantColumns = store.db.prepare('PRAGMA table_info(oauth_grants)').all().map(column => column.name);
    assert.ok(shareColumns.includes('encrypted_token'));
    assert.ok(grantColumns.includes('account_id'));
    const legacyShares = store.list();
    assert.equal(legacyShares.length, 1);
    assert.equal(legacyShares[0].id, 'legacy-share');
    assert.equal(legacyShares[0].recoverable, 0);
    assert.equal(store.recover('legacy-share'), null);
    const legacyGrant = store.getOAuthGrant('LegacyGrantId123456');
    assert.equal(legacyGrant.clientId, 'client-1');
    assert.equal(legacyGrant.accountId, null);
    assert.deepEqual(legacyGrant.scopes, ['vehicles:read']);
    store.db.close();

    store = new Store(path);
    assert.equal(store.list().length, 1);
    assert.equal(store.getOAuthGrant('LegacyGrantId123456').id, 'LegacyGrantId123456');
    store.db.close();

    store = new Store(':memory:');
    const now = 2_000_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    const insertModel = store.db.prepare('INSERT INTO oidc_models (model, id_hash, payload, expires_at, grant_id_hash, uid_hash) VALUES (?, ?, ?, ?, NULL, NULL)');
    insertModel.run('AccessToken', 'expired-model', '{}', now - 1);
    insertModel.run('AccessToken', 'active-model', '{}', now + 1000);
    insertModel.run('Grant', 'non-expiring-model', '{}', null);
    const insertGrant = store.db.prepare(`INSERT INTO oauth_grants
      (id, account_id, client_id, client_name, user_email, scopes, created_at, expires_at, last_used_at, revoked_at)
      VALUES (?, NULL, 'client', 'Client', NULL, '["vehicles:read"]', ?, ?, NULL, ?)`);
    insertGrant.run('ActiveGrant123456789', now - 1000, now + 1000, null);
    insertGrant.run('RecentExpired1234567', now - 2000, now - 1000, null);
    insertGrant.run('OldExpired1234567890', now - 2 * day, now - day - 1, null);
    insertGrant.run('RecentRevoked1234567', now - 1000, now + day, now - 1000);
    insertGrant.run('OldRevoked123456789', now - 2 * day, now + day, now - day - 1);
    const insertAccount = store.db.prepare('INSERT INTO oauth_accounts (id, email, name, updated_at) VALUES (?, ?, ?, ?)');
    for (const id of ['acct-active', 'acct-recent-expired', 'acct-recent-revoked', 'acct-old-expired', 'acct-old-revoked', 'acct-orphan']) {
      insertAccount.run(id, `${id}@example.com`, id, now);
    }
    const setGrantAccount = store.db.prepare('UPDATE oauth_grants SET account_id = ? WHERE id = ?');
    setGrantAccount.run('acct-active', 'ActiveGrant123456789');
    setGrantAccount.run('acct-recent-expired', 'RecentExpired1234567');
    setGrantAccount.run('acct-recent-revoked', 'RecentRevoked1234567');
    setGrantAccount.run('acct-old-expired', 'OldExpired1234567890');
    setGrantAccount.run('acct-old-revoked', 'OldRevoked123456789');
    store.db.prepare('INSERT INTO shares (id, token_hash, car_id, label, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('old-share', hash('old-share-token'), 'car', 'Old', now - day - 1, now - 2 * day);
    store.db.prepare('INSERT INTO shares (id, token_hash, car_id, label, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('recent-share', hash('recent-share-token'), 'car', 'Recent', now - 1000, now - day);
    store.pruneExpired(now);
    assert.deepEqual(store.db.prepare('SELECT id_hash FROM oidc_models ORDER BY id_hash').all().map(row => row.id_hash), ['active-model', 'non-expiring-model']);
    assert.deepEqual(store.db.prepare('SELECT id FROM oauth_grants ORDER BY id').all().map(row => row.id), ['ActiveGrant123456789', 'RecentExpired1234567', 'RecentRevoked1234567']);
    assert.deepEqual(store.db.prepare('SELECT id FROM oauth_accounts ORDER BY id').all().map(row => row.id), ['acct-active', 'acct-recent-expired', 'acct-recent-revoked']);
    assert.equal(store.getOAuthAccount('acct-active').email, 'acct-active@example.com');
    assert.deepEqual(store.list().map(share => share.id), ['recent-share']);
    assert.deepEqual(store.listOAuthGrants(now).map(grant => grant.id), ['ActiveGrant123456789']);
    assert.equal(store.getOAuthGrant('RecentExpired1234567', now), null);
    assert.equal(store.getOAuthGrant('RecentRevoked1234567', now), null);
    assert.equal(store.getOAuthGrant('ActiveGrant123456789', now).id, 'ActiveGrant123456789');
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
