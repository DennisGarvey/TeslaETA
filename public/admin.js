import { followFleetLocations, safeFitPadding } from '/assets/map-follow.js';
import { createVectorMap, vectorMarker, vectorMapEnabled } from '/assets/vector-map.js';
import { resolveExpiration } from '/assets/expiration.js';
import { checkForUpdates } from '/assets/updates.js';
const $ = id => document.getElementById(id);
const vector = vectorMapEnabled();
let displayedShareId = null;
let mqttTransport = 'mqtt';
let updateChecked = false;
const shareUrls = new Map();
const fleetMarkers = new Map();
const fleetMarkerStyles = new Map();
let fleetMap, fleetTracking, latestCars = [];
let carOptionsKey = '', fleetRowsKey = '';
let mcpEnabled = false, mcpConfigUrl = '', mcpGrants = [], mcpLoaded = false, mcpLoading = false, mcpSeq = 0, mcpConfirmingId = null, mcpRevokingId = null, mcpRenderedKey = null, mcpMessageIsError = false;
const mcpScopeLabels = new Map([
  ['vehicles:read', 'View vehicles'],
  ['shares:read', 'View sharing links'],
  ['shares:create', 'Create sharing links']
]);
const MCP_REVOKE_TIMEOUT_MS = 15000;
const fleetArrow = heading => L.divIcon({ className: 'vehicle-marker fleet-arrow', iconSize: [46, 46], iconAnchor: [23, 23], html: `<svg width="46" height="46" viewBox="0 0 46 46" style="transform:rotate(${Number(heading) || 0}deg)"><path d="M23 3L40 41L23 32L6 41Z" fill="#e82127" stroke="white" stroke-width="3" stroke-linejoin="round"/></svg>` });
const fleetNumber = number => L.divIcon({ className: 'fleet-icon', iconSize: [30, 30], iconAnchor: [15, 15], html: `<span>${number}</span>` });
const shareIcon = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3m0 0 4 4m-4-4L8 7M5 11v9h14v-9"/></svg>';
$('share').innerHTML = shareIcon;
function expirationPicker(container, expiresAt) {
  container.innerHTML = '<label>Expiration<select class="expiration-mode"><option value="1">1 hour</option><option value="4" selected>4 hours</option><option value="12">12 hours</option><option value="24">1 day</option><option value="168">7 days</option><option value="custom">Custom duration</option><option value="date">Specific date and time</option></select></label><div class="duration-fields" hidden><input class="duration-value" type="number" inputmode="numeric" min="1" placeholder="Duration" aria-label="Duration" step="1"><select class="duration-unit" aria-label="Duration unit"><option value="minutes">Minutes</option><option value="hours">Hours</option><option value="days">Days</option></select></div><div class="expiration-date-field" hidden><input class="expiration-date" type="datetime-local" aria-label="End time"></div><p class="expiration-summary muted"></p>';
  const mode = container.querySelector('.expiration-mode'), duration = container.querySelector('.duration-value');
  const unit = container.querySelector('.duration-unit'), date = container.querySelector('.expiration-date');
  const localDate = timestamp => {
    const value = new Date(timestamp);
    return new Date(timestamp - value.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  };
  date.value = localDate(expiresAt ?? Date.now() + 4 * 3600000);
  if (expiresAt) mode.value = 'date';
  const read = () => mode.value === 'date' ? { expiresAt: new Date(date.value).getTime() } : {
    hours: mode.value === 'custom' ? Number(duration.value) * ({ minutes: 1 / 60, hours: 1, days: 24 }[unit.value]) : Number(mode.value)
  };
  function update() {
    const custom = mode.value === 'custom', specific = mode.value === 'date';
    container.querySelector('.duration-fields').hidden = !custom;
    container.querySelector('.expiration-date-field').hidden = !specific;
    duration.disabled = !custom; unit.disabled = !custom; date.disabled = !specific;
    duration.required = custom; date.required = specific;
    duration.max = { minutes: 10080, hours: 168, days: 7 }[unit.value];
    const value = read(), end = value.expiresAt ?? Date.now() + value.hours * 3600000;
    const remainingMinutes = Math.max(0, Math.ceil((end - Date.now()) / 60000));
    const parts = [];
    let minutes = remainingMinutes;
    for (const [unitMinutes, name] of [[1440, 'day'], [60, 'hour'], [1, 'minute']]) {
      const value = Math.floor(minutes / unitMinutes); minutes %= unitMinutes;
      if (value) parts.push(`${value} ${name}${value === 1 ? '' : 's'}`);
    }
    const remaining = end <= Date.now() ? 'in the past' : `in ${parts.join(' ') || 'less than a minute'}`;
    container.querySelector('.expiration-summary').textContent = custom && !duration.value ? '' : Number.isFinite(end) ? `Ends ${new Date(end).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${specific ? ` · ${remaining}` : ''}` : 'Choose an end time.';
  }
  container.oninput = update;
  container.onchange = update;
  update();
  return { read, update, validate: () => resolveExpiration(read()).error };
}
const createExpiration = expirationPicker($('expiration-control'));
let editExpiration, editingShareId;
$('cancel-expiration').onclick = () => $('edit-expiration').close();
$('edit-expiration-form').onsubmit = async event => {
  event.preventDefault();
  const error = editExpiration.validate();
  $('edit-expiration-message').textContent = error || '';
  if (error) return;
  $('save-expiration').disabled = true;
  try {
    await api(`shares/${editingShareId}/expiration`, { method: 'PATCH', body: JSON.stringify(editExpiration.read()) });
    $('edit-expiration').close(); await refresh();
  } catch (error) { $('edit-expiration-message').textContent = error.message; }
  finally { $('save-expiration').disabled = false; }
};
function displayLink(id, url) {
  displayedShareId = id;
  $('created').hidden = false;
  $('url').value = url;
  $('open').href = url;
}
function showMqttConnection({ connected, configured }) {
  $('mqtt-alert').hidden = !!connected;
  $('mqtt-alert-text').textContent = configured ? 'MQTT is disconnected. Vehicle updates are unavailable.' : 'MQTT is not configured. Vehicle updates are unavailable.';
  setConnectionStatus(connected ? 'Connected' : configured ? 'Disconnected' : 'Not configured');
}
function setConnectionStatus(status) {
  const element = $('mqtt-status');
  element.textContent = status;
  element.className = `mqtt-status ${status === 'Connected' ? 'connected' : status === 'Connecting' ? 'connecting' : 'disconnected'}`;
}
function renderFleet(cars) {
  latestCars = [...cars].sort((a, b) => Number(a.id) - Number(b.id));
  $('fleet-count').textContent = `${cars.length} ${cars.length === 1 ? 'vehicle' : 'vehicles'}`;
  const nextOptionsKey = JSON.stringify(latestCars.map(car => [car.id, car.name]));
  if (nextOptionsKey !== carOptionsKey) {
    const previous = $('car').value;
    $('car').replaceChildren(...latestCars.map(car => new Option(car.name || `Tesla ${car.id}`, car.id)));
    if (latestCars.some(car => String(car.id) === previous)) $('car').value = previous;
    carOptionsKey = nextOptionsKey;
  }
  $('create').disabled = !latestCars.length;
  const nextRowsKey = JSON.stringify(latestCars.map(car => [car.id, car.name, car.vin, car.state, car.speed, car.speedFresh, !!car.location, car.locationFresh, car.locationLiveAt]));
  if (nextRowsKey !== fleetRowsKey) {
  const rows = latestCars.map((car, index) => {
    const row = document.createElement('button'); row.type = 'button'; row.className = 'fleet-vehicle'; row.dataset.carId = car.id;
    row.disabled = !car.location || !Number.isFinite(car.location.latitude) || !Number.isFinite(car.location.longitude);
    row.setAttribute('aria-pressed', String(fleetTracking?.selected() === car.id));
    row.onclick = () => fleetTracking?.select(car.id);
    const number = document.createElement('span'); number.className = 'fleet-number'; number.textContent = String(index + 1);
    const details = document.createElement('div');
    const name = document.createElement('strong'); name.textContent = car.name || `Tesla ${car.id}`;
    const state = document.createElement('span'); state.className = 'fleet-state';
    const drivingSpeed = car.state?.toLowerCase() === 'driving' && car.speedFresh && car.speed != null ? ` · ${Math.round(car.speed * 0.621371)} mph` : '';
    const stateLabel = car.state ? car.state[0].toUpperCase() + car.state.slice(1) : 'State unavailable';
    state.textContent = `${stateLabel}${drivingSpeed}`;
    const location = document.createElement('p'); location.className = 'muted';
    location.textContent = !car.location ? 'Location unavailable' : car.locationFresh && car.locationLiveAt ? `Location received ${new Date(car.locationLiveAt).toLocaleTimeString()}` : 'Last known location';
    details.append(name);
    if (car.vin) {
      const vin = document.createElement('span'); vin.className = 'fleet-vin'; vin.textContent = car.vin;
      details.append(vin);
    }
    details.append(state, location); row.append(number, details);
    return row;
  });
  if (rows.length) $('fleet-list').replaceChildren(...rows);
  else $('fleet-list').replaceChildren(Object.assign(document.createElement('p'), { className: 'muted fleet-empty', textContent: 'No vehicles received.' }));
  fleetRowsKey = nextRowsKey;
  }
  if (fleetMap && !$('map-panel').hidden) updateFleetMarkers();
}
function setFleetMarkerIcon(marker, car, index, selectedId) {
  const selected = car.id === selectedId;
  const key = selected ? `arrow:${Number(car.heading) || 0}` : `number:${index + 1}`;
  if (fleetMarkerStyles.get(car.id) !== key) {
    marker.setIcon(selected ? fleetArrow(car.heading) : fleetNumber(index + 1));
    fleetMarkerStyles.set(car.id, key);
  }
}
function showFleetSelection(id) {
  document.querySelectorAll('.fleet-vehicle').forEach(row => row.setAttribute('aria-pressed', String(row.dataset.carId === id)));
  latestCars.forEach((car, index) => { const marker = fleetMarkers.get(car.id); if (marker) setFleetMarkerIcon(marker, car, index, id); });
}
function updateFleetMarkers() {
  const present = new Set();
  latestCars.forEach((car, index) => {
    const point = car.location;
    if (!point || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) return;
    present.add(car.id);
    const position = [point.latitude, point.longitude];
    const icon = car.id === fleetTracking.selected() ? fleetArrow(car.heading) : fleetNumber(index + 1);
    let marker = fleetMarkers.get(car.id);
    if (!marker) {
      marker = vector ? vectorMarker(position, { icon, title: car.name || `Tesla ${car.id}` }, fleetMap) : L.marker(position, { icon, title: car.name || `Tesla ${car.id}` }).addTo(fleetMap);
      marker.on('click', () => fleetTracking.select(car.id));
      fleetMarkers.set(car.id, marker);
    } else {
      const previous = marker.getLatLng();
      if (previous.lat !== point.latitude || previous.lng !== point.longitude) marker.setLatLng(position);
      setFleetMarkerIcon(marker, car, index, fleetTracking.selected());
    }
    if (!fleetMarkerStyles.has(car.id)) fleetMarkerStyles.set(car.id, car.id === fleetTracking.selected() ? `arrow:${Number(car.heading) || 0}` : `number:${index + 1}`);
  });
  for (const [id, marker] of fleetMarkers) if (!present.has(id)) { fleetMap.removeLayer(marker); fleetMarkers.delete(id); fleetMarkerStyles.delete(id); }
  $('fleet-map-empty').hidden = present.size > 0;
  fleetTracking.update();
}
function initFleetMap() {
  if (fleetMap) { fleetMap.invalidateSize(); updateFleetMarkers(); return; }
  fleetMap = vector ? createVectorMap('fleet-map') : L.map('fleet-map', { zoomControl: false }).setView([39, -98], 4);
  if (!vector) {
    L.control.zoom({ position: 'topright' }).addTo(fleetMap);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxZoom: 19 }).addTo(fleetMap);
  }
  fleetTracking = followFleetLocations(fleetMap,
    () => [...fleetMarkers.values()].map(marker => { const p = marker.getLatLng(); return [p.lat, p.lng]; }),
    id => { const p = fleetMarkers.get(id)?.getLatLng(); return p && [p.lat, p.lng]; },
    points => fleetMap.fitBounds(vector ? points : L.latLngBounds(points), { ...safeFitPadding(fleetMap.getSize()), maxZoom: points.length > 1 ? 19 : 15, animate: false }),
    (point, force) => {
      if (force || fleetMap.getZoom() !== 15) fleetMap.setView(point, 15, { animate: false });
      else fleetMap.panTo(point, { animate: false });
    }, $('fleet-fit'), showFleetSelection);
  updateFleetMarkers();
  requestAnimationFrame(() => { fleetMap.invalidateSize(); fleetTracking.update(true); });
}
async function shareLink(url, id) {
  if (!url) return;
  if (!navigator.share || (navigator.canShare && !navigator.canShare({ url }))) {
    if (id) displayLink(id, url);
    await copyLink(url);
    return;
  }
  try { await navigator.share({ title: 'Tesla ETA', url }); }
  catch (error) { if (error.name !== 'AbortError') { if (id) displayLink(id, url); $('message').textContent = 'Unable to open sharing. Use Copy link instead.'; } }
}
let authReloadPending = false;
function reloadForSignIn() {
  if (authReloadPending) return;
  authReloadPending = true;
  try {
    const key = 'tesla-eta-auth-reload', last = Number(sessionStorage.getItem(key) || 0);
    if (Date.now() - last < 60000) { authReloadPending = false; return; }
    sessionStorage.setItem(key, String(Date.now()));
  } catch {}
  location.reload();
}
async function api(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const response = await fetch(`/admin/api/${path}`, { ...options, redirect: 'manual', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'TeslaETA' } });
  if (response.status === 204) return null;
  const type = response.headers.get('content-type') || '';
  const redirected = response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
  if (!response.ok || redirected || !type.includes('application/json')) {
    const body = !redirected && type.includes('application/json') ? await response.json().catch(() => ({})) : {};
    const signIn = redirected || !type.includes('application/json') || response.status === 401 || (response.status === 403 && (method === 'GET' || body.error !== 'Invalid request origin'));
    if (signIn) reloadForSignIn();
    const error = new Error(body.error || (signIn ? 'Sign in to continue.' : 'Request failed.'));
    error.signIn = signIn;
    throw error;
  }
  return response.json();
}
async function refresh() {
  try {
    createExpiration.update();
    if ($('edit-expiration').open) editExpiration?.update();
    const [status, shares] = await Promise.all([api('status'), api('shares')]);
    const version = status.version;
    const versionElement = $('app-version');
    versionElement.hidden = !version?.commit;
    versionElement.textContent = version?.commit ? `Version ${version.commit.slice(0, 7)}` : '';
    if (version?.commit) {
      if (!updateChecked) {
        updateChecked = true;
        checkForUpdates(version.commit).then(update => {
          const notice = $('update-available');
          notice.hidden = !update.available;
          if (update.available) {
            notice.href = 'https://github.com/DennisGarvey/TeslaETA#upgrade';
            notice.title = `Latest published build: ${update.latestCommit.slice(0, 7)}`;
          }
        }).catch(() => { $('update-available').hidden = true; });
      }
    }
    showMqttConnection(status);
    renderFleet(status.cars);
    if (displayedShareId && !shares.some(share => share.id === displayedShareId && share.expires_at > Date.now())) {
      displayedShareId = null; $('created').hidden = true; $('url').value = ''; $('open').removeAttribute('href'); $('message').textContent = '';
    }
    if (!$('settings-panel').hidden) { loadMcp(); const settings = await api('connection'); setConnectionStatus(settings.status || 'Not configured'); }
    const activeShares = shares.filter(share => share.recoverable && share.expires_at > Date.now());
    const activeIds = new Set(activeShares.map(share => share.id));
    for (const id of shareUrls.keys()) if (!activeIds.has(id)) shareUrls.delete(id);
    await Promise.all(activeShares.map(async share => {
      if (shareUrls.has(share.id)) return;
      try { shareUrls.set(share.id, (await api(`shares/${share.id}/link`)).url); }
      catch { /* A link can expire or be revoked between list and recovery. */ }
    }));
    const vehicleNames = new Map(status.cars.map(car => [car.id, car.name]));
    $('shares').replaceChildren();
    if (!shares.length) $('shares').textContent = 'No sharing links yet.';
    for (const share of shares) {
      const row = document.createElement('div'); row.className = 'share-row';
      const detail = document.createElement('div'), url = shareUrls.get(share.id);
      const title = document.createElement(url ? 'a' : 'strong'), meta = document.createElement('p');
      title.className = 'share-title'; title.textContent = share.label || 'Vehicle link'; meta.className = 'muted';
      if (url) { title.href = url; title.target = '_blank'; title.rel = 'noopener noreferrer'; title.title = 'Open sharing link in a new tab'; }
      const expired = Date.now() >= share.expires_at;
      meta.textContent = `${expired ? 'Expired' : 'Ends'} ${new Date(share.expires_at).toLocaleString()} · ${vehicleNames.get(share.car_id) || 'Vehicle name unavailable'}`;
      const count = document.createElement('p'); count.className = 'viewer-count'; count.dataset.shareId = share.id;
      count.title = 'Connected viewing tabs; multiple tabs count separately';
      setViewerCount(count, share.id);
      detail.append(title, meta, count);
      const revoke = document.createElement('button'); revoke.className = 'secondary'; revoke.textContent = expired ? 'Remove' : 'Revoke';
      revoke.dataset.action = 'revoke';
      revoke.onclick = async () => { revoke.disabled = true; try { await api(`shares/${share.id}`, { method: 'DELETE' }); await refresh(); } catch (error) { $('message').textContent = error.message; revoke.disabled = false; } };
      const actions = document.createElement('div'); actions.className = 'share-actions';
      {
        const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'expiration-link'; edit.textContent = meta.textContent.split(' · ')[0]; edit.title = expired ? 'Restore Link' : 'Edit Expiration';
        edit.dataset.action = 'expiration';
        edit.onclick = () => {
          editingShareId = share.id;
          $('edit-expiration-title').textContent = expired ? 'Restore Link' : 'Edit Expiration';
          $('save-expiration').textContent = expired ? 'Restore' : 'Save';
          $('edit-link-name').textContent = share.label;
          $('edit-expiration-message').textContent = '';
          editExpiration = expirationPicker($('edit-expiration-control'), expired ? undefined : share.expires_at);
          $('edit-expiration').showModal();
        };
        meta.replaceChildren(edit, document.createTextNode(` · ${vehicleNames.get(share.car_id) || 'Vehicle name unavailable'}`));
      }
      if (share.recoverable && !expired) {
        const copy = document.createElement('button'); copy.className = 'secondary'; copy.textContent = 'Copy link';
        copy.dataset.action = 'copy';
        copy.onclick = async () => {
          copy.disabled = true;
          try {
            const result = await api(`shares/${share.id}/link`);
            shareUrls.set(share.id, result.url);
            displayLink(share.id, result.url);
            await copyLink(result.url);
          } catch (error) { $('message').textContent = error.message; }
          finally { copy.disabled = false; }
        };
        actions.append(copy);
        if (url) {
          const shareButton = document.createElement('button'); shareButton.className = 'secondary icon-button';
          shareButton.dataset.action = 'share';
          shareButton.type = 'button'; shareButton.setAttribute('aria-label', 'Share link'); shareButton.title = 'Share link'; shareButton.innerHTML = shareIcon;
          shareButton.onclick = () => shareLink(url, share.id);
          actions.append(shareButton);
        }
      } else if (!share.recoverable && !expired) {
        const hint = document.createElement('p'); hint.className = 'muted'; hint.textContent = 'Older link: create a new link if the original is lost.'; detail.append(hint);
      }
      actions.append(revoke);
      row.append(detail, actions); $('shares').append(row);
    }
  } catch (error) { $('message').textContent = error.message; }
}
$('share-form').onsubmit = async event => {
  event.preventDefault();
  const error = createExpiration.validate();
  $('message').classList.toggle('form-error', !!error);
  if (error) { $('message').textContent = error; return; }
  $('create').disabled = true;
  try { const share = await api('shares', { method: 'POST', body: JSON.stringify({ carId: $('car').value, label: $('label').value, ...createExpiration.read() }) }); shareUrls.set(share.id, share.url); displayLink(share.id, share.url); $('message').textContent = 'Sharing link created.'; $('label').value = ''; await refresh(); }
  catch (error) { $('message').textContent = error.message; }
  finally { $('create').disabled = !$('car').options.length; }
};
async function copyLink(url) { try { await navigator.clipboard.writeText(url); $('message').textContent = 'Link copied.'; } catch { $('url').focus(); $('url').select(); $('message').textContent = 'Select and copy the link above.'; } }
$('copy').onclick = () => copyLink($('url').value);
$('share').onclick = () => shareLink($('url').value, displayedShareId);
let viewerCounts = {}, countsConnected = false;
function setViewerCount(element, id) {
  const count = viewerCounts[id] || 0;
  element.textContent = countsConnected ? `${count} ${count === 1 ? 'viewer' : 'viewers'}` : 'Viewers: reconnecting…';
}
let viewerEvents, viewerEventsRetry, pageHidden = false;
function connectViewerEvents() {
  clearTimeout(viewerEventsRetry);
  if (viewerEvents) { viewerEvents.onerror = null; viewerEvents.close(); }
  viewerEvents = new EventSource('/admin/api/viewers/events');
  viewerEvents.addEventListener('viewers', event => {
    viewerCounts = JSON.parse(event.data); countsConnected = true;
    document.querySelectorAll('.viewer-count').forEach(element => setViewerCount(element, element.dataset.shareId));
  });
  viewerEvents.addEventListener('connection', event => showMqttConnection(JSON.parse(event.data)));
  viewerEvents.addEventListener('vehicles', event => renderFleet(JSON.parse(event.data)));
  viewerEvents.onerror = () => {
    countsConnected = false;
    document.querySelectorAll('.viewer-count').forEach(element => setViewerCount(element, element.dataset.shareId));
    if (viewerEvents?.readyState === EventSource.CLOSED) viewerEventsRetry = setTimeout(connectViewerEvents, 5000);
  };
}
function disconnectViewerEvents() {
  clearTimeout(viewerEventsRetry);
  if (viewerEvents) { viewerEvents.onerror = null; viewerEvents.close(); viewerEvents = null; }
}
function resumePage() {
  pageHidden = false;
  connectViewerEvents();
  refresh();
}
connectViewerEvents();
refresh(); setInterval(refresh, 15000);
window.addEventListener('pagehide', () => { pageHidden = true; disconnectViewerEvents(); });
window.addEventListener('pageshow', event => {
  if (event.persisted) { location.reload(); return; }
  if (pageHidden) resumePage();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { pageHidden = true; disconnectViewerEvents(); }
  else if (pageHidden) resumePage();
});
window.addEventListener('online', () => { connectViewerEvents(); refresh(); });

function connectionFields() {
  const websocket = mqttTransport === 'websocket';
  $('transport').hidden = !websocket;
  $('cloudflare-option').hidden = !websocket;
  if (!websocket) $('cloudflare-enabled').checked = false;
  $('cloudflare-fields').hidden = !$('cloudflare-enabled').checked;
  $('mqtt-url').placeholder = websocket ? 'wss://mqtt.example.com/mqtt' : 'mqtt://mqtt-broker.example.com:1883';
}
function showConnection(settings) {
  mqttTransport = settings.url ? (settings.transport || 'mqtt') : 'mqtt'; $('mqtt-url').value = settings.url || '';
  $('mqtt-user').value = settings.username || ''; $('cloudflare-enabled').checked = !!settings.cloudflare;
  for (const id of ['mqtt-password', 'cf-client-id', 'cf-client-secret']) $(id).value = '';
  $('mqtt-password').placeholder = '';
  $('cf-client-id').placeholder = '';
  $('cf-client-secret').placeholder = '';
  $('mqtt-password-hint').hidden = !settings.hasPassword;
  $('cf-client-id-hint').hidden = !settings.hasClientId;
  $('cf-client-secret-hint').hidden = !settings.hasClientSecret;
  $('clear-password').checked = false;
  setConnectionStatus(settings.status || 'Not configured');
  $('connection-message').textContent = '';
  connectionFields();
}
function setMcpMessage(text, isError = false) {
  const element = $('mcp-message');
  if (element.textContent !== text) element.textContent = text;
  element.classList.toggle('form-error', isError);
  mcpMessageIsError = isError && !!text;
}
function formatMcpDate(timestamp) {
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'Unknown';
}
function sameGrantId(a, b) { return a != null && b != null && String(a) === String(b); }
function mcpButton(grantId, action) {
  return [...$('mcp-grants').querySelectorAll('button')].find(button => button.dataset.action === action && sameGrantId(button.dataset.grantId, grantId));
}
function focusMcpFallback(preferredGrantId) {
  const preferred = preferredGrantId != null ? mcpButton(preferredGrantId, 'revoke') : null;
  const revoke = preferred && !preferred.disabled
    ? preferred
    : [...$('mcp-grants').querySelectorAll('button[data-action="revoke"]')].find(button => !button.disabled);
  if (revoke) revoke.focus();
  else $('mcp-grants-heading').focus();
}
function renderMcpConfig(enabled, url) {
  const input = $('mcp-url'), button = $('mcp-copy-url');
  const disabled = !enabled || !url;
  $('mcp-disabled').hidden = enabled;
  $('mcp-enabled-content').hidden = !enabled;
  const value = enabled ? url : '';
  if (input.value !== value) input.value = value;
  const placeholder = enabled ? (url ? '' : 'MCP URL unavailable') : '';
  if (input.placeholder !== placeholder) input.placeholder = placeholder;
  if (button.disabled !== disabled) button.disabled = disabled;
}
function mcpApprover(grant) {
  for (const value of [grant?.approverLabel, grant?.approver, grant?.label, grant?.userEmail]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return 'Proxy-authenticated admin';
}
function mcpGrantsKey() {
  return JSON.stringify({
    loaded: mcpLoaded,
    confirming: mcpConfirmingId == null ? null : String(mcpConfirmingId),
    revoking: mcpRevokingId == null ? null : String(mcpRevokingId),
    grants: mcpGrants.map(grant => [
      grant.id ?? null, grant.clientId ?? null, grant.clientName ?? null, mcpApprover(grant),
      grant.createdAt ?? null, grant.lastUsedAt ?? null, grant.expiresAt ?? null,
      Array.isArray(grant.scopes) ? grant.scopes : []
    ])
  });
}
function renderMcpGrants({ preserveFocus = true } = {}) {
  const container = $('mcp-grants');
  const key = mcpGrantsKey();
  if (key === mcpRenderedKey) return;
  const active = document.activeElement;
  const focused = preserveFocus && active && container.contains(active) && active.dataset.action && active.dataset.grantId
    ? { action: active.dataset.action, grantId: active.dataset.grantId }
    : null;
  mcpRenderedKey = key;
  if (!mcpGrants.length) {
    const empty = document.createElement('p');
    empty.className = 'muted mcp-empty';
    empty.textContent = mcpLoaded ? 'No active MCP access grants. Approve an MCP client through your admin sign-in to create one.' : 'Loading…';
    container.replaceChildren(empty);
    if (focused) focusMcpFallback();
    return;
  }
  container.replaceChildren(...mcpGrants.map(grant => {
    const row = document.createElement('div'); row.className = 'share-row mcp-grant-row';
    const detail = document.createElement('div');
    const name = grant.clientName || grant.clientId || 'MCP client';
    const title = document.createElement('strong'); title.className = 'share-title'; title.textContent = name;
    detail.append(title);
    if (grant.clientId) {
      const clientId = document.createElement('p'); clientId.className = 'mcp-client-id'; clientId.textContent = `Client ID: ${grant.clientId}`;
      detail.append(clientId);
    }
    const approval = document.createElement('p'); approval.className = 'muted'; approval.textContent = `Approved by ${mcpApprover(grant)}`;
    const scopeText = (Array.isArray(grant.scopes) ? grant.scopes : []).map(scope => mcpScopeLabels.get(scope) || scope).join(', ');
    const scopes = document.createElement('p'); scopes.className = 'muted'; scopes.textContent = `Scopes: ${scopeText || 'None'}`;
    const dates = document.createElement('p'); dates.className = 'muted'; dates.textContent = `Created ${formatMcpDate(grant.createdAt)} · Expires ${formatMcpDate(grant.expiresAt)}`;
    const lastUsed = document.createElement('p'); lastUsed.className = 'muted';
    lastUsed.textContent = `Last used: ${grant.lastUsedAt == null ? 'Never' : formatMcpDate(grant.lastUsedAt)}`;
    detail.append(approval, scopes, dates, lastUsed);
    const confirming = sameGrantId(mcpConfirmingId, grant.id);
    const revoking = sameGrantId(mcpRevokingId, grant.id);
    if (confirming) {
      const warning = document.createElement('p'); warning.id = 'mcp-revoke-warning'; warning.className = 'mcp-warning';
      warning.textContent = 'Revoke this grant? Its access and refresh tokens will stop working on the next MCP request.';
      detail.append(warning);
    }
    const actions = document.createElement('div'); actions.className = 'share-actions mcp-grant-actions';
    if (confirming) {
      actions.setAttribute('role', 'group'); actions.setAttribute('aria-label', `Confirm revoking access for ${name}`);
      const confirm = document.createElement('button'); confirm.type = 'button'; confirm.className = 'secondary';
      confirm.dataset.action = 'confirm-revoke'; confirm.dataset.grantId = String(grant.id);
      confirm.textContent = revoking ? 'Revoking…' : 'Revoke access';
      confirm.disabled = !!mcpRevokingId;
      confirm.setAttribute('aria-label', `Confirm revoke access for ${name}`);
      confirm.setAttribute('aria-describedby', 'mcp-revoke-warning');
      confirm.onclick = () => revokeMcpGrant(grant.id);
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'secondary';
      cancel.dataset.action = 'cancel-revoke'; cancel.dataset.grantId = String(grant.id);
      cancel.textContent = 'Cancel'; cancel.disabled = !!mcpRevokingId;
      cancel.setAttribute('aria-describedby', 'mcp-revoke-warning');
      cancel.onclick = () => {
        mcpConfirmingId = null;
        if (mcpMessageIsError) setMcpMessage('');
        renderMcpGrants({ preserveFocus: false });
        mcpButton(grant.id, 'revoke')?.focus();
      };
      actions.append(confirm, cancel);
    } else {
      const revoke = document.createElement('button'); revoke.type = 'button'; revoke.className = 'secondary';
      revoke.dataset.action = 'revoke'; revoke.dataset.grantId = String(grant.id);
      revoke.textContent = 'Revoke'; revoke.disabled = !!mcpRevokingId;
      revoke.setAttribute('aria-label', `Revoke access for ${name}`);
      revoke.onclick = () => {
        if (mcpRevokingId != null) return;
        mcpSeq++;
        mcpLoading = false;
        mcpConfirmingId = grant.id;
        if (mcpMessageIsError) setMcpMessage('');
        renderMcpGrants({ preserveFocus: false });
        mcpButton(grant.id, 'cancel-revoke')?.focus();
      };
      actions.append(revoke);
    }
    row.append(detail, actions);
    return row;
  }));
  if (focused) {
    const target = mcpButton(focused.grantId, focused.action);
    if (target && !target.disabled) target.focus();
    else focusMcpFallback(focused.grantId);
  }
}
async function loadMcp(force = false) {
  if ($('settings-panel').hidden) return;
  if (!force && (mcpLoading || mcpRevokingId != null)) return;
  const seq = ++mcpSeq;
  mcpLoading = true;
  try {
    const config = await api('mcp/config');
    if (seq !== mcpSeq || $('settings-panel').hidden) return;
    const enabled = config?.enabled === true && typeof config?.url === 'string' && !!config.url;
    if (!enabled) {
      mcpEnabled = false;
      mcpConfigUrl = '';
      mcpGrants = [];
      mcpLoaded = true;
      mcpConfirmingId = null;
      mcpRenderedKey = null;
      renderMcpConfig(false, '');
      if (mcpMessageIsError) setMcpMessage('');
      return;
    }
    mcpEnabled = true;
    mcpConfigUrl = config.url;
    renderMcpConfig(true, mcpConfigUrl);
    const grants = await api('mcp/grants');
    if (seq !== mcpSeq || $('settings-panel').hidden) return;
    mcpGrants = Array.isArray(grants) ? grants : [];
    mcpLoaded = true;
    if (mcpConfirmingId != null && !mcpGrants.some(grant => sameGrantId(grant.id, mcpConfirmingId))) mcpConfirmingId = null;
    renderMcpConfig(true, mcpConfigUrl);
    renderMcpGrants();
    if (mcpMessageIsError) setMcpMessage('');
  } catch (error) {
    if (seq !== mcpSeq || $('settings-panel').hidden) return;
    setMcpMessage(error.message, true);
    if (!mcpLoaded) {
      const message = document.createElement('p'); message.className = 'muted mcp-empty'; message.textContent = 'Unable to load MCP access grants.';
      $('mcp-grants').replaceChildren(message);
      $('mcp-url').placeholder = 'Unavailable';
      mcpRenderedKey = null;
    }
  } finally {
    if (seq === mcpSeq) mcpLoading = false;
  }
}
async function revokeMcpGrant(id) {
  if (mcpRevokingId != null) return;
  const grant = mcpGrants.find(item => sameGrantId(item.id, id));
  const name = grant?.clientName || grant?.clientId || 'MCP client';
  mcpRevokingId = id;
  mcpSeq++;
  mcpLoading = false;
  setMcpMessage(`Revoking access for ${name}…`);
  renderMcpGrants({ preserveFocus: false });
  $('mcp-grants-heading').focus();
  const controller = new AbortController();
  let timedOut = false, settled = false, timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      controller.abort();
      reject(new Error('Revocation timed out.'));
    }, MCP_REVOKE_TIMEOUT_MS);
  });
  try {
    const request = api(`mcp/grants/${encodeURIComponent(String(id))}`, { method: 'DELETE', signal: controller.signal });
    await Promise.race([request, timeout]);
    mcpGrants = mcpGrants.filter(item => !sameGrantId(item.id, id));
    mcpConfirmingId = null;
    mcpRevokingId = null;
    setMcpMessage('Access revoked.');
    renderMcpGrants({ preserveFocus: false });
    if (!$('settings-panel').hidden) {
      focusMcpFallback();
      loadMcp(true);
    }
  } catch (error) {
    mcpConfirmingId = null;
    mcpRevokingId = null;
    const message = timedOut
      ? 'Revoking access timed out. Try again.'
      : error?.name === 'AbortError'
        ? 'Revoking access was interrupted. Try again.'
        : error instanceof TypeError
          ? 'Unable to reach the server. Check your connection and try again.'
          : error?.message || 'Unable to revoke access.';
    setMcpMessage(message, true);
    renderMcpGrants({ preserveFocus: false });
    if (!$('settings-panel').hidden) focusMcpFallback(id);
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}
async function copyMcpUrl() {
  const input = $('mcp-url'), button = $('mcp-copy-url');
  if (!mcpEnabled || !input.value) return;
  button.disabled = true;
  try {
    await navigator.clipboard.writeText(input.value);
    setMcpMessage('MCP server URL copied.');
  } catch {
    input.focus(); input.select();
    setMcpMessage('Select and copy the MCP server URL above.');
  } finally { button.disabled = !mcpEnabled || !input.value; }
}
$('mcp-copy-url').onclick = copyMcpUrl;
async function selectPanel(active, updateUrl = true) {
  if (!['sharing', 'map', 'settings'].includes(active)) active = 'sharing';
  if (updateUrl && location.hash !== `#${active}`) history.pushState(null, '', `#${active}`);
  for (const name of ['sharing', 'map', 'settings']) {
    $(name + '-panel').hidden = name !== active;
    $(name + '-tab').setAttribute('aria-pressed', String(name === active));
  }
  if (active !== 'settings') {
    mcpSeq++;
    mcpLoading = false;
    mcpConfirmingId = null;
  }
  if (active === 'map') initFleetMap();
  if (active === 'settings') {
    setMcpMessage('');
    loadMcp(true);
    try { showConnection(await api('connection')); } catch (error) { $('connection-message').textContent = error.message; }
    try { const settings = await api('sharing-settings'); $('public-origin').value = settings.publicOrigin; } catch (error) { $('sharing-settings-message').textContent = error.message; }
  }
}
$('settings-tab').onclick = () => selectPanel('settings');
$('sharing-settings-form').onsubmit = async event => {
  event.preventDefault(); $('save-sharing-settings').disabled = true;
  try {
    const settings = await api('sharing-settings', { method: 'PUT', body: JSON.stringify({ publicOrigin: $('public-origin').value }) });
    $('public-origin').value = settings.publicOrigin;
    $('sharing-settings-message').textContent = 'Sharing URL saved.';
    shareUrls.clear();
    displayedShareId = null; $('created').hidden = true; $('url').value = ''; $('open').removeAttribute('href'); $('message').textContent = '';
    await refresh();
  } catch (error) { $('sharing-settings-message').textContent = error.message; }
  finally { $('save-sharing-settings').disabled = false; }
};
$('sharing-tab').onclick = () => selectPanel('sharing');
$('map-tab').onclick = () => selectPanel('map');
$('mqtt-alert-settings').onclick = async () => {
  await selectPanel('settings');
  $('connection-panel').scrollIntoView({ block: 'start', behavior: 'smooth' });
};
function detectTransport() {
  const protocol = $('mqtt-url').value.trim().match(/^([a-z]+):\/\//i)?.[1].toLowerCase();
  if (['ws', 'wss', 'http', 'https'].includes(protocol)) mqttTransport = 'websocket';
  else if (['mqtt', 'mqtts'].includes(protocol) || !$('mqtt-url').value.trim()) mqttTransport = 'mqtt';
  connectionFields();
}
$('mqtt-url').addEventListener('input', detectTransport);
$('cloudflare-enabled').onchange = connectionFields;
$('connection-form').onsubmit = async event => {
  event.preventDefault(); detectTransport(); $('save-connection').disabled = true;
  try {
    const settings = await api('connection', { method: 'PUT', body: JSON.stringify({
      transport: mqttTransport, url: $('mqtt-url').value, username: $('mqtt-user').value,
      password: $('mqtt-password').value, clearPassword: $('clear-password').checked,
      cloudflare: $('cloudflare-enabled').checked, clientId: $('cf-client-id').value, clientSecret: $('cf-client-secret').value
    }) });
    showConnection(settings); setConnectionStatus('Connecting'); await refresh();
  } catch (error) { $('connection-message').textContent = error.message; }
  finally { $('save-connection').disabled = false; }
};
window.addEventListener('hashchange', () => selectPanel(location.hash.slice(1), false));
selectPanel(location.hash.slice(1), false);
