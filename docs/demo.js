// Fullscreen vehicle viewer demo with sample data. Mirrors public/viewer.js.
(() => {
  const $ = id => document.getElementById(id);
  const trip = window.teslaEtaDemo;
  const unitsKey = 'tesla-eta-units';
  const units = $('units');
  const speedUnit = $('speed-unit');
  const distanceUnit = $('distance-unit');

  function updateUnitLabels() {
    const metric = units.value === 'metric';
    speedUnit.textContent = metric ? 'km/h' : 'mph';
    distanceUnit.textContent = metric ? 'km remaining' : 'mi remaining';
  }

  // Same stored preference and pending-attribute handling as viewer-units.js.
  try {
    const saved = localStorage.getItem(unitsKey);
    if (saved === 'imperial' || saved === 'metric') units.value = saved;
  } catch { /* Use the default when storage is unavailable. */ }
  updateUnitLabels();
  for (const element of [units, speedUnit, distanceUnit]) element.removeAttribute('data-units-pending');

  units.addEventListener('change', () => {
    updateUnitLabels();
    try { localStorage.setItem(unitsKey, units.value); } catch { /* Keep the choice for this page. */ }
    render();
  });

  const loadedAt = Date.now();
  const snapshot = {
    name: trip.vehicleName,
    speedMph: trip.speedMph,
    arrivalAt: loadedAt + trip.minutesRemaining * 60_000,
    locationLiveAt: loadedAt,
    expiresAt: loadedAt + trip.expiresInMinutes * 60_000,
    route: {
      destination: trip.destination,
      miles: trip.distanceMiles,
      battery: trip.batteryAtArrival,
      traffic: trip.trafficDelayMinutes
    }
  };

  const number = n => n == null ? '—' : Math.round(n).toString();
  function renderTime() {
    $('minutes').textContent = String(Math.max(0, Math.ceil((snapshot.arrivalAt - Date.now()) / 60000)));
    $('arrival').textContent = new Date(snapshot.arrivalAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function render() {
    const imperial = units.value === 'imperial';
    $('vehicle').textContent = snapshot.name || 'Vehicle';
    $('destination').textContent = snapshot.route.destination;
    const notice = $('notice');
    notice.textContent = '';
    notice.hidden = true;
    renderTime();
    $('speed').textContent = number(snapshot.speedMph * (imperial ? 1 : 1.609344));
    $('distance').textContent = (snapshot.route.miles * (imperial ? 1 : 1.609344)).toFixed(1);
    $('battery').textContent = `${number(snapshot.route.battery)}%`;
    $('traffic').textContent = `${number(snapshot.route.traffic)} min`;
    $('freshness').textContent = `Location received ${new Date(snapshot.locationLiveAt).toLocaleTimeString()}`;
    $('expiry').textContent = `Sharing ends ${new Date(snapshot.expiresAt).toLocaleString()}`;
  }

  render();
  setInterval(renderTime, 10_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) renderTime(); });

  const mapBase = new URL('./', document.baseURI);
  const asset = path => new URL(path, mapBase).href;
  const arrow = heading => `<svg width="46" height="46" viewBox="0 0 46 46" style="transform:rotate(${Number(heading) || 0}deg)"><path d="M23 3L40 41L23 32L6 41Z" fill="#e82127" stroke="white" stroke-width="3" stroke-linejoin="round"/></svg>`;
  const destinationIcon = '<svg width="34" height="44" viewBox="0 0 34 44" aria-hidden="true"><path d="M17 42C14 36 3 26 3 17a14 14 0 1 1 28 0c0 9-11 19-14 25Z" fill="#22262b" stroke="white" stroke-width="2"/><circle cx="17" cy="17" r="5" fill="white"/></svg>';
  const routeWidth = (far, middle, close) => ['interpolate', ['linear'], ['zoom'], 10, far, 15, middle, 19, close];
  const routeLayers = [
    { id: 'tesla-route-completed', filter: ['==', ['get', 'part'], 'completed'], paint: { 'line-color': '#87939d', 'line-width': routeWidth(3, 4.5, 6.5), 'line-opacity': 0.5 } },
    { id: 'tesla-route-casing', filter: ['==', ['get', 'part'], 'remaining'], paint: { 'line-color': '#114b91', 'line-width': routeWidth(6, 8.5, 14), 'line-opacity': 0.85 } },
    { id: 'tesla-route-remaining', filter: ['==', ['get', 'part'], 'remaining'], paint: { 'line-color': '#2685ef', 'line-width': routeWidth(4, 6, 11) } }
  ];
  const routeData = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { part: 'remaining' },
      geometry: { type: 'LineString', coordinates: trip.route }
    }]
  };
  const fitPoints = [...trip.route, trip.vehicle, trip.destinationPoint];

  function prepareStyle(style) {
    return {
      ...style,
      transition: { duration: 0, delay: 0 },
      glyphs: asset('map-fonts/') + '{fontstack}/{range}.pbf',
      sprite: style.sprite.map(sprite => ({ ...sprite, url: asset('map-sprites/basics/sprites') }))
    };
  }

  function enableTrackpadGestures(map) {
    const container = map.getContainer();
    let gesture = null, touches = 0;
    const touch = event => { touches = event.touches.length; };
    const start = event => {
      // Touchscreens already use MapLibre's native pinch, rotate and pitch handlers.
      if (touches) return;
      event.preventDefault();
      map.stop();
      const rect = container.getBoundingClientRect();
      gesture = { bearing: map.getBearing(), zoom: map.getZoom(),
        around: map.unproject([event.clientX - rect.left, event.clientY - rect.top]) };
    };
    const change = event => {
      if (!gesture || touches) return;
      event.preventDefault();
      if (!Number.isFinite(event.rotation) || !Number.isFinite(event.scale) || event.scale <= 0) return;
      map.easeTo({ bearing: gesture.bearing - event.rotation,
        zoom: gesture.zoom + Math.log2(event.scale), around: gesture.around, duration: 0 }, { originalEvent: event });
    };
    const end = event => { if (gesture) event.preventDefault(); gesture = null; };
    const wheel = event => {
      if (gesture && event.ctrlKey) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    const listeners = { touchstart: touch, touchend: touch, touchcancel: touch,
      gesturestart: start, gesturechange: change, gestureend: end, wheel };
    for (const [name, listener] of Object.entries(listeners)) container.addEventListener(name, listener, { passive: false, capture: true });
    map.on('remove', () => {
      for (const [name, listener] of Object.entries(listeners)) container.removeEventListener(name, listener, true);
    });
  }

  const fitPadding = (x, y) => ({
    top: Math.min(84, Math.floor(y * 0.35)),
    left: Math.min(72, Math.floor(x * 0.25)),
    bottom: Math.min(56, Math.floor(y * 0.25)),
    right: Math.min(88, Math.floor(x * 0.35))
  });

  async function initializeMap() {
    const mapNode = $('map');
    const mapSection = document.querySelector('.map-wrap');
    const mapStatus = $('map-status');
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
      const stylesRequest = Promise.all([['light', 'colorful'], ['dark', 'shadow']].map(async ([name, file]) => {
        const response = await fetch(asset(`map-styles/${file}.json`));
        if (!response.ok) throw new Error('Map style unavailable');
        return [name, prepareStyle(await response.json())];
      })).then(Object.fromEntries);

      // The bundled glyph ranges are gzipped files named .pbf, and GitHub Pages
      // serves them without Content-Encoding. Decompress them ahead of time so
      // MapLibre can parse them, and serve an empty range for missing codepoints.
      const glyphRequest = (async () => {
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

      const [styles, transformRequest] = await Promise.all([stylesRequest, glyphRequest]);
      const dark = () => document.documentElement.classList.contains('theme-dark');
      let currentStyle = dark() ? 'dark' : 'light';
      const bounds = new maplibregl.LngLatBounds();
      for (const point of fitPoints) bounds.extend(point);

      const map = new maplibregl.Map({
        container: 'map',
        style: structuredClone(styles[currentStyle]),
        bounds,
        fitBoundsOptions: { padding: fitPadding(mapNode.clientWidth, mapNode.clientHeight), maxZoom: 19 },
        maxZoom: 19,
        attributionControl: false,
        fadeDuration: 0,
        transformRequest
      });
      map.on('error', event => {
        mapNode.dataset.error = event.error?.message || 'Map error';
      });
      enableTrackpadGestures(map);
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
      map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

      function ensureRoute() {
        if (!map.getSource('tesla-route-line')) map.addSource('tesla-route-line', { type: 'geojson', data: routeData });
        const before = map.getStyle().layers.find(layer => layer.type === 'symbol')?.id;
        for (const layer of routeLayers) {
          if (!map.getLayer(layer.id)) {
            map.addLayer({ ...layer, type: 'line', source: 'tesla-route-line', layout: { 'line-cap': 'round', 'line-join': 'round' } }, before);
          }
        }
      }
      map.on('style.load', ensureRoute);

      const setStyle = name => {
        if (name === currentStyle) return;
        const from = styles[currentStyle], to = styles[name];
        const canRepaint = to.layers.every((layer, index) => layer.id === from.layers[index]?.id && map.getLayer(layer.id));
        if (canRepaint) {
          to.layers.forEach((layer, index) => {
            for (const [property, value] of Object.entries(layer.paint || {})) {
              if (JSON.stringify(value) !== JSON.stringify(from.layers[index].paint?.[property])) {
                map.setPaintProperty(layer.id, property, structuredClone(value));
              }
            }
          });
        } else {
          map.setStyle(structuredClone(to));
        }
        currentStyle = name;
      };
      let priorDark = dark();
      new MutationObserver(() => {
        const nextDark = dark();
        if (nextDark !== priorDark) {
          priorDark = nextDark;
          setStyle(nextDark ? 'dark' : 'light');
        }
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

      function addMarker(coordinate, { svg, title, className, width, height, alignment = 'viewport', offset = [0, 0] }) {
        const element = document.createElement('div');
        element.className = `maplibregl-marker ${className}`;
        element.title = title;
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
      addMarker(trip.vehicle, {
        className: 'vehicle-marker',
        width: 46,
        height: 46,
        alignment: 'map',
        title: 'Vehicle',
        svg: arrow(trip.heading)
      });
      addMarker(trip.destinationPoint, {
        className: 'destination-marker',
        width: 34,
        height: 44,
        alignment: 'viewport',
        offset: [0, -20],
        title: 'Navigation destination',
        svg: destinationIcon
      });

      const recenter = $('fit');
      const pointsSignature = JSON.stringify(fitPoints);
      let following = true, fitting = false, lastPoints = pointsSignature;
      function indicate() {
        recenter.hidden = following;
        recenter.title = 'Fit both locations and resume automatic tracking';
      }
      function fitMap() {
        map.fitBounds(bounds, {
          padding: fitPadding(map.getContainer().clientWidth, map.getContainer().clientHeight),
          maxZoom: 19,
          duration: 350
        });
      }
      function update(force = false) {
        if (!following) return;
        if (!fitPoints.length || (!force && pointsSignature === lastPoints)) return;
        fitting = true;
        try { fitMap(); lastPoints = pointsSignature; } finally { fitting = false; }
      }
      function pause() { if (!fitting) { following = false; indicate(); } }
      const on = (events, callback) => {
        for (const event of events.split(' ')) {
          map.on(event, (...args) => {
            // Resize and camera animations also emit movement events. Only actual
            // pointer, touch, keyboard or control input should pause tracking.
            if (!['dragstart', 'movestart', 'zoomstart', 'pitchstart'].includes(event) || args[0]?.originalEvent) callback(...args);
          });
        }
      };
      on('dragstart movestart zoomstart pitchstart', pause);
      map.on('resize', () => update(true));
      recenter.onclick = () => {
        if (map.getPitch() !== 0) map.setPitch(0);
        following = true;
        indicate();
        update(true);
      };
      indicate();

      map.on('load', () => {
        ensureRoute();
        if (revealed) return;
        revealed = true;
        window.clearTimeout(loadTimeout);
        mapSection.classList.remove('map-error');
        mapSection.classList.add('map-ready');
      });
    } catch (error) {
      showError(error.message);
      console.warn('Map unavailable', error);
    }
  }

  initializeMap();
})();
