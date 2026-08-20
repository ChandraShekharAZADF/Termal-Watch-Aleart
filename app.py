import pkgutil
import importlib
import os

# Compatibility shim: some Python builds remove `pkgutil.get_loader`.
# Provide a lightweight fallback that returns an object with `get_data()` used by Flask/Jinja.
if not hasattr(pkgutil, 'get_loader'):
    def _get_loader(name):
        try:
            spec = importlib.util.find_spec(name)
            if spec is None:
                return None
            loader = spec.loader
            class _L:
                def __init__(self, loader, spec):
                    self.loader = loader
                    self.spec = spec
                def get_data(self, path):
                    if hasattr(self.loader, 'get_data'):
                        return self.loader.get_data(path)
                    # Try reading file directly; resolve relative to package if needed
                    try:
                        with open(path, 'rb') as f:
                            return f.read()
                    except Exception:
                        base = getattr(self.spec, 'origin', None)
                        if base:
                            base_dir = os.path.dirname(base)
                            candidate = os.path.join(base_dir, path)
                            try:
                                with open(candidate, 'rb') as f:
                                    return f.read()
                            except Exception:
                                pass
                    raise FileNotFoundError(path)
            return _L(loader, spec)
        except Exception:
            return None
    pkgutil.get_loader = _get_loader

from flask import Flask, jsonify, request, render_template
import db
import weather_client
import time

app = Flask(__name__, template_folder='templates', static_folder='static')

# Initialize DB on startup
db.init_db()

@app.route('/')
def index():
    return render_template('index.html')

@app.route('/api/plants')
def api_plants():
    try:
        force_refresh = request.args.get('force_refresh', 'false').lower() == 'true'
        if force_refresh:
            db.fetch_and_cache_plants()
        plants = db.get_plants()
        return jsonify({
            "status": "success",
            "count": len(plants),
            "plants": plants
        })
    except Exception as e:
        return jsonify({
            "status": "error",
            "message": str(e)
        }), 500

@app.route('/api/substations')
def api_substations():
    try:
        substations = db.get_substations()
        return jsonify({
            "status": "success",
            "count": len(substations),
            "substations": substations
        })
    except Exception as e:
        return jsonify({
            "status": "error",
            "message": str(e)
        }), 500

@app.route('/api/lines')
def api_lines():
    try:
        lines = db.get_lines()
        return jsonify({
            "status": "success",
            "count": len(lines),
            "lines": lines
        })
    except Exception as e:
        return jsonify({
            "status": "error",
            "message": str(e)
        }), 500

@app.route('/api/weather')
def api_weather():
    # Parse thresholds from query parameters
    try:
        rain_threshold = float(request.args.get('rain_threshold', 30.0))
    except ValueError:
        rain_threshold = 30.0
        
    try:
        wind_threshold = float(request.args.get('wind_threshold', 50.0))
    except ValueError:
        wind_threshold = 50.0
        
    force_refresh = request.args.get('force_refresh', 'false').lower() == 'true'
    
    try:
        # 1. Load plants and substations
        plants = db.get_plants()
        substations = db.get_substations()
        
        # Optional filter parameter
        plant_ids_param = request.args.get('plant_ids')
        if plant_ids_param:
            try:
                wanted = set(int(x) for x in plant_ids_param.split(',') if x.strip())
                plants = [p for p in plants if p['id'] in wanted]
                substations = [s for s in substations if s['id'] in wanted]
            except Exception:
                pass
                
        all_nodes = plants + substations
        if not all_nodes:
            return jsonify({
                "status": "success",
                "plants": [],
                "substations": [],
                "alerts": [],
                "stats": {
                    "total_plants": 0,
                    "total_substations": 0,
                    "total_alerts": 0,
                    "alert_rate": 0.0
                }
            })
            
        # 2. Fetch weather details for all nodes (both plants and substations)
        weather_data = weather_client.get_weather_for_nodes(all_nodes, force_refresh=force_refresh)
        
        # 3. Evaluate alerts based on thresholds
        plants_with_weather, plant_alerts = weather_client.evaluate_alerts(
            plants, weather_data, rain_threshold=rain_threshold, wind_threshold=wind_threshold
        )
        substations_with_weather, substation_alerts = weather_client.evaluate_alerts(
            substations, weather_data, rain_threshold=rain_threshold, wind_threshold=wind_threshold
        )
        
        alerts_summary = plant_alerts + substation_alerts
        
        # 4. Generate statistics for the dashboard
        total_plants = len(plants)
        total_substations = len(substations)
        
        alert_plants_count = sum(1 for p in plants_with_weather if p["is_alert"])
        alert_substations_count = sum(1 for s in substations_with_weather if s["is_alert"])
        
        total_alert_nodes = alert_plants_count + alert_substations_count
        alert_rate = (total_alert_nodes / (total_plants + total_substations)) * 100 if (total_plants + total_substations) > 0 else 0.0
        
        # Breakdown by plant type
        type_counts = {}
        alert_type_counts = {}
        for p in plants_with_weather:
            ptype = p["type"]
            type_counts[ptype] = type_counts.get(ptype, 0) + 1
            if p["is_alert"]:
                alert_type_counts[ptype] = alert_type_counts.get(ptype, 0) + 1
                
        # Count of alert types
        rain_alerts = sum(1 for a in alerts_summary if a["alert_type"] == "Heavy Rain")
        wind_alerts = sum(1 for a in alerts_summary if a["alert_type"] == "High Wind")
        heat_alerts = sum(1 for a in alerts_summary if a["alert_type"] == "Extreme Heat")
        
        return jsonify({
            "status": "success",
            "plants": plants_with_weather,
            "substations": substations_with_weather,
            "alerts": alerts_summary,
            "stats": {
                "total_plants": total_plants,
                "total_substations": total_substations,
                "total_alerts": len(alerts_summary),
                "alert_plants_count": alert_plants_count,
                "alert_substations_count": alert_substations_count,
                "alert_rate": round(alert_rate, 2),
                "type_breakdown": type_counts,
                "alert_breakdown_by_type": alert_type_counts,
                "alert_type_breakdown": {
                    "rain": rain_alerts,
                    "wind": wind_alerts,
                    "heat": heat_alerts
                },
                "last_weather_fetch": time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(weather_client._weather_cache["timestamp"]))
            }
        })
        
    except Exception as e:
        import traceback
        traceback.print_exc()
        return jsonify({
            "status": "error",
            "message": str(e)
        }), 500



@app.route('/api/weather_point')
def api_weather_point():
    """Return aggregated weather around a given lat/lon (query params: lat, lon, radius_km)."""
    try:
        lat = float(request.args.get('lat'))
        lon = float(request.args.get('lon'))
    except Exception:
        return jsonify({"status":"error","message":"lat and lon required"}), 400

    try:
        radius = float(request.args.get('radius_km', 10.0))
    except Exception:
        radius = 10.0

    try:
        summary = weather_client.get_weather_for_point(lat, lon, radius_km=radius)
        return jsonify({"status":"success","summary":summary})
    except Exception as e:
        return jsonify({"status":"error","message":str(e)}), 500

@app.route('/api/weather_forecast')
def api_weather_forecast():
    """Return 3-day weather forecast with hourly data for a given lat/lon."""
    try:
        lat = float(request.args.get('lat'))
        lon = float(request.args.get('lon'))
    except Exception:
        return jsonify({"status":"error","message":"lat and lon required"}), 400

    try:
        days = int(request.args.get('days', 3))
    except Exception:
        days = 3

    try:
        forecast = weather_client.get_weather_forecast(lat, lon, days=days)
        return jsonify({"status":"success","forecast":forecast})
    except Exception as e:
        return jsonify({"status":"error","message":str(e)}), 500

if __name__ == "__main__":
    print("Starting flask server...")
    app.run(host="0.0.0.0", port=5000, debug=True)
