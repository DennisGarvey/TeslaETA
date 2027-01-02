import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export const hash = token => createHash('sha256').update(token).digest('hex');
const expiredLinkRetentionMs = 24 * 60 * 60 * 1000;
const oauthGrantRetentionMs = 24 * 60 * 60 * 1000;
const grantTouchIntervalMs = 60 * 1000;
const privateDirectoryMode = 0o700;
const privateFileMode = 0o600;
function restrictFileMode(filePath, { ignoreMissing = false } = {}) {
  try { chmodSync(filePath, privateFileMode); }
  catch (error) {
    if (ignoreMissing && error?.code === 'ENOENT') return;
    if (process.platform === 'win32' || ['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'].includes(error?.code)) return;
    throw error;
  }
}
function encryptSetting(key, aad, value) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}
function decryptSetting(key, aad, encrypted) {
  const bytes = Buffer.from(encrypted, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad)); decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
}
export class Store extends EventEmitter {
  constructor(path) {
    super(); this.setMaxListeners(0);
    const memory = path === ':memory:';
    // Persist beside the database so Docker's data volume preserves recovery.
    if (!memory) {
      const directory = dirname(path);
      mkdirSync(directory, { recursive: true, mode: privateDirectoryMode });
      const keyPath = `${path}.key`;
      try { writeFileSync(keyPath, randomBytes(32), { flag: 'wx', mode: privateFileMode }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      restrictFileMode(keyPath);
      this.key = readFileSync(keyPath);
      if (this.key.length !== 32) throw new Error('Invalid sharing-link encryption key');
      const descriptor = openSync(path, 'a', privateFileMode);
      closeSync(descriptor);
    } else this.key = randomBytes(32);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, car_id TEXT NOT NULL, label TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS app_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, encrypted_value TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS link_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), next_number INTEGER NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS oidc_models (model TEXT NOT NULL, id_hash TEXT NOT NULL, payload TEXT NOT NULL, expires_at INTEGER, grant_id_hash TEXT, uid_hash TEXT, PRIMARY KEY (model, id_hash))');
    this.db.exec('CREATE INDEX IF NOT EXISTS oidc_models_grant ON oidc_models (model, grant_id_hash)');
    this.db.exec('CREATE INDEX IF NOT EXISTS oidc_models_uid ON oidc_models (model, uid_hash)');
    this.db.exec('CREATE TABLE IF NOT EXISTS oauth_accounts (id TEXT PRIMARY KEY, email TEXT, name TEXT, updated_at INTEGER NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS oauth_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT, user_email TEXT, account_id TEXT, scopes TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)');
    if (!this.db.prepare('PRAGMA table_info(oauth_grants)').all().some(column => column.name === 'account_id')) {
      this.db.exec('ALTER TABLE oauth_grants ADD COLUMN account_id TEXT');
    }
    this.pruneExpired();
    const labels = this.db.prepare('SELECT label FROM shares').all();
    const highest = labels.reduce((max, row) => Math.max(max, Number(/^Link (\d+)$/.exec(row.label)?.[1] || 0)), 0);
    this.db.prepare('INSERT OR IGNORE INTO link_sequence VALUES (1, ?)').run(highest + 1);
    if (!this.db.prepare('PRAGMA table_info(shares)').all().some(column => column.name === 'encrypted_token')) {
      this.db.exec('ALTER TABLE shares ADD COLUMN encrypted_token TEXT');
    }
    if (!memory) {
      restrictFileMode(path);
      restrictFileMode(`${path}-wal`, { ignoreMissing: true });
      restrictFileMode(`${path}-shm`, { ignoreMissing: true });
    }
  }
  sharingOrigin() { return this.db.prepare('SELECT value FROM app_settings WHERE name = ?').get('sharing_origin')?.value; }
  saveSharingOrigin(origin) { this.db.prepare('INSERT OR REPLACE INTO app_settings VALUES (?, ?)').run('sharing_origin', origin); }
  saveConnection(value) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run('mqtt', encryptSetting(this.key, 'mqtt-settings', value));
  }
  loadConnection() {
    const row = this.db.prepare('SELECT encrypted_value FROM settings WHERE name = ?').get('mqtt');
    return row ? decryptSetting(this.key, 'mqtt-settings', row.encrypted_value) : null;
  }
  loadOAuthJwks() {
    const row = this.db.prepare('SELECT encrypted_value FROM settings WHERE name = ?').get('oauth_jwks');
    return row ? decryptSetting(this.key, 'oauth-jwks', row.encrypted_value) : null;
  }
  saveOAuthJwks(jwks) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run('oauth_jwks', encryptSetting(this.key, 'oauth-jwks', jwks));
  }
  nextLinkName(now = Date.now()) {
    const active = this.db.prepare('SELECT label FROM shares WHERE expires_at > ?').all(now);
    const highest = active.reduce((max, row) => Math.max(max, Number(/^Link ([1-9]\d*)$/.exec(row.label)?.[1] || 0)), 0);
    if (!highest) this.db.prepare('UPDATE link_sequence SET next_number = 1 WHERE id = 1').run();
    else this.db.prepare('UPDATE link_sequence SET next_number = MAX(next_number, ?) WHERE id = 1').run(highest + 1);
    return `Link ${this.db.prepare('SELECT next_number FROM link_sequence WHERE id = 1').get().next_number}`;
  }
  create(carId, label, hours, now = Date.now()) {
    const token = randomBytes(32).toString('base64url'), id = randomBytes(12).toString('hex');
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(id));
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    const encrypted = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    label = label?.trim();
    if (!label) {
      label = this.nextLinkName(now);
      this.db.prepare('UPDATE link_sequence SET next_number = next_number + 1 WHERE id = 1').run();
    }
    this.db.prepare('INSERT INTO shares (id, token_hash, car_id, label, expires_at, created_at, encrypted_token) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, hash(token), carId, label, now + hours * 3600000, now, encrypted);
    return { token, id, label, expiresAt: now + hours * 3600000 };
  }
  recover(id, now = Date.now()) {
    const row = this.db.prepare('SELECT encrypted_token, token_hash FROM shares WHERE id = ? AND expires_at > ?').get(id, now);
    if (!row?.encrypted_token) return null;
    const bytes = Buffer.from(row.encrypted_token, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const token = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    if (hash(token) !== row.token_hash) throw new Error('Sharing-link integrity check failed');
    return token;
  }
  resolve(token, now = Date.now()) { return this.db.prepare('SELECT id, car_id, expires_at FROM shares WHERE token_hash = ? AND expires_at > ?').get(hash(token), now); }
  list() { return this.db.prepare('SELECT id, car_id, label, expires_at, created_at, encrypted_token IS NOT NULL AS recoverable FROM shares ORDER BY created_at DESC').all(); }
  updateExpiration(id, expiresAt, now = Date.now()) {
    const previous = this.db.prepare('SELECT expires_at FROM shares WHERE id = ?').get(id);
    const row = this.db.prepare('UPDATE shares SET expires_at = ? WHERE id = ? AND expires_at > ? RETURNING id, expires_at').get(expiresAt, id, now - expiredLinkRetentionMs);
    if (row) row.restored = previous.expires_at <= now;
    if (row) this.emit('expiration');
    return row;
  }
  pruneExpired(now = Date.now()) {
    const changes = this.db.prepare('DELETE FROM shares WHERE expires_at <= ?').run(now - expiredLinkRetentionMs).changes;
    this.pruneOAuth(now);
    return changes;
  }
  pruneOAuth(now = Date.now()) {
    this.db.prepare("DELETE FROM oidc_models WHERE model != 'Client' AND expires_at IS NOT NULL AND expires_at <= ?").run(now);
    this.pruneOAuthClients(now);
    this.db.prepare('DELETE FROM oauth_grants WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)').run(now - oauthGrantRetentionMs, now - oauthGrantRetentionMs);
    this.db.prepare('DELETE FROM oauth_accounts WHERE NOT EXISTS (SELECT 1 FROM oauth_grants WHERE oauth_grants.account_id = oauth_accounts.id)').run();
  }
  pruneOAuthClients(now = Date.now()) {
    const rows = this.db.prepare("SELECT id_hash, payload FROM oidc_models WHERE model = 'Client' AND expires_at IS NOT NULL AND expires_at <= ?").all(now);
    if (!rows.length) return 0;
    const activeGrant = this.db.prepare('SELECT 1 AS active FROM oauth_grants WHERE client_id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1');
    const remove = this.db.prepare("DELETE FROM oidc_models WHERE model = 'Client' AND id_hash = ?");
    let removed = 0;
    for (const row of rows) {
      let clientId;
      try { clientId = JSON.parse(row.payload)?.client_id; } catch {}
      if (typeof clientId === 'string' && clientId && activeGrant.get(clientId, now)) continue;
      removed += remove.run(row.id_hash).changes;
    }
    return removed;
  }
  upsertOAuthAccount(id, { email = null, name = null } = {}, now = Date.now()) {
    this.db.prepare('INSERT INTO oauth_accounts (id, email, name, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name, updated_at = excluded.updated_at')
      .run(id, email, name, now);
    return { id, email, name };
  }
  getOAuthAccount(id) {
    return this.db.prepare('SELECT id, email, name, updated_at FROM oauth_accounts WHERE id = ?').get(id);
  }
  upsertOAuthGrant({ id, accountId = null, clientId, clientName, userEmail = null, scopes, createdAt = Date.now(), expiresAt }) {
    this.db.prepare(`INSERT INTO oauth_grants (id, account_id, client_id, client_name, user_email, scopes, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, client_id = excluded.client_id, client_name = excluded.client_name,
        user_email = COALESCE(excluded.user_email, oauth_grants.user_email), scopes = excluded.scopes`)
      .run(id, accountId, clientId, clientName || clientId, userEmail, JSON.stringify(scopes), createdAt, expiresAt);
  }
  listOAuthGrants(now = Date.now()) {
    const rows = this.db.prepare('SELECT id, client_id, client_name, user_email, scopes, created_at, last_used_at, expires_at FROM oauth_grants WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC').all(now);
    return rows.map(row => ({
      id: row.id,
      clientId: row.client_id,
      clientName: row.client_name || row.client_id,
      userEmail: row.user_email || null,
      scopes: parseScopes(row.scopes),
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at ?? null,
      expiresAt: row.expires_at
    }));
  }
  getOAuthGrant(id, now = Date.now()) {
    const row = this.db.prepare('SELECT id, account_id, client_id, client_name, user_email, scopes, created_at, expires_at, last_used_at, revoked_at FROM oauth_grants WHERE id = ?').get(id);
    if (!row || row.revoked_at !== null || row.expires_at <= now) return null;
    return {
      id: row.id,
      accountId: row.account_id || null,
      clientId: row.client_id,
      clientName: row.client_name || row.client_id,
      userEmail: row.user_email || null,
      scopes: parseScopes(row.scopes),
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at ?? null,
      expiresAt: row.expires_at
    };
  }
  countOAuthClients() {
    return this.db.prepare("SELECT COUNT(*) AS count FROM oidc_models WHERE model = 'Client'").get().count;
  }
  evictOAuthClientsForCapacity(capacity, { reserved = 0, now = Date.now(), protectedClientIds = [] } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) return 0;
    let count = this.countOAuthClients();
    if (count + reserved < capacity) return 0;
    const rows = this.db.prepare(`SELECT rowid AS row_id, id_hash, payload, expires_at FROM oidc_models
      WHERE model = 'Client' AND expires_at IS NOT NULL`).all();
    const activeGrant = this.db.prepare('SELECT 1 AS active FROM oauth_grants WHERE client_id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1');
    const protectedIds = protectedClientIds instanceof Set ? protectedClientIds : new Set(protectedClientIds || []);
    const candidates = [];
    for (const row of rows) {
      let payload;
      try { payload = JSON.parse(row.payload); } catch { continue; }
      const clientId = payload?.client_id;
      if (typeof clientId !== 'string' || !clientId) continue;
      if (protectedIds.has(clientId)) continue;
      // Only stored dynamic registrations are evictable; URL client IDs identify CIMD clients.
      if (/^https:\/\//i.test(clientId)) continue;
      if (payload.client_id_metadata_document === true || payload.clientIdMetadataDocument === true) continue;
      if (activeGrant.get(clientId, now)) continue;
      const issuedAt = Number(payload.client_id_issued_at);
      const expiresAt = Number(row.expires_at);
      candidates.push({
        idHash: row.id_hash,
        rowId: row.row_id,
        sortTime: Number.isFinite(issuedAt) ? issuedAt * 1000 : (Number.isFinite(expiresAt) ? expiresAt : 0)
      });
    }
    candidates.sort((a, b) => (a.sortTime - b.sortTime) || (a.rowId - b.rowId));
    const remove = this.db.prepare("DELETE FROM oidc_models WHERE model = 'Client' AND id_hash = ? AND expires_at IS NOT NULL");
    let removed = 0;
    for (const candidate of candidates) {
      if (count + reserved < capacity) break;
      if (remove.run(candidate.idHash).changes) {
        count -= 1;
        removed += 1;
      }
    }
    return removed;
  }
  revokeOAuthGrant(id, now = Date.now()) {
    return this.db.prepare('UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(now, id).changes > 0;
  }
  touchOAuthGrant(id, now = Date.now(), intervalMs = grantTouchIntervalMs) {
    return this.db.prepare(`UPDATE oauth_grants SET last_used_at = ?
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
        AND (last_used_at IS NULL OR last_used_at <= ?)`).run(now, id, now, now - intervalMs).changes > 0;
  }
  revoke(id) {
    const share = this.db.prepare('DELETE FROM shares WHERE id = ? RETURNING id, expires_at').get(id);
    if (share) this.emit('revoke');
    return share;
  }
}
function parseScopes(value) {
  try {
    const scopes = JSON.parse(value);
    return Array.isArray(scopes) ? scopes.filter(scope => typeof scope === 'string') : [];
  } catch { return []; }
}
