import express from 'express';
import { normalizeSharingOrigin } from './sharing-settings.js';
import { Viewers, streamViewers } from './viewers.js';
import { normalizeSettings } from './mqtt.js';
import { streamShare } from './stream.js';
import { fileURLToPath } from 'node:url';
import { logger as defaultLogger, errorDetails } from './logger.js';
import { createCloudflareAccessVerifier } from './access-auth.js';
import { createOAuth, isValidGrantId, presentOAuthGrants, PROXY_ADMIN_IDENTITY } from './oauth.js';
import { createShareService, ShareServiceError } from './share-service.js';
import { createMcpMiddleware } from './mcp.js';
import { runningVersion } from './version.js';
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string') return false;
  const match = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(?::(\d{1,5}))?$/i.exec(hostHeader.trim());
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (port < 1 || port > 65535) return false;
  }
  return true;
}

function isAllowedLocalOrigin(originHeader, req, publicOrigin) {
  if (typeof originHeader !== 'string' || originHeader === '') return false;
  let origin;
  try { origin = new URL(originHeader); } catch { return false; }
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') return false;
  const allowed = new Set();
  try { allowed.add(new URL(`${req.protocol}://${req.get('host')}`).origin); } catch {}
  try { if (publicOrigin) allowed.add(new URL(publicOrigin).origin); } catch {}
  return allowed.has(origin.origin);
}

export function createApp({ telemetry, store, config, verifyAdmin, verifyOAuthAccess, connection, logger = defaultLogger }) {
  const app = express();
  const viewers = new Viewers();
  const sharingOrigin = () => store.sharingOrigin() || config.publicOrigin;
  const shareService = createShareService({ store, telemetry, viewers, sharingOrigin });
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'strict-origin', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org https://vector.openstreetmap.org; connect-src 'self' https://vector.openstreetmap.org https://api.github.com; font-src 'self' data: https://vector.openstreetmap.org; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'Permissions-Policy': 'geolocation=(), camera=(), microphone=()' });
    next();
  });
  if (config.localPreview) {
    app.use((req, res, next) => {
      if (!isLoopbackHost(req.get('host'))) return res.status(403).json({ error: 'Local preview only accepts loopback hosts.' });
      next();
    });
    app.use((req, res, next) => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      const origin = req.get('origin');
      if (origin === undefined) return next();
      if (!isAllowedLocalOrigin(origin, req, config.publicOrigin)) return res.status(403).json({ error: 'Invalid request origin' });
      next();
    });
  }
  app.use((req, res, next) => {
    const rawPath = req.path;
    let decoded;
    try { decoded = decodeURIComponent(rawPath); } catch { return res.status(400).json({ error: 'Invalid request path.' }); }
    const normalized = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    const lower = normalized.toLowerCase();
    const adminLike = lower === '/admin' || lower.startsWith('/admin/');
    const canonical = rawPath === decoded && decoded === normalized && /^\/admin(?:\/|$)/.test(decoded);
    if (adminLike && !canonical) return res.status(403).json({ error: 'Forbidden' });
    next();
  });
  const oauth = config.mcpEnabled ? createOAuth({ store, config, verifyOAuthAccess, logger }) : null;
  if (oauth) {
    oauth.mount(app);
    app.locals.oauth = oauth;
    const mcp = createMcpMiddleware({
      shareService,
      onError: error => logger.error('MCP request failed', { operation: 'mcp', ...errorDetails(error) })
    });
    app.all('/mcp', oauth.requireBearerAuth({
      expectedResource: new URL(oauth.resource),
      resourceMetadataUrl: oauth.metadata.protectedResourceUrl
    }), mcp);
    app.locals.mcp = mcp;
  }
  app.use(express.json({ limit: '24kb' }));
  const adminAccess = createCloudflareAccessVerifier({ issuer: config.accessIssuer, audience: config.accessAudience });
  app.use('/admin', async (req, res, next) => {
    if (config.localPreview) return next();
    try {
      if (config.adminAuthMode !== 'external') {
        if (verifyAdmin) await verifyAdmin(req);
        else {
          if (!adminAccess || !config.accessAudience) throw new Error('Access is not configured');
          const identity = await adminAccess(req);
          req.accessExpiresAt = identity.expiresAt;
          req.accessIdentity = identity;
        }
      }
      if (!['GET', 'HEAD'].includes(req.method) && (req.get('origin') !== config.publicOrigin || req.get('x-requested-with') !== 'TeslaETA')) return res.status(403).json({ error: 'Invalid request origin' });
      if (config.adminAuthMode === 'external') req.accessIdentity = { ...PROXY_ADMIN_IDENTITY };
      next();
    } catch {
      res.status(403).json({
        error: config.adminAuthMode === 'external'
          ? 'Sign in through your trusted admin proxy to open administration.'
          : 'Sign in through Cloudflare Access to open administration.'
      });
    }
  });
  if (oauth) app.get('/admin/mcp/authorize', (req, res) => oauth.adminAuthorize(req, res));
  app.get('/admin/api/sharing-settings', (req, res) => res.json({ publicOrigin: sharingOrigin() }));
  app.put('/admin/api/sharing-settings', (req, res) => {
    let origin;
    try { origin = normalizeSharingOrigin(req.body?.publicOrigin, config.localPreview); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    store.saveSharingOrigin(origin);
    logger.info('Sharing URL changed');
    res.json({ publicOrigin: origin });
  });
  app.get('/admin/api/connection', (req, res) => res.json(connection?.publicSettings() || {}));
  app.put('/admin/api/connection', (req, res) => {
    if (!connection) return res.status(503).json({ error: 'Connection settings are unavailable.' });
    let settings;
    try { settings = normalizeSettings(req.body, connection.settings || {}); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    store.saveConnection(settings);
    logger.info('MQTT settings saved');
    connection.apply(settings);
    res.json(connection.publicSettings());
  });
  app.get('/admin/api/status', (req, res) => res.json({ version: runningVersion, localPreview: config.localPreview, connected: telemetry.connected, configured: connection ? !!connection.settings : config.mqttConfigured, nextLinkName: store.nextLinkName(), cars: [...telemetry.cars.keys()].map(id => telemetry.adminSnapshot(id)) }));
  app.get('/admin/api/viewers/events', (req, res) => streamViewers(req, res, viewers, telemetry, () => connection ? !!connection.settings : config.mqttConfigured));
  app.get('/admin/api/shares', (req, res) => res.json(shareService.listShares({ includeExpired: true })));
  app.get('/admin/api/shares/:id/link', (req, res) => {
    const url = shareService.getShareLink(req.params.id);
    if (!url) return res.status(404).json({ error: 'This link is expired, revoked, or was created before link recovery was available.' });
    res.json({ url });
  });
  app.post('/admin/api/shares', (req, res) => {
    let share;
    try { share = shareService.createShare(req.body || {}); }
    catch (error) {
      if (error instanceof ShareServiceError) return res.status(error.status).json({ error: error.message });
      throw error;
    }
    logger.info('Sharing link created', { linkId: share.id });
    res.status(201).json(share);
  });
  app.patch('/admin/api/shares/:id/expiration', (req, res) => {
    let share;
    try { share = shareService.updateShareExpiration(req.params.id, req.body || {}); }
    catch (error) {
      if (error instanceof ShareServiceError) return res.status(error.status).json({ error: error.message });
      throw error;
    }
    if (!share) return res.status(404).json({ error: 'This link was removed or is no longer available to restore.' });
    logger.info(share.restored ? 'Sharing link restored' : 'Sharing link expiration changed', { linkId: share.id });
    res.json({ id: share.id, expiresAt: share.expiresAt });
  });
  app.delete('/admin/api/shares/:id', (req, res) => {
    const share = shareService.revokeShare(req.params.id);
    if (share) logger.info(share.expires_at > Date.now() ? 'Sharing link revoked' : 'Expired sharing link removed', { linkId: share.id });
    res.sendStatus(204);
  });
  app.get('/admin/api/mcp/config', (req, res) => res.json(oauth ? { enabled: true, url: oauth.resource } : { enabled: false, url: null }));
  app.get('/admin/api/mcp/grants', (req, res) => {
    if (oauth) return res.json(oauth.listGrants());
    const now = Date.now();
    res.json(presentOAuthGrants(store, store.listOAuthGrants(now), now));
  });
  app.delete('/admin/api/mcp/grants/:id', async (req, res, next) => {
    const id = req.params.id;
    if (!isValidGrantId(id)) return res.status(400).json({ error: 'Invalid grant id.' });
    try {
      if (oauth) await oauth.revokeGrant(id);
      else store.revokeOAuthGrant(id);
      logger.info('MCP grant revoked', { grantId: id });
      res.sendStatus(204);
    } catch (error) { next(error); }
  });
  app.get('/s/:token/events', (req, res) => streamShare(req, res, { telemetry, store, config, viewers }));
  app.get('/s/:token/data', (req, res) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(req.params.token)) return res.status(404).json({ error: 'This link is unavailable or has expired.' });
    const share = store.resolve(req.params.token);
    if (!share) return res.status(404).json({ error: 'This link is unavailable or has expired.' });
    res.json({ ...telemetry.snapshot(share.car_id), expiresAt: share.expires_at, localPreview: config.localPreview });
  });
  const sendPublic = (res, file) => res.sendFile(file, { root: publicDir });
  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.get('/admin/app.js', (req, res) => sendPublic(res, 'admin.js'));
  app.get(['/admin', '/admin/'], (req, res) => sendPublic(res, 'admin.html'));
  app.get('/assets/style.css', (req, res) => sendPublic(res, 'style.css'));
  app.get('/assets/theme.js', (req, res) => sendPublic(res, 'theme.js'));
  app.get('/assets/map-follow.js', (req, res) => sendPublic(res, 'map-follow.js'));
  app.get('/assets/route-line.js', (req, res) => sendPublic(res, 'route-line.js'));
  app.get('/assets/route-line-layer.js', (req, res) => sendPublic(res, 'route-line-layer.js'));
  app.get('/assets/expiration.js', (req, res) => sendPublic(res, 'expiration.js'));
  app.get('/assets/updates.js', (req, res) => sendPublic(res, 'updates.js'));
  app.get('/assets/vector-map.js', (req, res) => sendPublic(res, 'vector-map.js'));
  app.get('/assets/viewer.js', (req, res) => sendPublic(res, 'viewer.js'));
  app.get('/assets/viewer-units.js', (req, res) => sendPublic(res, 'viewer-units.js'));
  app.get('/favicon.svg', (req, res) => sendPublic(res, 'favicon.svg'));
  app.get('/apple-touch-icon.png', (req, res) => sendPublic(res, 'apple-touch-icon.png'));
  app.use('/assets/leaflet', express.static(fileURLToPath(new URL('../node_modules/leaflet/dist/', import.meta.url))));
  app.use('/assets/maplibre', express.static(fileURLToPath(new URL('../node_modules/maplibre-gl/dist/', import.meta.url))));
  app.use('/assets/map-styles', express.static(`${publicDir}map-styles`));
  app.use('/assets/map-sprites', express.static(`${publicDir}map-sprites`));
  const fontCache = new Map();
  app.get('/assets/map-fonts/:font/:range', async (req, res) => {
    const { font, range } = req.params;
    const match = /^(\d+)-(\d+)\.pbf$/.exec(range);
    if (!['noto_sans_regular', 'noto_sans_bold'].includes(font) || !match) return res.sendStatus(404);
    const start = Number(match[1]), end = Number(match[2]);
    if (start % 256 || end !== start + 255 || end > 1114111) return res.sendStatus(404);
    const key = `${font}/${range}`;
    let entry = fontCache.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      if (fontCache.size >= 64) fontCache.delete(fontCache.keys().next().value);
      const promise = fetch(`https://vector.openstreetmap.org/styles/shortbread/fonts/${key}`, {
        headers: { 'User-Agent': 'TeslaETA/1.0 (+https://github.com/DennisGarvey/TeslaETA)' },
        signal: AbortSignal.timeout(15000)
      }).then(async response => {
        if (!response.ok) throw new Error('Map font unavailable');
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length > 2_000_000) throw new Error('Map font too large');
        return data;
      });
      entry = { promise, expiresAt: Date.now() + 300_000 };
      fontCache.set(key, entry);
      promise.catch(() => { if (fontCache.get(key) === entry) fontCache.delete(key); });
    }
    try {
      const data = await entry.promise;
      res.set({ 'Content-Type': 'application/x-protobuf', 'Cache-Control': 'public, max-age=300' }).send(data);
    } catch { res.sendStatus(502); }
  });
  app.get('/s/:token', (req, res) => sendPublic(res, 'viewer.html'));
  app.get('/', (req, res) => sendPublic(res, 'index.html'));
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => {
    const status = [400, 413].includes(err.status) ? err.status : 500;
    if (status === 500) logger.error('Request failed', { operation: req.route?.path || 'request', ...errorDetails(err) });
    if (res.headersSent) return res.destroy();
    res.status(status).json({ error: status === 413 ? 'Request body is too large.' : 'Unable to complete the request.' });
  });
  return app;
}
