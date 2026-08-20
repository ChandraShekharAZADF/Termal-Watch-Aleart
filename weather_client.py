import requests
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

WEATHER_API_KEY = "bb1153f8a0f54fff80e55455263107"
WEATHER_API_BASE = "https://api.weatherapi.com/v1/current.json"
WEATHER_CACHE_TTL = 900  # 15 minutes

_weather_cache = {
    "timestamp": 0.0,
    "data": None
}


def _fetch_batch(coords_chunk):
    """
    Fetches weather for up to 50 locations in a single WeatherAPI bulk POST.
    coords_chunk: list of {'id': int, 'lat': float, 'lon': float}
    Returns dict mapping plant_id -> weather dict.
    """
    bulk_url = f"{WEATHER_API_BASE}?key={WEATHER_API_KEY}&q=bulk"
    payload = {
        "locations": [
            {"q": f"{c['lat']},{c['lon']}", "custom_id": str(c['id'])}
            for c in coords_chunk
        ]
    }
    try:
        resp = requests.post(bulk_url, json=payload,
                             headers={"Content-Type": "application/json"},
                             timeout=25)
        resp.raise_for_status()
        result = {}
        for item in resp.json().get("bulk", []):
            q = item.get("query", {})
            cid = q.get("custom_id")
            if not cid:
                continue
            plant_id = int(cid)
            cur = q.get("current", {})
            cond = cur.get("condition", {})
            result[plant_id] = {
                "temp":           cur.get("temp_c"),
                "humidity":       cur.get("humidity"),
                "precipitation":  cur.get("precip_mm", 0.0),
                "rain":           cur.get("precip_mm", 0.0),
                "wind_speed":     cur.get("wind_kph", 0.0),
                "wind_gusts":     cur.get("gust_kph", 0.0),
                "weather_code":   cond.get("code", 0),
                "condition_text": cond.get("text", "N/A"),
                "condition_icon": cond.get("icon", ""),
                "time":           cur.get("last_updated", "")
            }
        return result
    except Exception as e:
        print(f"[WeatherAPI] Batch fetch error ({len(coords_chunk)} plants): {e}")
        return {}


def get_weather_for_plants(plants, force_refresh=False):
    """Alias for backward compatibility."""
    return get_weather_for_nodes(plants, force_refresh=force_refresh)


def get_weather_for_nodes(nodes, force_refresh=False):
    """
    Returns a dict mapping node_id -> weather dict for all nodes (plants and substations).
    Uses a 15-minute in-memory cache. Pass force_refresh=True to bypass.
    """
    global _weather_cache

    now = time.time()
    if (not force_refresh
            and _weather_cache["data"] is not None
            and (now - _weather_cache["timestamp"]) < WEATHER_CACHE_TTL):
        print("[WeatherAPI] Serving from cache.")
        return _weather_cache["data"]

    print(f"[WeatherAPI] Fetching fresh weather for {len(nodes)} locations...")
    coords = [{"id": n["id"], "lat": n["latitude"], "lon": n["longitude"]}
              for n in nodes]

    all_data = {}
    chunk_size = 50  # WeatherAPI bulk limit
    chunks = [coords[i:i + chunk_size] for i in range(0, len(coords), chunk_size)]

    print(f"[WeatherAPI] Querying {len(chunks)} batches in parallel...")
    with ThreadPoolExecutor(max_workers=8) as executor:
        future_to_chunk = {executor.submit(_fetch_batch, chunk): chunk for chunk in chunks}
        for future in as_completed(future_to_chunk):
            batch = future.result()
            if batch:
                all_data.update(batch)

    if all_data:
        _weather_cache["timestamp"] = now
        _weather_cache["data"] = all_data
        print(f"[WeatherAPI] Cached weather for {len(all_data)} locations.")
    elif _weather_cache["data"] is not None:
        print("[WeatherAPI] Fetch failed — using stale cache.")
        return _weather_cache["data"]


    return all_data


def evaluate_alerts(nodes, weather_data, rain_threshold=30.0, wind_threshold=50.0):
    """
    Evaluates each node (plant or substation) against thresholds.
    Returns:
      nodes_with_weather: list of node dicts enriched with weather + alert fields
      alerts_summary:      flat list of individual alert dicts for the sidebar feed
    """
    nodes_with_weather = []
    alerts_summary = []

    for node in nodes:
        nid = node["id"]
        weather = weather_data.get(nid, {})

        nw = dict(node)
        nw["weather"] = weather

        alerts = []
        is_alert = False

        if weather:
            rain = float(weather.get("rain") or 0.0)
            wind = float(weather.get("wind_speed") or 0.0)
            temp = weather.get("temp")

            if rain >= rain_threshold:
                sev = "Critical" if rain >= rain_threshold * 1.5 else "Warning"
                alerts.append({
                    "type":     "Heavy Rain",
                    "severity": sev,
                    "message":  f"Heavy rainfall: {rain:.2f} mm/h (threshold: {rain_threshold:.1f} mm/h)"
                })
                is_alert = True

            if wind >= wind_threshold:
                sev = "Critical" if wind >= wind_threshold * 1.5 else "Warning"
                alerts.append({
                    "type":     "High Wind",
                    "severity": sev,
                    "message":  f"High wind speed: {wind:.1f} km/h (threshold: {wind_threshold:.1f} km/h)"
                })
                is_alert = True

            if temp is not None and temp >= 43.0:
                alerts.append({
                    "type":     "Extreme Heat",
                    "severity": "Warning",
                    "message":  f"Extreme heat: {temp:.1f}°C (threshold: 43.0°C)"
                })
                is_alert = True

        nw["is_alert"] = is_alert
        nw["alerts"]   = alerts
        nodes_with_weather.append(nw)

        node_type = node.get("type") or "Substation"

        for a in alerts:
            alerts_summary.append({
                "node_id":    node["id"],
                "node_name":  node["name"],
                "node_type":  node_type,
                # Compatibility properties for existing frontend code
                "plant_id":   node["id"],
                "plant_name": node["name"],
                "plant_type": node_type,
                "operator":   node.get("operator", "Unknown"),
                "latitude":   node["latitude"],
                "longitude":  node["longitude"],
                "alert_type": a["type"],
                "severity":   a["severity"],
                "message":    a["message"]
            })

    return nodes_with_weather, alerts_summary


_point_weather_cache = {}  # (lat, lon) -> (timestamp, weather_dict)
POINT_CACHE_TTL = 300  # 5 minutes for point queries

def get_weather_for_point(lat, lon, radius_km=10.0):
    """
    Fetches current weather for a specific latitude and longitude.
    Uses a 5-minute cache.
    """
    key = (round(lat, 3), round(lon, 3))
    now = time.time()
    
    if key in _point_weather_cache:
        ts, data = _point_weather_cache[key]
        if now - ts < POINT_CACHE_TTL:
            print(f"[WeatherAPI] Point cache hit for {key}")
            return data

    url = f"{WEATHER_API_BASE}?key={WEATHER_API_KEY}&q={lat},{lon}"
    try:
        print(f"[WeatherAPI] Fetching weather for point {lat}, {lon} ...")
        resp = requests.get(url, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        
        cur = data.get("current", {})
        cond = cur.get("condition", {})
        
        weather = {
            "temp":           cur.get("temp_c"),
            "humidity":       cur.get("humidity"),
            "precipitation":  cur.get("precip_mm", 0.0),
            "rain":           cur.get("precip_mm", 0.0),
            "wind_speed":     cur.get("wind_kph", 0.0),
            "wind_gusts":     cur.get("gust_kph", 0.0),
            "weather_code":   cond.get("code", 0),
            "condition_text": cond.get("text", "N/A"),
            "condition_icon": cond.get("icon", ""),
            "time":           cur.get("last_updated", "")
        }
        _point_weather_cache[key] = (now, weather)
        return weather
    except Exception as e:
        print(f"[WeatherAPI] Point fetch error ({lat},{lon}): {e}")
        return {}


_forecast_cache = {}  # (lat, lon) -> (timestamp, forecast_data)
FORECAST_CACHE_TTL = 1800  # 30 minutes

def get_weather_forecast(lat, lon, days=3):
    """
    Fetches 3-day weather forecast (today, tomorrow, day after) with hourly data.
    Uses a 30-minute cache.
    """
    key = (round(lat, 3), round(lon, 3))
    now = time.time()
    
    if key in _forecast_cache:
        ts, data = _forecast_cache[key]
        if now - ts < FORECAST_CACHE_TTL:
            print(f"[WeatherAPI] Forecast cache hit for {key}")
            return data

    forecast_url = f"https://api.weatherapi.com/v1/forecast.json?key={WEATHER_API_KEY}&q={lat},{lon}&days={days}"
    try:
        print(f"[WeatherAPI] Fetching forecast for {lat}, {lon} ...")
        resp = requests.get(forecast_url, timeout=12)
        resp.raise_for_status()
        data = resp.json()
        
        forecast_days = []
        for fd in data.get("forecast", {}).get("forecastday", []):
            day_data = fd.get("day", {})
            hour_data = []
            
            for h in fd.get("hour", []):
                hour_data.append({
                    "time": h.get("time"),
                    "temp": h.get("temp_c"),
                    "rain": h.get("precip_mm", 0.0),
                    "wind_speed": h.get("wind_kph", 0.0),
                    "condition_text": h.get("condition", {}).get("text", "N/A"),
                    "condition_icon": h.get("condition", {}).get("icon", "")
                })
                
            forecast_days.append({
                "date": fd.get("date"),
                "avg_temp": day_data.get("avgtemp_c"),
                "max_wind": day_data.get("maxwind_kph"),
                "total_precip": day_data.get("totalprecip_mm"),
                "condition_text": day_data.get("condition", {}).get("text", "N/A"),
                "condition_icon": day_data.get("condition", {}).get("icon", ""),
                "hours": hour_data
            })
            
        result = {
            "location": data.get("location", {}).get("name"),
            "forecast": forecast_days
        }
        _forecast_cache[key] = (now, result)
        return result
    except Exception as e:
        print(f"[WeatherAPI] Forecast fetch error ({lat},{lon}): {e}")
        return {}


if __name__ == "__main__":
    import db
    db.init_db()
    nodes = db.get_plants()[:5] + db.get_substations()[:5]
    weather = get_weather_for_nodes(nodes, force_refresh=True)
    nw, alerts = evaluate_alerts(nodes, weather, rain_threshold=0.0, wind_threshold=5.0)
    for p in nw:
        w = p["weather"]
        t = p.get("type") or "Substation"
        print(f"{p['name']} | {t} | "
              f"Temp={w.get('temp')}°C | "
              f"Rain={w.get('rain')} mm | "
              f"Wind={w.get('wind_speed')} km/h | "
              f"Cond={w.get('condition_text')} | "
              f"Alert={p['is_alert']}")
    print(f"\nTotal alerts triggered: {len(alerts)}")
