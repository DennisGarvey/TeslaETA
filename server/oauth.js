import express from 'express';
import Provider, { errors as providerErrors } from 'oidc-provider';
import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { Readable } from 'node:stream';
import { BlockList, isIP } from 'node:net';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { requireBearerAuth as mcpRequireBearerAuth } from '@modelcontextprotocol/express';
import { createCloudflareAccessVerifier } from './access-auth.js';
import { createOAuthAdapter } from './oauth-adapter.js';
import { logger as defaultLogger, errorDetails } from './logger.js';

export const MCP_SCOPES = Object.freeze(['vehicles:read', 'shares:read', 'shares:create']);
export const ACCESS_TOKEN_TTL = 15 * 60;
export const GRANT_TTL = 14 * 24 * 60 * 60;
export const PROXY_ADMIN_IDENTITY = Object.freeze({ accountId: 'proxy-admin', email: null, name: 'Proxy-authenticated admin' });
const scopeSet = new Set(MCP_SCOPES);
const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CURSOR_CLIENT_REDIRECT = 'cursor://anysphere.cursor-mcp/oauth/callback';
const DCR_FIELDS = new Set(['client_name', 'redirect_uris', 'application_type', 'grant_types', 'response_types', 'token_endpoint_auth_method', 'scope', 'contacts', 'client_uri', 'logo_uri', 'policy_uri', 'tos_uri']);
const MAX_DYNAMIC_CLIENTS = 500;
const IDENTITY_COOKIE_NAME = 'teslaeta_oauth_identity';
const IDENTITY_SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_IDENTITY_SESSIONS = 1024;
const DYNAMIC_CLIENT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_REGISTRATION_LIMITS = { global: { limit: 60, windowMs: 60_000 }, perSource: { limit: 20, windowMs: 60_000 } };
const blockedIPv6 = new BlockList();
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['::', 96], ['::ffff:0:0', 96], ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['100:0:0:1::', 64],
  ['2001::', 23], ['2001::', 32], ['2001:2::', 48], ['2001:10::', 28], ['2001:20::', 28],
  ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3ffe::', 16],
  ['3fff::', 20], ['5f00::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
]) blockedIPv6.addSubnet(network, prefix, 'ipv6');

function unbracketHost(host) {
  const value = String(host || '').toLowerCase();
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function isHttpsUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
}

function readCookie(header, name) {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); }
    catch { return undefined; }
  }
  return undefined;
}

function cookieHeader(name, value, { secure, maxAge, path = '/' }) {
  return `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAge / 1000))}${secure ? '; Secure' : ''}`;
}

function identityCookieHeader(name, value, { secure, maxAge }) {
  return cookieHeader(name, value, { secure, maxAge, path: '/' });
}

function appendSetCookie(res, header) {
  const existing = res.getHeader('Set-Cookie');
  const headers = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
  res.setHeader('Set-Cookie', [...headers, header]);
}

function validateAdminReturnTo(value, origin) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\x00-\x1f\x7f]/.test(value)) return null;
  let url;
  try { url = new URL(value, origin); } catch { return null; }
  if (url.origin !== origin || url.hash) return null;
  const match = /^\/oauth\/(?:(authorize)(?:\/([A-Za-z0-9_-]{1,128}))?|(interaction)\/([A-Za-z0-9_-]{1,128}))$/.exec(url.pathname);
  if (!match) return null;
  return { path: `${url.pathname}${url.search}`, uid: match[2] || match[4] || null };
}

export function isValidGrantId(id) {
  return typeof id === 'string' && GRANT_ID_PATTERN.test(id);
}

export function presentOAuthGrants(store, grants, now = Date.now()) {
  return grants.map(grant => {
    let accountId = grant.accountId || null;
    if (!accountId && typeof store.getOAuthGrant === 'function') {
      try { accountId = store.getOAuthGrant(grant.id, now)?.accountId || null; } catch {}
    }
    let approverLabel;
    if (accountId === PROXY_ADMIN_IDENTITY.accountId) approverLabel = PROXY_ADMIN_IDENTITY.name;
    else {
      const account = accountId && typeof store.getOAuthAccount === 'function' ? store.getOAuthAccount(accountId) : null;
      approverLabel = grant.userEmail || account?.name || accountId || 'Unknown user';
    }
    return { ...grant, approverLabel };
  });
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export function validateRedirectUri(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return !!url.hostname && !isLoopbackHost(url.hostname);
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
  if (url.protocol === 'cursor:') {
    return value === CURSOR_CLIENT_REDIRECT || (url.hostname === 'anysphere.cursor-mcp' && url.pathname === '/oauth/callback' && !url.search && !url.port);
  }
  return false;
}

function inferApplicationType(redirectUris) {
  return redirectUris.every(uri => {
    try {
      const url = new URL(uri);
      return url.protocol === 'https:' && !isLoopbackHost(url.hostname);
    } catch { return false; }
  }) ? 'web' : 'native';
}

function validateRedirectUris(redirectUris, applicationType) {
  if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 10) return 'redirect_uris must contain between 1 and 10 URIs';
  if (redirectUris.some(uri => !validateRedirectUri(uri))) return 'redirect_uris contains an unsupported or unsafe URI';
  if (new Set(redirectUris).size !== redirectUris.length) return 'redirect_uris must not contain duplicates';
  if (applicationType === 'web' && redirectUris.some(uri => !uri.startsWith('https://'))) return 'web clients must use HTTPS redirect_uris';
  return null;
}

function validateScopeList(scopes) {
  if (!scopes.length || scopes.length > MCP_SCOPES.length) return 'scope must contain at least one supported scope';
  if (scopes.some(scope => !scopeSet.has(scope))) return 'scope contains an unsupported scope';
  return null;
}

export function normalizeDcrMetadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalid_client_metadata', error_description: 'Client metadata must be a JSON object.' };
  if (Object.keys(input).some(key => !DCR_FIELDS.has(key))) return { error: 'invalid_client_metadata', error_description: 'Client metadata contains unsupported fields.' };
  const redirectUris = input.redirect_uris;
  if (!Array.isArray(redirectUris)) return { error: 'invalid_redirect_uri', error_description: 'redirect_uris is required.' };
  let applicationType = input.application_type;
  if (applicationType !== undefined && !['web', 'native'].includes(applicationType)) return { error: 'invalid_client_metadata', error_description: 'application_type must be web or native.' };
  if (applicationType === undefined) applicationType = inferApplicationType(redirectUris);
  const redirectError = validateRedirectUris(redirectUris, applicationType);
  if (redirectError) return { error: 'invalid_redirect_uri', error_description: redirectError };
  if (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== 'none') return { error: 'invalid_client_metadata', error_description: 'Only public clients with token_endpoint_auth_method none are supported.' };
  let grantTypes = input.grant_types;
  if (grantTypes === undefined) grantTypes = ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grantTypes) || !grantTypes.length || grantTypes.some(type => !['authorization_code', 'refresh_token'].includes(type)) || !grantTypes.includes('authorization_code')) return { error: 'invalid_client_metadata', error_description: 'Only the authorization_code and refresh_token grant types are supported.' };
  grantTypes = [...new Set(grantTypes)];
  let responseTypes = input.response_types;
  if (responseTypes === undefined) responseTypes = ['code'];
  if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== 'code') return { error: 'invalid_client_metadata', error_description: 'Only the code response type is supported.' };
  let scope;
  if (input.scope !== undefined) {
    if (typeof input.scope !== 'string') return { error: 'invalid_client_metadata', error_description: 'scope must be a space-separated string.' };
    const scopes = [...new Set(input.scope.split(/\s+/).filter(Boolean))];
    const scopeError = validateScopeList(scopes);
    if (scopeError) return { error: 'invalid_client_metadata', error_description: scopeError };
    scope = scopes.join(' ');
  }
  let clientName;
  if (input.client_name !== undefined) {
    if (typeof input.client_name !== 'string' || input.client_name.length > 200) return { error: 'invalid_client_metadata', error_description: 'client_name must be a string of 200 characters or fewer.' };
    clientName = input.client_name.trim();
    if (!clientName) return { error: 'invalid_client_metadata', error_description: 'client_name must not be empty.' };
  }
  const metadata = { redirect_uris: [...new Set(redirectUris)], application_type: applicationType, token_endpoint_auth_method: 'none', grant_types: grantTypes, response_types: ['code'] };
  if (clientName !== undefined) metadata.client_name = clientName;
  if (scope !== undefined) metadata.scope = scope;
  for (const field of ['client_uri', 'logo_uri', 'policy_uri', 'tos_uri']) {
    if (input[field] !== undefined) {
      if (!isHttpsUrl(input[field])) return { error: 'invalid_client_metadata', error_description: `${field} must be a valid HTTPS URL.` };
      metadata[field] = input[field];
    }
  }
  if (input.contacts !== undefined) {
    if (!Array.isArray(input.contacts) || input.contacts.length > 5 || input.contacts.some(contact => typeof contact !== 'string' || contact.length > 320)) return { error: 'invalid_client_metadata', error_description: 'contacts must be a short list of email addresses.' };
    metadata.contacts = input.contacts;
  }
  return { metadata };
}

function clientPolicyError(client) {
  if (!client || typeof client !== 'object') return 'Client metadata is invalid.';
  if (client.tokenEndpointAuthMethod !== 'none') return 'Only public clients are supported.';
  if (client.clientSecret || client.jwks || client.jwksUri || client.sectorIdentifierUri) return 'Client metadata contains unsupported credentials or URLs.';
  if (!Array.isArray(client.grantTypes) || !client.grantTypes.includes('authorization_code') || client.grantTypes.some(type => !['authorization_code', 'refresh_token'].includes(type))) return 'Only the authorization_code and refresh_token grant types are supported.';
  if (!Array.isArray(client.responseTypes) || client.responseTypes.length !== 1 || client.responseTypes[0] !== 'code') return 'Only the code response type is supported.';
  if (Array.isArray(client.responseModes) && (client.responseModes.length !== 1 || client.responseModes[0] !== 'query')) return 'Only the query response mode is supported.';
  if (!['web', 'native'].includes(client.applicationType)) return 'Unsupported application_type.';
  const redirectError = validateRedirectUris(client.redirectUris, client.applicationType);
  if (redirectError) return redirectError;
  if (typeof client.clientName !== 'string' || !client.clientName.trim() || client.clientName.length > 200) return 'client_name is required.';
  if (client.scope) {
    const scopes = [...new Set(client.scope.split(/\s+/).filter(Boolean))];
    const scopeError = validateScopeList(scopes);
    if (scopeError) return scopeError;
  }
  return null;
}

function blockedIp(host) {
  const raw = unbracketHost(host);
  if (!raw) return true;
  if (raw.includes('%')) return true;
  const kind = isIP(raw);
  if (!kind) return false;
  if (kind === 4) {
    const parts = raw.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
    const [a, b, c] = parts;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 168)
      || (a === 192 && b === 31 && c === 196) || (a === 192 && b === 52 && c === 193)
      || (a === 192 && b === 88 && c === 99) || (a === 192 && b === 175 && c === 48)
      || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113) || a >= 224;
  }
  return blockedIPv6.check(raw, 'ipv6');
}

export function isAllowedCimdUrl(clientId) {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 1024) return false;
  let url;
  try { url = new URL(clientId); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false;
  if (url.port && url.port !== '443') return false;
  if (url.pathname === '/' || url.pathname.length > 512) return false;
  if (url.pathname.split('/').some(segment => {
    const normalized = segment.replace(/%2e/gi, '.');
    return normalized === '.' || normalized === '..';
  })) return false;
  const host = unbracketHost(url.hostname).toLowerCase().replace(/\.+$/, '');
  if (!host || host.length > 253 || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa') || host.endsWith('.localdomain')) return false;
  return !blockedIp(host);
}

// CIMD metadata documents are cached by the provider (30-3600s), so these limits only
// cover cache-miss fetches. Safe for a private single-instance deployment while bounding
// unauthenticated outbound DNS/HTTPS work.
export const CIMD_FETCH_TIMEOUT_MS = 3000;
export const CIMD_MAX_CONCURRENT_FETCHES = 8;
export const CIMD_MAX_OUTSTANDING_LOOKUPS = 2;
export const CIMD_FETCH_RATE_LIMIT = Object.freeze({ limit: 60, windowMs: 60 * 1000 });

function cimdAbortError(message) {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function cimdAbortReason(signal) {
  return signal.reason instanceof Error ? signal.reason : cimdAbortError('Client metadata request aborted');
}

function raceWithAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(cimdAbortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cimdAbortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
}

export function createSafeCimdFetch({
  lookup: lookupFn = dnsLookup,
  timeoutMs = CIMD_FETCH_TIMEOUT_MS,
  maxConcurrent = CIMD_MAX_CONCURRENT_FETCHES,
  maxOutstandingLookups = CIMD_MAX_OUTSTANDING_LOOKUPS,
  rateLimit = CIMD_FETCH_RATE_LIMIT,
  now = () => Date.now(),
  request: requestFn = https.request
} = {}) {
  const fetchTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CIMD_FETCH_TIMEOUT_MS;
  const concurrencyLimit = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : CIMD_MAX_CONCURRENT_FETCHES;
  const lookupLimit = Number.isInteger(maxOutstandingLookups) && maxOutstandingLookups > 0
    ? maxOutstandingLookups : CIMD_MAX_OUTSTANDING_LOOKUPS;
  const rateLimitRules = rateLimit && typeof rateLimit === 'object' ? {
    limit: Number.isInteger(rateLimit.limit) && rateLimit.limit > 0 ? rateLimit.limit : CIMD_FETCH_RATE_LIMIT.limit,
    windowMs: Number.isFinite(rateLimit.windowMs) && rateLimit.windowMs > 0 ? rateLimit.windowMs : CIMD_FETCH_RATE_LIMIT.windowMs
  } : null;
  const fetchTimes = [];
  let activeFetches = 0;
  let outstandingLookups = 0;

  return async function safeFetch(url, options = {}) {
    const callerSignal = options.signal;
    if (callerSignal?.aborted) throw cimdAbortError('Client metadata request aborted');
    const target = new URL(url);
    if (!isAllowedCimdUrl(target.href)) throw new Error('Blocked client metadata URL');
    const nowMs = Number(now());
    if (rateLimitRules) {
      const cutoff = nowMs - rateLimitRules.windowMs;
      while (fetchTimes.length && fetchTimes[0] <= cutoff) fetchTimes.shift();
    }
    if (activeFetches >= concurrencyLimit) throw new Error('Client metadata fetch concurrency limit reached');
    if (outstandingLookups >= lookupLimit) throw new Error('Client metadata lookup concurrency limit reached');
    if (rateLimitRules) {
      if (fetchTimes.length >= rateLimitRules.limit) throw new Error('Client metadata fetch rate limit exceeded');
      fetchTimes.push(nowMs);
    }
    activeFetches += 1;
    const controller = new AbortController();
    let callerAbortListener;
    let timer;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (timer) clearTimeout(timer);
      if (callerSignal && callerAbortListener) callerSignal.removeEventListener('abort', callerAbortListener);
      activeFetches -= 1;
    };
    timer = setTimeout(() => controller.abort(cimdAbortError('Client metadata request timed out')), fetchTimeoutMs);
    const onCallerAbort = () => controller.abort(cimdAbortError('Client metadata request aborted'));
    callerAbortListener = onCallerAbort;
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      if (controller.signal.aborted) throw cimdAbortReason(controller.signal);
      const hostname = unbracketHost(target.hostname);
      outstandingLookups += 1;
      let lookupSettled = false;
      const settleLookup = () => {
        if (lookupSettled) return;
        lookupSettled = true;
        outstandingLookups = Math.max(0, outstandingLookups - 1);
      };
      let lookupPromise;
      try {
        lookupPromise = Promise.resolve(lookupFn(hostname, { all: true, verbatim: true }));
      } catch (error) {
        lookupPromise = Promise.reject(error);
      }
      lookupPromise.then(settleLookup, settleLookup);
      let addresses;
      try {
        addresses = await raceWithAbort(lookupPromise, controller.signal);
      } catch (cause) {
        if (controller.signal.aborted) throw cimdAbortReason(controller.signal);
        throw new Error('Client metadata hostname lookup failed', { cause });
      }
      if (!Array.isArray(addresses) || !addresses.length) throw new Error('Client metadata hostname lookup failed');
      const resolved = addresses.map(entry => {
        const address = typeof entry?.address === 'string' ? unbracketHost(entry.address) : '';
        return { address, family: isIP(address) };
      });
      if (resolved.some(entry => !entry.family || blockedIp(entry.address))) throw new Error('Client metadata hostname resolves to a restricted address');
      const selected = resolved[0];
      const headers = {};
      if (options.headers) {
        if (typeof options.headers.entries === 'function') for (const [key, value] of options.headers.entries()) headers[key] = value;
        else if (Array.isArray(options.headers)) for (const [key, value] of options.headers) headers[key] = value;
        else Object.assign(headers, options.headers);
      }
      headers.host = target.host;
      if (!headers.accept) headers.accept = 'application/json';
      if (controller.signal.aborted) throw cimdAbortReason(controller.signal);
      return await new Promise((resolve, reject) => {
        let settled = false;
        const request = requestFn({
          protocol: 'https:',
          hostname,
          port: 443,
          path: `${target.pathname}${target.search}`,
          method: options.method || 'GET',
          headers,
          servername: isIP(hostname) ? undefined : hostname,
          lookup: (host, opts, callback) => {
            if (typeof opts === 'function') { callback = opts; opts = {}; }
            if (opts?.all) callback(null, [{ address: selected.address, family: selected.family }]);
            else callback(null, selected.address, selected.family);
          },
          agent: false,
          signal: controller.signal
        }, response => {
          if (settled) { response.resume?.(); return; }
          settled = true;
          response.once('end', release);
          response.once('close', release);
          response.once('error', release);
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
            else responseHeaders.set(key, value);
          }
          const status = response.statusCode || 502;
          if (status !== 200) {
            response.resume();
            resolve({ status, headers: responseHeaders, body: new ReadableStream({ start(controller) { controller.close(); } }), arrayBuffer: async () => new ArrayBuffer(0) });
            return;
          }
          resolve({
            status,
            headers: responseHeaders,
            body: Readable.toWeb(response),
            arrayBuffer: async () => {
              const chunks = [];
              for await (const chunk of response) chunks.push(Buffer.from(chunk));
              const buffer = Buffer.concat(chunks);
              return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
            }
          });
        });
        request.on('error', error => {
          const finalError = controller.signal.aborted ? cimdAbortReason(controller.signal) : error;
          if (!settled) {
            settled = true;
            release();
            reject(finalError);
          } else {
            release();
          }
        });
        request.on('close', () => {
          if (settled) return;
          settled = true;
          release();
          reject(controller.signal.aborted ? cimdAbortReason(controller.signal) : new Error('Client metadata request failed'));
        });
        request.end();
      });
    } catch (error) {
      release();
      throw error;
    }
  };
}

function parseRequestedScopes(value) {
  if (typeof value !== 'string' || !value.trim()) throw new providerErrors.InvalidScope('scope is required');
  const scopes = [...new Set(value.split(/\s+/).filter(Boolean))];
  const error = validateScopeList(scopes);
  if (error) throw new providerErrors.InvalidScope(error);
  return scopes;
}

function parseGrantScopes(value) {
  if (typeof value !== 'string') return [];
  return [...new Set(value.split(/\s+/).filter(Boolean))].filter(scope => scopeSet.has(scope));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function consentFormActionSource(redirectUri) {
  let url;
  try { url = new URL(redirectUri); } catch { return null; }
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
  if (url.protocol === 'cursor:') return 'cursor:';
  return null;
}

function permitConsentRedirect(res, redirectUri) {
  const source = consentFormActionSource(redirectUri);
  if (!source) return;
  const policy = res.getHeader('Content-Security-Policy');
  if (typeof policy !== 'string') return res.setHeader('Content-Security-Policy', `form-action 'self' ${source}`);
  if (!policy.includes("form-action 'self'")) return;
  res.setHeader('Content-Security-Policy', policy.replace("form-action 'self'", `form-action 'self' ${source}`));
}

function loadOrCreateJwks(store) {
  const existing = store.loadOAuthJwks();
  if (existing?.keys?.length) return existing;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  jwk.alg = 'ES256'; jwk.use = 'sig';
  jwk.kid = createHash('sha256').update(`${jwk.x}.${jwk.y}`).digest('base64url');
  const jwks = { keys: [jwk] };
  store.saveOAuthJwks(jwks);
  return jwks;
}

function prepareStaticClients(clients) {
  if (!Array.isArray(clients)) throw new Error('Pre-registered OAuth clients must be an array of client metadata objects.');
  return clients.map(metadata => {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid pre-registered OAuth client.');
    const { client_id: clientId, ...rest } = metadata;
    if (typeof clientId !== 'string' || !clientId || clientId.length > 200 || /[\x00-\x1f\x7f]/.test(clientId)) throw new Error('Invalid pre-registered OAuth client.');
    const result = normalizeDcrMetadata(rest);
    if (result.error) throw new Error(`Invalid pre-registered OAuth client: ${result.error_description}`);
    return { client_id: clientId, ...result.metadata };
  });
}

function cookieHeaderWithout(cookieHeader, name) {
  if (typeof cookieHeader !== 'string') return cookieHeader;
  return cookieHeader.split(';').map(part => part.trim()).filter(part => part && !part.startsWith(`${name}=`)).join('; ');
}

function normalizeIdentity(identity) {
  if (!identity || typeof identity !== 'object') throw new Error('Invalid OAuth user identity');
  if (typeof identity.accountId !== 'string' || !identity.accountId.trim() || identity.accountId.length > 256 || /[\x00-\x1f\x7f]/.test(identity.accountId)) throw new Error('Invalid OAuth user identity');
  const accountId = identity.accountId.trim();
  const email = typeof identity.email === 'string' && identity.email.trim() ? identity.email.trim().toLowerCase().slice(0, 320) : null;
  const name = typeof identity.name === 'string' && identity.name.trim() ? identity.name.trim().slice(0, 200) : email;
  return { accountId, email, name: name || null };
}

export function buildAuthorizationServerMetadata(issuer) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...MCP_SCOPES],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true
  };
}

export function buildProtectedResourceMetadata(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [`${origin}/oauth`],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'TeslaETA MCP'
  };
}

export function createOAuth({ store, config, verifyOAuthAccess, verifyCloudflareAccess, fetch: fetchImpl, clients, logger = defaultLogger, now = () => Date.now(), maxDynamicClients = MAX_DYNAMIC_CLIENTS, registrationLimits, identitySessionLimit = MAX_IDENTITY_SESSIONS } = {}) {
  if (!store || !config?.publicOrigin) throw new Error('MCP OAuth requires a store and PUBLIC_ORIGIN.');
  const originUrl = new URL(config.publicOrigin);
  if (!['https:', 'http:'].includes(originUrl.protocol) || (originUrl.protocol !== 'https:' && !config.localPreview)) throw new Error('PUBLIC_ORIGIN must use HTTPS.');
  if (originUrl.search || originUrl.hash || originUrl.pathname !== '/') throw new Error('PUBLIC_ORIGIN must be an origin.');
  const origin = originUrl.origin;
  const issuer = `${origin}/oauth`;
  const issuerUrl = new URL(issuer);
  const resource = `${origin}/mcp`;
  const resourceUrl = new URL(resource);
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
  const currentTime = () => Number(now());
  const dynamicClientCapacity = Number.isInteger(maxDynamicClients) && maxDynamicClients > 0 ? maxDynamicClients : MAX_DYNAMIC_CLIENTS;
  const registrationRules = {
    global: { ...DEFAULT_REGISTRATION_LIMITS.global, ...(registrationLimits?.global || {}) },
    perSource: { ...DEFAULT_REGISTRATION_LIMITS.perSource, ...(registrationLimits?.perSource || {}) }
  };
  const externalAdmin = config.adminAuthMode === 'external';
  const accessIssuer = externalAdmin ? undefined : config.oauthAccessIssuer || config.accessIssuer;
  const accessAudience = externalAdmin ? undefined : config.oauthAccessAudience || config.accessAudience;
  const cloudflareVerifier = externalAdmin ? null : verifyCloudflareAccess || createCloudflareAccessVerifier({ issuer: accessIssuer, audience: accessAudience });
  if (!verifyOAuthAccess && !config.localPreview && !cloudflareVerifier && !externalAdmin) throw new Error('Configure CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_ADMIN_AUD to enable MCP OAuth.');
  const staticClients = prepareStaticClients(clients ?? []);
  const staticClientIds = new Set(staticClients.map(client => client.client_id));
  const jwks = loadOrCreateJwks(store);
  const cookieKey = createHmac('sha256', store.key).update('teslaeta-oauth-cookie').digest('base64url');
  const cookieNames = { session: 'teslaeta_oauth_session', interaction: 'teslaeta_oauth_interaction', resume: 'teslaeta_oauth_resume' };
  const safeFetch = typeof fetchImpl === 'function' ? fetchImpl : createSafeCimdFetch();
  const providerConfig = {
    adapter: createOAuthAdapter(store, { now: currentTime, clientLifetimeMs: DYNAMIC_CLIENT_LIFETIME_MS }),
    jwks,
    fetch: safeFetch,
    clientDefaults: { application_type: 'native', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], response_modes: ['query'], id_token_signed_response_alg: 'ES256' },
    clientAuthMethods: ['none'],
    responseTypes: ['code'],
    scopes: [...MCP_SCOPES],
    clients: staticClients,
    pkce: { required: () => true },
    routes: { authorization: '/authorize', token: '/token', registration: '/register', revocation: '/revoke', jwks: '/jwks' },
    cookies: { names: cookieNames, long: { httpOnly: true, sameSite: 'lax' }, short: { httpOnly: true, sameSite: 'lax' }, keys: [cookieKey] },
    discovery: { scopes_supported: [...MCP_SCOPES], response_modes_supported: ['query'] },
    interactions: { url: (ctx, interaction) => `${issuer}/interaction/${interaction.uid}` },
    ttl: { AccessToken: ACCESS_TOKEN_TTL, AuthorizationCode: 60, RefreshToken: GRANT_TTL, Grant: GRANT_TTL, Interaction: 600, Session: 12 * 60 * 60 },
    extraParams: {
      scope: (ctx, value) => { parseRequestedScopes(value); },
      response_mode: (ctx, value) => {
        if (value !== undefined && value !== 'query') throw new providerErrors.InvalidRequest('Only response_mode=query is supported.');
      }
    },
    async findAccount(ctx, accountId) {
      const account = store.getOAuthAccount(accountId);
      if (!account) return undefined;
      return { accountId, claims: async () => ({ sub: accountId, ...(account.email ? { email: account.email } : {}), ...(account.name ? { name: account.name } : {}) }) };
    },
    async issueRefreshToken(ctx, client, source) {
      return client.grantTypeAllowed('refresh_token') && source.scopes.size > 0;
    },
    async expiresWithSession() { return false; },
    async rotateRefreshToken() { return true; },
    async revokeGrantPolicy() { return true; },
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      introspection: { enabled: false },
      jwtIntrospection: { enabled: false },
      jwtUserinfo: { enabled: false },
      jwtResponseModes: { enabled: false },
      clientCredentials: { enabled: false },
      deviceFlow: { enabled: false },
      ciba: { enabled: false },
      mTLS: { enabled: false },
      encryption: { enabled: false },
      fapi: { enabled: false },
      requestObjects: { enabled: false },
      richAuthorizationRequests: { enabled: false },
      claimsParameter: { enabled: false },
      backchannelLogout: { enabled: false },
      webMessageResponseMode: { enabled: false, ack: undefined },
      attestClientAuth: { enabled: false, additionalSecuritySignal: false },
      openid4vci: { enabled: false },
      registration: { enabled: true, initialAccessToken: false, issueRegistrationAccessToken: false },
      registrationManagement: { enabled: false },
      revocation: { enabled: true },
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-03',
        cacheDuration: { min: 30, max: 3600 },
        allowFetch: async (ctx, clientId) => isAllowedCimdUrl(clientId),
        allowClient: async (ctx, client) => clientPolicyError(client) === null
      },
      resourceIndicators: {
        enabled: true,
        async defaultResource(ctx, client, oneOf) {
          if (oneOf !== undefined) {
            if (Array.isArray(oneOf)) {
              if (oneOf.length === 1) return oneOf[0];
              throw new providerErrors.InvalidTarget('only one resource indicator is supported');
            }
            return oneOf;
          }
          return resource;
        },
        async useGrantedResource() { return true; },
        async getResourceServerInfo(ctx, indicator) {
          if (indicator !== resource) throw new providerErrors.InvalidTarget('resource must be the TeslaETA MCP endpoint');
          return { audience: resource, scope: MCP_SCOPES.join(' '), accessTokenTTL: ACCESS_TOKEN_TTL, accessTokenFormat: 'opaque' };
        }
      }
    }
  };
  const provider = new Provider(issuer, providerConfig);
  provider.proxy = true;
  const originalGrantFind = provider.Grant.find;
  provider.Grant.find = async function find(grantId, options) {
    if (typeof grantId === 'string' && grantId && store.getOAuthGrant(grantId, currentTime()) === null) return undefined;
    return originalGrantFind.call(this, grantId, options);
  };
  provider.on('grant.revoked', (ctx, grantId) => {
    try { store.revokeOAuthGrant(grantId, currentTime()); }
    catch (error) { logger.error('OAuth grant revocation bookkeeping failed', { operation: 'grant.revoke', code: error?.code }); }
  });
  const callback = provider.callback();
  const registrationHits = new Map();
  const maxRegistrationWindow = Math.max(registrationRules.global.windowMs, registrationRules.perSource.windowMs);
  let registrationReservations = 0;
  const identitySessions = new Map();
  const maxIdentitySessions = Number.isInteger(identitySessionLimit) && identitySessionLimit > 0 ? identitySessionLimit : MAX_IDENTITY_SESSIONS;
  const secureIdentityCookie = !config.localPreview;

  function pruneIdentitySessions(nowMs) {
    for (const [id, session] of identitySessions) {
      if (session.expiresAt <= nowMs) identitySessions.delete(id);
    }
  }

  function currentIdentitySession(req) {
    if (config.localPreview) return { identity: normalizeIdentity({ accountId: 'local-preview', email: null, name: 'Local preview' }), expired: false };
    const sessionId = readCookie(req.headers.cookie, IDENTITY_COOKIE_NAME);
    if (!sessionId) return { identity: null, expired: false };
    const session = identitySessions.get(sessionId);
    if (!session) return { identity: null, expired: true };
    if (session.expiresAt <= currentTime()) {
      identitySessions.delete(sessionId);
      return { identity: null, expired: true };
    }
    return { identity: session.identity, expired: false };
  }

  function registrationLimit(req, res, next) {
    const nowMs = currentTime();
    if (registrationHits.size > 512) {
      for (const [key, hits] of registrationHits) {
        if (!hits.length || hits[hits.length - 1] <= nowMs - maxRegistrationWindow) registrationHits.delete(key);
      }
    }
    const source = req.ip || req.socket?.remoteAddress || 'unknown';
    const checks = [['global', registrationRules.global], [`source:${source}`, registrationRules.perSource]];
    const recent = [];
    for (const [key, rule] of checks) {
      const cutoff = nowMs - rule.windowMs;
      const hits = (registrationHits.get(key) || []).filter(time => time > cutoff);
      if (hits.length >= rule.limit) {
        registrationHits.set(key, hits);
        return res.status(429).json({ error: 'too_many_requests', error_description: 'Too many client registrations. Try again later.' });
      }
      recent.push([key, hits]);
    }
    for (const [key, hits] of recent) {
      hits.push(nowMs);
      registrationHits.set(key, hits);
    }
    next();
  }

  const parseRegistrationJson = express.json({ limit: '24kb', strict: false });
  function registrationBodyParser(req, res, next) {
    if (!req.is('application/json')) return next();
    parseRegistrationJson(req, res, error => {
      if (!error) return next();
      if (error.status === 413 || error.type === 'entity.too.large') return res.status(413).json({ error: 'invalid_client_metadata', error_description: 'Client metadata is too large.' });
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Client metadata must be valid JSON.' });
    });
  }

  function requireOAuthUser(req, res, next) {
    const session = currentIdentitySession(req);
    if (session.identity) {
      req.oauthIdentity = session.identity;
      return next();
    }
    if (session.expired) res.setHeader('Set-Cookie', identityCookieHeader(IDENTITY_COOKIE_NAME, '', { secure: secureIdentityCookie, maxAge: 0 }));
    if (!['GET', 'HEAD'].includes(req.method)) {
      return res.status(403).json({ error: 'access_denied', error_description: 'Approve MCP access through administration first.' });
    }
    const returnTo = req.originalUrl || req.url;
    return res.redirect(302, `${origin}/admin/mcp/authorize?return_to=${encodeURIComponent(returnTo)}`);
  }

  async function adminAuthorize(req, res) {
    if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).json({ error: 'invalid_request', error_description: 'Method not allowed.' });
    const returnTo = validateAdminReturnTo(req.query?.return_to, origin);
    if (!returnTo) return res.status(400).json({ error: 'invalid_request', error_description: 'Invalid return_to URL.' });
    if (returnTo.uid) {
      let interaction;
      try { interaction = await provider.Interaction.find(returnTo.uid); } catch { interaction = undefined; }
      if (!interaction) return res.status(400).json({ error: 'invalid_request', error_description: 'Authorization session is invalid or expired.' });
    }
    let identity, identitySource;
    try {
      if (externalAdmin) {
        if (config.localPreview) identitySource = { accountId: 'local-preview', email: null, name: 'Local preview' };
        else if (req.accessIdentity) identitySource = req.accessIdentity;
        else throw new Error('Trusted admin proxy identity is unavailable');
      } else if (req.accessIdentity) identitySource = req.accessIdentity;
      else if (verifyOAuthAccess) identitySource = await verifyOAuthAccess(req);
      else if (cloudflareVerifier) identitySource = await cloudflareVerifier(req);
      else if (config.localPreview) identitySource = { accountId: 'local-preview', email: null, name: 'Local preview' };
      else throw new Error('Cloudflare Access is not configured');
      identity = normalizeIdentity(identitySource);
    } catch {
      return res.status(403).json({
        error: 'access_denied',
        error_description: externalAdmin
          ? 'Sign in through your trusted admin proxy to approve MCP access.'
          : 'Sign in through Cloudflare Access to approve MCP access.'
      });
    }
    const nowMs = currentTime();
    const assertionExpiresAt = Number(identitySource?.expiresAt);
    const sessionLifetime = Number.isFinite(assertionExpiresAt)
      ? Math.min(IDENTITY_SESSION_TTL_MS, assertionExpiresAt - nowMs)
      : IDENTITY_SESSION_TTL_MS;
    if (!(sessionLifetime > 0)) return res.status(403).json({
      error: 'access_denied',
      error_description: externalAdmin ? 'Admin sign-in session has expired.' : 'Cloudflare Access session has expired.'
    });
    pruneIdentitySessions(nowMs);
    const previous = readCookie(req.headers.cookie, IDENTITY_COOKIE_NAME);
    if (previous) identitySessions.delete(previous);
    if (identitySessions.size >= maxIdentitySessions) return res.status(503).json({ error: 'temporarily_unavailable', error_description: 'Too many pending approvals. Try again later.' });
    const sessionId = randomBytes(32).toString('base64url');
    identitySessions.set(sessionId, { identity, expiresAt: nowMs + sessionLifetime });
    res.setHeader('Set-Cookie', identityCookieHeader(IDENTITY_COOKIE_NAME, sessionId, { secure: secureIdentityCookie, maxAge: sessionLifetime }));
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, returnTo.path);
  }
  function providerMiddleware(req, res) {
    const saved = {
      host: req.headers.host,
      'x-forwarded-host': req.headers['x-forwarded-host'],
      'x-forwarded-proto': req.headers['x-forwarded-proto'],
      'x-forwarded-for': req.headers['x-forwarded-for']
    };
    req.headers.host = originUrl.host;
    req.headers['x-forwarded-host'] = originUrl.host;
    req.headers['x-forwarded-proto'] = originUrl.protocol.slice(0, -1);
    delete req.headers['x-forwarded-for'];
    return Promise.resolve(callback(req, res)).catch(error => {
      logger.error('OAuth request failed', { operation: 'oauth' });
      if (!res.headersSent) res.status(500).json({ error: 'server_error' });
      else if (!res.writableEnded) res.destroy();
    }).finally(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete req.headers[name];
        else req.headers[name] = value;
      }
    });
  }

  const router = express.Router();
  const metadataResponse = document => (req, res) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' });
    const requestedHeaders = req.get('access-control-request-headers');
    if (requestedHeaders) res.set({ 'Access-Control-Allow-Headers': requestedHeaders, Vary: 'Access-Control-Request-Headers' });
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.set('Allow', 'GET, HEAD, OPTIONS');
      return res.status(405).json({ error: 'method_not_allowed', error_description: `The method ${req.method} is not allowed for this endpoint` });
    }
    res.json(document);
  };
  const protectedMetadata = buildProtectedResourceMetadata(origin);
  const authorizationMetadata = buildAuthorizationServerMetadata(issuer);
  router.all(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], metadataResponse(protectedMetadata));
  router.all([
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/oauth',
    '/.well-known/openid-configuration/oauth',
    '/oauth/.well-known/oauth-authorization-server',
    '/oauth/.well-known/openid-configuration'
  ], metadataResponse(authorizationMetadata));

  router.all('/oauth/authorize', requireOAuthUser, (req, res, next) => {
    if (req.query.response_mode !== undefined && req.query.response_mode !== 'query') {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Only response_mode=query is supported.' });
    }
    req.headers.cookie = cookieHeaderWithout(req.headers.cookie, cookieNames.session);
    if (!config.localPreview) {
      appendSetCookie(res, cookieHeader(cookieNames.session, '', { secure: secureIdentityCookie, maxAge: 0, path: '/' }));
      appendSetCookie(res, cookieHeader(`${cookieNames.session}.sig`, '', { secure: secureIdentityCookie, maxAge: 0, path: '/' }));
    }
    next();
  });
  router.all('/oauth/authorize/:uid', requireOAuthUser, (req, res, next) => next());
  router.post('/oauth/register', registrationLimit, registrationBodyParser, (req, res, next) => {
    if (!req.is('application/json')) return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Client registration requires a JSON body.' });
    const result = normalizeDcrMetadata(req.body);
    if (result.error) return res.status(400).json({ error: result.error, error_description: result.error_description });
    const nowMs = currentTime();
    store.pruneOAuthClients(nowMs);
    if (typeof store.evictOAuthClientsForCapacity === 'function') {
      store.evictOAuthClientsForCapacity(dynamicClientCapacity, {
        reserved: registrationReservations,
        now: nowMs,
        protectedClientIds: staticClientIds
      });
    }
    if (store.countOAuthClients() + registrationReservations >= dynamicClientCapacity) return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Client registration limit reached.' });
    registrationReservations += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      registrationReservations -= 1;
    };
    res.once('finish', release);
    res.once('close', release);
    req.body = result.metadata;
    next();
  });

  router.get('/oauth/interaction/:uid', requireOAuthUser, async (req, res) => {
    let interaction;
    try { interaction = await provider.interactionDetails(req, res); }
    catch { return res.status(400).json({ error: 'invalid_request', error_description: 'Authorization session is invalid or expired.' }); }
    if (interaction.uid !== req.params.uid) return res.status(400).json({ error: 'invalid_request', error_description: 'Authorization session does not match this interaction.' });
    const identity = req.oauthIdentity;
    const prompt = interaction.prompt || {};
    if (prompt.name === 'login') {
      if (interaction.session?.accountId && interaction.session.accountId !== identity.accountId) return res.status(403).json({ error: 'access_denied', error_description: 'Signed-in user does not match this authorization request.' });
      store.upsertOAuthAccount(identity.accountId, { email: identity.email, name: identity.name }, currentTime());
      await provider.interactionFinished(req, res, { login: { accountId: identity.accountId, remember: false } }, { mergeWithLastSubmission: false });
      return;
    }
    if (prompt.name !== 'consent') {
      await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'Unsupported authorization interaction.' }, { mergeWithLastSubmission: false });
      return;
    }
    const sessionAccount = interaction.session?.accountId;
    if (!sessionAccount || sessionAccount !== identity.accountId) return res.status(403).json({ error: 'access_denied', error_description: 'Signed-in user does not match this authorization request.' });
    const params = interaction.params || {};
    let client;
    try { client = await provider.Client.find(params.client_id); } catch {}
    const clientName = client?.clientName || params.client_id || 'Unknown client';
    const redirectUri = params.redirect_uri || client?.redirectUris?.[0] || '';
    const details = prompt.details || {};
    const consentScopesSet = new Set();
    for (const scopes of Object.values(details.missingResourceScopes || {})) for (const scope of scopes || []) consentScopesSet.add(scope);
    for (const scope of details.missingOIDCScope || []) consentScopesSet.add(scope);
    for (const scope of parseGrantScopes(params.scope)) consentScopesSet.add(scope);
    const scopes = MCP_SCOPES.filter(scope => consentScopesSet.has(scope));
    const resources = Object.keys(details.missingResourceScopes || {});
    const account = store.getOAuthAccount(identity.accountId);
    const userEmail = identity.email || account?.email || null;
    const action = `${origin}/oauth/interaction/${encodeURIComponent(interaction.uid)}`;
    const scopeItems = scopes.map(scope => `<li><code>${escapeHtml(scope)}</code></li>`).join('');
    const resourceList = (resources.length ? resources : [resource]).map(item => `<code>${escapeHtml(item)}</code>`).join(', ');
    permitConsentRedirect(res, redirectUri);
    res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Authorize MCP access</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#1f2933;background:#fff}main{border:1px solid #d7dde5;border-radius:8px;padding:1.5rem}button{font:inherit;padding:.6rem 1.1rem;margin-right:.5rem;border-radius:6px;border:1px solid #9aa5b1;background:#fff;cursor:pointer}button[value=allow]{background:#1f6feb;border-color:#1f6feb;color:#fff}code{background:#f3f5f8;padding:.1rem .25rem;border-radius:4px;overflow-wrap:anywhere}</style></head>
<body><main><h1>Authorize MCP access</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to access TeslaETA for <strong>${escapeHtml(userEmail || identity.name || identity.accountId)}</strong>.</p>
<p>Redirect: <code>${escapeHtml(redirectUri)}</code></p>
<p>Resource: ${resourceList}</p>
<p>This will allow the client to:</p><ul>${scopeItems}</ul>
<form method="post" action="${escapeHtml(action)}">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form></main></body></html>`);
  });

  router.post('/oauth/interaction/:uid', requireOAuthUser, express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    if (req.get('origin') !== origin) return res.status(403).json({ error: 'Invalid request origin' });
    let interaction;
    try { interaction = await provider.interactionDetails(req, res); }
    catch { return res.status(400).json({ error: 'invalid_request', error_description: 'Authorization session is invalid or expired.' }); }
    if (interaction.uid !== req.params.uid) return res.status(400).json({ error: 'invalid_request', error_description: 'Authorization session does not match this interaction.' });
    if (interaction.prompt?.name !== 'consent') return res.status(400).json({ error: 'invalid_request', error_description: 'Unexpected authorization interaction.' });
    const identity = req.oauthIdentity;
    const accountId = interaction.session?.accountId;
    if (!accountId || accountId !== identity.accountId) return res.status(403).json({ error: 'access_denied', error_description: 'Signed-in user does not match this authorization request.' });
    const decision = req.body?.decision;
    if (decision === 'deny') {
      await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'The user denied access.' }, { mergeWithLastSubmission: false });
      return;
    }
    if (decision !== 'allow') return res.status(400).json({ error: 'invalid_request', error_description: 'Choose whether to allow or deny access.' });
    const params = interaction.params || {};
    let client;
    try { client = await provider.Client.find(params.client_id); } catch {}
    if (!client) return res.status(400).json({ error: 'invalid_client', error_description: 'The requesting client is no longer available.' });
    const details = interaction.prompt.details || {};
    const requestedScopes = parseGrantScopes(params.scope);
    let grant;
    let existingGrantRow = null;
    if (interaction.grantId) {
      const existing = await provider.Grant.find(interaction.grantId).catch(() => undefined);
      if (existing) {
        if (existing.accountId !== identity.accountId || existing.clientId !== client.clientId) return res.status(403).json({ error: 'access_denied', error_description: 'Signed-in user does not match this authorization request.' });
        grant = existing;
        existingGrantRow = store.getOAuthGrant(existing.jti, currentTime());
      }
    }
    if (!grant) grant = new provider.Grant({ accountId: identity.accountId, clientId: client.clientId });
    const oidcScopes = new Set([...(details.missingOIDCScope || []), ...requestedScopes]);
    if (oidcScopes.size) grant.addOIDCScope([...oidcScopes].join(' '));
    const resourceScopes = new Map();
    for (const [indicator, scopes] of Object.entries(details.missingResourceScopes || {})) {
      if (Array.isArray(scopes) && scopes.length) resourceScopes.set(indicator, new Set(scopes));
    }
    if (!resourceScopes.size && requestedScopes.length) resourceScopes.set(resource, new Set(requestedScopes));
    for (const [indicator, scopes] of resourceScopes) grant.addResourceScope(indicator, [...scopes].join(' '));
    const grantedScopes = new Set(existingGrantRow?.scopes || []);
    for (const scopes of resourceScopes.values()) for (const scope of scopes) if (scopeSet.has(scope)) grantedScopes.add(scope);
    for (const scope of parseGrantScopes(grant.getResourceScope(resource))) grantedScopes.add(scope);
    const scopes = MCP_SCOPES.filter(scope => grantedScopes.has(scope));
    if (!scopes.length) return res.status(400).json({ error: 'invalid_scope', error_description: 'No supported scope was granted.' });
    const grantId = await grant.save();
    const timestamp = currentTime();
    store.upsertOAuthAccount(identity.accountId, { email: identity.email, name: identity.name }, timestamp);
    const account = store.getOAuthAccount(identity.accountId);
    store.upsertOAuthGrant({
      id: grantId,
      accountId: identity.accountId,
      clientId: client.clientId,
      clientName: client.clientName || client.clientId,
      userEmail: identity.email || account?.email || null,
      scopes,
      createdAt: timestamp,
      expiresAt: typeof grant.exp === 'number' ? grant.exp * 1000 : timestamp + GRANT_TTL * 1000
    });
    await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
  });

  async function verifyAccessToken(token) {
    if (typeof token !== 'string' || !token) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Missing access token.');
    try {
      const accessToken = await provider.AccessToken.find(token);
      if (!accessToken || accessToken.isExpired || !accessToken.isValid) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token.');
      const timestamp = currentTime();
      if (typeof accessToken.exp !== 'number' || accessToken.exp * 1000 <= timestamp) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token has expired.');
      if (typeof accessToken.grantId !== 'string' || !accessToken.grantId || typeof accessToken.clientId !== 'string' || !accessToken.clientId || typeof accessToken.accountId !== 'string' || !accessToken.accountId) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is missing grant details.');
      if (accessToken.aud !== resource) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token was not issued for this resource.');
      const row = store.getOAuthGrant(accessToken.grantId, timestamp);
      if (!row || row.clientId !== accessToken.clientId || (row.accountId && row.accountId !== accessToken.accountId)) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Grant has been revoked or expired.');
      const grant = await provider.Grant.find(accessToken.grantId, { ignoreExpiration: true });
      if (!grant || grant.isExpired || (typeof grant.exp === 'number' && grant.exp * 1000 <= timestamp) || grant.clientId !== accessToken.clientId || grant.accountId !== accessToken.accountId) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Grant has been revoked or expired.');
      const scopes = [...accessToken.scopes].filter(Boolean);
      if (!scopes.length || scopes.some(scope => !scopeSet.has(scope)) || scopes.some(scope => !row.scopes.includes(scope))) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token scopes are invalid.');
      try { store.touchOAuthGrant(accessToken.grantId, timestamp); }
      catch (error) { logger.warn('MCP grant last-used update failed', { operation: 'grant.touch', ...errorDetails(error) }); }
      return {
        token,
        clientId: accessToken.clientId,
        scopes,
        expiresAt: accessToken.exp,
        resource: resourceUrl,
        resourceMetadataUrl,
        extra: { grantId: accessToken.grantId, clientName: row.clientName, userEmail: row.userEmail }
      };
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token.');
    }
  }

  const verifier = { verifyAccessToken };
  const requireBearerAuth = (options = {}) => mcpRequireBearerAuth({ verifier, expectedResource: resourceUrl, resourceMetadataUrl, ...options });
  const bearerAuth = requireBearerAuth();

  function listGrants() {
    const nowMs = currentTime();
    return presentOAuthGrants(store, store.listOAuthGrants(nowMs), nowMs);
  }
  async function revokeGrant(id) {
    if (!isValidGrantId(id)) return false;
    store.revokeOAuthGrant(id, currentTime());
    await Promise.all([
      provider.AccessToken.revokeByGrantId(id),
      provider.RefreshToken.revokeByGrantId(id),
      provider.AuthorizationCode.revokeByGrantId(id)
    ]);
    await provider.Grant.adapter.destroy(id);
    return true;
  }

  function mount(app) {
    app.use(router);
    app.use('/oauth', providerMiddleware);
  }

  return {
    issuer,
    resource,
    scopes: [...MCP_SCOPES],
    provider,
    router,
    providerMiddleware,
    mount,
    verifier,
    verifyAccessToken,
    bearerAuth,
    requireBearerAuth,
    adminAuthorize,
    listGrants,
    revokeGrant,
    metadata: {
      authorizationServer: authorizationMetadata,
      protectedResource: protectedMetadata,
      protectedResourceUrl: resourceMetadataUrl
    }
  };
}
