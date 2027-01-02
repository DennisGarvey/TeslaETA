import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../server/config.js';

test('Cloudflare remains the default; external auth is explicit and still requires HTTPS', () => {
  const cloudflare = loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', CF_ACCESS_ADMIN_AUD: 'audience' });
  assert.equal(cloudflare.adminAuthMode, 'cloudflare');
  const config = loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'external' });
  assert.equal(config.adminAuthMode, 'external');
  assert.equal(config.accessIssuer, undefined);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com' }), /CF_ACCESS_TEAM_DOMAIN/);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'http://eta.example.com', ADMIN_AUTH_MODE: 'external' }), /HTTPS/);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'none' }), /ADMIN_AUTH_MODE/);
});

test('MCP_ENABLED reuses existing admin Access config and ignores retired MCP env', () => {
  const base = { PUBLIC_ORIGIN: 'https://eta.example.com', CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', CF_ACCESS_ADMIN_AUD: 'admin-aud' };
  const disabled = loadConfig(base);
  assert.equal(disabled.mcpEnabled, false);
  assert.equal(disabled.mcpResource, 'https://eta.example.com/mcp');
  assert.equal(disabled.mcpOAuthEnabled, undefined);
  assert.equal(disabled.mcpOAuthClients, undefined);
  const enabled = loadConfig({ ...base, MCP_ENABLED: 'true' });
  assert.equal(enabled.mcpEnabled, true);
  assert.equal(enabled.accessIssuer, 'https://team.cloudflareaccess.com');
  assert.equal(enabled.accessAudience, 'admin-aud');
  assert.equal(enabled.mcpResource, 'https://eta.example.com/mcp');
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', MCP_ENABLED: 'true', CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com' }), /CF_ACCESS_ADMIN_AUD/);
  assert.throws(() => loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', MCP_ENABLED: 'true', CF_ACCESS_ADMIN_AUD: 'admin-aud' }), /CF_ACCESS_TEAM_DOMAIN/);
  assert.throws(() => loadConfig({ ...base, MCP_ENABLED: 'true', CF_ACCESS_TEAM_DOMAIN: 'http://team.example.com' }), /cloudflareaccess\.com/);
  const external = loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'external', MCP_ENABLED: 'true', CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', CF_ACCESS_ADMIN_AUD: 'admin-aud' });
  assert.equal(external.adminAuthMode, 'external');
  assert.equal(external.mcpEnabled, true);
  assert.equal(external.accessIssuer, undefined);
  assert.equal(external.accessAudience, undefined);
  assert.equal(loadConfig({ ...base, MCP_OAUTH_ENABLED: 'true' }).mcpEnabled, false);
  const ignored = loadConfig({ ...base, MCP_ENABLED: 'true', CF_ACCESS_MCP_AUD: 'old-aud', MCP_OAUTH_CLIENTS: 'not-json' });
  assert.equal(ignored.mcpEnabled, true);
  assert.equal(ignored.oauthAccessAudience, undefined);
  assert.equal(ignored.mcpOAuthClients, undefined);
  const preview = loadConfig({ LOCAL_PREVIEW: 'true', MCP_ENABLED: 'true' });
  assert.equal(preview.mcpEnabled, true);
  assert.equal(preview.publicOrigin, 'http://localhost:3001');
});

test('external admin mode enables MCP without Cloudflare Access variables or extra configuration', () => {
  const external = loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'external', MCP_ENABLED: 'true' });
  assert.equal(external.adminAuthMode, 'external');
  assert.equal(external.mcpEnabled, true);
  assert.equal(external.accessIssuer, undefined);
  assert.equal(external.accessAudience, undefined);
  assert.equal(external.mcpResource, 'https://eta.example.com/mcp');
  assert.equal(external.oauthAccessIssuer, undefined);
  assert.equal(external.oauthAccessAudience, undefined);
  assert.equal(external.mcpOAuthClients, undefined);
  const externalDisabled = loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'external' });
  assert.equal(externalDisabled.mcpEnabled, false);
  assert.equal(externalDisabled.accessIssuer, undefined);
  const ignoredCloudflare = loadConfig({
    PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'external', MCP_ENABLED: 'true',
    CF_ACCESS_TEAM_DOMAIN: 'http://team.example.com', CF_ACCESS_ADMIN_AUD: 'ignored-aud'
  });
  assert.equal(ignoredCloudflare.accessIssuer, undefined);
  assert.equal(ignoredCloudflare.accessAudience, undefined);
});

test('Cloudflare admin mode with MCP still fails closed without Cloudflare Access variables', () => {
  for (const adminAuthMode of [undefined, 'cloudflare']) {
    const env = { PUBLIC_ORIGIN: 'https://eta.example.com', MCP_ENABLED: 'true', ...(adminAuthMode ? { ADMIN_AUTH_MODE: adminAuthMode } : {}) };
    assert.throws(() => loadConfig(env), /CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_ADMIN_AUD/);
  }
  assert.equal(loadConfig({
    PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'cloudflare', MCP_ENABLED: 'true',
    CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', CF_ACCESS_ADMIN_AUD: 'admin-aud'
  }).mcpEnabled, true);
});

test('local preview still enables MCP without Cloudflare Access variables', () => {
  for (const env of [
    { LOCAL_PREVIEW: 'true', MCP_ENABLED: 'true' },
    { LOCAL_PREVIEW: 'true', ADMIN_AUTH_MODE: 'external', MCP_ENABLED: 'true' }
  ]) {
    const config = loadConfig(env);
    assert.equal(config.localPreview, true);
    assert.equal(config.mcpEnabled, true);
    assert.equal(config.accessIssuer, undefined);
    assert.equal(config.accessAudience, undefined);
  }
});


test('PORT must be an integer from 1 to 65535 and defaults safely', () => {
  const base = { PUBLIC_ORIGIN: 'https://eta.example.com', ADMIN_AUTH_MODE: 'external' };
  for (const PORT of ['0', '-1', '65536', '3.5', '1e3', '3001.0', 'abc', '  ', '0x10', '+80', 'NaN']) {
    assert.throws(() => loadConfig({ ...base, PORT }), /PORT must be an integer from 1 to 65535\./, PORT);
  }
  assert.equal(loadConfig({ ...base, PORT: '1' }).port, 1);
  assert.equal(loadConfig({ ...base, PORT: '65535' }).port, 65535);
  assert.equal(loadConfig({ ...base, PORT: ' 3001 ' }).port, 3001);
  assert.equal(loadConfig({ ...base, PORT: '' }).port, 3001);
  assert.equal(loadConfig(base).port, 3001);
});

test('PUBLIC_ORIGIN rejects paths, credentials, queries, and fragments explicitly', () => {
  for (const PUBLIC_ORIGIN of [
    'https://eta.example.com/path', 'https://eta.example.com/admin', 'https://user:pass@eta.example.com',
    'https://user@eta.example.com', 'https://eta.example.com?q=1', 'https://eta.example.com/?q=1', 'https://eta.example.com/#fragment'
  ]) {
    assert.throws(
      () => loadConfig({ PUBLIC_ORIGIN, ADMIN_AUTH_MODE: 'external' }),
      /PUBLIC_ORIGIN must be an origin without a path, credentials, query, or fragment\./,
      PUBLIC_ORIGIN
    );
  }
  assert.equal(loadConfig({ PUBLIC_ORIGIN: 'https://eta.example.com/', ADMIN_AUTH_MODE: 'external' }).publicOrigin, 'https://eta.example.com');
});

test('local preview keeps HTTP loopback defaults and allows only loopback HTTP origins', () => {
  assert.equal(loadConfig({ LOCAL_PREVIEW: 'true' }).publicOrigin, 'http://localhost:3001');
  assert.equal(loadConfig({ LOCAL_PREVIEW: 'true', PORT: '4567' }).publicOrigin, 'http://localhost:4567');
  for (const PUBLIC_ORIGIN of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    assert.equal(loadConfig({ LOCAL_PREVIEW: 'true', PUBLIC_ORIGIN }).publicOrigin, PUBLIC_ORIGIN);
  }
  assert.equal(loadConfig({ LOCAL_PREVIEW: 'true', PUBLIC_ORIGIN: 'https://eta.example.com' }).publicOrigin, 'https://eta.example.com');
  assert.throws(() => loadConfig({ LOCAL_PREVIEW: 'true', PUBLIC_ORIGIN: 'http://eta.example.com' }), /HTTPS/);
  assert.throws(() => loadConfig({ LOCAL_PREVIEW: 'true', PUBLIC_ORIGIN: 'ftp://localhost:3000' }), /HTTPS/);
  assert.throws(
    () => loadConfig({ LOCAL_PREVIEW: 'true', PUBLIC_ORIGIN: 'http://localhost:3000/path' }),
    /PUBLIC_ORIGIN must be an origin without a path, credentials, query, or fragment\./
  );
});
