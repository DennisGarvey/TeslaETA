import { createRemoteJWKSet, jwtVerify } from 'jose';

export function cloudflareIdentity(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const email = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim().toLowerCase() : null;
  const sub = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : null;
  const accountId = sub || email;
  if (!accountId || accountId.length > 256) return null;
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim()
    : typeof payload.common_name === 'string' && payload.common_name.trim() ? payload.common_name.trim()
      : email;
  return { accountId, email, name: name ? name.slice(0, 200) : null };
}

export function createCloudflareAccessVerifier({ issuer, audience, jwks } = {}) {
  if (!issuer || !audience) return null;
  const keys = jwks || createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));
  return async function verifyRequest(req) {
    const assertion = typeof req.get === 'function' ? req.get('Cf-Access-Jwt-Assertion') : req.headers?.['cf-access-jwt-assertion'];
    if (!assertion || typeof assertion !== 'string') throw new Error('Missing Cloudflare Access assertion');
    const { payload } = await jwtVerify(assertion, keys, { issuer, audience, algorithms: ['RS256'] });
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) throw new Error('Invalid Cloudflare Access assertion');
    const identity = cloudflareIdentity(payload);
    if (!identity) throw new Error('Cloudflare Access identity unavailable');
    return { ...identity, expiresAt: payload.exp * 1000, payload };
  };
}
