const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export function loadConfig(env = process.env) {
  const localPreview = env.LOCAL_PREVIEW === 'true';
  const adminAuthMode = env.ADMIN_AUTH_MODE || 'cloudflare';
  if (!['cloudflare', 'external'].includes(adminAuthMode)) throw new Error('ADMIN_AUTH_MODE must be cloudflare or external.');
  const rawPort = env.PORT === undefined || env.PORT === '' ? '3001' : String(env.PORT).trim();
  if (!/^\d+$/.test(rawPort)) throw new Error('PORT must be an integer from 1 to 65535.');
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
  const origin = new URL(env.PUBLIC_ORIGIN || `http://localhost:${port}`);
  if (!localPreview && !env.PUBLIC_ORIGIN) throw new Error('Set PUBLIC_ORIGIN to the public HTTPS origin.');
  const localHttp = localPreview && origin.protocol === 'http:' && loopbackHosts.has(origin.hostname);
  if (origin.protocol !== 'https:' && !localHttp) throw new Error('PUBLIC_ORIGIN must use HTTPS.');
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new Error('PUBLIC_ORIGIN must be an origin without a path, credentials, query, or fragment.');
  const mcpEnabled = env.MCP_ENABLED === 'true';
  const teamDomain = adminAuthMode === 'cloudflare' ? env.CF_ACCESS_TEAM_DOMAIN?.replace(/\/$/, '') : undefined;
  const adminAudience = adminAuthMode === 'cloudflare' ? env.CF_ACCESS_ADMIN_AUD : undefined;
  const accessIssuer = teamDomain;
  const accessAudience = adminAudience;
  if (!localPreview && adminAuthMode === 'cloudflare' && (!accessIssuer || !accessAudience)) throw new Error('Configure CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_ADMIN_AUD, or set ADMIN_AUTH_MODE=external when another service protects /admin.');
  if (teamDomain && !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain)) throw new Error('Use your HTTPS cloudflareaccess.com team domain.');
  return { port, localPreview, adminAuthMode, publicOrigin: origin.origin, accessIssuer, accessAudience, mcpEnabled, mcpResource: `${origin.origin}/mcp`, mqttConfigured: !!env.MQTT_URL };
}
