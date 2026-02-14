import csv, json, math, os, statistics
from collections import defaultdict

# ---------------- CONFIG ----------------
# Wangsa Maju bbox（你之后要扩大范围就改这里）
WM_BBOX = dict(minLat=3.185, maxLat=3.235, minLng=101.700, maxLng=101.765)

WALK_MAX_METERS = 250
WALK_SPEED_MPS = 1.25
MIN_EDGE_SEC = 30

# Folder layout (based on fypcode/)
BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
GTFS_DIR = os.path.join(BASE_DIR, "gtfs")
OUT_DIR  = os.path.join(BASE_DIR, "smart-bus", "data")

def haversine_m(lat1, lon1, lat2, lon2):
    R = 6371000.0
    toRad = math.pi / 180.0
    dLat = (lat2 - lat1) * toRad
    dLon = (lon2 - lon1) * toRad
    a = math.sin(dLat/2)**2 + math.cos(lat1*toRad)*math.cos(lat2*toRad)*math.sin(dLon/2)**2
    return 2 * R * math.asin(math.sqrt(a))

def in_bbox(lat, lng, bb):
    return bb["minLat"] <= lat <= bb["maxLat"] and bb["minLng"] <= lng <= bb["maxLng"]

def parse_hhmmss_to_sec(s):
    parts = s.strip().split(":")
    if len(parts) != 3:
        return None
    h, m, sec = map(int, parts)
    return h*3600 + m*60 + sec

def load_csv(path):
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))

def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    stops_path = os.path.join(GTFS_DIR, "stops.txt")
    trips_path = os.path.join(GTFS_DIR, "trips.txt")
    stt_path   = os.path.join(GTFS_DIR, "stop_times.txt")

    if not os.path.exists(stops_path):
        raise SystemExit(f"Missing {stops_path}")
    if not os.path.exists(trips_path):
        raise SystemExit(f"Missing {trips_path}")
    if not os.path.exists(stt_path):
        raise SystemExit(f"Missing {stt_path}")

    stops_rows = load_csv(stops_path)
    trips_rows = load_csv(trips_path)
    stt_rows   = load_csv(stt_path)

    # 1) Stops within bbox
    stops = {}
    for r in stops_rows:
        try:
            lat = float(r["stop_lat"])
            lng = float(r["stop_lon"])
        except:
            continue
        if in_bbox(lat, lng, WM_BBOX):
            sid = r["stop_id"]
            name = r.get("stop_name", sid)
            stops[sid] = {"id": sid, "name": name, "lat": lat, "lng": lng}

    if len(stops) < 5:
        raise SystemExit(f"Too few stops in bbox: {len(stops)}. Expand WM_BBOX or check gtfs files.")

    print(f"Stops in bbox: {len(stops)}")

    # 2) trip_id -> route_id
    trip_to_route = {}
    for t in trips_rows:
        trip_id = t.get("trip_id")
        route_id = t.get("route_id")
        if trip_id:
            trip_to_route[trip_id] = route_id

    # 3) stop_times group by trip
    trip_stop_times = defaultdict(list)
    for r in stt_rows:
        trip_id = r.get("trip_id")
        stop_id = r.get("stop_id")
        if not trip_id or stop_id not in stops:
            continue

        arr = r.get("arrival_time")
        dep = r.get("departure_time")
        seq = r.get("stop_sequence")

        arr_s = parse_hhmmss_to_sec(arr) if arr else None
        dep_s = parse_hhmmss_to_sec(dep) if dep else None
        try:
            seq_i = int(seq)
        except:
            continue

        tsec = arr_s if arr_s is not None else dep_s
        if tsec is None:
            continue

        trip_stop_times[trip_id].append((seq_i, stop_id, tsec))

    # 4) consecutive stops => edges samples
    edge_samples = defaultdict(list)
    edge_routes  = defaultdict(set)

    for trip_id, lst in trip_stop_times.items():
        lst.sort(key=lambda x: x[0])
        for i in range(len(lst)-1):
            _, a_id, a_t = lst[i]
            _, b_id, b_t = lst[i+1]
            dt = b_t - a_t
            if dt <= 0:
                continue
            edge_samples[(a_id, b_id)].append(dt)
            rid = trip_to_route.get(trip_id)
            if rid:
                edge_routes[(a_id, b_id)].add(rid)

    if len(edge_samples) < 5:
        raise SystemExit("Too few transit edges found. Expand bbox or verify stop_times/trips.")

    edges = []
    for (a, b), samples in edge_samples.items():
        w = int(statistics.median(samples))
        w = max(w, MIN_EDGE_SEC)
        edges.append({
            "from": a,
            "to": b,
            "sec": w,
            "mode": "bus",
            "routes": sorted(list(edge_routes[(a, b)]))[:8]
        })

    print(f"Transit edges: {len(edges)}")

    # 5) add walking transfer edges
    stop_ids = list(stops.keys())
    for i in range(len(stop_ids)):
        s1 = stops[stop_ids[i]]
        for j in range(i+1, len(stop_ids)):
            s2 = stops[stop_ids[j]]
            d = haversine_m(s1["lat"], s1["lng"], s2["lat"], s2["lng"])
            if d <= WALK_MAX_METERS:
                sec = int(d / WALK_SPEED_MPS)
                sec = max(sec, MIN_EDGE_SEC)
                edges.append({"from": s1["id"], "to": s2["id"], "sec": sec, "mode": "walk", "routes": []})
                edges.append({"from": s2["id"], "to": s1["id"], "sec": sec, "mode": "walk", "routes": []})

    print(f"Total edges (with walk): {len(edges)}")

    stop_list = sorted(stops.values(), key=lambda x: x["name"].lower())
    stop_index = [{"id": s["id"], "name": s["name"]} for s in stop_list]

    with open(os.path.join(OUT_DIR, "stops.json"), "w", encoding="utf-8") as f:
        json.dump(stop_list, f, ensure_ascii=False, indent=2)
    with open(os.path.join(OUT_DIR, "edges.json"), "w", encoding="utf-8") as f:
        json.dump(edges, f, ensure_ascii=False, indent=2)
    with open(os.path.join(OUT_DIR, "stop_index.json"), "w", encoding="utf-8") as f:
        json.dump(stop_index, f, ensure_ascii=False, indent=2)

    print("✅ Wrote smart-bus/data/*.json successfully")

if __name__ == "__main__":
    main()
