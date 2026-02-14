/* =========================================================
   Smart Bus Tracker - Realtime + GTFS Static Routing (Full)
   + Track Me (Geolocation watchPosition)
   - UI navigation working
   - Live Map: GTFS-RT (protobuf) vehicle positions
   - Routing: GTFS Static preprocessed graph + Dijkstra
   - After Find Routes:
       * Draw route polyline + stop markers on map
       * Filter realtime buses to only those related to the route
       * Auto switch to Map view
   - Track Me:
       * Leaflet control buttons (Track Me / Stop)
       * Shows user marker and follows user in real time
   ========================================================= */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const WM_BBOX = { minLat: 3.185, maxLat: 3.235, minLng: 101.700, maxLng: 101.765 };
const GTFS_RT_URL =
  "https://api.data.gov.my/gtfs-realtime/vehicle-position/prasarana?category=rapid-bus-kl";

let GTFS_FeedMessage = null;

const STATE = {
  map: null,
  isMapReady: false,
  selectedRouteFilter: "ALL",

  // realtime buses
  vehicles: new Map(), // id -> {prev,next,smooth,lastTs,marker,stopped,routeId,speed}
  onboardVehicleId: null,
  onboardMarker: null, // user icon that follows bus when onboard selected

  // notifications
  notif: [],

  // routing (GTFS static graph)
  graph: null,          // Map<fromStopId, Edge[]>
  stopsById: new Map(), // Map<stopId, {id,name,lat,lng}>
  stopIndex: [],        // [{id,name}]

  // active route drawn on map + route-based bus filter
  activeRoute: {
    stopIds: [],
    edges: [],
    routeIds: new Set(),  // route ids used in this suggested path (for filtering buses)
    polyline: null,
    stopMarkers: []
  },

  // geolocation tracking
  geo: {
    watchId: null,
    isTracking: false,
    follow: true,     // auto center map on user
    marker: null,     // user marker
    accuracyCircle: null,
    lastPos: null
  }
};

// -----------------------------
// Logging
// -----------------------------
function log(msg) {
  const t = new Date().toLocaleTimeString();
  const el = $("#log");
  if (el) el.textContent = `[${t}] ${msg}\n` + el.textContent;
  console.log(`[${t}] ${msg}`);
}
function showToast(msg) { log(msg); }

// -----------------------------
// UI Navigation
// -----------------------------
function setView(view) {
  $$(".view").forEach(v => v.classList.remove("active"));
  const target = $(`#view-${view}`);
  if (target) target.classList.add("active");

  $$(".navbtn").forEach(b => b.classList.toggle("active", b.dataset.view === view));

  if (view === "map" && STATE.map) setTimeout(() => STATE.map.invalidateSize(), 120);
}

function bindUIEvents() {
  // Top nav buttons
  $$(".navbtn").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.view)));

  // Home chips
  $$(".chip").forEach(chip => chip.addEventListener("click", () => setView(chip.dataset.goto)));

  // Home shortcut -> Routes
  const homeFindBtn = $("#homeFindBtn");
  if (homeFindBtn) {
    homeFindBtn.addEventListener("click", () => {
      const from = $("#homeFrom")?.value || "";
      const to = $("#homeTo")?.value || "";
      if ($("#fromStop")) $("#fromStop").value = from;
      if ($("#toStop")) $("#toStop").value = to;
      setView("routes");
    });
  }

  // Routes page: Find / Swap
  const findBtn = $("#findBtn");
  if (findBtn) findBtn.addEventListener("click", onFindRoutes);

  const swapBtn = $("#swapBtn");
  if (swapBtn) swapBtn.addEventListener("click", () => {
    const a = $("#fromStop"), b = $("#toStop");
    if (!a || !b) return;
    const tmp = a.value; a.value = b.value; b.value = tmp;
  });

  // Notifications
  const markAll = $("#markAllReadBtn");
  if (markAll) markAll.addEventListener("click", () => {
    STATE.notif.forEach(n => (n.read = true));
    renderNotifications();
    updateNotifBadge();
  });

  const clearNotif = $("#clearNotifBtn");
  if (clearNotif) clearNotif.addEventListener("click", () => {
    STATE.notif = [];
    renderNotifications();
    updateNotifBadge();
  });

  // Map manual route filter dropdown (optional)
  const routeFilter = $("#routeFilter");
  if (routeFilter) {
    routeFilter.addEventListener("change", (e) => {
      STATE.selectedRouteFilter = e.target.value;
      renderBusList();
      updateBusVisibilityByActiveRoute();
    });
  }
}

// -----------------------------
// Map
// -----------------------------
function initMap() {
  const mapDiv = $("#map");
  if (!mapDiv) {
    showToast("ERROR: 找不到 #map。请确认 index.html 有 <div id='map'></div>。");
    return;
  }

  STATE.map = L.map("map").setView([3.205, 101.735], 14);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap"
  }).addTo(STATE.map);

  STATE.isMapReady = true;
  log("Map initialized (Leaflet).");

  addTrackMeControl(); // ✅ add geolocation buttons onto map
}

// -----------------------------
// Track Me (Geolocation)
// -----------------------------
function addTrackMeControl() {
  if (!STATE.map) return;

  const Ctrl = L.Control.extend({
    options: { position: "topright" },
    onAdd() {
      const container = L.DomUtil.create("div", "leaflet-bar");
      container.style.background = "#fff";

      const btnTrack = L.DomUtil.create("a", "", container);
      btnTrack.href = "#";
      btnTrack.title = "Track Me";
      btnTrack.innerHTML = "📍";
      btnTrack.style.width = "34px";
      btnTrack.style.height = "34px";
      btnTrack.style.display = "flex";
      btnTrack.style.alignItems = "center";
      btnTrack.style.justifyContent = "center";
      btnTrack.style.textDecoration = "none";

      const btnStop = L.DomUtil.create("a", "", container);
      btnStop.href = "#";
      btnStop.title = "Stop Tracking";
      btnStop.innerHTML = "⏹️";
      btnStop.style.width = "34px";
      btnStop.style.height = "34px";
      btnStop.style.display = "flex";
      btnStop.style.alignItems = "center";
      btnStop.style.justifyContent = "center";
      btnStop.style.textDecoration = "none";

      // Prevent map drag/zoom when clicking buttons
      L.DomEvent.disableClickPropagation(container);

      L.DomEvent.on(btnTrack, "click", (e) => {
        L.DomEvent.preventDefault(e);
        startTracking();
      });

      L.DomEvent.on(btnStop, "click", (e) => {
        L.DomEvent.preventDefault(e);
        stopTracking();
      });

      return container;
    }
  });

  STATE.map.addControl(new Ctrl());
}

function startTracking() {
  if (!navigator.geolocation) {
    pushNotif("Tracking unavailable", "Your browser does not support geolocation.");
    return;
  }

  if (STATE.geo.isTracking) {
    STATE.geo.follow = true;
    pushNotif("Tracking", "Already tracking. Follow is ON.");
    return;
  }

  const opts = {
    enableHighAccuracy: true,
    maximumAge: 5000,
    timeout: 15000
  };

  STATE.geo.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const acc = pos.coords.accuracy ?? null;

      STATE.geo.lastPos = { lat, lng, acc, ts: Date.now() };

      // marker
      if (!STATE.geo.marker) {
        STATE.geo.marker = L.circleMarker([lat, lng], { radius: 7 }).addTo(STATE.map);
        STATE.geo.marker.bindPopup("You are here");
      } else {
        STATE.geo.marker.setLatLng([lat, lng]);
      }

      // accuracy circle
      if (acc != null) {
        if (!STATE.geo.accuracyCircle) {
          STATE.geo.accuracyCircle = L.circle([lat, lng], { radius: acc }).addTo(STATE.map);
        } else {
          STATE.geo.accuracyCircle.setLatLng([lat, lng]);
          STATE.geo.accuracyCircle.setRadius(acc);
        }
      }

      // follow
      if (STATE.geo.follow) {
        STATE.map.setView([lat, lng], Math.max(STATE.map.getZoom(), 16));
      }
    },
    (err) => {
      // Common: permission denied, insecure origin, timeout
      pushNotif("Tracking error", `${err.message || "Unknown error"} (code ${err.code})`);
      log("Geolocation error: " + (err.message || err.code));
      stopTracking();
    },
    opts
  );

  STATE.geo.isTracking = true;
  STATE.geo.follow = true;
  pushNotif("Tracking started", "Your location will update in real time.");
  log("Tracking started (watchPosition).");
}

function stopTracking() {
  if (STATE.geo.watchId != null) {
    navigator.geolocation.clearWatch(STATE.geo.watchId);
  }
  STATE.geo.watchId = null;
  STATE.geo.isTracking = false;
  STATE.geo.follow = false;
  pushNotif("Tracking stopped", "Location tracking is now off.");
  log("Tracking stopped.");
}

// -----------------------------
// Protobuf + GTFS-RT
// -----------------------------
async function loadGtfsProto() {
  if (!window.protobuf) throw new Error("protobufjs not loaded. Put protobuf <script> BEFORE app.js.");
  const root = await protobuf.load("./gtfs-realtime.proto");
  GTFS_FeedMessage = root.lookupType("transit_realtime.FeedMessage");
  log("GTFS proto loaded.");
}

async function fetchVehicles() {
  if (!GTFS_FeedMessage) throw new Error("GTFS_FeedMessage is null (proto not loaded).");

  const resp = await fetch(GTFS_RT_URL);
  if (!resp.ok) throw new Error("GTFS-RT fetch failed: " + resp.status);

  const buffer = new Uint8Array(await resp.arrayBuffer());
  const message = GTFS_FeedMessage.decode(buffer);

  const vehicles = [];
  for (const ent of message.entity || []) {
    const v = ent.vehicle;
    if (!v?.position) continue;

    const lat = v.position.latitude;
    const lng = v.position.longitude;

    // Wangsa Maju bbox filter
    if (lat < WM_BBOX.minLat || lat > WM_BBOX.maxLat || lng < WM_BBOX.minLng || lng > WM_BBOX.maxLng) continue;

    vehicles.push({
      id: v.vehicle?.id || ent.id,
      lat, lng,
      speed: v.position.speed ?? null,
      routeId: v.trip?.routeId || null,
      timestampMs: v.timestamp ? Number(v.timestamp) * 1000 : Date.now()
    });
  }
  return vehicles;
}

// -----------------------------
// Math
// -----------------------------
function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = x => x * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function emaSmooth(prev, next, alpha = 0.45) {
  if (!prev) return next;
  return {
    lat: alpha * next.lat + (1 - alpha) * prev.lat,
    lng: alpha * next.lng + (1 - alpha) * prev.lng
  };
}
function isStopped(prev, next, speed) {
  if (speed != null && speed < 0.5) return true;
  if (!prev) return false;
  return haversineMeters(prev, next) < 12;
}

// -----------------------------
// Realtime marker upsert + animation
// -----------------------------
function upsertVehicle(v) {
  if (!STATE.isMapReady || !v.id) return;

  const st = STATE.vehicles.get(v.id) || {
    prev: null, next: null, smooth: null, lastTs: 0,
    marker: null, stopped: false, routeId: null, speed: null
  };

  st.prev = st.next || { lat: v.lat, lng: v.lng };
  st.next = { lat: v.lat, lng: v.lng };
  st.lastTs = v.timestampMs;
  st.routeId = v.routeId;
  st.speed = v.speed;

  st.smooth = emaSmooth(st.smooth, st.next);
  st.stopped = isStopped(st.prev, st.next, v.speed);

  if (!st.marker) {
    st.marker = L.marker([st.smooth.lat, st.smooth.lng]).addTo(STATE.map);
    st.marker.on("click", () => {
      STATE.onboardVehicleId = v.id;
      showBusInfo(v.id);
      pushNotif(`On-bus mode: ${v.id}`, "User icon will follow this bus.");
      log(`Onboard selected: ${v.id}`);
    });
  }

  STATE.vehicles.set(v.id, st);
}

function animate() {
  const now = Date.now();

  for (const [id, st] of STATE.vehicles.entries()) {
    const ageSec = (now - st.lastTs) / 1000;
    const lowConfidence = ageSec > 90;
    const dead = ageSec > 180;

    if (dead) { st.marker?.setOpacity(0.15); continue; }
    if (!st.marker) continue;

    if (st.stopped) {
      st.marker.setLatLng([st.smooth.lat, st.smooth.lng]);
    } else {
      const t = Math.min(1, ageSec / 30);
      const lat = st.prev.lat + (st.next.lat - st.prev.lat) * t;
      const lng = st.prev.lng + (st.next.lng - st.prev.lng) * t;
      st.smooth = emaSmooth(st.smooth, { lat, lng }, 0.55);
      st.marker.setLatLng([st.smooth.lat, st.smooth.lng]);
    }

    // base opacity from staleness
    const baseOpacity = lowConfidence ? 0.35 : 1.0;
    st.marker.setOpacity(baseOpacity);

    // onboard follow marker (follows bus)
    if (STATE.onboardVehicleId === id) {
      if (!STATE.onboardMarker) {
        STATE.onboardMarker = L.circleMarker([st.smooth.lat, st.smooth.lng], { radius: 7 }).addTo(STATE.map);
        STATE.onboardMarker.bindPopup("On bus");
      } else {
        STATE.onboardMarker.setLatLng([st.smooth.lat, st.smooth.lng]);
      }
    }
  }

  // route filter opacity wins over staleness base
  updateBusVisibilityByActiveRoute();

  requestAnimationFrame(animate);
}

// -----------------------------
// UI: Bus list
// -----------------------------
function renderBusList() {
  const busList = $("#busList");
  if (!busList) return;

  const filter = STATE.selectedRouteFilter || "ALL";
  const activeSet = STATE.activeRoute?.routeIds;
  const hasActiveRouteFilter = activeSet && activeSet.size > 0;

  const items = [];

  for (const [id, st] of STATE.vehicles.entries()) {
    // manual dropdown filter
    if (filter !== "ALL" && st.routeId && st.routeId !== filter) continue;

    // active route filter (only show related buses)
    if (hasActiveRouteFilter) {
      if (!st.routeId) continue;
      if (!activeSet.has(st.routeId)) continue;
    }

    const ageSec = Math.round((Date.now() - st.lastTs) / 1000);
    items.push({ id, st, ageSec });
  }

  items.sort((a, b) => a.ageSec - b.ageSec);

  busList.innerHTML = "";
  if (items.length === 0) {
    busList.innerHTML = `<div class="muted">No related buses right now (or API not reachable).</div>`;
    return;
  }

  for (const it of items) {
    const div = document.createElement("div");
    div.className = "item";
    div.innerHTML = `
      <div class="title">${it.id} ${it.st.routeId ? `<span class="tag">${it.st.routeId}</span>` : ""}</div>
      <div class="sub">Updated: ${it.ageSec}s ago • ${it.st.stopped ? "Stopped" : "Moving"}</div>
      <div class="pill">Tap to focus • Click marker to onboard</div>
    `;
    div.addEventListener("click", () => {
      if (it.st.marker) {
        const ll = it.st.marker.getLatLng();
        STATE.map.setView([ll.lat, ll.lng], 16);
      }
      showBusInfo(it.id);
      setView("map");
    });
    busList.appendChild(div);
  }
}

function showBusInfo(busId) {
  const info = $("#busInfo");
  if (!info) return;

  const st = STATE.vehicles.get(busId);
  if (!st) { info.textContent = "Bus not found."; return; }

  const ageSec = Math.round((Date.now() - st.lastTs) / 1000);
  const confidence = ageSec > 180 ? "DEAD" : ageSec > 90 ? "LOW" : "OK";

  info.textContent =
`Bus: ${busId}
Route: ${st.routeId || "-"}
Status: ${st.stopped ? "Stopped" : "Moving"}
Last update: ${ageSec}s ago
Confidence: ${confidence}
Tip: Click marker to set On-bus follow`;
}

// -----------------------------
// Notifications
// -----------------------------
function pushNotif(title, message) {
  STATE.notif.unshift({ id: crypto.randomUUID(), title, message, ts: Date.now(), read: false });
  renderNotifications();
  updateNotifBadge();
}
function updateNotifBadge() {
  const badge = $("#notifBadge");
  if (!badge) return;
  const unread = STATE.notif.filter(n => !n.read).length;
  if (unread > 0) { badge.textContent = unread; badge.classList.remove("hidden"); }
  else badge.classList.add("hidden");
}
function renderNotifications() {
  const wrap = $("#notifList");
  if (!wrap) return;

  wrap.innerHTML = "";
  if (STATE.notif.length === 0) {
    wrap.innerHTML = `<div class="muted">No notifications yet.</div>`;
    return;
  }

  for (const n of STATE.notif) {
    const div = document.createElement("div");
    div.className = `notif ${n.read ? "" : "unread"}`;
    div.innerHTML = `
      <div class="notifTitle">${escapeHtml(n.title)}</div>
      <div class="muted">${escapeHtml(n.message)}</div>
      <div class="notifTime">${new Date(n.ts).toLocaleString()}</div>
    `;
    div.addEventListener("click", () => {
      n.read = true;
      renderNotifications();
      updateNotifBadge();
    });
    wrap.appendChild(div);
  }
}
function escapeHtml(s) {
  return (s || "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// -----------------------------
// ROUTING: load graph data
// -----------------------------
async function loadRoutingData() {
  const [stops, edges, stopIndex] = await Promise.all([
    fetch("./data/stops.json").then(r => r.json()),
    fetch("./data/edges.json").then(r => r.json()),
    fetch("./data/stop_index.json").then(r => r.json())
  ]);

  STATE.stopsById = new Map(stops.map(s => [s.id, s]));
  STATE.stopIndex = stopIndex;

  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e);
  }
  STATE.graph = adj;

  // Fill datalist if exists
  const dl = $("#stopList");
  if (dl) {
    dl.innerHTML = "";
    for (const s of stopIndex) {
      const opt = document.createElement("option");
      opt.value = s.name;
      dl.appendChild(opt);
    }
  }

  log(`Routing data loaded: stops=${stops.length}, edges=${edges.length}`);
}

function resolveStopIdByName(name) {
  name = (name || "").trim().toLowerCase();
  if (!name) return null;

  const hit = STATE.stopIndex.find(s => s.name.toLowerCase() === name);
  if (hit) return hit.id;

  const alt = STATE.stopIndex.find(s => s.name.toLowerCase().includes(name));
  return alt ? alt.id : null;
}

// Dijkstra with optional penalty for walk edges (proxy for transfers)
function dijkstra(graph, startId, endId, transferPenaltySec = 0) {
  const dist = new Map();
  const prev = new Map();
  const prevEdge = new Map();
  const visited = new Set();

  const pq = [];
  const push = (id, d) => { pq.push({ id, d }); pq.sort((a, b) => a.d - b.d); };

  dist.set(startId, 0);
  push(startId, 0);

  while (pq.length) {
    const { id: u } = pq.shift();
    if (visited.has(u)) continue;
    visited.add(u);
    if (u === endId) break;

    const edges = graph.get(u) || [];
    for (const e of edges) {
      const v = e.to;
      let cost = e.sec;
      if (transferPenaltySec > 0 && e.mode === "walk") cost += transferPenaltySec;
      const alt = dist.get(u) + cost;

      if (!dist.has(v) || alt < dist.get(v)) {
        dist.set(v, alt);
        prev.set(v, u);
        prevEdge.set(v, e);
        push(v, alt);
      }
    }
  }

  if (!dist.has(endId)) return null;

  const pathStops = [];
  const pathEdges = [];
  let cur = endId;

  while (cur && cur !== startId) {
    pathStops.push(cur);
    const e = prevEdge.get(cur);
    if (e) pathEdges.push(e);
    cur = prev.get(cur);
  }
  pathStops.push(startId);
  pathStops.reverse();
  pathEdges.reverse();

  return { totalSec: dist.get(endId), pathStops, pathEdges };
}

// -----------------------------
// ACTIVE ROUTE: draw on map + filter buses
// -----------------------------
function clearActiveRouteOnMap() {
  if (!STATE.map) return;

  if (STATE.activeRoute.polyline) {
    STATE.map.removeLayer(STATE.activeRoute.polyline);
    STATE.activeRoute.polyline = null;
  }
  for (const m of STATE.activeRoute.stopMarkers) {
    STATE.map.removeLayer(m);
  }

  STATE.activeRoute.stopMarkers = [];
  STATE.activeRoute.stopIds = [];
  STATE.activeRoute.edges = [];
  STATE.activeRoute.routeIds = new Set();

  updateBusVisibilityByActiveRoute();
  renderBusList();
}

function collectRouteIdsFromPathEdges(pathEdges) {
  const set = new Set();
  for (const e of pathEdges || []) {
    if (e.mode === "bus" && Array.isArray(e.routes)) {
      for (const rid of e.routes) set.add(rid);
    }
  }
  return set;
}

function drawActiveRouteOnMap(pathStops, pathEdges) {
  if (!STATE.map || !STATE.stopsById || !STATE.stopsById.size) return;

  clearActiveRouteOnMap();

  const coords = [];
  const markers = [];

  for (const sid of pathStops) {
    const s = STATE.stopsById.get(sid);
    if (!s) continue;

    coords.push([s.lat, s.lng]);

    const mk = L.circleMarker([s.lat, s.lng], { radius: 6 }).addTo(STATE.map);
    mk.bindPopup(s.name);
    markers.push(mk);
  }

  if (coords.length >= 2) {
    const pl = L.polyline(coords, { weight: 5 }).addTo(STATE.map);
    STATE.activeRoute.polyline = pl;
    STATE.map.fitBounds(pl.getBounds(), { padding: [20, 20] });
  } else if (coords.length === 1) {
    STATE.map.setView(coords[0], 16);
  }

  STATE.activeRoute.stopIds = pathStops;
  STATE.activeRoute.edges = pathEdges;
  STATE.activeRoute.stopMarkers = markers;
  STATE.activeRoute.routeIds = collectRouteIdsFromPathEdges(pathEdges);

  updateBusVisibilityByActiveRoute();
  renderBusList();
}

function updateBusVisibilityByActiveRoute() {
  const activeSet = STATE.activeRoute?.routeIds;
  const hasRouteFilter = activeSet && activeSet.size > 0;

  for (const [, st] of STATE.vehicles.entries()) {
    if (!st.marker) continue;

    if (!hasRouteFilter) {
      // no active route: show normally
      st.marker.setOpacity(1);
      continue;
    }

    if (!st.routeId) {
      st.marker.setOpacity(0.20);
      continue;
    }

    if (activeSet.has(st.routeId)) st.marker.setOpacity(1);
    else st.marker.setOpacity(0.10);
  }
}

// -----------------------------
// ROUTES page action
// -----------------------------
function onFindRoutes() {
  const out = $("#routeResults");
  if (!out) return;

  out.classList.remove("muted");

  if (!STATE.graph) {
    out.textContent = "Routing data not loaded. Please run tools/build_graph.py to generate data/*.json first.";
    return;
  }

  const fromName = $("#fromStop")?.value || "";
  const toName = $("#toStop")?.value || "";
  const fromId = resolveStopIdByName(fromName);
  const toId = resolveStopIdByName(toName);

  if (!fromId || !toId) {
    out.textContent = "Please select From/To using stop names from the list (datalist).";
    return;
  }

  const pref = $("#pref")?.value || "FASTEST";
  const transferPenaltySec = pref === "FEWEST_TRANSFER" ? 240 : 0;

  const res = dijkstra(STATE.graph, fromId, toId, transferPenaltySec);
  if (!res) {
    out.textContent = "No route found in this current graph area. Try expanding bbox in build_graph.py.";
    return;
  }

  // Draw + filter + switch to map
  drawActiveRouteOnMap(res.pathStops, res.pathEdges);
  setView("map");

  // Print steps
  const mins = (res.totalSec / 60).toFixed(1);
  const lines = [];
  lines.push(`Total travel time: ${mins} min`);
  lines.push("");

  for (let i = 0; i < res.pathStops.length; i++) {
    const sid = res.pathStops[i];
    const s = STATE.stopsById.get(sid);
    lines.push(`${i + 1}. ${s ? s.name : sid}`);

    if (i < res.pathEdges.length) {
      const e = res.pathEdges[i];
      const segMin = Math.max(1, Math.round(e.sec / 60));
      const mode = (e.mode || "bus").toUpperCase();
      const routeTxt = (e.routes && e.routes.length) ? ` (routes: ${e.routes.join(", ")})` : "";
      lines.push(`   -> ${mode} ${segMin} min${routeTxt}`);
    }
  }

  out.textContent = lines.join("\n");

  const relatedRoutes = [...STATE.activeRoute.routeIds].slice(0, 8);
  pushNotif("Route selected", relatedRoutes.length
    ? `Showing buses for routes: ${relatedRoutes.join(", ")}`
    : "Route selected (no routeId found in edges, buses may not filter well)."
  );
}

// -----------------------------
// Realtime loop
// -----------------------------
async function realtimeLoop() {
  try {
    const vehicles = await fetchVehicles();
    vehicles.forEach(upsertVehicle);

    updateBusVisibilityByActiveRoute();
    renderBusList();
  } catch (e) {
    log("Realtime error: " + e.message);
    renderBusList();
  }
}

// -----------------------------
// Boot
// -----------------------------
async function boot() {
  bindUIEvents();
  setView("home");

  initMap();

  try { await loadGtfsProto(); }
  catch (e) { showToast("PROTO load failed: " + e.message); }

  try { await loadRoutingData(); }
  catch (e) { log("Routing data load failed: " + e.message); }

  realtimeLoop();
  setInterval(realtimeLoop, 30000);

  requestAnimationFrame(animate);

  const adminLocked = $("#adminLocked");
  if (adminLocked) adminLocked.textContent =
    "Live Map uses GTFS-RT; Routes uses GTFS Static graph + Dijkstra. Selecting a route draws it on map & filters relevant buses. Use 📍 to Track Me.";

  log("App booted.");
}

boot();
