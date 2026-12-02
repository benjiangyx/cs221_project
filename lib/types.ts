// ===== Core Data Types =====

export interface Incident {
  id: string;
  name: string;
  lat: number;
  lon: number;
  startTimeISO: string;
  perimeter: {
    type: "Point";
    radiusMeters: number;
  };
  fuelProxy: "grass" | "brush" | "mixed" | "chaparral";
  /** Where fuelProxy came from: LANDFIRE raster lookup, or a location-based estimate. */
  fuelSource?: "LANDFIRE" | "estimated";
  notes: string;
}

/**
 * Weather for an incident. With "open-meteo" the top-level fields are current conditions; with
 * "nws" they are the NWS forecast for the current hour;
 * with "climatology" (live weather unavailable) they are typical fire weather, not observations.
 */
export interface Weather {
  source: "open-meteo" | "nws" | "climatology";
  /** Set when source is "climatology": what the typical values were pooled from. */
  climatology?: WeatherClimatologyBasis | null;
  windSpeedMps: number;
  windGustMps: number;
  windDirDeg: number;
  temperatureC: number;
  humidityPct: number;
  /** Hourly forecast aggregated as in training; absent if the forecast was unavailable. */
  window?: WeatherWindow | null;
}

export interface WeatherClimatologyBasis {
  scope: "nearby" | "statewide";
  radiusKm: number | null;
  months: string; // e.g. "Nov–Jan"
  fires: number;
}

/**
 * Hourly forecast over the next ~12 h aggregated like ml/build_dataset.py stage_weather, which
 * averaged ERA5 over each ~11.5 h pass interval: means, max gust, vector-mean wind direction.
 */
export interface WeatherWindow {
  startISO: string;
  endISO: string;
  hours: number; // hourly values used (0 for a climatological estimate)
  windSpeedMps: number; // mean of hourly speeds
  windGustMaxMps: number; // max hourly gust
  windFromDeg: number; // vector-mean "from" direction
  windSteadiness: number; // |vector mean| / mean speed, 1 = steady direction
  temperatureC: number;
  humidityPct: number;
  vpdKpa: number; // mean Open-Meteo vapour_pressure_deficit
}

export interface Asset {
  id: string;
  type: "community" | "infrastructure" | "school" | "hospital";
  name: string;
  lat: number;
  lon: number;
  priority: "high" | "medium" | "low";
}

// ===== Spread Types =====

export interface SpreadEnvelope {
  tHours: number;
  /** Calibrated probability of containing the fire's growth: 0.5 or 0.9. */
  coverage: number;
  /** MultiPolygon when grown from a multi-part footprint (spot fires, separate lobes). */
  polygon:
    | { type: "Polygon"; coordinates: number[][][] }
    | { type: "MultiPolygon"; coordinates: number[][][][] };
}

export interface SpreadResult {
  envelopes: SpreadEnvelope[];
  explain: {
    model: string;
    /** Envelope shape; a circle is an ellipse with lengthToBreadth = 1. */
    shape: "circle" | "wind_ellipse" | "sector8";
    lengthToBreadth: number;
    /** Major-axis bearing (deg clockwise from north), null for a circle. */
    bearingDeg: number | null;
    rateKmH: number;
    /** 90% envelope growth beyond the current footprint (km) at 1..H hours. */
    growthKm: number[];
    /** Growth beyond the footprint (km) at 1..H hours, by coverage level ("0.5", "0.9"). */
    growthKmByLevel: Record<string, number[]>;
    /** "viirs" = grown from the satellite footprint; "disk" = footprint unavailable, grown from a disk. */
    footprintSource: "viirs" | "disk";
    footprintPoints: number | null;
    /** Forecast-window weather and fuel the model saw, for the at-a-glance summary. */
    drivers: {
      windMps: number;
      gustMaxMps: number;
      rhPct: number;
      fuel: string;
      /** "forecast" = next-hours window, "current" = forecast unavailable, "climatology" = typical values. */
      weatherBasis: "forecast" | "current" | "climatology";
      forecastHours: number | null;
    };
    /** Inputs the model filled with typical values. */
    missingInputs: string[];
    notes: string[];
  };
}

// ===== CAL FIRE Types =====

export interface CalFireRawIncident {
  UniqueId: string;
  Name: string;
  Location: string;
  Latitude: number;
  Longitude: number;
  AcresBurned: number | null;
  PercentContained: number | null;
  Started: string;
  Updated: string;
  AdminUnit: string;
  County: string;
  ConditionStatement: string | null;
  SearchDescription: string | null;
  IsActive: boolean;
  Url: string;
  // There may be additional fields; these are the ones we use
  [key: string]: unknown;
}

// ===== NWS Types =====

export interface NwsForecastPeriod {
  number: number;
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  temperature: number;
  temperatureUnit: string;
  windSpeed: string;
  windDirection: string;
  shortForecast: string;
  detailedForecast: string;
  relativeHumidity?: { value: number };
}

export interface NwsAlert {
  id: string;
  event: string;
  headline: string;
  severity: string;
  description: string;
}

export interface NwsEnrichment {
  forecastPeriods: NwsForecastPeriod[];
  alerts: NwsAlert[];
  forecastSummary: string;
  hasRedFlagWarning: boolean;
  hasWindAdvisory: boolean;
}

// ===== NASA FIRMS Types =====

export interface FirmsHotspot {
  latitude: number;
  longitude: number;
  brightness: number;
  scan: number;
  track: number;
  acq_date: string; // "YYYY-MM-DD"
  acq_time: string; // "HHMM"
  satellite: string;
  instrument: string;
  confidence: string; // "nominal", "high", "low" or numeric
  version: string;
  bright_t31: number;
  frp: number; // Fire Radiative Power (MW)
  daynight: string; // "D" or "N"
}

export interface FireCluster {
  id: string;
  centroidLat: number;
  centroidLon: number;
  pointCount: number;
  maxFrp: number;
  totalFrp: number;
  lastSeen: string; // ISO string
  radiusMeters: number;
  hotspots: FirmsHotspot[];
  /** Detections from the most recent satellite pass only (model inputs; matches training). */
  latestPass: FirmsPassSummary;
}

/** One satellite pass over a fire: same satellite, consecutive detections <= 20 min apart. */
export interface FirmsPassSummary {
  pointCount: number;
  maxFrp: number;
  totalFrp: number;
  satellite: string;
  time: string; // ISO, newest detection in the pass
}

// ===== Enriched Incident (CAL FIRE + NWS + FIRMS) =====

export interface EnrichedIncident {
  incident: Incident;
  /** Source of this incident data */
  source: "calfire" | "arcgis" | "merged" | "firms";
  calfire: {
    acres: number | null;
    containmentPct: number | null;
    county: string;
    isActive: boolean;
    url: string;
    updatedAt: string;
  } | null;
  /** ArcGIS perimeter data (when available from FIRIS/WFIGS) */
  perimeter: {
    geometry: {
      type: "Polygon";
      coordinates: number[][][];
    } | null;
    acres: number | null;
    displayStatus: string;
    source: string;
    incidentNumber: string | null;
  } | null;
  /** NASA FIRMS cluster metadata (when source is "firms") */
  firms: {
    pointCount: number;
    maxFrp: number;
    totalFrp: number;
    lastSeen: string;
    satellites: string[];
    /** Most recent pass only; this (not the multi-day totals above) feeds the spread model. */
    latestPass: FirmsPassSummary;
  } | null;
  nws: NwsEnrichment | null;
  /** Nearby assets (not yet populated; always empty) */
  assets: Asset[];
}
