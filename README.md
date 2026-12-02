# Flashpoint

Grounded decision support for wildfire initial attack (CS221 project).

Flashpoint finds active fires in California from NASA FIRMS satellite detections and adds CAL FIRE incident data, NWS alerts, weather, and LANDFIRE fuel to each one. It then shows a learned 1–3 hour spread forecast on a map.

## Web app

### Requirements

- Node.js 20 or newer
- A **Mapbox access token**. Get one from your account page at [account.mapbox.com](https://account.mapbox.com/).
- A **NASA FIRMS map key**. Request one for free at [firms.modaps.eosdis.nasa.gov/api/map_key](https://firms.modaps.eosdis.nasa.gov/api/map_key/).

The trained spread model (`data/models/spread_gbdt.json`) is committed to the repo, so you don't need to run the ML pipeline to use the app.

### Setup

```bash
npm install
cp .env.example .env.local   # add your Mapbox token and NASA FIRMS map key
npm run dev                  # http://localhost:3000
npm test
```

| Variable | Required | Description |
| --- | --- | --- |
| `NEXT_PUBLIC_MAPBOX_TOKEN` | yes | Mapbox token for the basemap. It is sent to the browser. |
| `FIRMS_MAP_KEY` | yes | NASA FIRMS key for fetching satellite hotspots. |
| `NWS_USER_AGENT` | no | User-Agent sent to the National Weather Service API, which asks for contact info, e.g. `"(Flashpoint, you@example.com)"`. |
| `SPREAD_SHAPE` | no | `circle` (default) or `wind_ellipse`. See [Spread forecast](#spread-forecast). |

For a production build, run `npm run build && npm start`.

### Deploying to Vercel

Import the GitHub repo at [vercel.com/new](https://vercel.com/new), keep the detected Next.js settings, and add the environment variables above under **Environment Variables**. You can also deploy from the CLI: `npm i -g vercel`, then `vercel`, `vercel env add …`, and `vercel --prod`. If your Mapbox token has URL restrictions, add the deployed domain to its allowed URLs.

## Usage guide

### 1. Browse live fires

When the page loads, the app fetches VIIRS satellite detections for California from the last 2 days. It groups them into clusters, one per likely fire, and shows the 20 largest:

- **Map markers.** Each cluster appears as a pulsing dot. Its color and size show fire radiative power (FRP) relative to the most intense fire currently shown: blue (low), orange (medium), red (high), and deep orange (critical). Smaller yellow-to-red points show the individual satellite hotspots.
- **Live Fire Detections list (top left).** Each entry shows the detection count, peak FRP in MW, and time since the last detection, plus a county and containment when the cluster matches a CAL FIRE incident. The badges mean:
  - `SAT`: the entry comes from satellite detections
  - `PERIM`: a mapped fire perimeter is available
  - `ACTIVE`: the perimeter is listed as active
  - `RED FLAG` / `WIND`: an NWS Red Flag Warning or Wind Advisory is in effect. Only the top 3 clusters are checked for these alerts.

If the list says no detections were found, there are no active fires in California right now, or the satellites haven't passed recently. FIRMS updates about every 3 hours.

### 2. Select an incident

Click an entry in the list or a marker on the map. The map zooms to the fire, and the **incident panel** shows:

- the CAL FIRE name, acres, county, containment bar, and a link to the CAL FIRE page, when matched
- the perimeter status, its acreage, and the outline drawn on the map, when available
- satellite stats: detections, max FRP, last seen time, and satellites
- location, start time, fuel type from LANDFIRE (or "estimated" if LANDFIRE is unavailable), and detection footprint radius
- the NWS forecast text and any active alerts
- current weather: wind speed and direction, gusts, temperature, and humidity. Humidity is shown in orange below 30% and in red below 20%.

The weather heading tells you where the numbers came from. **Current Weather** is from Open-Meteo. **NWS forecast, this hour** is the fallback when Open-Meteo is down. **Typical Weather (live data unavailable)** means both services failed, and the values are historical medians from past fires nearby, not observed conditions.

### 3. Read the spread forecast

After you select an incident, the map draws three nested **90% spread envelopes** at 1 h (yellow), 2 h (orange), and 3 h (red). Each envelope is the area expected to contain the fire at that time with 90% probability. Open **🗺️ Legend** in the top bar for a key.

The **Spread Forecast** panel explains where the forecast came from:

- the learned growth rate in km/h, with the model version and envelope shape
- notes on the inputs the model used
- amber **"Not available…"** notes for any inputs that couldn't be fetched, such as previous growth or slope. The model fills those in with typical values, so the forecast is less tailored to this fire.

Use the envelopes for rough planning around initial attack, not as a precise fire-front prediction.

#### Spread forecast

The model is a gradient-boosted tree regressor, trained in `ml/`, that predicts the fire's growth rate. Split-conformal calibration on held-out fires scales that rate so each envelope covers the fire about 90% of the time. By default the envelopes are circles, because fire direction couldn't be reliably predicted from reanalysis winds. Set `SPREAD_SHAPE=wind_ellipse` to draw wind-aligned ellipses using a predicted downwind head rate instead.

### 4. Refreshing

While an incident is selected, the app refreshes the fire list, weather, and forecast every 30 seconds. Click **↻ Refresh** in the top bar to update right away. The top bar also shows the number of incidents tracked and the time of the last update.

### API routes

The UI uses these routes, and you can call them directly:

- `GET /api/fires/live?days=2&limit=20&bbox=minLon,minLat,maxLon,maxLat` returns clustered, enriched California incidents and raw hotspot points.
- `GET /api/weather?lat=…&lon=…` returns weather for a point, falling back from Open-Meteo to NWS to climatology.
- `POST /api/spread` takes `{ incident, weather, horizonHours?, firms?, shape? }` and returns the spread envelopes and an explanation.

## ML pipeline

You only need this to retrain the model. Run from the repo root:

```bash
python -m venv ml/.venv
ml/.venv/bin/pip install -r ml/requirements.txt
ml/.venv/bin/python ml/build_dataset.py --years 2018-2024   # data cached in ml/data/ (git-ignored)
ml/.venv/bin/python ml/build_dataset.py --years 2025        # untouched holdout
ml/.venv/bin/python ml/build_shape_features.py             # leak-free footprint size (+ shape inputs)
ml/.venv/bin/python ml/build_shape_features.py --holdout
ml/.venv/bin/python ml/train.py
ml/.venv/bin/python ml/sector.py      # 8-sector downwind profile (opt-in SPREAD_SHAPE=sector8)
ml/.venv/bin/python ml/calibrate.py
ml/.venv/bin/python ml/evaluate.py [--holdout]
ml/.venv/bin/python ml/export_model.py   # writes data/models/spread_gbdt.json for the app
```

Results and figures are written to `ml/results/`.
