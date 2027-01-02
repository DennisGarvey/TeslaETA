import { resolveExpiration } from '../public/expiration.js';

export const MAX_LABEL_LENGTH = 100;
// Shared limits enforced for both admin routes and MCP tools so authenticated
// clients cannot create unbounded links. Active links are capped to bound eager
// token recovery in listShares; retained rows (active plus recently expired
// links kept for restoration) are capped to bound storage and listing work.
export const MAX_ACTIVE_SHARES = 100;
export const MAX_RETAINED_SHARES = 500;
const expiredLinkRetentionMs = 24 * 60 * 60 * 1000;

export class ShareServiceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ShareServiceError';
    this.status = status;
  }
}

// Shared share operations for the admin routes and MCP tools. Callers must
// pass the application's existing Viewers instance and the same sharing-origin
// resolver used for public links.
export function createShareService({ store, telemetry, viewers, sharingOrigin }) {
  if (!store || !telemetry || !viewers || typeof sharingOrigin !== 'function') {
    throw new TypeError('store, telemetry, viewers, and sharingOrigin are required');
  }
  const vehicleName = id => {
    if (!telemetry.cars.has(id)) return `Tesla ${id}`;
    return telemetry.snapshot(id).name || `Tesla ${id}`;
  };
  const shareUrl = token => `${sharingOrigin()}/s/${token}`;
  const activeShareLimitError = () => new ShareServiceError(
    `The maximum of ${MAX_ACTIVE_SHARES} active sharing links has been reached. Revoke or wait for an existing link to expire before adding another.`,
    409
  );
  const retainedShareLimitError = () => new ShareServiceError(
    `The maximum of ${MAX_RETAINED_SHARES} retained sharing links has been reached. Wait for expired links to be pruned before creating another.`,
    409
  );
  const shareCounts = (now, rows = store.list()) => ({
    rows,
    active: rows.reduce((count, row) => count + (row.expires_at > now ? 1 : 0), 0)
  });
  return {
    vehicleName,
    listVehicles() {
      return [...telemetry.cars.keys()].map(id => ({ id, name: vehicleName(id) }));
    },
    createShare(input, now = Date.now()) {
      const { carId, label = '', durationMinutes, hours, expiresAt } = input || {};
      if (typeof carId !== 'string' || !telemetry.cars.has(carId) || typeof label !== 'string' || label.length > MAX_LABEL_LENGTH) {
        throw new ShareServiceError('Choose a vehicle. Link names must be 100 characters or fewer.');
      }
      let expiration;
      if (durationMinutes !== undefined) {
        if (typeof durationMinutes !== 'number' || !Number.isFinite(durationMinutes) || !Number.isInteger(durationMinutes)) {
          throw new ShareServiceError('Enter a whole number of minutes.');
        }
        expiration = { hours: durationMinutes / 60 };
      } else expiration = { hours, expiresAt };
      const { expiresAt: expiry, error } = resolveExpiration(expiration, now);
      if (error) throw new ShareServiceError(error);
      store.pruneExpired(now);
      const { rows, active } = shareCounts(now);
      if (active >= MAX_ACTIVE_SHARES) throw activeShareLimitError();
      if (rows.length >= MAX_RETAINED_SHARES) throw retainedShareLimitError();
      const share = store.create(carId, label.trim(), (expiry - now) / 3600000, now);
      return { ...share, carId, createdAt: now, url: shareUrl(share.token) };
    },
    listShares({ includeExpired = false, now = Date.now() } = {}) {
      const shares = [];
      for (const row of store.list()) {
        const active = row.expires_at > now;
        if (!active && (!includeExpired || row.expires_at <= now - expiredLinkRetentionMs)) continue;
        const recoverable = Boolean(row.recoverable);
        let token = null;
        if (active && recoverable) {
          try { token = store.recover(row.id, now); }
          catch { token = null; }
        }
        shares.push({
          ...row,
          recoverable,
          status: active ? 'active' : 'expired',
          viewers: viewers.count(row.id),
          vehicleName: vehicleName(row.car_id),
          ...(token ? { url: shareUrl(token) } : {})
        });
      }
      return shares;
    },
    getShareLink(id, now = Date.now()) {
      let token;
      try { token = store.recover(id, now); }
      catch { return null; }
      return token ? shareUrl(token) : null;
    },
    updateShareExpiration(id, input, now = Date.now()) {
      const { expiresAt, error } = resolveExpiration(input, now);
      if (error) throw new ShareServiceError(error);
      store.pruneExpired(now);
      const { rows, active } = shareCounts(now);
      const target = rows.find(row => row.id === id);
      if (target && target.expires_at <= now && active >= MAX_ACTIVE_SHARES) throw activeShareLimitError();
      const share = store.updateExpiration(id, expiresAt, now);
      return share ? { id: share.id, expiresAt: share.expires_at, restored: share.restored } : null;
    },
    revokeShare(id) {
      return store.revoke(id);
    }
  };
}
