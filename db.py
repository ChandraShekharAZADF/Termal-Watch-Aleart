import sqlite3
import requests
import json
import time
from datetime import datetime, timedelta

DB_FILE = "plants.db"
CACHE_EXPIRATION_HOURS = 24

OVERPASS_MIRRORS = [
    "https://lz4.overpass-api.de/api/interpreter",
    "https://z.overpass-api.de/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter"
]

PLANTS_QUERY = """
[out:json][timeout:60];
(
  node["power"="plant"](8.0, 68.0, 37.0, 97.0);
  way["power"="plant"](8.0, 68.0, 37.0, 97.0);
  relation["power"="plant"](8.0, 68.0, 37.0, 97.0);
);
out center;
"""

SUBSTATIONS_QUERY = """
[out:json][timeout:60];
(
  node["power"="substation"]["voltage"~"^(400000|765000)"](8.0, 68.0, 37.0, 97.0);
  way["power"="substation"]["voltage"~"^(400000|765000)"](8.0, 68.0, 37.0, 97.0);
);
out center;
"""

LINES_QUERY = """
[out:json][timeout:90];
(
  way["power"="line"]["voltage"~"^(400000|765000)"](8.0, 68.0, 37.0, 97.0);
);
out geom;
"""

def get_db_connection():
    conn = sqlite3.connect(DB_FILE)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    conn = get_db_connection()
    cursor = conn.cursor()
    
    # Create plants table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS plants (
        id INTEGER PRIMARY KEY,
        name TEXT,
        type TEXT,
        latitude REAL,
        longitude REAL,
        operator TEXT,
        capacity TEXT,
        source_raw TEXT
    )
    """)
    
    # Create substations table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS substations (
        id INTEGER PRIMARY KEY,
        name TEXT,
        latitude REAL,
        longitude REAL,
        voltage TEXT,
        operator TEXT,
        source_raw TEXT
    )
    """)
    
    # Create lines table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS lines (
        id INTEGER PRIMARY KEY,
        name TEXT,
        voltage TEXT,
        operator TEXT,
        geometry TEXT
    )
    """)
    
    # Create cache metadata table
    cursor.execute("""
    CREATE TABLE IF NOT EXISTS cache_metadata (
        key TEXT PRIMARY KEY,
        value TEXT
    )
    """)
    
    conn.commit()
    conn.close()

def is_cache_stale():
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT value FROM cache_metadata WHERE key = 'last_fetch'")
    row = cursor.fetchone()
    conn.close()
    
    if not row:
        return True
        
    last_fetch_ts = float(row['value'])
    # Cache is stale if elapsed time exceeds CACHE_EXPIRATION_HOURS
    elapsed = time.time() - last_fetch_ts
    return elapsed > (CACHE_EXPIRATION_HOURS * 3600)

def query_overpass(query_str, timeout=60):
    for mirror in OVERPASS_MIRRORS:
        try:
            print(f"Trying Overpass mirror: {mirror} ...")
            headers = {
                'User-Agent': 'PowerPlantAlertSystem/1.0 (contact: support@powerplantalerts.net)'
            }
            response = requests.post(mirror, data={'data': query_str}, headers=headers, timeout=timeout)
            if response.status_code == 200:
                print(f"Success from mirror: {mirror}")
                return response.json()
            else:
                print(f"Mirror {mirror} returned status code {response.status_code}")
        except Exception as e:
            print(f"Error querying mirror {mirror}: {e}")
    return None

def fetch_and_cache_plants():
    """Fetches and caches plants, substations, and transmission lines."""
    print("Starting grid data cache update...")
    
    # 1. Fetch plants
    plants_raw = query_overpass(PLANTS_QUERY, timeout=60)
    if not plants_raw:
        print("Failed to fetch plants from Overpass API.")
    
    # 2. Fetch substations
    substations_raw = query_overpass(SUBSTATIONS_QUERY, timeout=60)
    if not substations_raw:
        print("Failed to fetch substations from Overpass API.")
        
    # 3. Fetch transmission lines
    lines_raw = query_overpass(LINES_QUERY, timeout=90)
    if not lines_raw:
        print("Failed to fetch lines from Overpass API.")
        
    conn = get_db_connection()
    cursor = conn.cursor()
    
    # Process Plants
    plants_inserted = 0
    if plants_raw:
        elements = plants_raw.get("elements", [])
        plants_to_insert = []
        for elem in elements:
            elem_id = elem.get("id")
            tags = elem.get("tags", {})
            lat = elem.get("lat") or elem.get("center", {}).get("lat")
            lon = elem.get("lon") or elem.get("center", {}).get("lon")
            
            if not lat or not lon:
                continue
                
            source_raw = (
                tags.get("plant:source") or 
                tags.get("source") or 
                tags.get("generator:source") or 
                tags.get("fuel") or 
                "unknown"
            ).lower()
            
            name_lower = tags.get("name", "").lower()
            is_thermal = False
            plant_type = "Other"
            
            if "coal" in source_raw or "coal" in name_lower:
                is_thermal = True
                plant_type = "Coal"
            elif "gas" in source_raw or "gas" in name_lower:
                is_thermal = True
                plant_type = "Gas"
            elif any(o in source_raw for o in ["oil", "diesel", "petrol", "liquid"]):
                is_thermal = True
                plant_type = "Oil"
            elif "thermal" in name_lower:
                is_thermal = True
                plant_type = "Coal"
                
            if not is_thermal:
                continue
                
            name = tags.get("name") or f"Thermal Plant #{elem_id}"
            operator = tags.get("operator", "Unknown Operator")
            capacity = tags.get("plant:output:electricity") or tags.get("capacity") or "Unknown"
            
            plants_to_insert.append((
                elem_id, name, plant_type, float(lat), float(lon), operator, capacity, source_raw
            ))
            
        if plants_to_insert:
            cursor.execute("DELETE FROM plants")
            cursor.executemany("""
            INSERT INTO plants (id, name, type, latitude, longitude, operator, capacity, source_raw)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, plants_to_insert)
            plants_inserted = len(plants_to_insert)
            print(f"Cached {plants_inserted} thermal plants.")
            
    # Process Substations
    substations_inserted = 0
    if substations_raw:
        elements = substations_raw.get("elements", [])
        substations_to_insert = []
        for elem in elements:
            elem_id = elem.get("id")
            tags = elem.get("tags", {})
            lat = elem.get("lat") or elem.get("center", {}).get("lat")
            lon = elem.get("lon") or elem.get("center", {}).get("lon")
            
            if not lat or not lon:
                continue
                
            name = tags.get("name") or f"Substation #{elem_id}"
            voltage = tags.get("voltage") or "Unknown"
            operator = tags.get("operator", "Unknown Operator")
            sub_type = tags.get("substation") or "substation"
            
            substations_to_insert.append((
                elem_id, name, float(lat), float(lon), voltage, operator, sub_type
            ))
            
        if substations_to_insert:
            cursor.execute("DELETE FROM substations")
            cursor.executemany("""
            INSERT INTO substations (id, name, latitude, longitude, voltage, operator, source_raw)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """, substations_to_insert)
            substations_inserted = len(substations_to_insert)
            print(f"Cached {substations_inserted} substations.")
            
    # Process Lines
    lines_inserted = 0
    if lines_raw:
        elements = lines_raw.get("elements", [])
        lines_to_insert = []
        for elem in elements:
            elem_id = elem.get("id")
            tags = elem.get("tags", {})
            geom = elem.get("geometry", [])
            
            if not geom:
                continue
                
            # Compress coordinate precision to 4 decimal places to reduce payload size
            coords = [[round(pt["lat"], 4), round(pt["lon"], 4)] for pt in geom]
            geom_str = json.dumps(coords)
            
            name = tags.get("name") or f"Line #{elem_id}"
            voltage = tags.get("voltage") or "Unknown"
            operator = tags.get("operator", "Unknown Operator")
            
            lines_to_insert.append((
                elem_id, name, voltage, operator, geom_str
            ))
            
        if lines_to_insert:
            cursor.execute("DELETE FROM lines")
            cursor.executemany("""
            INSERT INTO lines (id, name, voltage, operator, geometry)
            VALUES (?, ?, ?, ?, ?)
            """, lines_to_insert)
            lines_inserted = len(lines_to_insert)
            print(f"Cached {lines_inserted} transmission lines.")
            
    # Update cache metadata timestamp if we actually fetched something successfully
    if plants_raw or substations_raw or lines_raw:
        cursor.execute("""
        INSERT OR REPLACE INTO cache_metadata (key, value)
        VALUES ('last_fetch', ?)
        """, (str(time.time()),))
        
    conn.commit()
    conn.close()
    
    return plants_inserted

def get_plants():
    init_db()
    if is_cache_stale():
        try:
            fetch_and_cache_plants()
        except Exception as e:
            print(f"Cache refresh failed, trying to read whatever is in DB: {e}")
            
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM plants")
    rows = cursor.fetchall()
    conn.close()
    return [dict(row) for row in rows]

def get_substations():
    init_db()
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM substations")
    rows = cursor.fetchall()
    conn.close()
    return [dict(row) for row in rows]

def get_lines():
    init_db()
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM lines")
    rows = cursor.fetchall()
    conn.close()
    
    result = []
    for row in rows:
        d = dict(row)
        try:
            d["geometry"] = json.loads(d["geometry"])
        except Exception:
            d["geometry"] = []
        result.append(d)
    return result

if __name__ == "__main__":
    init_db()
    plants = get_plants()
    substations = get_substations()
    lines = get_lines()
    print(f"Total plants in DB: {len(plants)}")
    print(f"Total substations in DB: {len(substations)}")
    print(f"Total transmission lines in DB: {len(lines)}")
