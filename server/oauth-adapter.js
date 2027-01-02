import { errors as providerErrors } from 'oidc-provider';
import { hash } from './store.js';

function parse(payload) {
  try { return JSON.parse(payload); } catch { return undefined; }
}

class OAuthAdapter {
  constructor(store, model, { now = () => Date.now(), clientLifetimeMs } = {}) {
    this.store = store;
    this.model = model;
    this.now = now;
    this.clientLifetimeMs = clientLifetimeMs;
  }
  findRow(id) {
    return this.store.db.prepare('SELECT payload FROM oidc_models WHERE model = ? AND id_hash = ?').get(this.model, hash(String(id)));
  }
  restore(row, id) {
    if (!row) return undefined;
    const payload = parse(row.payload);
    if (!payload || typeof payload !== 'object') return undefined;
    if (id !== undefined && Object.hasOwn(payload, 'kind')) payload.jti = id;
    return payload;
  }
  async find(id) {
    if (typeof id !== 'string' || !id) return undefined;
    return this.restore(this.findRow(id), id);
  }
  async findByUid(uid) {
    if (typeof uid !== 'string' || !uid) return undefined;
    const row = this.store.db.prepare('SELECT payload FROM oidc_models WHERE model = ? AND uid_hash = ?').get(this.model, hash(uid));
    return this.restore(row);
  }
  async findByUserCode(userCode) {
    if (typeof userCode !== 'string' || !userCode) return undefined;
    const row = this.store.db.prepare('SELECT payload FROM oidc_models WHERE model = ? AND uid_hash = ?').get(this.model, hash(userCode));
    return this.restore(row);
  }
  async upsert(id, payload, expiresIn) {
    const stored = { ...payload };
    if (Object.hasOwn(stored, 'kind')) delete stored.jti;
    const now = this.now();
    const expiresAt = this.model === 'Client' && Number.isFinite(this.clientLifetimeMs)
      ? now + this.clientLifetimeMs
      : typeof expiresIn === 'number' ? now + expiresIn * 1000
        : typeof stored.exp === 'number' ? stored.exp * 1000 : null;
    const grantId = typeof payload.grantId === 'string' && payload.grantId ? hash(payload.grantId) : null;
    const uid = typeof payload.uid === 'string' && payload.uid ? hash(payload.uid)
      : typeof payload.userCode === 'string' && payload.userCode ? hash(payload.userCode) : null;
    this.store.db.prepare(`INSERT INTO oidc_models (model, id_hash, payload, expires_at, grant_id_hash, uid_hash)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(model, id_hash) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at,
        grant_id_hash = excluded.grant_id_hash, uid_hash = excluded.uid_hash`)
      .run(this.model, hash(String(id)), JSON.stringify(stored), expiresAt, grantId, uid);
  }
  async consume(id) {
    const key = String(id);
    const db = this.store.db;
    let consumed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.findRow(key);
      const payload = row ? parse(row.payload) : undefined;
      if (payload && typeof payload === 'object' && !payload.consumed) {
        payload.consumed = Math.floor(this.now() / 1000);
        db.prepare('UPDATE oidc_models SET payload = ? WHERE model = ? AND id_hash = ?')
          .run(JSON.stringify(payload), this.model, hash(key));
        consumed = true;
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    if (!consumed) {
      const row = this.findRow(key);
      if (!row) return false;
      const error = new providerErrors.InvalidGrant();
      error.error_description = 'grant source already consumed';
      throw error;
    }
    return true;
  }
  async destroy(id) {
    this.store.db.prepare('DELETE FROM oidc_models WHERE model = ? AND id_hash = ?').run(this.model, hash(String(id)));
  }
  async revokeByGrantId(grantId) {
    if (typeof grantId !== 'string' || !grantId) return;
    this.store.db.prepare('DELETE FROM oidc_models WHERE grant_id_hash = ?').run(hash(grantId));
  }
}

export function createOAuthAdapter(store, options = {}) {
  return model => new OAuthAdapter(store, model, options);
}
