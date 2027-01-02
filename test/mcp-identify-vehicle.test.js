import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Telemetry } from '../server/telemetry.js';
import { Viewers } from '../server/viewers.js';
import {
  createShareService,
  ShareServiceError,
  IDENTIFY_RADIUS_METERS,
  DESTINATION_RADIUS_METERS
} from '../server/share-service.js';

const base = { latitude: 37.7749, longitude: -122.4194 };
const earthRadiusMeters = 6371000;

function setup() {
  const store = new Store(':memory:');
  const telemetry = new Telemetry();
  const viewers = new Viewers();
  const shareService = createShareService({
    store, telemetry, viewers,
    sharingOrigin: () => 'https://admin.example.com'
  });
  return { store, telemetry, viewers, shareService };
}

function withSetup(callback) {
  const fixture = setup();
  try {
    return callback(fixture);
  } finally {
    fixture.store.db.close();
  }
}

function ingestText(telemetry, id, field, value, { retained = false, now = Date.now() } = {}) {
  telemetry.ingest(`teslamate/cars/${id}/${field}`, Buffer.from(value), retained, now);
}

function ingestLocation(telemetry, id, location, options) {
  telemetry.ingest(`teslamate/cars/${id}/location`, Buffer.from(JSON.stringify(location)), options?.retained ?? false, options?.now ?? Date.now());
}

function ingestRoute(telemetry, id, location, { destination = 'Destination', retained = false, now = Date.now() } = {}) {
  telemetry.ingest(
    `teslamate/cars/${id}/active_route`,
    Buffer.from(JSON.stringify({ location, destination, minutes_to_arrival: 12, miles_to_arrival: 4.2 })),
    retained,
    now
  );
}

function offset(northMeters, eastMeters = 0, origin = base) {
  const latitude = origin.latitude + (northMeters / earthRadiusMeters) * (180 / Math.PI);
  const longitude = origin.longitude
    + (eastMeters / (earthRadiusMeters * Math.cos(origin.latitude * Math.PI / 180))) * (180 / Math.PI);
  return { latitude, longitude };
}

test('identifyVehicle radius constants are exported', () => {
  assert.equal(IDENTIFY_RADIUS_METERS, 100);
  assert.equal(DESTINATION_RADIUS_METERS, 500);
});

test('a unique nearby vehicle matches in every state and regardless of destination', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '1', 'display_name', 'Roadster');
    ingestLocation(telemetry, '1', base);
    ingestRoute(telemetry, '1', offset(5000), { destination: 'Elsewhere' });
    for (const state of ['driving', 'parked', 'asleep', 'offline', 'online']) {
      ingestText(telemetry, '1', 'state', state);
      assert.deepEqual(
        shareService.identifyVehicle(base),
        { status: 'matched', vehicle: { id: '1', name: 'Roadster' } },
        state
      );
      assert.deepEqual(
        shareService.identifyVehicle({ ...base, destinationLatitude: base.latitude, destinationLongitude: base.longitude }),
        { status: 'matched', vehicle: { id: '1', name: 'Roadster' } },
        `${state} with destination`
      );
    }
  });
});

test('a stale or retained telemetry location still identifies a nearby vehicle', () => {
  withSetup(({ telemetry, shareService }) => {
    telemetry.connected = true;
    ingestText(telemetry, '1', 'display_name', 'Roadster');
    ingestLocation(telemetry, '1', base, { now: Date.now() - 3600000 });
    assert.equal(telemetry.snapshot('1').locationFresh, false);
    assert.deepEqual(shareService.identifyVehicle(base), { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });

    ingestLocation(telemetry, '1', base, { retained: true });
    assert.equal(telemetry.snapshot('1').locationFresh, false);
    assert.deepEqual(shareService.identifyVehicle(base), { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });
  });
});

test('a vehicle with no location cannot match and returns all known vehicles as candidates', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '1', 'display_name', 'Roadster');
    ingestText(telemetry, '1', 'state', 'parked');
    assert.deepEqual(
      shareService.identifyVehicle(base),
      { status: 'no_match', candidates: [{ id: '1', name: 'Roadster' }] }
    );
    assert.deepEqual(
      shareService.identifyVehicle({ ...base, destinationLatitude: base.latitude, destinationLongitude: base.longitude }),
      { status: 'no_match', candidates: [{ id: '1', name: 'Roadster' }] }
    );

    ingestLocation(telemetry, '2', offset(500));
    assert.deepEqual(
      shareService.identifyVehicle(base),
      { status: 'no_match', candidates: [{ id: '1', name: 'Roadster' }, { id: '2', name: 'Tesla 2' }] }
    );
  });
});

test('no configured vehicles returns no_match with an empty candidate list', () => {
  withSetup(({ shareService }) => {
    assert.deepEqual(shareService.identifyVehicle(base), { status: 'no_match', candidates: [] });
    assert.deepEqual(
      shareService.identifyVehicle({ ...base, destinationLatitude: offset(500).latitude, destinationLongitude: offset(500).longitude }),
      { status: 'no_match', candidates: [] }
    );
    assert.deepEqual(shareService.identifyVehicle({ latitude: -90, longitude: 180 }), { status: 'no_match', candidates: [] });
    assert.deepEqual(shareService.identifyVehicle({ latitude: 90, longitude: -180 }), { status: 'no_match', candidates: [] });
  });
});

test('the 100m location radius includes nearby points and excludes points outside it', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '1', 'display_name', 'Roadster');
    ingestLocation(telemetry, '1', offset(99));
    assert.deepEqual(shareService.identifyVehicle(base), { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });

    ingestLocation(telemetry, '1', base);
    assert.deepEqual(shareService.identifyVehicle(base), { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });

    ingestLocation(telemetry, '1', offset(101));
    assert.deepEqual(
      shareService.identifyVehicle(base),
      { status: 'no_match', candidates: [{ id: '1', name: 'Roadster' }] }
    );

    ingestLocation(telemetry, '1', offset(-101));
    assert.deepEqual(
      shareService.identifyVehicle(base),
      { status: 'no_match', candidates: [{ id: '1', name: 'Roadster' }] }
    );
  });

  withSetup(({ telemetry, shareService }) => {
    const southernWestern = { latitude: -33.8688, longitude: -151.2093 };
    ingestText(telemetry, '9', 'display_name', 'Southern');
    ingestLocation(telemetry, '9', offset(95, 0, southernWestern));
    assert.deepEqual(shareService.identifyVehicle(southernWestern), { status: 'matched', vehicle: { id: '9', name: 'Southern' } });

    ingestLocation(telemetry, '9', offset(-105, 0, southernWestern));
    assert.deepEqual(
      shareService.identifyVehicle(southernWestern),
      { status: 'no_match', candidates: [{ id: '9', name: 'Southern' }] }
    );
  });
});

test('multiple nearby vehicles without a destination are ambiguous with all nearby candidates sorted', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '10', 'display_name', 'Ten');
    ingestText(telemetry, '2', 'display_name', 'Two');
    ingestText(telemetry, '1', 'display_name', 'One');
    ingestText(telemetry, '3', 'display_name', 'Far');
    ingestLocation(telemetry, '10', offset(20));
    ingestLocation(telemetry, '2', offset(5, 10));
    ingestLocation(telemetry, '1', base);
    ingestLocation(telemetry, '3', offset(500));

    const expected = {
      status: 'ambiguous',
      candidates: [
        { id: '1', name: 'One' },
        { id: '2', name: 'Two' },
        { id: '10', name: 'Ten' }
      ]
    };
    assert.deepEqual(shareService.identifyVehicle(base), expected);
    assert.deepEqual(shareService.identifyVehicle(base), expected);
  });
});

test('a unique destination match selects among multiple nearby vehicles even with stale or retained route telemetry', () => {
  withSetup(({ telemetry, shareService }) => {
    telemetry.connected = true;
    const now = Date.now();
    const destination = offset(5);
    ingestText(telemetry, '1', 'display_name', 'Near Route');
    ingestText(telemetry, '2', 'display_name', 'Far Route');
    ingestLocation(telemetry, '1', base, { now });
    ingestLocation(telemetry, '2', offset(20), { now });
    ingestRoute(telemetry, '1', offset(300), { destination: 'Selected', now: now - 600000 });
    ingestRoute(telemetry, '2', offset(600), { destination: 'Ignored', retained: true });

    assert.equal(telemetry.snapshot('1').locationFresh, true);
    assert.equal(telemetry.snapshot('1').routeFresh, false);
    assert.equal(telemetry.snapshot('2').routeFresh, false);

    assert.deepEqual(
      shareService.identifyVehicle({
        ...base,
        destinationLatitude: destination.latitude,
        destinationLongitude: destination.longitude
      }),
      { status: 'matched', vehicle: { id: '1', name: 'Near Route' } }
    );
  });
});

test('a nonmatching destination keeps nearby vehicles ambiguous and returns all of them', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '1', 'display_name', 'One');
    ingestText(telemetry, '2', 'display_name', 'Two');
    ingestLocation(telemetry, '1', base);
    ingestLocation(telemetry, '2', offset(30));
    ingestRoute(telemetry, '1', offset(900), { destination: 'Far' });

    assert.deepEqual(
      shareService.identifyVehicle({ ...base, destinationLatitude: base.latitude, destinationLongitude: base.longitude }),
      {
        status: 'ambiguous',
        candidates: [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }]
      }
    );
  });
});

test('multiple destination matches remain ambiguous and return every nearby vehicle sorted', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '20', 'display_name', 'Twenty');
    ingestText(telemetry, '3', 'display_name', 'Three');
    ingestText(telemetry, '1', 'display_name', 'One');
    ingestLocation(telemetry, '20', base);
    ingestLocation(telemetry, '3', offset(10));
    ingestLocation(telemetry, '1', offset(20));
    ingestRoute(telemetry, '20', offset(100), { destination: 'First Match' });
    ingestRoute(telemetry, '1', offset(450), { destination: 'Second Match' });
    ingestRoute(telemetry, '3', offset(800), { destination: 'No Match' });

    assert.deepEqual(
      shareService.identifyVehicle({ ...base, destinationLatitude: base.latitude, destinationLongitude: base.longitude }),
      {
        status: 'ambiguous',
        candidates: [
          { id: '1', name: 'One' },
          { id: '3', name: 'Three' },
          { id: '20', name: 'Twenty' }
        ]
      }
    );
  });
});

test('destinations beyond 500m do not select a vehicle', () => {
  withSetup(({ telemetry, shareService }) => {
    ingestText(telemetry, '1', 'display_name', 'One');
    ingestText(telemetry, '2', 'display_name', 'Two');
    ingestLocation(telemetry, '1', base);
    ingestLocation(telemetry, '2', offset(20));
    const query = { ...base, destinationLatitude: base.latitude, destinationLongitude: base.longitude };

    ingestRoute(telemetry, '1', offset(501), { destination: 'Just Outside' });
    assert.deepEqual(
      shareService.identifyVehicle(query),
      { status: 'ambiguous', candidates: [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }] }
    );

    ingestRoute(telemetry, '1', offset(499), { destination: 'Inside' });
    assert.deepEqual(shareService.identifyVehicle(query), { status: 'matched', vehicle: { id: '1', name: 'One' } });

    ingestRoute(telemetry, '1', offset(520), { destination: 'Outside Again' });
    ingestRoute(telemetry, '2', offset(600), { destination: 'Also Outside' });
    assert.deepEqual(
      shareService.identifyVehicle(query),
      { status: 'ambiguous', candidates: [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }] }
    );
  });
});

test('candidate names follow listVehicles and ordering is numeric ascending with lexical ties', () => {
  withSetup(({ telemetry, shareService }) => {
    for (const id of ['10', '2', '02', '010', '1']) {
      ingestText(telemetry, id, 'state', 'parked');
    }
    ingestText(telemetry, '1', 'display_name', 'Alpha');
    ingestText(telemetry, '010', 'display_name', 'Beta');

    const expected = [
      { id: '1', name: 'Alpha' },
      { id: '02', name: 'Tesla 02' },
      { id: '2', name: 'Tesla 2' },
      { id: '010', name: 'Beta' },
      { id: '10', name: 'Tesla 10' }
    ];
    const listedNames = new Map(shareService.listVehicles().map(vehicle => [vehicle.id, vehicle.name]));
    for (const candidate of expected) assert.equal(candidate.name, listedNames.get(candidate.id));

    const result = shareService.identifyVehicle(base);
    assert.deepEqual(result, { status: 'no_match', candidates: expected });
    assert.deepEqual(shareService.identifyVehicle(base), result);
  });
});

test('identifyVehicle rejects malformed coordinates and partial destinations without mutating state', () => {
  withSetup(({ store, telemetry, shareService }) => {
    ingestText(telemetry, '1', 'display_name', 'Roadster');
    ingestText(telemetry, '1', 'vin', '5YJ3E1EA7KF000001');
    ingestText(telemetry, '1', 'state', 'driving');
    ingestLocation(telemetry, '1', base);
    ingestRoute(telemetry, '1', base, { destination: 'Destination' });
    const share = shareService.createShare({ carId: '1', label: 'Trip', durationMinutes: 60 }, 1_700_000_000_000);
    const beforeTelemetry = [...telemetry.cars.keys()].map(id => telemetry.snapshot(id));
    const beforeShares = store.list();
    const beforeVehicles = shareService.listVehicles();

    const assertInvalid = (input, pattern) => {
      assert.throws(
        () => shareService.identifyVehicle(input),
        error => error instanceof ShareServiceError && error.status === 400 && pattern.test(error.message),
        String(input)
      );
    };
    const malformed = /Provide a location/;
    const latitudeError = /Latitude must be a finite number between -90 and 90/;
    const longitudeError = /Longitude must be a finite number between -180 and 180/;
    const destinationLatitudeError = /Destination latitude must be a finite number between -90 and 90/;
    const destinationLongitudeError = /Destination longitude must be a finite number between -180 and 180/;
    const partialDestination = /Provide both destinationLatitude and destinationLongitude/;

    for (const input of [undefined, null, [], 'location', 42, true]) assertInvalid(input, malformed);
    assertInvalid({}, latitudeError);

    for (const latitude of ['37.7749', true, false, null, NaN, Infinity, -Infinity, -90.0001, 90.0001, {}, []]) {
      assertInvalid({ latitude, longitude: base.longitude }, latitudeError);
    }
    for (const longitude of ['-122.4194', true, false, null, NaN, Infinity, -Infinity, -180.0001, 180.0001, {}, []]) {
      assertInvalid({ latitude: base.latitude, longitude }, longitudeError);
    }
    assertInvalid({ longitude: base.longitude }, latitudeError);
    assertInvalid({ latitude: base.latitude }, longitudeError);

    for (const input of [
      { destinationLatitude: base.latitude },
      { destinationLongitude: base.longitude },
      { destinationLatitude: base.latitude, destinationLongitude: undefined },
      { destinationLatitude: undefined, destinationLongitude: base.longitude }
    ]) {
      assertInvalid({ ...base, ...input }, partialDestination);
    }
    for (const destinationLatitude of ['37.7749', true, null, NaN, Infinity, -90.1, 90.1]) {
      assertInvalid({ ...base, destinationLatitude, destinationLongitude: base.longitude }, destinationLatitudeError);
    }
    for (const destinationLongitude of ['-122.4194', true, null, NaN, Infinity, -180.1, 180.1]) {
      assertInvalid({ ...base, destinationLatitude: base.latitude, destinationLongitude }, destinationLongitudeError);
    }

    assert.deepEqual([...telemetry.cars.keys()].map(id => telemetry.snapshot(id)), beforeTelemetry);
    assert.deepEqual(store.list(), beforeShares);
    assert.deepEqual(shareService.listVehicles(), beforeVehicles);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].id, share.id);
    assert.deepEqual(shareService.identifyVehicle(base), { status: 'matched', vehicle: { id: '1', name: 'Roadster' } });
  });
});

test('identifyVehicle outputs only IDs and names with no leaked VIN, coordinates, state, route, or destination data', () => {
  withSetup(({ telemetry, shareService }) => {
    const routeLocation = offset(100);
    ingestText(telemetry, '1', 'display_name', 'Alpha');
    ingestText(telemetry, '1', 'vin', '5YJ3E1EA7KF000001');
    ingestText(telemetry, '1', 'state', 'driving');
    ingestLocation(telemetry, '1', base);
    ingestRoute(telemetry, '1', routeLocation, { destination: 'Secret Destination' });

    const matched = shareService.identifyVehicle(base);
    assert.deepEqual(matched, { status: 'matched', vehicle: { id: '1', name: 'Alpha' } });
    assert.deepEqual(Object.keys(matched).sort(), ['status', 'vehicle']);
    assert.deepEqual(Object.keys(matched.vehicle).sort(), ['id', 'name']);

    ingestText(telemetry, '2', 'display_name', 'Beta');
    ingestText(telemetry, '2', 'vin', '5YJ3E1EA7KF000002');
    ingestText(telemetry, '2', 'state', 'parked');
    ingestLocation(telemetry, '2', offset(20));

    const ambiguous = shareService.identifyVehicle(base);
    assert.deepEqual(
      ambiguous,
      { status: 'ambiguous', candidates: [{ id: '1', name: 'Alpha' }, { id: '2', name: 'Beta' }] }
    );
    assert.deepEqual(Object.keys(ambiguous).sort(), ['candidates', 'status']);
    for (const candidate of ambiguous.candidates) assert.deepEqual(Object.keys(candidate).sort(), ['id', 'name']);

    const away = offset(2000);
    const noMatch = shareService.identifyVehicle(away);
    assert.deepEqual(
      noMatch,
      { status: 'no_match', candidates: [{ id: '1', name: 'Alpha' }, { id: '2', name: 'Beta' }] }
    );
    assert.deepEqual(Object.keys(noMatch).sort(), ['candidates', 'status']);
    for (const candidate of noMatch.candidates) assert.deepEqual(Object.keys(candidate).sort(), ['id', 'name']);

    const forbidden = [
      '5YJ3E1EA7KF000001',
      '5YJ3E1EA7KF000002',
      String(base.latitude), String(base.longitude),
      String(routeLocation.latitude), String(routeLocation.longitude),
      String(away.latitude), String(away.longitude),
      'Secret Destination',
      'driving',
      'parked',
      'vin',
      'state',
      'location',
      'route',
      'destination',
      'distance',
      'confidence'
    ];
    for (const result of [matched, ambiguous, noMatch]) {
      const serialized = JSON.stringify(result);
      for (const value of forbidden) assert.ok(!serialized.includes(value), `unexpected ${value} in ${serialized}`);
    }
  });
});
