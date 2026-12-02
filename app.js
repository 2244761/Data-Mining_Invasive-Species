(function () {
  "use strict";

  // Study area map defaults
  const BENGUET_CENTER = [16.52, 120.68];
  const BENGUET_ZOOM = 10;
  const MAX_SNAP_DISTANCE_M = 600;

  // Offscreen continuous thermal susceptibility field (Web Mercator aligned)
  const RASTER_BOUNDS = {
    minLat: 16.165,
    maxLat: 16.93,
    minLon: 120.45,
    maxLon: 120.918,
  };
  const RASTER_WIDTH = 280;
  const RASTER_HEIGHT = 476;
  const CORE_SIGMA = 3.2; // ~570 m smooth core field (eliminates grid dots)
  const CORE_RADIUS = 10;
  const PLUME_SIGMA = 5.8; // ~1.03 km organic thermal halo diffusion
  const PLUME_RADIUS = 18;

  // ESRI 10m Sentinel-2 Land Cover class labels
  const LULC_LABELS = {
    1: "Water",
    2: "Trees / Forest",
    4: "Flooded Vegetation",
    5: "Crops",
    7: "Built Area",
    8: "Bare Ground",
    9: "Snow / Ice",
    10: "Clouds",
    11: "Rangeland",
  };

  // Precomputed 1024-entry perceptual Green-to-Red (RdYlGn_r) RGB lookup table
  const COLOR_LUT = buildColorLUT(1024);

  // Application state
  const state = {
    cells: [],
    occurrences: [],
    boundaryGeoJSON: null,
    boundaryRingsNorm: [],
    modelWeights: null,
    metadata: null,
    optimalThreshold: 0.4164,
    minProb: 0.4164,
    activeTiers: new Set(["Low", "Moderate", "High", "Very High"]),
    showSightings: false,
    selectedSpecies: "ALL",
    activeBasemap: "positron",
  };

  // DOM references
  const dom = {
    loadingOverlay: document.getElementById("loading-overlay"),
    loaderTitle: document.getElementById("loader-title"),
    loaderSubtitle: document.getElementById("loader-subtitle"),
    controlPanel: document.getElementById("control-panel"),
    collapseBtn: document.getElementById("collapse-btn"),
    expandBtn: document.getElementById("expand-btn"),
    studyTitle: document.getElementById("study-title"),
    modelSubtitle: document.getElementById("model-subtitle"),
    minProbSlider: document.getElementById("min-prob-slider"),
    minProbOutput: document.getElementById("min-prob-output"),
    resetTssBtn: document.getElementById("reset-tss-btn"),
    showAllProbBtn: document.getElementById("show-all-prob-btn"),
    tssTickLabel: document.getElementById("tss-tick-label"),
    visibleCellsSummary: document.getElementById("visible-cells-summary"),
    tierCheckboxes: Array.from(document.querySelectorAll(".tier-checkbox")),
    sightingsToggle: document.getElementById("sightings-toggle"),
    sightingsCountBadge: document.getElementById("sightings-count-badge"),
    speciesFilterWrap: document.getElementById("species-filter-wrap"),
    speciesSelect: document.getElementById("species-select"),
    basemapBtns: Array.from(document.querySelectorAll(".basemap-btn")),
    legendCutoffMarker: document.getElementById("legend-cutoff-marker"),
  };

  // Initialize Leaflet Map
  const map = L.map("map", {
    center: BENGUET_CENTER,
    zoom: BENGUET_ZOOM,
    zoomControl: false,
    preferCanvas: true,
  });

  L.control.zoom({ position: "bottomleft" }).addTo(map);

  // Dedicated map panes for crisp z-ordering
  map.createPane("heatmapPane");
  map.getPane("heatmapPane").style.zIndex = "350";
  map.getPane("heatmapPane").style.pointerEvents = "none";

  map.createPane("boundaryPane");
  map.getPane("boundaryPane").style.zIndex = "420";
  map.getPane("boundaryPane").style.pointerEvents = "none";

  map.createPane("highlightPane");
  map.getPane("highlightPane").style.zIndex = "460";
  map.getPane("highlightPane").style.pointerEvents = "none";

  map.createPane("sightingsPane");
  map.getPane("sightingsPane").style.zIndex = "520";

  // Basemap layers (keyless Positron-style Light Gray Canvas fallback since CARTO requires an API key)
  const urlParams = new URLSearchParams(window.location.search);
  const cartoApiKey = urlParams.get("carto_key");

  const lightBasemap = cartoApiKey
    ? L.tileLayer(
        `https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(cartoApiKey)}`,
        {
          subdomains: "abcd",
          maxZoom: 20,
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
        }
      )
    : L.layerGroup([
        L.tileLayer(
          "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
          {
            maxZoom: 19,
            maxNativeZoom: 16,
            attribution: "Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ",
          }
        ),
        L.tileLayer(
          "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
          {
            maxZoom: 19,
            maxNativeZoom: 16,
          }
        ),
      ]);

  const basemaps = {
    positron: lightBasemap,
    satellite: L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      {
        maxZoom: 19,
        attribution:
          "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics",
      }
    ),
  };

  basemaps.positron.addTo(map);

  // Layer references
  let boundaryHaloLayer = null;
  let boundaryStrokeLayer = null;
  let sightingsLayerGroup = L.layerGroup().addTo(map);
  let cellHighlightLayer = null;
  let heatmapOverlay = null;

  // Web Mercator Y helper (exact match with EPSG:3857)
  function latToMercatorY(latDeg) {
    const rad = (latDeg * Math.PI) / 180;
    return Math.log(Math.tan(Math.PI / 4 + rad / 2));
  }

  const MERC_MIN_Y = latToMercatorY(RASTER_BOUNDS.minLat);
  const MERC_MAX_Y = latToMercatorY(RASTER_BOUNDS.maxLat);
  const LON_SPAN = RASTER_BOUNDS.maxLon - RASTER_BOUNDS.minLon;
  const MERC_Y_SPAN = MERC_MAX_Y - MERC_MIN_Y;

  function latLonToNormUV(lat, lon) {
    const u = (lon - RASTER_BOUNDS.minLon) / LON_SPAN;
    const v = (MERC_MAX_Y - latToMercatorY(lat)) / MERC_Y_SPAN;
    return [u, v];
  }

  /**
   * Build smooth 1024-stop luminous thermal Green-to-Red RGB lookup table
   */
  function buildColorLUT(size) {
    const stops = [
      { t: 0.0, rgb: [10, 118, 66] },
      { t: 0.18, rgb: [34, 168, 92] },
      { t: 0.34, rgb: [134, 209, 84] },
      { t: 0.5, rgb: [250, 224, 78] },
      { t: 0.68, rgb: [251, 146, 60] },
      { t: 0.84, rgb: [239, 68, 68] },
      { t: 1.0, rgb: [153, 27, 27] },
    ];
    const lut = new Uint8Array(size * 3);
    let seg = 0;
    for (let i = 0; i < size; i++) {
      const t = i / (size - 1);
      while (seg < stops.length - 2 && t > stops[seg + 1].t) {
        seg++;
      }
      const s0 = stops[seg];
      const s1 = stops[seg + 1];
      const localT = s1.t > s0.t ? (t - s0.t) / (s1.t - s0.t) : 0;
      const base = i * 3;
      lut[base] = Math.round(s0.rgb[0] + (s1.rgb[0] - s0.rgb[0]) * localT);
      lut[base + 1] = Math.round(s0.rgb[1] + (s1.rgb[1] - s0.rgb[1]) * localT);
      lut[base + 2] = Math.round(s0.rgb[2] + (s1.rgb[2] - s0.rgb[2]) * localT);
    }
    return lut;
  }

  /**
   * Build normalized 1D Gaussian kernel for fast separable thermal field convolution
   */
  function buildGaussianKernel1D(sigma, radius) {
    const size = radius * 2 + 1;
    const kernel = new Float32Array(size);
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
      const w = Math.exp(-i * i * invTwoSigmaSq);
      kernel[i + radius] = w;
      sum += w;
    }
    for (let i = 0; i < size; i++) {
      kernel[i] /= sum;
    }
    return kernel;
  }

  /**
   * Separable 2D Gaussian convolution (cache-friendly horizontal + row-strided vertical pass)
   */
  function convolveSeparable(src, dst, tmp, width, height, kernel, radius) {
    for (let y = 0; y < height; y++) {
      const rowOffset = y * width;
      for (let x = 0; x < width; x++) {
        let acc = 0;
        const kMin = x < radius ? -x : -radius;
        const kMax = x + radius >= width ? width - 1 - x : radius;
        for (let k = kMin; k <= kMax; k++) {
          acc += src[rowOffset + x + k] * kernel[k + radius];
        }
        tmp[rowOffset + x] = acc;
      }
    }

    dst.fill(0);
    for (let y = 0; y < height; y++) {
      const dstRow = y * width;
      const kMin = y < radius ? -y : -radius;
      const kMax = y + radius >= height ? height - 1 - y : radius;
      for (let k = kMin; k <= kMax; k++) {
        const wk = kernel[k + radius];
        const srcRow = (y + k) * width;
        for (let x = 0; x < width; x++) {
          dst[dstRow + x] += tmp[srcRow + x] * wk;
        }
      }
    }
  }

  const KERNEL_CORE_1D = buildGaussianKernel1D(CORE_SIGMA, CORE_RADIUS);
  const KERNEL_PLUME_1D = buildGaussianKernel1D(PLUME_SIGMA, PLUME_RADIUS);

  /**
   * Custom High-Performance HTML5 Canvas Thermal Susceptibility Heatmap
   * Renders a continuous dual-scale Gaussian thermal field clipped to Benguet's boundary.
   */
  const SusceptibilityCanvasLayer = L.Layer.extend({
    initialize: function () {
      const n = RASTER_WIDTH * RASTER_HEIGHT;
      this._canvas = null;
      this._ctx = null;
      this._offscreen = document.createElement("canvas");
      this._offscreen.width = RASTER_WIDTH;
      this._offscreen.height = RASTER_HEIGHT;
      this._offCtx = this._offscreen.getContext("2d");
      this._imgData = this._offCtx.createImageData(RASTER_WIDTH, RASTER_HEIGHT);

      this._tmp = new Float32Array(n);
      this._rawW = new Float32Array(n);
      this._rawP = new Float32Array(n);
      this._rawBoostW = new Float32Array(n);
      this._rawBoostP = new Float32Array(n);

      this._coreW = new Float32Array(n);
      this._coreP = new Float32Array(n);
      this._plumeW = new Float32Array(n);
      this._boostW = new Float32Array(n);
      this._boostP = new Float32Array(n);

      this._baseCoreRef = new Float32Array(n);
      this._basePlumeRef = new Float32Array(n);
      this._baseRefReady = false;
    },

    _buildBaseReferenceDensity: function () {
      const cells = state.cells;
      const rawAll = this._rawW;
      rawAll.fill(0);

      for (let i = 0; i < cells.length; i++) {
        const gx = cells[i].gx;
        const gy = cells[i].gy;
        const x0 = Math.floor(gx);
        const y0 = Math.floor(gy);
        if (x0 < 0 || x0 >= RASTER_WIDTH - 1 || y0 < 0 || y0 >= RASTER_HEIGHT - 1) {
          continue;
        }
        const fx = gx - x0;
        const fy = gy - y0;
        const idx = y0 * RASTER_WIDTH + x0;
        rawAll[idx] += (1 - fx) * (1 - fy);
        rawAll[idx + 1] += fx * (1 - fy);
        rawAll[idx + RASTER_WIDTH] += (1 - fx) * fy;
        rawAll[idx + RASTER_WIDTH + 1] += fx * fy;
      }

      convolveSeparable(
        rawAll,
        this._baseCoreRef,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_CORE_1D,
        CORE_RADIUS
      );
      convolveSeparable(
        rawAll,
        this._basePlumeRef,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_PLUME_1D,
        PLUME_RADIUS
      );
      this._baseRefReady = true;
    },

    onAdd: function (targetMap) {
      this._map = targetMap;
      const canvas = L.DomUtil.create("canvas", "susceptibility-heatmap-canvas");
      canvas.style.position = "absolute";
      canvas.style.top = "0";
      canvas.style.left = "0";
      canvas.style.transformOrigin = "0 0";
      canvas.style.pointerEvents = "none";
      this._canvas = canvas;
      this._ctx = canvas.getContext("2d");
      this._originLatLng = null;
      this._drawnZoom = null;

      const pane = targetMap.getPane("heatmapPane");
      pane.appendChild(canvas);

      targetMap.on("moveend zoomend viewreset resize", this._resetAndDraw, this);
      if (targetMap.options.zoomAnimation && L.Browser.any3d) {
        targetMap.on("zoomanim", this._animateZoom, this);
      }

      this.recomputeRaster();
      this._resetAndDraw();
    },

    onRemove: function (targetMap) {
      targetMap.off("moveend zoomend viewreset resize", this._resetAndDraw, this);
      targetMap.off("zoomanim", this._animateZoom, this);
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas);
      }
      this._canvas = null;
      this._ctx = null;
    },

    _animateZoom: function (e) {
      if (!this._canvas || !this._map || !this._originLatLng || this._drawnZoom === null) {
        return;
      }
      const scale = this._map.getZoomScale(e.zoom, this._drawnZoom);
      const newPos = this._map._latLngToNewLayerPoint(
        this._originLatLng,
        e.zoom,
        e.center
      );
      L.DomUtil.setTransform(this._canvas, newPos, scale);
    },

    /**
     * Recompute continuous thermal susceptibility field from active cells
     */
    recomputeRaster: function () {
      if (!this._baseRefReady && state.cells.length > 0) {
        this._buildBaseReferenceDensity();
      }

      const cells = state.cells;
      const minProb = state.minProb;
      const activeTiers = state.activeTiers;

      const rawW = this._rawW;
      const rawP = this._rawP;
      const rawBoostW = this._rawBoostW;
      const rawBoostP = this._rawBoostP;

      rawW.fill(0);
      rawP.fill(0);
      rawBoostW.fill(0);
      rawBoostP.fill(0);

      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (c.prob < minProb || !activeTiers.has(c.riskTier)) continue;

        const gx = c.gx;
        const gy = c.gy;
        const x0 = Math.floor(gx);
        const y0 = Math.floor(gy);
        if (x0 < 0 || x0 >= RASTER_WIDTH - 1 || y0 < 0 || y0 >= RASTER_HEIGHT - 1) {
          continue;
        }

        const fx = gx - x0;
        const fy = gy - y0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const p = c.prob;
        const thermalBoost = 0.22 + 2.4 * p * p;
        const bp = thermalBoost * p;
        const idx = y0 * RASTER_WIDTH + x0;
        const idxNextRow = idx + RASTER_WIDTH;

        rawW[idx] += w00;
        rawW[idx + 1] += w10;
        rawW[idxNextRow] += w01;
        rawW[idxNextRow + 1] += w11;

        rawP[idx] += w00 * p;
        rawP[idx + 1] += w10 * p;
        rawP[idxNextRow] += w01 * p;
        rawP[idxNextRow + 1] += w11 * p;

        rawBoostW[idx] += w00 * thermalBoost;
        rawBoostW[idx + 1] += w10 * thermalBoost;
        rawBoostW[idxNextRow] += w01 * thermalBoost;
        rawBoostW[idxNextRow + 1] += w11 * thermalBoost;

        rawBoostP[idx] += w00 * bp;
        rawBoostP[idx + 1] += w10 * bp;
        rawBoostP[idxNextRow] += w01 * bp;
        rawBoostP[idxNextRow + 1] += w11 * bp;
      }

      // Smooth core field + broad organic thermal halo field
      convolveSeparable(
        rawW,
        this._coreW,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_CORE_1D,
        CORE_RADIUS
      );
      convolveSeparable(
        rawP,
        this._coreP,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_CORE_1D,
        CORE_RADIUS
      );
      convolveSeparable(
        rawW,
        this._plumeW,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_PLUME_1D,
        PLUME_RADIUS
      );
      convolveSeparable(
        rawBoostW,
        this._boostW,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_PLUME_1D,
        PLUME_RADIUS
      );
      convolveSeparable(
        rawBoostP,
        this._boostP,
        this._tmp,
        RASTER_WIDTH,
        RASTER_HEIGHT,
        KERNEL_PLUME_1D,
        PLUME_RADIUS
      );

      const data = this._imgData.data;
      const maxAlpha = state.activeBasemap === "satellite" ? 210 : 216;
      const lutMax = COLOR_LUT.length / 3 - 1;
      const totalPx = RASTER_WIDTH * RASTER_HEIGHT;
      const coreW = this._coreW;
      const coreP = this._coreP;
      const plumeW = this._plumeW;
      const boostW = this._boostW;
      const boostP = this._boostP;
      const baseCore = this._baseCoreRef;
      const basePlume = this._basePlumeRef;

      for (let idx = 0; idx < totalPx; idx++) {
        const pw = plumeW[idx];
        const pxBase = idx * 4;
        if (pw < 0.0012) {
          data[pxBase + 3] = 0;
          continue;
        }

        const cw = coreW[idx];
        const envCore = cw / Math.max(0.025, baseCore[idx] * 0.42);
        const envPlume = pw / Math.max(0.018, basePlume[idx] * 0.36);
        let env = envCore * 0.78 > envPlume ? envCore * 0.78 : envPlume;
        if (env > 1) env = 1;

        if (env < 0.025) {
          data[pxBase + 3] = 0;
          continue;
        }

        const pLocal = cw > 0.001 ? coreP[idx] / cw : 0;
        const bw = boostW[idx];
        const pGlow = bw > 0.001 ? (boostP[idx] / bw) * 0.92 : 0;
        let baseProb = cw > 0.012 ? (pLocal > pGlow ? pLocal : pGlow) : pGlow;

        // Concentric thermal halo gradient: red/orange core -> yellow -> soft green outer aura
        let thermalProb = baseProb * (0.2 + 0.8 * Math.pow(env, 0.62));
        if (thermalProb < 0) thermalProb = 0;
        else if (thermalProb > 1) thermalProb = 1;

        const lutIdx = Math.round(thermalProb * lutMax) * 3;
        data[pxBase] = COLOR_LUT[lutIdx];
        data[pxBase + 1] = COLOR_LUT[lutIdx + 1];
        data[pxBase + 2] = COLOR_LUT[lutIdx + 2];

        const normEnv = (env - 0.025) / 0.975;
        const alphaCurve = Math.pow(normEnv, 0.68);
        data[pxBase + 3] = Math.round(maxAlpha * alphaCurve);
      }

      this._offCtx.putImageData(this._imgData, 0, 0);
      this._draw();
    },

    _resetAndDraw: function () {
      if (!this._map || !this._canvas) return;
      const size = this._map.getSize();
      const padX = Math.round(size.x * 0.25);
      const padY = Math.round(size.y * 0.25);
      const paddedW = size.x + padX * 2;
      const paddedH = size.y + padY * 2;

      const originContainerPt = L.point(-padX, -padY);
      const topLeftLayerPt = this._map.containerPointToLayerPoint(originContainerPt);
      this._originLatLng = this._map.containerPointToLatLng(originContainerPt);
      this._drawnZoom = this._map.getZoom();
      this._padX = padX;
      this._padY = padY;
      this._paddedW = paddedW;
      this._paddedH = paddedH;

      L.DomUtil.setPosition(this._canvas, topLeftLayerPt);

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(paddedW * dpr);
      const targetH = Math.round(paddedH * dpr);

      if (this._canvas.width !== targetW || this._canvas.height !== targetH) {
        this._canvas.width = targetW;
        this._canvas.height = targetH;
      }
      this._canvas.style.width = paddedW + "px";
      this._canvas.style.height = paddedH + "px";

      this._draw();
    },

    _draw: function () {
      if (!this._map || !this._ctx || !this._canvas || !this._paddedW) return;
      const paddedW = this._paddedW;
      const paddedH = this._paddedH;
      const padX = this._padX || 0;
      const padY = this._padY || 0;
      const dpr = this._canvas.width / (paddedW || 1);
      const ctx = this._ctx;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, paddedW, paddedH);

      const nw = this._map.latLngToContainerPoint([
        RASTER_BOUNDS.maxLat,
        RASTER_BOUNDS.minLon,
      ]);
      const se = this._map.latLngToContainerPoint([
        RASTER_BOUNDS.minLat,
        RASTER_BOUNDS.maxLon,
      ]);

      const nwX = nw.x + padX;
      const nwY = nw.y + padY;
      const spanX = se.x - nw.x;
      const spanY = se.y - nw.y;
      if (spanX <= 0 || spanY <= 0) return;

      ctx.save();

      // Crisp provincial boundary clip path in Web Mercator screen space
      if (state.boundaryRingsNorm.length > 0) {
        ctx.beginPath();
        for (let r = 0; r < state.boundaryRingsNorm.length; r++) {
          const ring = state.boundaryRingsNorm[r];
          const len = ring.length;
          if (len < 6) continue;
          ctx.moveTo(nwX + ring[0] * spanX, nwY + ring[1] * spanY);
          for (let k = 2; k < len; k += 2) {
            ctx.lineTo(nwX + ring[k] * spanX, nwY + ring[k + 1] * spanY);
          }
          ctx.closePath();
        }
        ctx.clip("evenodd");
      }

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      // Account for half-pixel centers on the offscreen grid
      const halfPxX = spanX / (2 * (RASTER_WIDTH - 1));
      const halfPxY = spanY / (2 * (RASTER_HEIGHT - 1));
      ctx.drawImage(
        this._offscreen,
        nwX - halfPxX,
        nwY - halfPxY,
        spanX + 2 * halfPxX,
        spanY + 2 * halfPxY
      );

      ctx.restore();
    },
  });

  /**
   * Parse numeric CSV field safely; missing or non-numeric returns null
   */
  function parseNumericOrNull(raw) {
    if (raw === undefined || raw === null) return null;
    const trimmed = String(raw).trim();
    if (
      trimmed === "" ||
      trimmed.toLowerCase() === "nan" ||
      trimmed.toLowerCase() === "null" ||
      trimmed.toLowerCase() === "na"
    ) {
      return null;
    }
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }

  /**
   * Parse benguet_grid_features.csv and run live standardized logistic regression inference
   */
  function parseGridAndInfer(csvText, modelWeights) {
    const lines = csvText.split(/\r?\n/);
    if (lines.length < 2) {
      throw new Error("benguet_grid_features.csv contains no data rows.");
    }

    const headers = lines[0].split(",").map((h) => h.trim());
    const colIndex = Object.create(null);
    for (let i = 0; i < headers.length; i++) {
      colIndex[headers[i]] = i;
    }

    const features = modelWeights.features;
    const scalerMean = modelWeights.scaler_mean;
    const scalerScale = modelWeights.scaler_scale;
    const coefficients = modelWeights.coefficients;
    const intercept = Number(modelWeights.intercept) || 0;
    const optimalThreshold = Number(modelWeights.optimal_tss_threshold);

    const featureColIndices = features.map((feat) => {
      if (!(feat in colIndex)) {
        throw new Error(`Missing required model feature column in CSV: ${feat}`);
      }
      return colIndex[feat];
    });

    const idxLat = colIndex.decimalLatitude;
    const idxLon = colIndex.decimalLongitude;
    const idxDistRoad = colIndex.dist_to_road_m;
    const idxLulc18 = colIndex.lulc_2018;
    const idxLulc23 = colIndex.lulc_2023;
    const idxLulcChanged = colIndex.lulc_changed;
    const idxForestLoss = colIndex.forest_loss_18_23;
    const idxBuiltGain = colIndex.built_gain_18_23;
    const idxElev = colIndex.elevation_m;
    const idxSlope = colIndex.slope_deg;
    const idxSoilPh = colIndex.soil_ph;

    const cells = [];
    const numFeatures = featureColIndices.length;

    for (let r = 1; r < lines.length; r++) {
      const line = lines[r];
      if (!line || !line.trim()) continue;
      const cols = line.split(",");

      const lat = parseNumericOrNull(cols[idxLat]);
      const lon = parseNumericOrNull(cols[idxLon]);
      if (lat === null || lon === null) continue;

      // Exact standardized logistic regression formula:
      // z = intercept + sum_i(coefficients[i] * ((x[i] - scaler_mean[i]) / (scaler_scale[i] || 1)))
      let z = intercept;
      for (let i = 0; i < numFeatures; i++) {
        const parsedX = parseNumericOrNull(cols[featureColIndices[i]]);
        const x = parsedX !== null ? parsedX : 0;
        const scale = scalerScale[i] || 1;
        z += coefficients[i] * ((x - scalerMean[i]) / scale);
      }

      const clampedZ = z < -500 ? -500 : z > 500 ? 500 : z;
      const susceptibilityProb = 1 / (1 + Math.exp(-clampedZ));
      const predictedClass = susceptibilityProb >= optimalThreshold ? 1 : 0;

      let riskTier;
      if (susceptibilityProb < 0.25) riskTier = "Low";
      else if (susceptibilityProb < 0.5) riskTier = "Moderate";
      else if (susceptibilityProb < 0.75) riskTier = "High";
      else riskTier = "Very High";

      const [u, v] = latLonToNormUV(lat, lon);

      cells.push({
        lat,
        lon,
        gx: u * (RASTER_WIDTH - 1),
        gy: v * (RASTER_HEIGHT - 1),
        prob: susceptibilityProb,
        predictedClass,
        riskTier,
        elevation: parseNumericOrNull(cols[idxElev]),
        slope: parseNumericOrNull(cols[idxSlope]),
        soilPh: parseNumericOrNull(cols[idxSoilPh]),
        distRoad: parseNumericOrNull(cols[idxDistRoad]),
        lulc2018: parseNumericOrNull(cols[idxLulc18]),
        lulc2023: parseNumericOrNull(cols[idxLulc23]),
        lulcChanged: parseNumericOrNull(cols[idxLulcChanged]),
        forestLoss: parseNumericOrNull(cols[idxForestLoss]),
        builtGain: parseNumericOrNull(cols[idxBuiltGain]),
      });
    }

    return cells;
  }

  /**
   * Extract normalized Web Mercator polygon rings from benguet_boundary.geojson
   */
  function precomputeBoundaryClipRings(geojson) {
    const rings = [];
    if (!geojson || !Array.isArray(geojson.features)) return rings;

    function addRing(coords) {
      const flat = new Float64Array(coords.length * 2);
      for (let i = 0; i < coords.length; i++) {
        const lon = coords[i][0];
        const lat = coords[i][1];
        const [u, v] = latLonToNormUV(lat, lon);
        flat[i * 2] = u;
        flat[i * 2 + 1] = v;
      }
      rings.push(flat);
    }

    for (const feature of geojson.features) {
      const geom = feature.geometry;
      if (!geom) continue;
      if (geom.type === "Polygon") {
        for (const ring of geom.coordinates) addRing(ring);
      } else if (geom.type === "MultiPolygon") {
        for (const poly of geom.coordinates) {
          for (const ring of poly) addRing(ring);
        }
      }
    }
    return rings;
  }

  /**
   * Render crisp Benguet provincial boundary outline adapting to light/satellite basemap
   */
  function renderBoundaryLayer(geojson) {
    if (boundaryHaloLayer) map.removeLayer(boundaryHaloLayer);
    if (boundaryStrokeLayer) map.removeLayer(boundaryStrokeLayer);

    const isSat = state.activeBasemap === "satellite";

    boundaryHaloLayer = L.geoJSON(geojson, {
      pane: "boundaryPane",
      interactive: false,
      style: {
        color: isSat ? "rgba(15, 23, 42, 0.75)" : "rgba(255, 255, 255, 0.85)",
        weight: 4.5,
        fill: false,
        lineJoin: "round",
      },
    }).addTo(map);

    boundaryStrokeLayer = L.geoJSON(geojson, {
      pane: "boundaryPane",
      interactive: false,
      style: {
        color: isSat ? "#f8fafc" : "#1e293b",
        weight: 2,
        fill: false,
        lineJoin: "round",
      },
    }).addTo(map);
  }

  /**
   * Populate GBIF species dropdown and render verified shrub sightings
   */
  function initOccurrences(occurrencesGeoJSON) {
    const features = Array.isArray(occurrencesGeoJSON.features)
      ? occurrencesGeoJSON.features
      : [];

    const speciesCounts = new Map();
    const parsedSightings = [];

    for (const feat of features) {
      if (!feat.geometry || feat.geometry.type !== "Point") continue;
      const [lon, lat] = feat.geometry.coordinates;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      const props = feat.properties || {};
      const species = props.species ? String(props.species).trim() : "Unknown species";
      const rawYear = parseNumericOrNull(props.year);
      const yearLabel = rawYear !== null ? String(Math.round(rawYear)) : "Unrecorded";

      speciesCounts.set(species, (speciesCounts.get(species) || 0) + 1);
      parsedSightings.push({ lat, lon, species, yearLabel });
    }

    state.occurrences = parsedSightings;

    // Populate species dropdown sorted alphabetically
    const sortedSpecies = Array.from(speciesCounts.keys()).sort((a, b) =>
      a.localeCompare(b)
    );

    dom.speciesSelect.innerHTML = "";
    const allOpt = document.createElement("option");
    allOpt.value = "ALL";
    allOpt.textContent = `All Species (${parsedSightings.length})`;
    dom.speciesSelect.appendChild(allOpt);

    for (const sp of sortedSpecies) {
      const opt = document.createElement("option");
      opt.value = sp;
      opt.textContent = `${sp} (${speciesCounts.get(sp)})`;
      dom.speciesSelect.appendChild(opt);
    }

    updateSightingsLayer();
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /**
   * Refresh GBIF sighting markers based on toggle and species filter
   */
  function updateSightingsLayer() {
    sightingsLayerGroup.clearLayers();
    dom.speciesFilterWrap.classList.toggle("disabled", !state.showSightings);

    const matching = state.occurrences.filter(
      (s) => state.selectedSpecies === "ALL" || s.species === state.selectedSpecies
    );
    dom.sightingsCountBadge.textContent = state.showSightings
      ? String(matching.length)
      : "Hidden";

    if (!state.showSightings) return;

    for (const item of matching) {
      const marker = L.circleMarker([item.lat, item.lon], {
        pane: "sightingsPane",
        radius: 5.5,
        fillColor: "#0f172a",
        color: "#ffffff",
        weight: 2,
        opacity: 1,
        fillOpacity: 0.92,
      });

      const popupHtml = `
        <div class="sighting-popup">
          <div class="sighting-species">${escapeHtml(item.species)}</div>
          <div class="sighting-meta">
            <span>Observation Year</span>
            <strong>${escapeHtml(item.yearLabel)}</strong>
          </div>
        </div>
      `;
      marker.bindPopup(popupHtml, { closeButton: true, offset: [0, -2] });
      marker.on("mouseover", function () {
        this.setStyle({ radius: 7.5, fillColor: "#0f766e" });
      });
      marker.on("mouseout", function () {
        this.setStyle({ radius: 5.5, fillColor: "#0f172a" });
      });

      sightingsLayerGroup.addLayer(marker);
    }
  }

  /**
   * Update UI counts, legend cutoff marker, and heatmap canvas when filters change
   */
  function updateHeatmapAndStats() {
    const minProb = state.minProb;
    const activeTiers = state.activeTiers;

    dom.minProbOutput.textContent = minProb.toFixed(3);
    dom.legendCutoffMarker.style.left = `${(minProb * 100).toFixed(2)}%`;

    const tierCounts = {
      Low: 0,
      Moderate: 0,
      High: 0,
      "Very High": 0,
    };
    let visibleTotal = 0;

    for (let i = 0; i < state.cells.length; i++) {
      const c = state.cells[i];
      if (c.prob >= minProb) {
        tierCounts[c.riskTier]++;
        if (activeTiers.has(c.riskTier)) {
          visibleTotal++;
        }
      }
    }

    for (const tier of Object.keys(tierCounts)) {
      const badge = document.querySelector(`[data-tier-count="${tier}"]`);
      if (badge) {
        badge.textContent = tierCounts[tier].toLocaleString();
      }
    }

    dom.visibleCellsSummary.textContent = `${visibleTotal.toLocaleString()} / ${state.cells.length.toLocaleString()} cells`;

    if (heatmapOverlay) {
      heatmapOverlay.recomputeRaster();
    }
  }

  /**
   * Haversine distance in meters
   */
  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) *
        Math.cos(lat2 * toRad) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * Find nearest Benguet grid cell within ~600 m
   */
  function findNearestCell(lat, lon, maxDistM) {
    const degWindow = 0.007; // ~770 m fast bounding pre-filter
    let bestCell = null;
    let bestDist = maxDistM;

    for (let i = 0; i < state.cells.length; i++) {
      const c = state.cells[i];
      if (Math.abs(c.lat - lat) > degWindow || Math.abs(c.lon - lon) > degWindow) {
        continue;
      }
      const d = haversineMeters(lat, lon, c.lat, c.lon);
      if (d <= bestDist) {
        bestDist = d;
        bestCell = c;
      }
    }
    return bestCell;
  }

  /**
   * Format 2018-2023 LULC change status clearly from cell attributes
   */
  function formatLulcChangeStatus(cell) {
    const name18 =
      cell.lulc2018 !== null
        ? LULC_LABELS[cell.lulc2018] || `Class ${cell.lulc2018}`
        : "Unknown";
    const name23 =
      cell.lulc2023 !== null
        ? LULC_LABELS[cell.lulc2023] || `Class ${cell.lulc2023}`
        : "Unknown";

    const changed =
      cell.lulcChanged === 1 ||
      (cell.lulc2018 !== null &&
        cell.lulc2023 !== null &&
        cell.lulc2018 !== cell.lulc2023);

    if (!changed) {
      return { text: `Unchanged (${name23})`, isChanged: false };
    }

    const flags = [];
    if (cell.forestLoss === 1) flags.push("Forest Loss");
    if (cell.builtGain === 1) flags.push("Built Gain");
    const suffix = flags.length > 0 ? ` · ${flags.join(", ")}` : "";
    return {
      text: `Changed: ${name18} → ${name23}${suffix}`,
      isChanged: true,
    };
  }

  function getRiskPillClass(tier) {
    switch (tier) {
      case "Low":
        return "risk-pill-low";
      case "Moderate":
        return "risk-pill-moderate";
      case "High":
        return "risk-pill-high";
      default:
        return "risk-pill-very-high";
    }
  }

  /**
   * Handle map click to inspect the nearest 500 m Benguet grid cell
   */
  function handleMapClick(e) {
    const cell = findNearestCell(e.latlng.lat, e.latlng.lng, MAX_SNAP_DISTANCE_M);
    if (cellHighlightLayer) {
      map.removeLayer(cellHighlightLayer);
      cellHighlightLayer = null;
    }

    if (!cell) {
      map.closePopup();
      return;
    }

    // Subtle circular inspection reticle instead of a square grid box
    cellHighlightLayer = L.circleMarker([cell.lat, cell.lon], {
      pane: "highlightPane",
      radius: 7,
      color: "#ffffff",
      weight: 2.5,
      fillColor: "#0f172a",
      fillOpacity: 0.25,
      interactive: false,
    }).addTo(map);

    const elevStr =
      cell.elevation !== null ? `${Math.round(cell.elevation).toLocaleString()} m` : "N/A";
    const slopeStr = cell.slope !== null ? `${cell.slope.toFixed(1)}°` : "N/A";
    const phStr = cell.soilPh !== null ? cell.soilPh.toFixed(2) : "N/A";
    const roadStr =
      cell.distRoad !== null ? `${Math.round(cell.distRoad).toLocaleString()} m` : "N/A";
    const lulcStatus = formatLulcChangeStatus(cell);

    const popupHtml = `
      <div class="cell-popup">
        <div class="cell-popup-header">
          <div class="cell-prob-main">
            <span class="cell-prob-label">Susceptibility Prob.</span>
            <span class="cell-prob-val">${cell.prob.toFixed(3)} (${(cell.prob * 100).toFixed(1)}%)</span>
          </div>
          <span class="risk-pill ${getRiskPillClass(cell.riskTier)}">${escapeHtml(cell.riskTier)}</span>
        </div>
        <div class="cell-metrics-grid">
          <span class="metric-key">Elevation</span>
          <span class="metric-val">${elevStr}</span>
          <span class="metric-key">Slope</span>
          <span class="metric-val">${slopeStr}</span>
          <span class="metric-key">Soil pH</span>
          <span class="metric-val">${phStr}</span>
          <span class="metric-key">Nearest Road</span>
          <span class="metric-val">${roadStr}</span>
        </div>
        <div class="lulc-row">
          <span class="metric-key">2018–2023 LULC Status</span>
          <span class="lulc-val ${lulcStatus.isChanged ? "changed" : ""}">${escapeHtml(lulcStatus.text)}</span>
        </div>
      </div>
    `;

    L.popup({ closeButton: true, autoPanPadding: [24, 24] })
      .setLatLng([cell.lat, cell.lon])
      .setContent(popupHtml)
      .openOn(map);
  }

  map.on("popupclose", function () {
    if (cellHighlightLayer) {
      map.removeLayer(cellHighlightLayer);
      cellHighlightLayer = null;
    }
  });

  /**
   * Bind all UI controls
   */
  function bindControls() {
    // Collapsible left panel
    dom.collapseBtn.addEventListener("click", function () {
      dom.controlPanel.classList.add("collapsed");
      dom.collapseBtn.setAttribute("aria-expanded", "false");
      dom.expandBtn.classList.remove("hidden");
    });

    dom.expandBtn.addEventListener("click", function () {
      dom.controlPanel.classList.remove("collapsed");
      dom.collapseBtn.setAttribute("aria-expanded", "true");
      dom.expandBtn.classList.add("hidden");
    });

    // Minimum probability slider
    dom.minProbSlider.addEventListener("input", function (e) {
      state.minProb = Number(e.target.value);
      updateHeatmapAndStats();
    });

    dom.resetTssBtn.addEventListener("click", function () {
      state.minProb = state.optimalThreshold;
      dom.minProbSlider.value = String(state.optimalThreshold);
      updateHeatmapAndStats();
    });

    dom.showAllProbBtn.addEventListener("click", function () {
      state.minProb = 0;
      dom.minProbSlider.value = "0";
      updateHeatmapAndStats();
    });

    // Risk tier checkboxes
    for (const cb of dom.tierCheckboxes) {
      cb.addEventListener("change", function () {
        if (cb.checked) {
          state.activeTiers.add(cb.value);
        } else {
          state.activeTiers.delete(cb.value);
        }
        updateHeatmapAndStats();
      });
    }

    // Verified GBIF sightings toggle + species dropdown
    dom.sightingsToggle.addEventListener("change", function (e) {
      state.showSightings = e.target.checked;
      updateSightingsLayer();
    });

    dom.speciesSelect.addEventListener("change", function (e) {
      state.selectedSpecies = e.target.value;
      updateSightingsLayer();
    });

    // Basemap toggle (Positron / Satellite)
    for (const btn of dom.basemapBtns) {
      btn.addEventListener("click", function () {
        const target = btn.getAttribute("data-basemap");
        if (!target || target === state.activeBasemap) return;

        map.removeLayer(basemaps[state.activeBasemap]);
        basemaps[target].addTo(map);
        state.activeBasemap = target;

        for (const b of dom.basemapBtns) {
          b.classList.toggle("active", b === btn);
        }

        if (state.boundaryGeoJSON) {
          renderBoundaryLayer(state.boundaryGeoJSON);
        }
        if (heatmapOverlay) {
          heatmapOverlay.recomputeRaster();
        }
      });
    }

    // Map click -> nearest grid cell inspection
    map.on("click", handleMapClick);
  }

  /**
   * Load ./artifacts/offline_data.js via classic <script> tag (works directly on file:// double-click)
   */
  function loadOfflineArtifactsBundle() {
    return new Promise(function (resolve, reject) {
      if (window.__BENGUET_ARTIFACTS__) {
        resolve(window.__BENGUET_ARTIFACTS__);
        return;
      }
      const script = document.createElement("script");
      script.src = "./artifacts/offline_data.js";
      script.onload = function () {
        if (window.__BENGUET_ARTIFACTS__) {
          resolve(window.__BENGUET_ARTIFACTS__);
        } else {
          reject(new Error("offline_data.js loaded without __BENGUET_ARTIFACTS__ payload."));
        }
      };
      script.onerror = function () {
        reject(new Error("Could not load ./artifacts/offline_data.js."));
      };
      document.head.appendChild(script);
    });
  }

  /**
   * Load artifacts over HTTP/HTTPS (GitHub Pages) via fetch(), or directly from offline_data.js on file://
   */
  async function loadArtifacts() {
    const useOfflineDirectly =
      window.location.protocol === "file:" || urlParams.get("offline") === "1";

    if (useOfflineDirectly) {
      return loadOfflineArtifactsBundle();
    }

    try {
      const [
        weightsRes,
        metaRes,
        gridCsvRes,
        boundaryRes,
        occurrencesRes,
      ] = await Promise.all([
        fetch("./artifacts/model_weights.json"),
        fetch("./artifacts/heatmap_metadata.json"),
        fetch("./artifacts/benguet_grid_features.csv"),
        fetch("./artifacts/benguet_boundary.geojson"),
        fetch("./artifacts/benguet_occurrences.geojson"),
      ]);

      if (
        !weightsRes.ok ||
        !metaRes.ok ||
        !gridCsvRes.ok ||
        !boundaryRes.ok ||
        !occurrencesRes.ok
      ) {
        throw new Error(
          "One or more artifact files in ./artifacts/ returned a non-200 HTTP status."
        );
      }

      const [
        modelWeights,
        metadata,
        gridCsvText,
        boundaryGeoJSON,
        occurrencesGeoJSON,
      ] = await Promise.all([
        weightsRes.json(),
        metaRes.json(),
        gridCsvRes.text(),
        boundaryRes.json(),
        occurrencesRes.json(),
      ]);

      return {
        modelWeights,
        metadata,
        gridCsvText,
        boundaryGeoJSON,
        occurrencesGeoJSON,
      };
    } catch (_fetchErr) {
      return loadOfflineArtifactsBundle();
    }
  }

  /**
   * Load artifacts, run live logistic regression inference, and mount map layers
   */
  async function bootstrap() {
    bindControls();

    try {
      const {
        modelWeights,
        metadata,
        gridCsvText,
        boundaryGeoJSON,
        occurrencesGeoJSON,
      } = await loadArtifacts();

      state.modelWeights = modelWeights;
      state.metadata = metadata;
      state.boundaryGeoJSON = boundaryGeoJSON;
      state.optimalThreshold = Number(modelWeights.optimal_tss_threshold);
      state.minProb = state.optimalThreshold;

      // Update panel metadata & slider defaults
      dom.studyTitle.textContent = "Benguet Shrub Susceptibility";
      dom.modelSubtitle.textContent = `${modelWeights.model_name} · ${metadata.grid_spacing_m || 500} m Grid`;
      dom.minProbSlider.value = String(state.optimalThreshold);
      dom.tssTickLabel.textContent = `TSS: ${state.optimalThreshold.toFixed(3)}`;

      // Precompute boundary clip geometry and render provincial outline
      state.boundaryRingsNorm = precomputeBoundaryClipRings(boundaryGeoJSON);
      renderBoundaryLayer(boundaryGeoJSON);

      // Run live client-side standardized logistic regression inference across all 10,227 cells
      state.cells = parseGridAndInfer(gridCsvText, modelWeights);

      // Mount smooth HTML5 Canvas susceptibility heatmap layer
      heatmapOverlay = new SusceptibilityCanvasLayer();
      heatmapOverlay.addTo(map);
      updateHeatmapAndStats();

      // Mount verified GBIF shrub sightings & species filter
      initOccurrences(occurrencesGeoJSON);

      // Fade out loading indicator
      dom.loadingOverlay.classList.add("fade-out");
      setTimeout(function () {
        dom.loadingOverlay.classList.add("hidden");
      }, 280);
    } catch (err) {
      console.error("Failed to initialize Benguet Susceptibility Heatmap:", err);
      const card = dom.loadingOverlay.querySelector(".loader-card");
      const spinner = dom.loadingOverlay.querySelector(".spinner");
      if (card) card.classList.add("error");
      if (spinner) spinner.classList.add("hidden");
      dom.loaderTitle.textContent = "Unable to Load Artifacts";
      dom.loaderSubtitle.textContent =
        "Ensure the ./artifacts/ folder remains in the same directory as index.html.";
    }
  }

  bootstrap();
})();
