import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { Viewers } from '../server/viewers.js';
import {
  createShareService,
  ShareServiceError,
  MAX_ACTIVE_SHARES,
  MAX_RETAINED_SHARES
} from '../server/share-service.js';

function setup({ savedOrigin } = {}) {
  const store = new Store(':memory:'), telemetry = new Telemetry(), viewers = new Viewers();
  if (savedOrigin) store.saveSharingOrigin(savedOrigin);
  telemetry.ingest('teslamate/cars/1/display_name', Buffer.from('Roadster'));
  telemetry.ingest('teslamate/cars/1/vin', Buffer.from('5YJ3E1EA7KF000001'));
  telemetry.ingest('teslamate/cars/1/location', Buffer.from('{"latitude":40.7128,"longitude":-74.006}'));
  telemetry.ingest('teslamate/cars/2/vin', Buffer.from('5YJ3E1EA7KF000002'));
  const shareService = createShareService({
    store, telemetry, viewers,
    sharingOrigin: () => store.sharingOrigin() || 'https://admin.example.com'
  });
  return { store, telemetry, viewers, shareService };
}

test('listVehicles returns only IDs and display names, using the generic name when absent', () => {
  const { store, shareService } = setup();
  try {
    const vehicles = shareService.listVehicles();
    assert.deepEqual(vehicles, [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }]);
    const serialized = JSON.stringify(vehicles);
    for (const forbidden of ['5YJ3E1EA7KF000001', '5YJ3E1EA7KF000002', '40.7128', '-74.006', 'location', 'vin']) {
      assert.ok(!serialized.includes(forbidden), `unexpected vehicle data: ${forbidden}`);
    }
  } finally { store.db.close(); }
});

test('createShare validates vehicles, labels and expirations and builds URLs from the sharing origin', () => {
  const { store, shareService } = setup();
  const now = 1_700_000_000_000;
  try {
    assert.throws(() => shareService.createShare({ carId: '9', label: 'Trip', hours: 1 }, now), error => error instanceof ShareServiceError && error.status === 400 && /Choose a vehicle/.test(error.message));
    assert.throws(() => shareService.createShare({ carId: '', label: 'Trip', hours: 1 }, now), ShareServiceError);
    assert.throws(() => shareService.createShare({ carId: '1', label: 'x'.repeat(101), hours: 1 }, now), /100 characters/);
    assert.throws(() => shareService.createShare({ carId: '1', label: 42, hours: 1 }, now), ShareServiceError);
    for (const input of [
      { durationMinutes: 0 }, { durationMinutes: -1 }, { durationMinutes: 10081 },
      { hours: 0 }, { hours: -1 }, { hours: 169 }, { expiresAt: now - 1 }, { expiresAt: now + 8 * 86400000 }
    ]) {
      assert.throws(() => shareService.createShare({ carId: '1', ...input }, now), ShareServiceError, JSON.stringify(input));
    }
    assert.equal(store.list().length, 0);

    const share = shareService.createShare({ carId: '1', label: '  Trip  ', hours: 1 }, now);
    assert.equal(share.label, 'Trip');
    assert.equal(share.carId, '1');
    assert.equal(share.createdAt, now);
    assert.equal(share.expiresAt, now + 3600000);
    assert.equal(share.url, `https://admin.example.com/s/${share.token}`);
    assert.equal(store.recover(share.id, now), share.token);

    const minute = shareService.createShare({ carId: '1', durationMinutes: 1 }, now);
    assert.equal(minute.expiresAt, now + 60000);
    const week = shareService.createShare({ carId: '1', durationMinutes: 10080 }, now);
    assert.equal(week.expiresAt, now + 7 * 86400000);

    store.saveSharingOrigin('https://share.example.com');
    const savedOrigin = shareService.createShare({ carId: '1', durationMinutes: 240 }, now);
    assert.equal(savedOrigin.expiresAt, now + 4 * 3600000);
    assert.equal(savedOrigin.url, `https://share.example.com/s/${savedOrigin.token}`);
    assert.equal(shareService.getShareLink(savedOrigin.id, now), savedOrigin.url);
  } finally { store.db.close(); }
});

test('createShare requires whole-number durationMinutes without coercing types', () => {
  const { store, shareService } = setup();
  const now = 1_700_000_000_000;
  try {
    for (const durationMinutes of [true, false, '60', null, {}, [], 1.5, NaN, Infinity, -Infinity]) {
      assert.throws(
        () => shareService.createShare({ carId: '1', durationMinutes }, now),
        error => error instanceof ShareServiceError && error.status === 400 && /whole number of minutes/.test(error.message),
        JSON.stringify(durationMinutes)
      );
    }
    for (const [durationMinutes, pattern] of [[0, /at least 1 minute/], [-1, /at least 1 minute/], [10081, /7 days/]]) {
      assert.throws(
        () => shareService.createShare({ carId: '1', durationMinutes }, now),
        error => error instanceof ShareServiceError && error.status === 400 && pattern.test(error.message),
        JSON.stringify(durationMinutes)
      );
    }
    assert.equal(store.list().length, 0);
  } finally { store.db.close(); }
});

test('listShares isolates corrupt link recovery failures and keeps good links', () => {
  const { store, shareService } = setup();
  const now = Date.now();
  try {
    const good = shareService.createShare({ carId: '1', label: 'Good', durationMinutes: 60 }, now);
    const corrupt = shareService.createShare({ carId: '1', label: 'Corrupt', durationMinutes: 60 }, now);
    store.db.prepare('UPDATE shares SET encrypted_token = ? WHERE id = ?').run(Buffer.alloc(71, 7).toString('base64'), corrupt.id);
    assert.throws(() => store.recover(corrupt.id, now));

    const shares = shareService.listShares({ now });
    const goodRow = shares.find(share => share.id === good.id);
    const corruptRow = shares.find(share => share.id === corrupt.id);
    assert.equal(goodRow.url, good.url);
    assert.equal(corruptRow.recoverable, true);
    assert.equal(Object.hasOwn(corruptRow, 'url'), false);
    assert.ok(!JSON.stringify(shares).includes(corrupt.token));
  } finally { store.db.close(); }
});

test('listShares defaults to active links, omits URLs for unavailable links, and counts current viewer tabs', () => {
  const { store, viewers, shareService } = setup();
  const now = Date.now();
  let leaveOne, leaveTwo, leaveLegacy;
  try {
    const active = shareService.createShare({ carId: '1', label: 'Active', durationMinutes: 60 }, now);
    const legacy = store.create('1', 'Legacy', 1, now);
    store.db.prepare('UPDATE shares SET encrypted_token = NULL WHERE id = ?').run(legacy.id);
    const recent = store.create('1', 'Recent', 1, now - 2 * 3600000);
    const old = store.create('1', 'Old', 1, now - 26 * 3600000);
    leaveOne = viewers.join(active.id);
    leaveTwo = viewers.join(active.id);
    leaveLegacy = viewers.join(legacy.id);

    const current = shareService.listShares({ now });
    assert.deepEqual(current.map(share => share.id).sort(), [active.id, legacy.id].sort());
    const activeRow = current.find(share => share.id === active.id);
    assert.equal(activeRow.status, 'active');
    assert.equal(activeRow.recoverable, true);
    assert.equal(activeRow.viewers, 2);
    assert.equal(activeRow.vehicleName, 'Roadster');
    assert.equal(activeRow.url, active.url);
    const legacyRow = current.find(share => share.id === legacy.id);
    assert.equal(legacyRow.status, 'active');
    assert.equal(legacyRow.recoverable, false);
    assert.equal(legacyRow.viewers, 1);
    assert.equal(Object.hasOwn(legacyRow, 'url'), false);
    assert.ok(!JSON.stringify(current).includes('token_hash'));
    assert.ok(!JSON.stringify(current).includes('encrypted_token'));

    const withExpired = shareService.listShares({ includeExpired: true, now });
    assert.deepEqual(withExpired.map(share => share.id).sort(), [active.id, legacy.id, recent.id].sort());
    assert.ok(!withExpired.some(share => share.id === old.id));
    const recentRow = withExpired.find(share => share.id === recent.id);
    assert.equal(recentRow.status, 'expired');
    assert.equal(Object.hasOwn(recentRow, 'url'), false);
    assert.ok(!JSON.stringify(withExpired).includes(recent.token));

    leaveOne(); leaveOne = null;
    assert.equal(viewers.count(active.id), 1);
    assert.equal(shareService.listShares({ now }).find(share => share.id === active.id).viewers, 1);
  } finally {
    leaveOne?.(); leaveTwo?.(); leaveLegacy?.();
    store.db.close();
  }
});

test('createShare caps active links at the exact boundary and frees capacity on revoke or expiry', () => {
  const { store, shareService } = setup();
  const now = 1_700_000_000_000;
  try {
    assert.equal(MAX_ACTIVE_SHARES, 100);
    const created = [];
    for (let i = 0; i < MAX_ACTIVE_SHARES; i++) {
      created.push(shareService.createShare({ carId: '1', label: `Active ${i}`, durationMinutes: 60 }, now));
    }
    assert.equal(created.length, MAX_ACTIVE_SHARES);
    assert.equal(store.list().length, MAX_ACTIVE_SHARES);

    let capError;
    try { shareService.createShare({ carId: '1', label: 'Over cap', durationMinutes: 60 }, now); }
    catch (error) { capError = error; }
    assert.ok(capError instanceof ShareServiceError);
    assert.equal(capError.status, 409);
    assert.match(capError.message, /maximum of 100 active/i);
    assert.equal(store.list().length, MAX_ACTIVE_SHARES);

    assert.ok(shareService.revokeShare(created[0].id));
    const replacement = shareService.createShare({ carId: '1', label: 'Replacement', durationMinutes: 60 }, now);
    assert.equal(store.list().length, MAX_ACTIVE_SHARES);
    assert.throws(
      () => shareService.createShare({ carId: '1', label: 'Over cap again', durationMinutes: 60 }, now),
      error => error instanceof ShareServiceError && error.status === 409 && /maximum of 100 active/i.test(error.message)
    );

    const afterExpiry = shareService.createShare({ carId: '1', label: 'After expiry', durationMinutes: 60 }, now + 2 * 3600000);
    assert.ok(afterExpiry.id);
    assert.equal(shareService.listShares({ now: now + 2 * 3600000 }).length, 1);
    assert.equal(store.list().length, MAX_ACTIVE_SHARES + 1);
  } finally { store.db.close(); }
});

test('createShare caps retained rows including recently expired links and prunes old rows first', () => {
  const { store, shareService } = setup();
  const now = 1_700_000_000_000;
  try {
    assert.equal(MAX_RETAINED_SHARES, 500);
    const activeSeeds = 49;
    for (let i = 0; i < activeSeeds; i++) {
      shareService.createShare({ carId: '1', label: `Active ${i}`, durationMinutes: 60 }, now);
    }
    for (let i = 0; i < MAX_RETAINED_SHARES - activeSeeds - 1; i++) {
      store.create('1', `Recent expired ${i}`, 1, now - 2 * 3600000);
    }
    assert.equal(store.list().length, MAX_RETAINED_SHARES - 1);

    const boundary = shareService.createShare({ carId: '1', label: 'Boundary', durationMinutes: 60 }, now);
    assert.ok(boundary.id);
    assert.equal(store.list().length, MAX_RETAINED_SHARES);

    assert.throws(
      () => shareService.createShare({ carId: '1', label: 'Over retained', durationMinutes: 60 }, now),
      error => error instanceof ShareServiceError && error.status === 409 && /maximum of 500 retained/i.test(error.message)
    );
    assert.equal(store.list().length, MAX_RETAINED_SHARES);

    // Advancing past the 24h retention cutoff prunes old expired rows before
    // checking capacity, so creation succeeds again.
    const later = now + 24 * 3600000;
    const afterPrune = shareService.createShare({ carId: '1', label: 'After prune', durationMinutes: 60 }, later);
    assert.ok(afterPrune.id);
    assert.equal(store.list().length, activeSeeds + 2);
  } finally { store.db.close(); }
});

test('updateShareExpiration cannot restore an expired link past the active cap', () => {
  const { store, shareService } = setup();
  const now = 1_700_000_000_000;
  try {
    const active = [];
    for (let i = 0; i < MAX_ACTIVE_SHARES; i++) {
      active.push(shareService.createShare({ carId: '1', label: `Active ${i}`, durationMinutes: 60 }, now));
    }
    const expired = store.create('1', 'Expired recent', 1, now - 2 * 3600000);
    assert.throws(
      () => shareService.updateShareExpiration(expired.id, { hours: 1 }, now),
      error => error instanceof ShareServiceError && error.status === 409 && /maximum of 100 active/i.test(error.message)
    );
    assert.equal(shareService.listShares({ includeExpired: true, now }).find(row => row.id === expired.id).status, 'expired');

    assert.ok(shareService.revokeShare(active[0].id));
    const restored = shareService.updateShareExpiration(expired.id, { hours: 1 }, now);
    assert.equal(restored.restored, true);
    assert.equal(shareService.listShares({ now }).length, MAX_ACTIVE_SHARES);
  } finally { store.db.close(); }
});

test('shared expiration, link, and revoke operations reuse Store behavior', () => {
  const { store, shareService } = setup();
  const now = Date.now();
  try {
    const share = shareService.createShare({ carId: '1', durationMinutes: 60 }, now);
    assert.throws(() => shareService.updateShareExpiration(share.id, { hours: 169 }, now), /7 days/);
    const updated = shareService.updateShareExpiration(share.id, { hours: 2 }, now);
    assert.equal(updated.id, share.id);
    assert.equal(updated.expiresAt, Math.round(now + 2 * 3600000));
    assert.equal(updated.restored, false);
    assert.equal(shareService.updateShareExpiration('missing', { hours: 1 }, now), null);
    assert.ok(shareService.revokeShare(share.id));
    assert.equal(shareService.getShareLink(share.id, now), null);
    assert.equal(store.list().length, 0);
  } finally { store.db.close(); }
});
