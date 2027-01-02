import { resolveExpiration } from '../public/expiration.js';

export const MAX_LABEL_LENGTH = 100;
// Shared limits enforced for both admin routes and MCP tools so authenticated
// clients cannot create unbounded links. Active links are capped to bound eager
// token recovery in listShares; retained rows (active plus recently expired
// links kept for restoration) are capped to bound storage and listing work.
export const MAX_ACTIVE_SHARES = 100;
export const MAX_RETAINED_SHARES = 500;
export const IDENTIFY_RADIUS_METERS = 100;
export const DESTINATION_RADIUS_METERS = 500;
const expiredLinkRetentionMs = 24 * 60 * 60 * 1000;
const earthRadiusMeters = 6371000;
const radians = Math.PI / 180;

const distanceMeters = (a, b) => {
  const dLat = (b.latitude - a.latitude) * radians;
  const dLng = (b.longitude - a.longitude) * radians;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a.latitude * radians) * Math.cos(b.latitude * radians) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
};

const coordinate = (value, label, limit) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -limit || value > limit) {
    throw new ShareServiceError(`${label} must be a finite number between -${limit} and ${limit}.`);
  }
  return value;
};

const telemetryLocation = value => {
  if (!value || typeof value !== 'object') return null;
  const { latitude, longitude } = value;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
};

const numericId = id => typeof id === 'string' && /^\d+$/.test(id) ? BigInt(id) : null;
const compareVehicles = (a, b) => {
  const aNumeric = numericId(a.id), bNumeric = numericId(b.id);
  if (aNumeric !== null && bNumeric !== null && aNumeric !== bNumeric) return aNumeric < bNumeric ? -1 : 1;
  const aId = String(a.id), bId = String(b.id);
  return aId < bId ? -1 : aId > bId ? 1 : 0;
};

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
  const vehicleDetails = id => {
    if (!telemetry.cars.has(id)) return { id, name: `Tesla ${id}`, snapshot: null };
    const snapshot = telemetry.snapshot(id);
    return { id, name: snapshot.name || `Tesla ${id}`, snapshot };
  };
  const vehicleSummary = ({ id, name }) => ({ id, name });
  const vehicleName = id => vehicleDetails(id).name;
  const sortedCandidates = vehicles => vehicles.map(vehicleSummary).sort(compareVehicles);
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
      return [...telemetry.cars.keys()].map(id => vehicleSummary(vehicleDetails(id)));
    },
    identifyVehicle(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new ShareServiceError('Provide a location with numeric latitude and longitude.');
      }
      const latitude = coordinate(input.latitude, 'Latitude', 90);
      const longitude = coordinate(input.longitude, 'Longitude', 180);
      const hasDestinationLatitude = input.destinationLatitude !== undefined;
      const hasDestinationLongitude = input.destinationLongitude !== undefined;
      if (hasDestinationLatitude !== hasDestinationLongitude) {
        throw new ShareServiceError('Provide both destinationLatitude and destinationLongitude, or omit both.');
      }
      const destination = hasDestinationLatitude ? {
        latitude: coordinate(input.destinationLatitude, 'Destination latitude', 90),
        longitude: coordinate(input.destinationLongitude, 'Destination longitude', 180)
      } : null;

      const vehicles = [...telemetry.cars.keys()].map(vehicleDetails);
      const nearby = vehicles.filter(vehicle => {
        const location = telemetryLocation(vehicle.snapshot?.location);
        return location && distanceMeters({ latitude, longitude }, location) <= IDENTIFY_RADIUS_METERS;
      });
      if (nearby.length === 0) return { status: 'no_match', candidates: sortedCandidates(vehicles) };
      if (nearby.length === 1) return { status: 'matched', vehicle: vehicleSummary(nearby[0]) };
      if (destination) {
        const matched = nearby.filter(vehicle => {
          const location = telemetryLocation(vehicle.snapshot?.route?.location);
          return location && distanceMeters(destination, location) <= DESTINATION_RADIUS_METERS;
        });
        if (matched.length === 1) return { status: 'matched', vehicle: vehicleSummary(matched[0]) };
      }
      return { status: 'ambiguous', candidates: sortedCandidates(nearby) };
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
