const preview = document.querySelector('#product-preview');
const tripData = window.teslaEtaDemo;
const appearanceButtons = [...preview.querySelectorAll('[data-preview-theme]')];
const unitSelector = preview.querySelector('#preview-units');
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const loadedAt = Date.now();
const arrival = new Date(loadedAt + tripData.minutesRemaining * 60_000);
const expiresAt = loadedAt + tripData.expiresInMinutes * 60_000;
const arrivalFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const clockFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const expiryFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const field = id => preview.querySelector(`#${id}`);

let appearance = 'light';
let setMapAppearance = () => {};

function updateAppearance() {
  const dark = appearance === 'dark' || (appearance === 'auto' && systemDark.matches);
  preview.dataset.previewDark = String(dark);
  setMapAppearance(dark ? 'dark' : 'light');
  for (const button of appearanceButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.previewTheme === appearance));
  }
}

for (const button of appearanceButtons) {
  button.addEventListener('click', () => {
    appearance = button.dataset.previewTheme;
    updateAppearance();
  });
}

systemDark.addEventListener('change', () => { if (appearance === 'auto') updateAppearance(); });
updateAppearance();

field('preview-vehicle').textContent = tripData.vehicleName;
field('preview-destination').textContent = tripData.destination;
field('preview-battery').textContent = `${Math.round(tripData.batteryAtArrival)}%`;
field('preview-traffic').textContent = `${Math.round(tripData.trafficDelayMinutes)} min`;
field('preview-freshness').textContent = `Location received ${clockFormatter.format(loadedAt)}`;
field('preview-expiry').textContent = `Sharing ends ${expiryFormatter.format(expiresAt)}`;

function updateUnits() {
  const metric = unitSelector.value === 'metric';
  const factor = metric ? 1.609344 : 1;
  field('preview-speed').textContent = String(Math.round(tripData.speedMph * factor));
  field('preview-speed-unit').textContent = metric ? 'km/h' : 'mph';
  field('preview-distance').textContent = (tripData.distanceMiles * factor).toFixed(1);
  field('preview-distance-unit').textContent = metric ? 'km remaining' : 'mi remaining';
}

unitSelector.addEventListener('change', updateUnits);
updateUnits();

function updateArrival() {
  field('preview-arrival-time').textContent = arrivalFormatter.format(arrival);
  field('preview-minutes').textContent = String(Math.max(0, Math.ceil((arrival.getTime() - Date.now()) / 60_000)));
}

updateArrival();
window.setInterval(updateArrival, 15_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) updateArrival(); });

const sampleVehicle = tripData.vehicle;
const sampleDestination = tripData.destinationPoint;
const sampleRoute = tripData.route;
const heading = Number(tripData.heading) || 0;
const routeWidth = (far, middle, close) => ['interpolate', ['linear'], ['zoom'], 10, far, 15, middle, 19, close];
const routeLayers = [
  { id: 'tesla-route-completed', filter: ['==', ['get', 'part'], 'completed'], paint: { 'line-color': '#87939d', 'line-width': routeWidth(3, 4.5, 6.5), 'line-opacity': 0.5 } },
  { id: 'tesla-route-casing', filter: ['==', ['get', 'part'], 'remaining'], paint: { 'line-color': '#114b91', 'line-width': routeWidth(6, 8.5, 14), 'line-opacity': 0.85 } },
  { id: 'tesla-route-remaining', filter: ['==', ['get', 'part'], 'remaining'], paint: { 'line-color': '#2685ef', 'line-width': routeWidth(4, 6, 11) } }
];
const mapBase = new URL('./', document.baseURI);
const asset = path => new URL(path, mapBase).href;

function prepareStyle(style) {
  return {
    ...style,
    transition: { duration: 300, delay: 0 },
    glyphs: asset('map-fonts/') + '{fontstack}/{range}.pbf',
    sprite: style.sprite.map(sprite => ({ ...sprite, url: asset('map-sprites/basics/sprites') }))
  };
}

// Start loading both theme styles immediately so the map is not waiting on
// them when it enters the viewport. The map itself still initializes lazily.
const stylesPromise = Promise.all(Object.entries({ light: 'colorful', dark: 'shadow' }).map(async ([name, file]) => {
  const response = await fetch(asset(`map-styles/${file}.json`));
  if (!response.ok) throw new Error('Map style unavailable');
  return [name, prepareStyle(await response.json())];
})).then(Object.fromEntries);
stylesPromise.catch(() => {});

let glyphRequest;
function prepareGlyphs() {
  glyphRequest ??= (async () => {
    // The bundled glyph ranges are gzipped files named .pbf, and GitHub Pages
    // serves them without Content-Encoding. Decompress them ahead of time so
    // MapLibre can parse them, and serve an empty range for missing codepoints.
    const glyphBase = asset('map-fonts/');
    const glyphUrls = new Map();
    const emptyGlyph = URL.createObjectURL(new Blob([new Uint8Array(0)], { type: 'application/x-protobuf' }));
    await Promise.all(['noto_sans_regular', 'noto_sans_bold'].flatMap(font => ['0-255', '256-511'].map(async range => {
      try {
        const response = await fetch(`${glyphBase}${font}/${range}.pbf`);
        if (!response.ok) return;
        const bytes = new Uint8Array(await response.arrayBuffer());
        const raw = bytes[0] === 0x1f && bytes[1] === 0x8b && 'DecompressionStream' in window
          ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
          : bytes;
        glyphUrls.set(`${font}/${range}`, URL.createObjectURL(new Blob([raw], { type: 'application/x-protobuf' })));
      } catch { /* Fall back to an empty glyph range. */ }
    })));
    return (url, resourceType) => {
      if (resourceType !== 'Glyphs' || !url.startsWith(glyphBase)) return { url };
      const key = url.slice(glyphBase.length).replace(/\.pbf$/, '');
      return { url: glyphUrls.get(key) || emptyGlyph };
    };
  })();
  return glyphRequest;
}

function addMarker(map, coordinate, { svg, title, className, width, height, alignment = 'viewport', offset = [0, 0] }) {
  const element = document.createElement('div');
  element.className = `maplibregl-marker ${className}`;
  element.title = title;
  element.setAttribute('aria-label', title);
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
  element.innerHTML = svg;
  return new maplibregl.Marker({ element, anchor: 'center' })
    .setLngLat(coordinate)
    .setRotationAlignment(alignment)
    .setPitchAlignment(alignment)
    .setOffset(offset)
    .addTo(map);
}

function fitPadding(x, y) {
  return {
    top: Math.min(84, Math.floor(y * 0.35)),
    left: Math.min(72, Math.floor(x * 0.25)),
    bottom: Math.min(56, Math.floor(y * 0.25)),
    right: Math.min(88, Math.floor(x * 0.35))
  };
}

function safeFitPadding(map) {
  return fitPadding(map.getContainer().clientWidth, map.getContainer().clientHeight);
}

async function initializeMap() {
  const mapNode = preview.querySelector('#preview-map');
  const mapSection = preview.querySelector('.map-preview');
  const mapStatus = preview.querySelector('#preview-map-status');
  let revealed = false;
  let loadTimeout;
  const showError = message => {
    mapNode.dataset.error = message;
    if (revealed) return;
    mapSection.classList.add('map-error');
    if (mapStatus) mapStatus.textContent = 'Map unavailable';
    window.clearTimeout(loadTimeout);
  };

  if (!window.maplibregl) {
    showError('MapLibre unavailable');
    return;
  }
  loadTimeout = window.setTimeout(() => showError('Map timed out'), 12000);

  try {
    const [styles, transformRequest] = await Promise.all([stylesPromise, prepareGlyphs()]);
    let currentStyle = preview.dataset.previewDark === 'true' ? 'dark' : 'light';
    const map = new maplibregl.Map({
      container: 'preview-map',
      style: structuredClone(styles[currentStyle]),
      bounds: [sampleVehicle, sampleDestination],
      fitBoundsOptions: { padding: fitPadding(mapNode.clientWidth, mapNode.clientHeight), maxZoom: 19 },
      maxZoom: 19,
      maxBounds: [[-74.28, 40.48], [-73.68, 40.94]],
      attributionControl: false,
      fadeDuration: 0,
      transformRequest
    });
    map.on('error', event => {
      mapNode.dataset.error = event.error?.message || 'Map error';
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    setMapAppearance = name => {
      if (name === currentStyle) return;
      const from = styles[currentStyle], to = styles[name];
      for (let i = 0; i < to.layers.length; i++) {
        const layer = to.layers[i];
        if (!map.getLayer(layer.id)) continue;
        for (const [property, value] of Object.entries(layer.paint || {})) {
          if (JSON.stringify(value) !== JSON.stringify(from.layers[i].paint?.[property])) {
            map.setPaintProperty(layer.id, property, structuredClone(value));
          }
        }
      }
      currentStyle = name;
    };
    const recenter = preview.querySelector('#preview-recenter');
    recenter.title = 'Fit both locations and resume automatic tracking';
    function fit() {
      recenter.hidden = true;
      if (map.getPitch() !== 0) map.setPitch(0);
      map.fitBounds([sampleVehicle, sampleDestination], { padding: safeFitPadding(map), maxZoom: 19, duration: 350 });
    }
    for (const name of ['dragstart', 'movestart', 'zoomstart', 'pitchstart']) {
      map.on(name, event => { if (event.originalEvent) recenter.hidden = false; });
    }
    map.on('resize', () => { if (recenter.hidden) fit(); });
    recenter.addEventListener('click', fit);
    const addRouteAndMarkers = () => {
      if (map.getSource('tesla-route-line')) return;
      map.addSource('tesla-route-line', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            properties: { part: 'remaining' },
            geometry: { type: 'LineString', coordinates: sampleRoute }
          }]
        }
      });
      const before = map.getStyle().layers.find(layer => layer.type === 'symbol')?.id;
      for (const layer of routeLayers) {
        map.addLayer({ ...layer, type: 'line', source: 'tesla-route-line', layout: { 'line-cap': 'round', 'line-join': 'round' } }, before);
      }
      addMarker(map, sampleVehicle, {
        className: 'vehicle-marker',
        width: 46,
        height: 46,
        alignment: 'map',
        title: tripData.vehicleName,
        svg: `<svg width="46" height="46" viewBox="0 0 46 46" style="transform:rotate(${heading}deg)"><path d="M23 3L40 41L23 32L6 41Z" fill="#e82127" stroke="white" stroke-width="3" stroke-linejoin="round"/></svg>`
      });
      addMarker(map, sampleDestination, {
        className: 'destination-marker',
        width: 34,
        height: 44,
        alignment: 'viewport',
        offset: [0, -20],
        title: 'Navigation destination',
        svg: '<svg width="34" height="44" viewBox="0 0 34 44" aria-hidden="true"><path d="M17 42C14 36 3 26 3 17a14 14 0 1 1 28 0c0 9-11 19-14 25Z" fill="#22262b" stroke="white" stroke-width="2"/><circle cx="17" cy="17" r="5" fill="white"/></svg>'
      });
    };
    map.once('style.load', addRouteAndMarkers);
    map.on('load', () => {
      addRouteAndMarkers();
      setMapAppearance(preview.dataset.previewDark === 'true' ? 'dark' : 'light');
      if (revealed) return;
      revealed = true;
      window.clearTimeout(loadTimeout);
      mapSection.classList.remove('map-error');
      mapSection.classList.add('map-ready');
    });
  } catch (error) {
    showError(error.message);
    console.warn('Interactive map preview unavailable', error);
  }
}

if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      observer.disconnect();
      initializeMap();
    }
  }, { rootMargin: '600px 0px' });
  observer.observe(preview);
} else initializeMap();
