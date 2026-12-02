# Benguet Invasive Alien Shrub Susceptibility Heatmap

A zero-backend, single-view interactive web map displaying predicted invasive alien shrub susceptibility across **Benguet, Philippines** (`500 m` grid, `10,227` lattice cells), built strictly with **Vanilla HTML, CSS, and JavaScript** plus Leaflet via CDN.

## How to Open & Share with Your Team (No Terminal Required)

### Option 1: Double-Click `index.html` Directly (Local / ZIP Download)
1. Clone this repository or download it as a ZIP from GitHub and extract the folder.
2. **Double-click `index.html`** to open it directly in Chrome, Edge, Firefox, or Safari.
   - Works out-of-the-box over `file://` with **zero Python/Node server commands** (automatically loads `./artifacts/offline_data.js` when opened locally).

### Option 2: Share a Live Link via GitHub Pages (Zero Download for Teammates)
1. Push this folder to a GitHub repository.
2. On GitHub, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to **Deploy from a branch**, select **`main`** and **`/ (root)`**, and click **Save**.
4. Share the generated `https://<your-username>.github.io/<repo-name>/` link with your team — it opens immediately in any browser.

---

## Architecture & Data Sources (`./artifacts/`)

On startup, `app.js` loads the exported artifacts (via `fetch()` on GitHub Pages/HTTP, or automatically via `./artifacts/offline_data.js` when opened directly as a local `file://` HTML file) and runs live standardized logistic regression inference (`MaxEnt_L2LogReg`) for every 500 m cell:

$$z = \beta_0 + \sum_{i} \beta_i \left(\frac{x_i - \mu_i}{\sigma_i}\right), \qquad p = \frac{1}{1 + e^{-z}}$$

- `artifacts/model_weights.json` — Standardized feature means, scales, coefficients, intercept, and optimal TSS threshold (`0.4164`).
- `artifacts/heatmap_metadata.json` — Study area metadata, grid spacing (`500 m`), and risk tier summary.
- `artifacts/benguet_grid_features.csv` — Topographic, bioclimatic, soil, road proximity, and 2018–2023 Sentinel-2 LULC features for all `10,227` Benguet cells.
- `artifacts/benguet_boundary.geojson` — Provincial boundary polygon used for crisp map outline and canvas clipping.
- `artifacts/benguet_occurrences.geojson` — Verified GBIF invasive shrub occurrences (`52` sightings across 5 species).
- `artifacts/offline_data.js` — Auto-loaded JS wrapper of the above 5 files enabling direct `file://` opening without a local HTTP server.
- `artifacts/07_benguet_susceptibility_map.png` & `artifacts/07_benguet_susceptibility_map.tif` — Static map and GeoTIFF raster available via top-right download buttons.
