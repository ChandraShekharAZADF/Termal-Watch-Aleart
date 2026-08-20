// ==========================================================================
// CONSTANTS & STATE
// ==========================================================================
const RAIN_THRESHOLD = 30.0;   // mm/h
const WIND_THRESHOLD = 50.0;   // km/h

// India center
const REGION_CENTER = [20.5, 78.9];
const DEFAULT_ZOOM  = 5;

let map, clusterGroup, linesLayerGroup;
let plantsData      = [];   // [{id, name, type, lat, lon, ...}]
let substationsData = [];   // [{id, name, latitude, longitude, voltage, ...}]
let linesData       = [];   // [{id, name, voltage, operator, geometry: [[lat, lon], ...]}]
let weatherData     = {};   // {node_id: full node+weather object}
let markersMap      = {};   // {node_id: L.Marker}
let mapLines        = [];   // [{lineId, polyline, lineData}]
let weatherLoaded   = false; // true once first weather fetch completes

// Normalise a type string to one of our four canonical values
function normaliseType(raw) {
    const t = (raw || '').toLowerCase().trim();
    if (t === 'coal')  return 'Coal';
    if (t === 'gas')   return 'Gas';
    if (t === 'oil')   return 'Oil';
    return 'Other';
}

let currentFilters = {
    search: '',
    status: 'all',
    types: { Coal: true, Gas: true, Oil: true, Other: true },
    layers: { substations: true, lines: true }
};

// Distance calculation using Haversine formula (in km)
function getDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; // Radius of earth in km
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

// Check if a transmission line is affected by weather alerts at its endpoints
function isLineAffected(line) {
    if (!weatherLoaded) return false;
    const geom = line.geometry;
    if (!geom || geom.length === 0) return false;

    const start = geom[0];
    const end = geom[geom.length - 1];

    // Find all nodes that are currently in alert status
    const alertNodes = [];
    plantsData.forEach(p => {
        const pw = weatherData[p.id];
        if (pw && pw.is_alert) alertNodes.push(p);
    });
    substationsData.forEach(s => {
        const sw = weatherData[s.id];
        if (sw && sw.is_alert) alertNodes.push(s);
    });

    if (alertNodes.length === 0) return false;

    // Check if start or end coordinate is near any alert node
    const maxMatchDistance = 15; // 15 km threshold for terminal substation proximity
    for (let i = 0; i < alertNodes.length; i++) {
        const node = alertNodes[i];
        const distStart = getDistance(start[0], start[1], node.latitude, node.longitude);
        const distEnd = getDistance(end[0], end[1], node.latitude, node.longitude);
        if (distStart <= maxMatchDistance || distEnd <= maxMatchDistance) {
            return true;
        }
    }

    return false;
}

// Get the geographical midpoint of the line geometry
function getLineMidpoint(line) {
    const geom = line.geometry;
    if (!geom || geom.length === 0) return null;
    const midIdx = Math.floor(geom.length / 2);
    return geom[midIdx];
}

// Get the nearest terminal nodes (start and end) for a transmission line
function getLineTerminals(line) {
    const geom = line.geometry;
    if (!geom || geom.length < 2) return { startNode: null, endNode: null };
    const start = geom[0];
    const end = geom[geom.length - 1];

    let startNode = null;
    let endNode = null;
    let startMinDist = 20; // 20 km max proximity
    let endMinDist = 20;

    const allNodes = [...plantsData, ...substationsData];
    allNodes.forEach(node => {
        const distStart = getDistance(start[0], start[1], node.latitude, node.longitude);
        const distEnd = getDistance(end[0], end[1], node.latitude, node.longitude);
        if (distStart < startMinDist) {
            startMinDist = distStart;
            startNode = node;
        }
        if (distEnd < endMinDist) {
            endMinDist = distEnd;
            endNode = node;
        }
    });

    return { startNode, endNode };
}

// ==========================================================================
// INIT
// ==========================================================================
document.addEventListener('DOMContentLoaded', () => {
    initMap();
    initEventListeners();
    loadAll();
});

function initMap() {
    map = L.map('map', {
        zoomControl: false,
        preferCanvas: true   // better performance for many markers/lines
    }).setView(REGION_CENTER, DEFAULT_ZOOM);

    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'bottomleft', imperial: false }).addTo(map);

    // CartoDB dark tiles
    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
        subdomains: 'abcd',
        maxZoom: 19
    }).addTo(map);

    // Marker cluster group
    clusterGroup = L.markerClusterGroup({
        chunkedLoading: true,
        maxClusterRadius: 50,
        showCoverageOnHover: false,
        spiderfyOnMaxZoom: true,
        iconCreateFunction: (cluster) => {
            const hasAlert = cluster.getAllChildMarkers().some(m => m._isAlert);
            const cnt = cluster.getChildCount();
            return L.divIcon({
                html: `<div class="cluster-marker${hasAlert ? ' cluster-alert' : ''}">${cnt}</div>`,
                className: 'custom-cluster-icon',
                iconSize: [38, 38]
            });
        }
    });
    map.addLayer(clusterGroup);

    // Lines layer group
    linesLayerGroup = L.layerGroup().addTo(map);

    // CRITICAL: invalidate Leaflet size after flex layout renders
    setTimeout(() => map.invalidateSize(), 200);
    window.addEventListener('resize', () => map.invalidateSize());
}

// ==========================================================================
// DATA LOADING
// ==========================================================================
async function loadAll() {
    showLoading(true);
    try {
        // 1. Load plants list
        const pr = await fetch('/api/plants');
        const pd = await pr.json();
        if (pd.status !== 'success') throw new Error('Plant list failed');
        plantsData = pd.plants;

        // 2. Load substations list
        const sr = await fetch('/api/substations');
        const sd = await sr.json();
        if (sd.status !== 'success') throw new Error('Substations list failed');
        substationsData = sd.substations;

        // 3. Load transmission lines list
        const lr = await fetch('/api/lines');
        const ld = await lr.json();
        if (ld.status !== 'success') throw new Error('Lines list failed');
        linesData = ld.lines;

        // 4. Build markers and draw lines immediately
        buildMarkers();
        drawLines();

        // 5. Fetch full weather + alerts (use cached data if available)
        await refreshWeather(false);
    } catch (err) {
        console.error('Load error:', err);
        showToast('Error loading data: ' + err.message, 'error');
    } finally {
        showLoading(false);
    }
}

async function refreshWeather(force = false) {
    setRefreshLoading(true);
    try {
        const params = new URLSearchParams({
            rain_threshold: RAIN_THRESHOLD,
            wind_threshold: WIND_THRESHOLD,
            force_refresh: force
        });
        const resp = await fetch(`/api/weather?${params}`);
        const data = await resp.json();
        if (data.status !== 'success') throw new Error(data.message || 'Weather API error');

        // Update local weather store
        weatherData = {};
        (data.plants || []).forEach(pw => { weatherData[pw.id] = pw; });
        (data.substations || []).forEach(sw => { weatherData[sw.id] = sw; });
        weatherLoaded = true;

        // Update all marker icons + popups
        plantsData.forEach(p => updateMarkerWeather(p.id));
        substationsData.forEach(s => updateMarkerWeather(s.id));

        // Draw lines with alert statuses evaluated
        drawLines();

        // Update sidebar counters + weather summary + alert feed
        updateDashboard(data.stats, data.alerts || []);

        // Re-apply filters
        applyFilters();

    } catch (err) {
        console.error('Weather error:', err);
        showToast('Weather fetch failed: ' + err.message, 'error');
    } finally {
        setRefreshLoading(false);
    }
}

// ==========================================================================
// MARKERS & LINES RENDERING
// ==========================================================================
function buildMarkers() {
    clusterGroup.clearLayers();
    markersMap = {};

    // 1. Render plants
    plantsData.forEach(plant => {
        const pw = weatherData[plant.id] || null;
        const isAlert = pw ? !!pw.is_alert : false;
        const marker = L.marker(
            [plant.latitude, plant.longitude],
            { icon: makeIcon(plant.type, isAlert) }
        );
        marker._isAlert = isAlert;
        marker._nodeId = plant.id;
        marker._nodeType = 'plant';

        marker.bindPopup(buildPopupHTML(plant, pw, 'plant'), {
            maxWidth: 300,
            closeButton: true
        });

        markersMap[plant.id] = marker;
        clusterGroup.addLayer(marker);
    });

    // 2. Render substations (if layer is toggled)
    if (currentFilters.layers.substations) {
        substationsData.forEach(sub => {
            const sw = weatherData[sub.id] || null;
            const isAlert = sw ? !!sw.is_alert : false;
            const marker = L.marker(
                [sub.latitude, sub.longitude],
                { icon: makeIcon('substation', isAlert) }
            );
            marker._isAlert = isAlert;
            marker._nodeId = sub.id;
            marker._nodeType = 'substation';

            marker.bindPopup(buildPopupHTML(sub, sw, 'substation'), {
                maxWidth: 300,
                closeButton: true
            });

            markersMap[sub.id] = marker;
            clusterGroup.addLayer(marker);
        });
    }
}

function drawLines(searchQuery = '', visibleNodeIds = null) {
    if (!linesLayerGroup) return;
    linesLayerGroup.clearLayers();
    mapLines = [];

    if (!currentFilters.layers.lines) return;

    const q = searchQuery.trim().toLowerCase();

    linesData.forEach(line => {
        const geom = line.geometry;
        if (!geom || geom.length < 2) return;

        const isAlert = isLineAffected(line);

        // 1. Status Filter
        if (currentFilters.status === 'alerts' && !isAlert) return;
        if (currentFilters.status === 'safe' && isAlert) return;

        // 2. Search & Connection Filter
        if (q !== '') {
            const matchLineMeta = (line.name || '').toLowerCase().includes(q)
                || (line.operator || '').toLowerCase().includes(q)
                || (line.voltage || '').toLowerCase().includes(q);

            if (!matchLineMeta) {
                const start = geom[0];
                const end = geom[geom.length - 1];
                let connectedToVisibleNode = false;

                if (visibleNodeIds) {
                    for (const nodeId of visibleNodeIds) {
                        const node = plantsData.find(p => p.id === nodeId) || substationsData.find(s => s.id === nodeId);
                        if (node) {
                            const distStart = getDistance(start[0], start[1], node.latitude, node.longitude);
                            const distEnd = getDistance(end[0], end[1], node.latitude, node.longitude);
                            if (distStart <= 15 || distEnd <= 15) {
                                connectedToVisibleNode = true;
                                break;
                            }
                        }
                    }
                }

                if (!connectedToVisibleNode) {
                    return;
                }
            }
        }

        // Color coding by voltage (non-red colors)
        const voltage = parseInt(line.voltage) || 0;
        let color = '#64748b'; // slate-500 default
        if (voltage >= 765000) {
            color = '#d946ef'; // fuchsia-500
        } else if (voltage >= 400000) {
            color = '#06b6d4'; // cyan-500
        }

        let weight = isAlert ? 5.5 : 2.5; // Thicker for better visual presence
        let opacity = isAlert ? 1.0 : 0.65;
        let lineOpts = {
            color: isAlert ? '#ef4444' : color, // pure red for alerts, fuchsia/cyan for normal lines
            weight: weight,
            opacity: opacity,
            smoothFactor: 1.5,
            interactive: true
        };

        if (isAlert) {
            lineOpts.className = 'grid-line-alert';
        }

        const polyline = L.polyline(geom, lineOpts);

        // Bind popup info
        polyline.bindPopup(buildLinePopupHTML(line, isAlert), {
            maxWidth: 320,
            closeButton: true
        });

        // Dynamic weather fetching on popupopen
        polyline.on('popupopen', async function (e) {
            const popup = e.popup;
            const mid = getLineMidpoint(line);
            if (!mid) return;
            
            const [lat, lon] = mid;
            const containerId = `line-midpoint-wx-${line.id}`;
            
            setTimeout(async () => {
                const containerEl = document.getElementById(containerId);
                if (!containerEl) return;
                
                try {
                    const resp = await fetch(`/api/weather_point?lat=${lat}&lon=${lon}`);
                    const data = await resp.json();
                    if (data.status === 'success' && data.summary) {
                        const w = data.summary;
                        const rain = typeof w.rain === 'number' ? w.rain : 0;
                        const wind = typeof w.wind_speed === 'number' ? w.wind_speed : 0;
                        const temp = typeof w.temp === 'number' ? `${w.temp.toFixed(1)}°C` : '—';
                        const humidity = typeof w.humidity === 'number' ? `${w.humidity}%` : '—';
                        const cond = w.condition_text || '—';
                        const icon = w.condition_icon ? `<img src="https:${w.condition_icon}" style="width:20px;vertical-align:middle;margin-right:4px">` : '';
                        
                        containerEl.innerHTML = `
                            <div class="popup-weather-stats" style="margin-top:4px; padding:6px; background-color:rgba(0, 229, 255, 0.04); border:1px solid rgba(0, 229, 255, 0.15); border-radius:6px; display:grid; grid-template-columns:1fr 1fr; gap:6px;">
                                <div class="weather-metric" style="display:flex; align-items:center; gap:6px;">
                                    <i class="fa-solid fa-temperature-half text-orange" style="font-size:12px;"></i>
                                    <div style="display:flex; flex-direction:column;">
                                        <span style="font-size:8px; text-transform:uppercase; color:var(--text-muted);">Temp</span>
                                        <span style="font-size:10px; font-weight:700; color:var(--text-primary);">${temp}</span>
                                    </div>
                                </div>
                                <div class="weather-metric" style="display:flex; align-items:center; gap:6px;">
                                    <i class="fa-solid fa-droplet text-blue" style="font-size:12px;"></i>
                                    <div style="display:flex; flex-direction:column;">
                                        <span style="font-size:8px; text-transform:uppercase; color:var(--text-muted);">Humid</span>
                                        <span style="font-size:10px; font-weight:700; color:var(--text-primary);">${humidity}</span>
                                    </div>
                                </div>
                                <div class="weather-metric" style="display:flex; align-items:center; gap:6px;">
                                    <i class="fa-solid fa-cloud-rain text-blue" style="font-size:12px;"></i>
                                    <div style="display:flex; flex-direction:column;">
                                        <span style="font-size:8px; text-transform:uppercase; color:var(--text-muted);">Rain</span>
                                        <span style="font-size:10px; font-weight:700; color:var(--text-primary);">${rain.toFixed(1)} mm</span>
                                    </div>
                                </div>
                                <div class="weather-metric" style="display:flex; align-items:center; gap:6px;">
                                    <i class="fa-solid fa-wind text-cyan" style="font-size:12px;"></i>
                                    <div style="display:flex; flex-direction:column;">
                                        <span style="font-size:8px; text-transform:uppercase; color:var(--text-muted);">Wind</span>
                                        <span style="font-size:10px; font-weight:700; color:var(--text-primary);">${wind.toFixed(0)} km/h</span>
                                    </div>
                                </div>
                            </div>
                            <div style="display:flex; align-items:center; gap:4px; font-size:10.5px; color:var(--text-secondary); margin-top:4px;">
                                ${icon}
                                <span>${cond}</span>
                            </div>
                        `;
                    } else {
                        containerEl.innerHTML = `<div style="color:var(--text-muted);font-size:10px;padding:4px;">Midpoint weather unavailable</div>`;
                    }
                } catch (err) {
                    console.error("Midpoint weather fetch failed:", err);
                    containerEl.innerHTML = `<div style="color:var(--text-muted);font-size:10px;padding:4px;">Error loading weather</div>`;
                }
            }, 50);
        });

        // Hover events
        polyline.on('mouseover', function () {
            if (!isLineAffected(line)) {
                this.setStyle({ weight: 4.5, opacity: 0.95 });
            }
        });
        polyline.on('mouseout', function () {
            if (!isLineAffected(line)) {
                this.setStyle({ weight: 2.5, opacity: 0.65 });
            }
        });

        linesLayerGroup.addLayer(polyline);
        mapLines.push({ lineId: line.id, polyline: polyline, lineData: line });
    });
}

function updateMarkerWeather(nodeId) {
    const marker = markersMap[nodeId];
    if (!marker) return;

    const nw = weatherData[nodeId];
    const isAlert = nw ? nw.is_alert : false;
    
    let type = 'Other';
    let base = null;
    let nodeType = 'plant';

    if (marker._nodeType === 'substation') {
        type = 'substation';
        base = substationsData.find(s => s.id === nodeId) || {};
        nodeType = 'substation';
    } else {
        base = plantsData.find(p => p.id === nodeId) || {};
        type = base.type || 'Other';
        nodeType = 'plant';
    }

    marker._isAlert = isAlert;
    marker.setIcon(makeIcon(type, isAlert));
    marker.setPopupContent(buildPopupHTML(base, nw, nodeType));
}

function makeIcon(type, isAlert) {
    const cls = (type || 'other').toLowerCase();
    const html = `
        <div class="custom-marker-div">
            ${isAlert ? '<div class="marker-alert-ring"></div>' : ''}
            <div class="marker-pin marker-${cls}${isAlert ? ' alert-active' : ''}"></div>
        </div>`;
    return L.divIcon({
        html,
        className: 'custom-leaflet-icon',
        iconSize:   [26, 26],
        iconAnchor: [13, 13]
    });
}

// ==========================================================================
// POPUP BUILDERS
// ==========================================================================
function buildPopupHTML(node, pw, nodeType = 'plant') {
    const w        = (pw && pw.weather) ? pw.weather : {};
    const rain     = typeof w.rain      === 'number' ? w.rain      : 0;
    const wind     = typeof w.wind_speed === 'number' ? w.wind_speed : 0;
    const gusts    = typeof w.wind_gusts === 'number' ? ` (gusts ${w.wind_gusts.toFixed(0)})` : '';
    const temp     = typeof w.temp      === 'number' ? `${w.temp.toFixed(1)}°C`  : '—';
    const humidity = typeof w.humidity  === 'number' ? `${w.humidity}%`          : '—';
    const cond     = w.condition_text || '—';
    const icon     = w.condition_icon  ? `<img src="https:${w.condition_icon}" style="width:28px;vertical-align:middle;margin-right:4px">` : '';
    const updated  = w.time ? w.time : '';

    const isAlert = pw ? pw.is_alert : false;
    const badge   = isAlert
        ? '<span class="popup-badge alert">⚠ ALERT ACTIVE</span>'
        : '<span class="popup-badge safe">✓ SAFE</span>';

    let alertRows = '';
    if (isAlert && pw && pw.alerts) {
        alertRows = '<div class="popup-alerts-section">';
        pw.alerts.forEach(a => {
            alertRows += `<div class="popup-alert-item">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <span><strong>${a.type}:</strong> ${a.message}</span>
            </div>`;
        });
        alertRows += '</div>';
    }

    let subtitleGrid = '';
    if (nodeType === 'substation') {
        const voltageStr = node.voltage ? `${(parseInt(node.voltage)/1000).toFixed(0)} kV` : 'Unknown';
        subtitleGrid = `
            <div class="popup-field">
                <span class="popup-label">Voltage Level</span>
                <span class="popup-value">${voltageStr}</span>
            </div>
            <div class="popup-field">
                <span class="popup-label">Type</span>
                <span class="popup-value">Substation</span>
            </div>`;
    } else {
        subtitleGrid = `
            <div class="popup-field">
                <span class="popup-label">Fuel Type</span>
                <span class="popup-value">${node.type || '—'}</span>
            </div>
            <div class="popup-field">
                <span class="popup-label">Capacity</span>
                <span class="popup-value">${node.capacity || 'Unknown'}</span>
            </div>`;
    }

    return `<div class="popup-details" data-node-id="${node.id}" data-node-type="${nodeType}" data-lat="${node.latitude}" data-lon="${node.longitude}">
        <div class="popup-header">
            <span class="popup-name">${node.name || 'Unknown Node'}</span>
            ${badge}
        </div>
        
        <div class="popup-tabs">
            <button class="popup-tab-btn active" onclick="switchPopupTab(this, 'current')">Current</button>
            <button class="popup-tab-btn" onclick="switchPopupTab(this, 'forecast')">Forecast</button>
        </div>

        <div class="popup-tab-content popup-tab-current" style="display:block">
            <div class="popup-grid">
                ${subtitleGrid}
                <div class="popup-field" style="grid-column:span 2">
                    <span class="popup-label">Operator</span>
                    <span class="popup-value">${node.operator || '—'}</span>
                </div>
            </div>
            <div class="popup-weather-stats">
                <div class="weather-metric">
                    <i class="fa-solid fa-temperature-half text-orange"></i>
                    <div class="weather-metric-details">
                        <span class="weather-metric-lbl">Temperature</span>
                        <span class="weather-metric-val">${temp}</span>
                    </div>
                </div>
                <div class="weather-metric">
                    <i class="fa-solid fa-droplet text-blue"></i>
                    <div class="weather-metric-details">
                        <span class="weather-metric-lbl">Humidity</span>
                        <span class="weather-metric-val">${humidity}</span>
                    </div>
                </div>
                <div class="weather-metric">
                    <i class="fa-solid fa-cloud-rain text-blue"></i>
                    <div class="weather-metric-details">
                        <span class="weather-metric-lbl">Rainfall</span>
                        <span class="weather-metric-val">${rain.toFixed(2)} mm/h</span>
                    </div>
                </div>
                <div class="weather-metric">
                    <i class="fa-solid fa-wind text-cyan"></i>
                    <div class="weather-metric-details">
                        <span class="weather-metric-lbl">Wind</span>
                        <span class="weather-metric-val">${wind.toFixed(1)} km/h${gusts}</span>
                    </div>
                </div>
            </div>
            <div class="popup-condition">
                ${icon}
                <span>${cond}</span>
                ${updated ? `<span class="popup-updated">Updated ${updated}</span>` : ''}
            </div>
            ${alertRows}
        </div>

        <div class="popup-tab-content popup-tab-forecast" style="display:none; min-height:120px;">
            <div class="forecast-loading" style="display:flex; flex-direction:column; align-items:center; justify-content:center; padding:20px 0; gap:8px; color:var(--text-muted); font-size:11px;">
                <i class="fa-solid fa-circle-notch fa-spin text-cyan" style="font-size:16px;"></i>
                <span>Loading 3-day forecast...</span>
            </div>
        </div>
    </div>`;
}

function buildLinePopupHTML(line, isAlert) {
    const voltageStr = line.voltage ? `${(parseInt(line.voltage)/1000).toFixed(0)} kV` : 'Unknown Voltage';
    const operator = line.operator || 'Unknown Operator';
    const badge = isAlert
        ? '<span class="popup-badge alert">⚠ GRID WARNING</span>'
        : '<span class="popup-badge safe">✓ SAFE</span>';

    let alertDesc = '';
    if (isAlert) {
        alertDesc = `
            <div class="popup-alerts-section" style="border-top:1px dashed #f59e0b;color:#f59e0b">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <span>Weather warnings at terminal stations. Higher threat of line trip/failure.</span>
            </div>`;
    }

    // Get terminal weather
    const { startNode, endNode } = getLineTerminals(line);
    
    let terminalWeatherHTML = '';
    if (startNode || endNode) {
        terminalWeatherHTML = `<div class="popup-line-terminals" style="margin-top:8px; border-top:1px solid rgba(255,255,255,0.08); padding-top:8px;">
            <h4 style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:6px; letter-spacing:0.5px;">Terminal Weather</h4>
            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px;">
        `;
        
        if (startNode) {
            const sw = weatherData[startNode.id];
            const w = sw ? sw.weather : null;
            const isNodeAlert = sw ? sw.is_alert : false;
            
            terminalWeatherHTML += `
                <div class="terminal-col ${isNodeAlert ? 'terminal-alert' : ''}" style="background:rgba(255,255,255,0.02); padding:6px; border-radius:6px; border:1px solid ${isNodeAlert ? 'rgba(239,68,68,0.2)' : 'rgba(255,255,255,0.05)'}">
                    <span style="font-size:10px; font-weight:700; color:var(--text-secondary); display:block; text-overflow:ellipsis; overflow:hidden; white-space:nowrap;" title="${startNode.name}">A: ${startNode.name}</span>
                    ${w ? `
                        <div style="font-size:11px; margin-top:4px; font-weight:600; color:var(--text-primary);">
                            ${w.temp ? `${w.temp.toFixed(1)}°C` : '—'} | <span style="font-size:10px; color:var(--text-muted);">${w.condition_text}</span>
                        </div>
                        <div style="font-size:9.5px; color:var(--text-muted); margin-top:2px;">
                            <i class="fa-solid fa-wind" style="font-size:9px;"></i> ${w.wind_speed ? w.wind_speed.toFixed(0) : 0} km/h
                            ${w.rain > 0 ? `<br><i class="fa-solid fa-cloud-rain" style="font-size:9px;"></i> ${w.rain.toFixed(1)} mm` : ''}
                        </div>
                    ` : '<span style="font-size:10px; color:var(--text-muted);">Weather loading...</span>'}
                </div>
            `;
        } else {
            terminalWeatherHTML += `
                <div style="background:rgba(255,255,255,0.01); padding:6px; border-radius:6px; border:1px dashed rgba(255,255,255,0.05); display:flex; align-items:center; justify-content:center;">
                    <span style="font-size:9px; color:var(--text-muted);">Terminal A (N/A)</span>
                </div>
            `;
        }

        if (endNode) {
            const ew = weatherData[endNode.id];
            const w = ew ? ew.weather : null;
            const isNodeAlert = ew ? ew.is_alert : false;
            
            terminalWeatherHTML += `
                <div class="terminal-col ${isNodeAlert ? 'terminal-alert' : ''}" style="background:rgba(255,255,255,0.02); padding:6px; border-radius:6px; border:1px solid ${isNodeAlert ? 'rgba(239,68,68,0.2)' : 'rgba(255,255,255,0.05)'}">
                    <span style="font-size:10px; font-weight:700; color:var(--text-secondary); display:block; text-overflow:ellipsis; overflow:hidden; white-space:nowrap;" title="${endNode.name}">B: ${endNode.name}</span>
                    ${w ? `
                        <div style="font-size:11px; margin-top:4px; font-weight:600; color:var(--text-primary);">
                            ${w.temp ? `${w.temp.toFixed(1)}°C` : '—'} | <span style="font-size:10px; color:var(--text-muted);">${w.condition_text}</span>
                        </div>
                        <div style="font-size:9.5px; color:var(--text-muted); margin-top:2px;">
                            <i class="fa-solid fa-wind" style="font-size:9px;"></i> ${w.wind_speed ? w.wind_speed.toFixed(0) : 0} km/h
                            ${w.rain > 0 ? `<br><i class="fa-solid fa-cloud-rain" style="font-size:9px;"></i> ${w.rain.toFixed(1)} mm` : ''}
                        </div>
                    ` : '<span style="font-size:10px; color:var(--text-muted);">Weather loading...</span>'}
                </div>
            `;
        } else {
            terminalWeatherHTML += `
                <div style="background:rgba(255,255,255,0.01); padding:6px; border-radius:6px; border:1px dashed rgba(255,255,255,0.05); display:flex; align-items:center; justify-content:center;">
                    <span style="font-size:9px; color:var(--text-muted);">Terminal B (N/A)</span>
                </div>
            `;
        }

        terminalWeatherHTML += `</div></div>`;
    }

    // Midpoint Weather container (updated dynamically)
    const midpointWeatherHTML = `
        <div class="popup-line-midpoint" style="margin-top:8px; border-top:1px solid rgba(255,255,255,0.08); padding-top:8px;">
            <h4 style="font-size:10px; text-transform:uppercase; color:var(--text-muted); margin-bottom:4px; letter-spacing:0.5px;">Midpoint Weather</h4>
            <div id="line-midpoint-wx-${line.id}">
                <div style="display:flex; align-items:center; gap:6px; color:var(--text-muted); font-size:10px; padding:4px;">
                    <i class="fa-solid fa-circle-notch fa-spin text-cyan"></i>
                    <span>Querying WeatherAPI...</span>
                </div>
            </div>
        </div>
    `;

    const mid = getLineMidpoint(line);
    const midLat = mid ? mid[0] : 0;
    const midLon = mid ? mid[1] : 0;

    return `<div class="popup-details" data-node-id="${line.id}" data-node-type="line" data-lat="${midLat}" data-lon="${midLon}">
        <div class="popup-header">
            <span class="popup-name">${line.name || 'Transmission Line'}</span>
            ${badge}
        </div>

        <div class="popup-tabs">
            <button class="popup-tab-btn active" onclick="switchPopupTab(this, 'current')">Current</button>
            <button class="popup-tab-btn" onclick="switchPopupTab(this, 'forecast')">Forecast</button>
        </div>

        <div class="popup-tab-content popup-tab-current" style="display:block">
            <div class="popup-grid">
                <div class="popup-field">
                    <span class="popup-label">Voltage Level</span>
                    <span class="popup-value">${voltageStr}</span>
                </div>
                <div class="popup-field">
                    <span class="popup-label">Type</span>
                    <span class="popup-value">Transmission Line</span>
                </div>
                <div class="popup-field" style="grid-column:span 2">
                    <span class="popup-label">Operator</span>
                    <span class="popup-value">${operator}</span>
                </div>
            </div>
            ${terminalWeatherHTML}
            ${midpointWeatherHTML}
            ${alertDesc}
        </div>

        <div class="popup-tab-content popup-tab-forecast" style="display:none; min-height:120px;">
            <div class="forecast-loading" style="display:flex; flex-direction:column; align-items:center; justify-content:center; padding:20px 0; gap:8px; color:var(--text-muted); font-size:11px;">
                <i class="fa-solid fa-circle-notch fa-spin text-cyan" style="font-size:16px;"></i>
                <span>Loading 3-day forecast...</span>
            </div>
        </div>
    </div>`;
}

// ==========================================================================
// DASHBOARD SIDEBAR
// ==========================================================================
function updateDashboard(stats, alerts) {
    if (!stats) return;

    // Main counters
    const activeAlertsCount = (stats.alert_plants_count || 0) + (stats.alert_substations_count || 0);
    document.getElementById('stat-total-plants').textContent  = (stats.total_plants || 0).toLocaleString();
    document.getElementById('stat-active-alerts').textContent = activeAlertsCount.toLocaleString();
    document.getElementById('stat-threat-rate').textContent   = `${stats.alert_rate || 0}%`;
    document.getElementById('last-update-time').textContent   = stats.last_weather_fetch || '—';
    document.getElementById('feed-count').textContent         =
        `${alerts.length} alert${alerts.length !== 1 ? 's' : ''}`;

    // Alert card glow
    const alertCard = document.getElementById('alert-card-container');
    const alertIcon = document.getElementById('alert-icon-box');
    if (activeAlertsCount > 0) {
        alertCard.classList.add('active');
        if (alertIcon) alertIcon.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i>';
    } else {
        alertCard.classList.remove('active');
        if (alertIcon) alertIcon.innerHTML = '<i class="fa-solid fa-circle-check"></i>';
    }

    // Fuel type counts
    const bd = stats.type_breakdown || {};
    document.getElementById('count-coal').textContent  = bd.Coal  || 0;
    document.getElementById('count-gas').textContent   = bd.Gas   || 0;
    document.getElementById('count-oil').textContent   = bd.Oil   || 0;
    document.getElementById('count-other').textContent = bd.Other || 0;

    // Grid Layer counts
    const subCountEl = document.getElementById('count-substations');
    if (subCountEl) subCountEl.textContent = (stats.total_substations || 0).toLocaleString();
    const lineCountEl = document.getElementById('count-lines');
    if (lineCountEl) lineCountEl.textContent = linesData.length.toLocaleString();

    // Live weather summary
    updateWeatherSummary();

    // Alert feed
    buildAlertFeed(alerts);
}

function updateWeatherSummary() {
    const allWeather = Object.values(weatherData)
        .map(pw => pw.weather)
        .filter(w => w && typeof w.temp === 'number');

    if (allWeather.length === 0) return;

    const avgTemp    = allWeather.reduce((s, w) => s + (w.temp || 0), 0) / allWeather.length;
    const maxWind    = Math.max(...allWeather.map(w => w.wind_speed || 0));
    const maxRain    = Math.max(...allWeather.map(w => w.rain || 0));
    const avgHumid   = allWeather.reduce((s, w) => s + (w.humidity || 0), 0) / allWeather.length;

    document.getElementById('wxval-temp').textContent    = `${avgTemp.toFixed(1)}°C`;
    document.getElementById('wxval-wind').textContent    = `${maxWind.toFixed(1)} km/h`;
    document.getElementById('wxval-rain').textContent    = `${maxRain.toFixed(2)} mm/h`;
    document.getElementById('wxval-humidity').textContent = `${Math.round(avgHumid)}%`;

    // Highlight if dangerous
    document.getElementById('wx-max-wind').classList.toggle('wx-danger', maxWind >= WIND_THRESHOLD);
    document.getElementById('wx-rain').classList.toggle('wx-danger',     maxRain >= RAIN_THRESHOLD);
}

// ==========================================================================
// ALERT FEED
// ==========================================================================
function buildAlertFeed(alerts) {
    const feedEl = document.getElementById('alerts-feed-list');
    feedEl.innerHTML = '';

    if (!alerts || alerts.length === 0) {
        feedEl.innerHTML = `
            <div class="empty-feed">
                <i class="fa-solid fa-circle-check text-green"></i>
                <p>All grid elements within safe weather parameters.<br>
                <small style="color:#64748b">Thresholds: Rain &ge; 30mm/h · Wind &ge; 50km/h</small></p>
            </div>`;
        return;
    }

    // Group by node id
    const byNode = {};
    alerts.forEach(a => {
        if (!byNode[a.plant_id]) byNode[a.plant_id] = { ...a, alertTypes: [] };
        byNode[a.plant_id].alertTypes.push(a);
    });

    Object.values(byNode).forEach(node => {
        const hasCritical = node.alertTypes.some(t => t.severity === 'Critical');
        const item = document.createElement('div');
        item.className = `feed-item ${hasCritical ? 'critical' : 'warning'}`;

        const pw = weatherData[node.plant_id];
        const w  = pw ? pw.weather || {} : {};
        const weatherLine = pw ? `
            <div class="feed-weather-line">
                <span><i class="fa-solid fa-temperature-half"></i> ${typeof w.temp === 'number' ? w.temp.toFixed(1) + '°C' : '—'}</span>
                <span><i class="fa-solid fa-wind"></i> ${typeof w.wind_speed === 'number' ? w.wind_speed.toFixed(1) + ' km/h' : '—'}</span>
                <span><i class="fa-solid fa-cloud-rain"></i> ${typeof w.rain === 'number' ? w.rain.toFixed(2) + ' mm' : '0 mm'}</span>
                <span><i class="fa-solid fa-droplet"></i> ${typeof w.humidity === 'number' ? w.humidity + '%' : '—'}</span>
            </div>` : '';

        item.innerHTML = `
            <div class="feed-item-header">
                <span class="feed-item-title">${node.plant_name}</span>
                <span class="feed-item-badge">${hasCritical ? '🔴 CRITICAL' : '🟡 WARNING'}</span>
            </div>
            <div class="feed-item-meta">
                <span><i class="${getTypeIcon(node.plant_type)}"></i> ${node.plant_type}</span>
                <span>•</span>
                <span>${node.operator || 'Unknown'}</span>
            </div>
            ${weatherLine}
            ${node.alertTypes.map(t => `
                <p class="feed-item-msg"><strong>${t.alert_type}:</strong> ${t.message}</p>
            `).join('')}`;

        item.style.cursor = 'pointer';
        item.addEventListener('click', () => focusOnPlant(node.plant_id, node.latitude, node.longitude));
        feedEl.appendChild(item);
    });
}

function getTypeIcon(type) {
    switch (type) {
        case 'Coal':       return 'fa-solid fa-fire-flame-simple text-orange';
        case 'Gas':        return 'fa-solid fa-gas-pump text-cyan';
        case 'Oil':        return 'fa-solid fa-droplet text-yellow';
        case 'Substation': return 'fa-solid fa-network-wired text-purple';
        default:           return 'fa-solid fa-ellipsis text-gray';
    }
}

// ==========================================================================
// FOCUS / ZOOM
// ==========================================================================
function focusOnPlant(nodeId, lat, lon) {
    const marker = markersMap[nodeId];
    if (!marker) return;

    map.setView([lat, lon], 12, { animate: true, duration: 0.8 });

    setTimeout(() => {
        if (clusterGroup.getVisibleParent(marker) === marker) {
            marker.openPopup();
        } else {
            clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
        }
    }, 900);
}

// ==========================================================================
// FILTERS
// ==========================================================================
function applyFilters() {
    if (plantsData.length === 0 || Object.keys(markersMap).length === 0) return;

    const q = currentFilters.search.trim().toLowerCase();
    let visibleCount = 0;

    // Clear all layers from cluster group
    clusterGroup.clearLayers();

    // Map of node IDs that are visible after filtering
    const visibleNodeIds = new Set();

    // 1. Filter plants
    plantsData.forEach(plant => {
        const marker = markersMap[plant.id];
        if (!marker) return;

        const type = normaliseType(plant.type);
        const pw = weatherData[plant.id];
        const isAlert = pw ? !!pw.is_alert : false;

        const matchSearch = q === ''
            || (plant.name      || '').toLowerCase().includes(q)
            || (plant.operator  || '').toLowerCase().includes(q)
            || (plant.source_raw|| '').toLowerCase().includes(q)
            || type.toLowerCase().includes(q);

        const matchType = currentFilters.types[type] === true;

        let matchStatus;
        if (!weatherLoaded) {
            matchStatus = currentFilters.status === 'all';
        } else {
            matchStatus = currentFilters.status === 'all'
                || (currentFilters.status === 'alerts' && isAlert)
                || (currentFilters.status === 'safe' && !isAlert);
        }

        if (matchSearch && matchType && matchStatus) {
            clusterGroup.addLayer(marker);
            visibleNodeIds.add(plant.id);
            visibleCount++;
        }
    });

    // 2. Filter substations
    if (currentFilters.layers.substations) {
        substationsData.forEach(sub => {
            const marker = markersMap[sub.id];
            if (!marker) return;

            const pw = weatherData[sub.id];
            const isAlert = pw ? !!pw.is_alert : false;

            const matchSearch = q === ''
                || (sub.name       || '').toLowerCase().includes(q)
                || (sub.operator   || '').toLowerCase().includes(q)
                || (sub.voltage    || '').toLowerCase().includes(q)
                || 'substation'.includes(q);

            let matchStatus;
            if (!weatherLoaded) {
                matchStatus = currentFilters.status === 'all';
            } else {
                matchStatus = currentFilters.status === 'all'
                    || (currentFilters.status === 'alerts' && isAlert)
                    || (currentFilters.status === 'safe' && !isAlert);
            }

            if (matchSearch && matchStatus) {
                clusterGroup.addLayer(marker);
                visibleNodeIds.add(sub.id);
                visibleCount++;
            }
        });
    }

    // 3. Draw lines (with filtering)
    drawLines(q, visibleNodeIds);

    // Update visible count label
    updateVisibleCount(visibleCount);

    // Show empty-state hint on map when 0 results
    showMapEmptyState(visibleCount === 0);
}

function updateVisibleCount(count) {
    let el = document.getElementById('filter-visible-count');
    if (!el) {
        el = document.createElement('span');
        el.id = 'filter-visible-count';
        el.style.cssText = 'font-size:11px;color:var(--text-muted);margin-left:6px';
        const sec = document.querySelector('.filters-section .section-title');
        if (sec) sec.appendChild(el);
    }
    el.textContent = count > 0 ? `(${count} shown)` : '(none)';
}

function showMapEmptyState(show) {
    let el = document.getElementById('map-empty-state');
    if (!el) {
        el = document.createElement('div');
        el.id = 'map-empty-state';
        el.style.cssText = [
            'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%)',
            'z-index:1500;background:rgba(13,17,27,0.9);backdrop-filter:blur(8px)',
            'border:1px solid rgba(255,255,255,0.1);border-radius:16px',
            'padding:28px 36px;text-align:center;color:#94a3b8;font-family:Inter,sans-serif',
            'box-shadow:0 8px 32px rgba(0,0,0,0.5);pointer-events:none'
        ].join(';');
        el.innerHTML = `
            <i class="fa-solid fa-filter" style="font-size:28px;color:#334155;margin-bottom:10px;display:block"></i>
            <div style="font-size:15px;font-weight:600;color:#cbd5e1;margin-bottom:6px">No elements match your filters</div>
            <div style="font-size:12px">Try adjusting the search, type toggles, or layer selection.</div>`;
        document.querySelector('.map-container-wrapper').appendChild(el);
    }
    el.style.display = show ? 'block' : 'none';
}

// ==========================================================================
// EVENT LISTENERS
// ==========================================================================
function initEventListeners() {
    // Search input (debounced 200ms)
    const searchInput = document.getElementById('search-input');
    let searchTimer;
    searchInput.addEventListener('input', e => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            currentFilters.search = e.target.value;
            applyFilters();
        }, 200);
    });
    searchInput.addEventListener('search', () => {
        currentFilters.search = '';
        applyFilters();
    });

    // Fuel Type checkboxes
    ['Coal', 'Gas', 'Oil', 'Other'].forEach(type => {
        const cb = document.getElementById(`toggle-${type.toLowerCase()}`);
        if (!cb) return;
        cb.addEventListener('change', e => {
            currentFilters.types[type] = e.target.checked;
            const anyChecked = Object.values(currentFilters.types).some(v => v);
            if (!anyChecked) {
                ['Coal', 'Gas', 'Oil', 'Other'].forEach(t => {
                    currentFilters.types[t] = true;
                    const cbEl = document.getElementById(`toggle-${t.toLowerCase()}`);
                    if (cbEl) cbEl.checked = true;
                });
            }
            applyFilters();
        });
    });

    // Grid Layers checkboxes
    const subCb = document.getElementById('toggle-substations');
    if (subCb) {
        subCb.addEventListener('change', e => {
            currentFilters.layers.substations = e.target.checked;
            buildMarkers();
            applyFilters();
        });
    }

    const lineCb = document.getElementById('toggle-lines');
    if (lineCb) {
        lineCb.addEventListener('change', e => {
            currentFilters.layers.lines = e.target.checked;
            applyFilters();
        });
    }

    // Status filter buttons (All / Alerts / Safe)
    document.querySelectorAll('.btn-filter').forEach(btn => {
        btn.addEventListener('click', e => {
            document.querySelectorAll('.btn-filter').forEach(b => b.classList.remove('active'));
            e.currentTarget.classList.add('active');
            currentFilters.status = e.currentTarget.getAttribute('data-filter');
            if (!weatherLoaded && currentFilters.status !== 'all') {
                showToast('Weather data still loading — status filter will apply once loaded.', 'info');
            }
            applyFilters();
        });
    });

    // Refresh button
    const refreshBtn = document.getElementById('btn-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => refreshWeather(true));
}

// ==========================================================================
// HELPERS
// ==========================================================================
function showLoading(show) {
    const el = document.getElementById('map-loading');
    if (el) el.style.display = show ? 'flex' : 'none';
}

function setRefreshLoading(loading) {
    const btn  = document.getElementById('btn-refresh');
    const icon = document.getElementById('refresh-icon');
    if (!btn) return;
    btn.disabled = loading;
    if (icon) {
        icon.classList.toggle('fa-spin', loading);
    }
}

function showToast(msg, type = 'info') {
    const toast = document.createElement('div');
    const bg = type === 'error' ? '#ef4444' : type === 'success' ? '#10b981' : '#3b82f6';
    toast.style.cssText = `
        position:fixed;bottom:24px;right:24px;z-index:99999;
        background:${bg};color:#fff;padding:12px 20px;
        border-radius:10px;font-size:13px;font-family:Inter,sans-serif;
        box-shadow:0 8px 24px rgba(0,0,0,0.4);max-width:320px;line-height:1.4;`;
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 5000);
}

// ==========================================================================
// FORECAST LOGIC
// ==========================================================================

window.switchPopupTab = function (element, tabName) {
    const parent = element.closest('.popup-details');
    if (!parent) return;

    // Toggle tab headers
    parent.querySelectorAll('.popup-tab-btn').forEach(btn => {
        btn.classList.remove('active');
    });
    element.classList.add('active');

    // Toggle tab contents
    parent.querySelectorAll('.popup-tab-content').forEach(content => content.style.display = 'none');
    
    const targetContent = parent.querySelector(`.popup-tab-${tabName}`);
    if (targetContent) {
        targetContent.style.display = 'block';
    }

    if (tabName === 'forecast') {
        const nodeId = parent.getAttribute('data-node-id');
        const nodeType = parent.getAttribute('data-node-type');
        loadPopupForecast(parent, nodeId, nodeType);
    }
};

window.switchForecastDay = function (element, dayIdx) {
    const parent = element.closest('.popup-tab-forecast');
    if (!parent) return;

    // Toggle active selector class
    parent.querySelectorAll('.forecast-day-btn').forEach(btn => btn.classList.remove('active'));
    element.classList.add('active');

    // Toggle day view display
    parent.querySelectorAll('.forecast-day-view').forEach(view => view.style.display = 'none');
    
    const targetView = parent.querySelector(`.forecast-day-${dayIdx}`);
    if (targetView) {
        targetView.style.display = 'block';
    }
};

window.loadPopupForecast = async function (parentEl, nodeId, nodeType) {
    const forecastTab = parentEl.querySelector('.popup-tab-forecast');
    if (!forecastTab) return;

    // If already loaded or currently loading, don't refetch
    if (forecastTab.getAttribute('data-loaded') === 'true' || forecastTab.getAttribute('data-loading') === 'true') {
        return;
    }

    forecastTab.setAttribute('data-loading', 'true');

    const lat = parentEl.getAttribute('data-lat');
    const lon = parentEl.getAttribute('data-lon');

    try {
        const resp = await fetch(`/api/weather_forecast?lat=${lat}&lon=${lon}`);
        const data = await resp.json();
        
        if (data.status !== 'success' || !data.forecast || !data.forecast.forecast) {
            throw new Error('Invalid forecast payload');
        }

        const daysList = data.forecast.forecast; // array of 3 days
        
        let html = `
            <div class="forecast-day-selectors">
                <button class="forecast-day-btn active" onclick="switchForecastDay(this, 0)">Today</button>
                <button class="forecast-day-btn" onclick="switchForecastDay(this, 1)">Tomorrow</button>
                <button class="forecast-day-btn" onclick="switchForecastDay(this, 2)">Day After</button>
            </div>
        `;

        daysList.forEach((day, index) => {
            const formattedDate = new Date(day.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', weekday: 'short' });
            
            // Build hourly cards HTML (filter every 3 hours for readability, e.g. 00:00, 03:00, etc.)
            let hourlyHTML = '';
            const hours = day.hours || [];
            
            // Filter hours to show every 3 hours
            const filteredHours = hours.filter((h, idx) => idx % 3 === 0);
            
            filteredHours.forEach(h => {
                const timeStr = h.time ? h.time.split(' ')[1] : ''; // Get "12:00" from "2026-05-25 12:00"
                const hourTemp = h.temp !== null ? `${h.temp.toFixed(0)}°C` : '—';
                const hourWind = h.wind_speed !== null ? `${h.wind_speed.toFixed(0)} km/h` : '—';
                const hourRain = h.rain > 0 ? `${h.rain.toFixed(1)} mm` : '0 mm';
                const condIcon = h.condition_icon ? `https:${h.condition_icon}` : '';
                
                hourlyHTML += `
                    <div class="forecast-hour-card">
                        <span class="hour-time">${timeStr}</span>
                        ${condIcon ? `<img src="${condIcon}" class="hour-icon" alt="${h.condition_text}">` : ''}
                        <span class="hour-temp">${hourTemp}</span>
                        <span class="hour-wind"><i class="fa-solid fa-wind"></i> ${h.wind_speed !== null ? h.wind_speed.toFixed(0) : 0}</span>
                        ${h.rain > 0 ? `<span class="hour-rain"><i class="fa-solid fa-cloud-rain"></i> ${h.rain.toFixed(0)}</span>` : ''}
                    </div>
                `;
            });

            html += `
                <div class="forecast-day-view forecast-day-${index}" style="display: ${index === 0 ? 'block' : 'none'};">
                    <div class="forecast-day-summary">
                        <div class="forecast-summary-left">
                            <img src="https:${day.condition_icon}" alt="${day.condition_text}">
                            <div>
                                <span class="forecast-date-lbl">${formattedDate}</span>
                                <span class="forecast-cond-lbl">${day.condition_text}</span>
                            </div>
                        </div>
                        <div class="forecast-summary-right">
                            <div class="summary-metric">
                                <span class="metric-lbl">Avg Temp</span>
                                <span class="metric-val">${day.avg_temp ? day.avg_temp.toFixed(1) + '°C' : '—'}</span>
                            </div>
                            <div class="summary-metric">
                                <span class="metric-lbl">Max Wind</span>
                                <span class="metric-val">${day.max_wind ? day.max_wind.toFixed(0) + ' km/h' : '—'}</span>
                            </div>
                            <div class="summary-metric">
                                <span class="metric-lbl">Rain</span>
                                <span class="metric-val">${day.total_precip !== null ? day.total_precip.toFixed(1) + ' mm' : '—'}</span>
                            </div>
                        </div>
                    </div>
                    
                    <div class="forecast-hourly-header">
                        <i class="fa-solid fa-clock-rotate-left"></i> Hourly Forecast (Every 3h)
                    </div>
                    
                    <div class="forecast-hourly-timeline">
                        ${hourlyHTML}
                    </div>
                </div>
            `;
        });

        forecastTab.innerHTML = html;
        forecastTab.setAttribute('data-loaded', 'true');
    } catch (err) {
        console.error('Failed to load forecast:', err);
        forecastTab.innerHTML = `
            <div style="color:var(--accent-red); text-align:center; padding:20px; font-size:11px;">
                <i class="fa-solid fa-triangle-exclamation" style="font-size:16px; margin-bottom:6px; display:block;"></i>
                Failed to load forecast data.<br>Please try again.
            </div>
        `;
    } finally {
        forecastTab.setAttribute('data-loading', 'false');
    }
};
