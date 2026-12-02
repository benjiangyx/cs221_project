"use client";

import { useEffect, useRef, useState } from "react";
import mapboxgl from "mapbox-gl";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { GeoJsonLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers";
import type { Incident, SpreadEnvelope, Asset, EnrichedIncident } from "@/lib/types";

type IntensityLevel = 'low' | 'medium' | 'high' | 'critical';

const getMarkerColor = (intensity: IntensityLevel): string => {
  switch (intensity) {
    case 'critical': return '#FF6B00';
    case 'high': return '#FF4444';
    case 'medium': return '#FF8C00';
    case 'low': return '#00C2FF';
    default: return '#6b7280';
  }
};

const getMarkerSize = (intensity: IntensityLevel): number => {
  switch (intensity) {
    case 'critical': return 24;
    case 'high': return 20;
    case 'medium': return 16;
    case 'low': return 12;
    default: return 14;
  }
};

/** Intensity bucket from FRP relative to the brightest live incident. */
const getIntensityFromFRP = (frp: number, maxFrp: number): IntensityLevel => {
  if (maxFrp === 0) return 'low';
  const severity = frp / maxFrp;

  if (severity > 0.75) return 'critical';
  if (severity > 0.5) return 'high';
  if (severity > 0.25) return 'medium';
  return 'low';
};

/**
 * Envelope styling by coverage level, in distinct hues: 50% = red fill, 90% = yellow outline over a
 * faint fill. The 90% outline is drawn last so it stays visible when the rings nearly coincide.
 */
const ENVELOPE_STYLE: Record<string, { fill: [number, number, number, number]; line: [number, number, number]; width: number }> = {
  "0.9": { fill: [255, 215, 64, 30], line: [255, 215, 64], width: 2.5 },
  "0.5": { fill: [229, 57, 53, 100], line: [183, 28, 28], width: 1.5 },
};
const styleFor = (coverage: number) => ENVELOPE_STYLE[String(coverage)] ?? ENVELOPE_STYLE["0.9"];

/** Outer ring of a Polygon, or of the largest part of a MultiPolygon (for label placement). */
function outerRing(polygon: SpreadEnvelope["polygon"]): number[][] {
  if (polygon.type === "Polygon") return polygon.coordinates[0];
  return polygon.coordinates.reduce((best, part) => (part[0].length > best.length ? part[0] : best), [] as number[][]);
}

/** Vertex of a ring ([lon, lat][]) whose bearing from the ring's centroid is closest to bearingDeg. */
function ringPointAtBearing(ring: number[][], bearingDeg: number): [number, number] {
  const cLon = ring.reduce((s, p) => s + p[0], 0) / ring.length;
  const cLat = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  const cosLat = Math.cos((cLat * Math.PI) / 180);
  let best = ring[0];
  let bestDiff = Infinity;
  for (const p of ring) {
    const b = (Math.atan2((p[0] - cLon) * cosLat, p[1] - cLat) * 180) / Math.PI;
    const diff = Math.abs((((b - bearingDeg) % 360) + 540) % 360 - 180);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = p;
    }
  }
  return [best[0], best[1]];
}

const PRIORITY_COLORS: Record<string, [number, number, number]> = {
  high: [244, 67, 54],
  medium: [255, 152, 0],
  low: [76, 175, 80],
};

interface PerimeterPolygon {
  type: "Polygon";
  coordinates: number[][][];
}

interface MapViewProps {
  incident: Incident | null;
  envelopes: SpreadEnvelope[];
  assets: Asset[];
  perimeterPolygon?: PerimeterPolygon | null;
  liveIncidents?: EnrichedIncident[];
  selectedIncidentId?: string;
  onIncidentSelect?: (incident: { id: string; name: string; lat: number; lon: number }) => void;
  /** Horizon (hours) whose nested 50% / 90% envelopes are drawn. */
  horizonH: number;
}

export default function MapView({ incident, envelopes, assets, perimeterPolygon, liveIncidents, selectedIncidentId, onIncidentSelect, horizonH }: MapViewProps) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const [mapLoaded, setMapLoaded] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const markersRef = useRef<mapboxgl.Marker[]>([]);

  useEffect(() => {
    if (!mapContainer.current || mapRef.current) return;

    const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;

    if (!token || token === "your_mapbox_token_here") {
      setMapError("Mapbox token not set. Add NEXT_PUBLIC_MAPBOX_TOKEN to .env.local");
      return;
    }

    try {
      mapboxgl.accessToken = token.trim();

      const map = new mapboxgl.Map({
        container: mapContainer.current,
        style: "mapbox://styles/mapbox/satellite-streets-v12",
        center: [-122.17, 37.42],
        zoom: 12,
        pitch: 0,
        bearing: 0,
      });

      map.addControl(new mapboxgl.NavigationControl(), "bottom-right");

      map.on("load", () => {
        try {
          const overlay = new MapboxOverlay({
            layers: [],
          });
          map.addControl(overlay as unknown as mapboxgl.IControl);
          overlayRef.current = overlay;
        } catch (e) {
          console.warn("[MapView] Deck.gl overlay failed, map will work without it:", e);
        }

        setMapLoaded(true);
      });

      map.on("error", (e) => {
        console.error("[MapView] Map error:", e);
        setMapError(`Map error: ${e.error?.message || "Unknown error"}`);
      });

      mapRef.current = map;
    } catch (e) {
      console.error("[MapView] Failed to create map:", e);
      setMapError(`Failed to create map: ${e instanceof Error ? e.message : String(e)}`);
    }

    return () => {
      markersRef.current.forEach(marker => marker.remove());
      markersRef.current = [];

      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
      overlayRef.current = null;
    };
  }, []);

  // Live incidents are native Mapbox markers (plain dots), not deck.gl layers.
  useEffect(() => {
    if (!mapRef.current || !mapLoaded || !liveIncidents || liveIncidents.length === 0) return;

    markersRef.current.forEach(marker => marker.remove());
    markersRef.current = [];

    const frpValues = liveIncidents.map((e) => e.firms?.maxFrp || 0);
    const maxFrp = Math.max(...frpValues, 1);

    liveIncidents.forEach((enriched) => {
      const { incident, firms } = enriched;
      const { lon, lat, id, name } = incident;

      if (typeof lon !== 'number' || typeof lat !== 'number') return;

      const frp = firms?.maxFrp || 0;
      const intensity = getIntensityFromFRP(frp, maxFrp);
      const isSelected = selectedIncidentId === id;

      const markerEl = document.createElement('div');
      markerEl.className = 'relative';
      markerEl.style.cursor = 'pointer';
      markerEl.style.zIndex = isSelected ? '200' : '100';

      const mainMarker = document.createElement('div');
      mainMarker.className = 'rounded-full border-2 border-white shadow-lg relative';
      mainMarker.style.width = `${getMarkerSize(intensity)}px`;
      mainMarker.style.height = `${getMarkerSize(intensity)}px`;
      mainMarker.style.backgroundColor = getMarkerColor(intensity);
      mainMarker.style.transform = 'translate(-50%, -50%)';
      mainMarker.style.position = 'absolute';
      mainMarker.style.top = '50%';
      mainMarker.style.left = '50%';
      mainMarker.style.zIndex = '100';
      mainMarker.style.boxShadow = `0 0 20px ${getMarkerColor(intensity)}40`;
      markerEl.appendChild(mainMarker);

      // Name label, visible only for the selected marker
      const labelEl = document.createElement('div');
      labelEl.className = 'absolute whitespace-nowrap fire-label';
      labelEl.style.left = '50%';
      labelEl.style.top = '100%';
      labelEl.style.transform = 'translateX(-50%)';
      labelEl.style.marginTop = '8px';
      labelEl.style.backgroundColor = 'rgba(0, 0, 0, 0.75)';
      labelEl.style.color = 'white';
      labelEl.style.padding = '4px 8px';
      labelEl.style.borderRadius = '6px';
      labelEl.style.fontSize = '11px';
      labelEl.style.fontWeight = '600';
      labelEl.style.border = `1px solid ${getMarkerColor(intensity)}`;
      labelEl.style.boxShadow = '0 2px 4px rgba(0,0,0,0.3)';
      labelEl.style.pointerEvents = 'none';
      labelEl.style.zIndex = '101';
      labelEl.style.display = isSelected ? 'block' : 'none';
      labelEl.textContent = name;
      labelEl.setAttribute('data-fire-id', id.toString());
      markerEl.appendChild(labelEl);

      markerEl.addEventListener('click', () => {
        document.querySelectorAll('.fire-label').forEach((label) => {
          (label as HTMLElement).style.display = 'none';
        });

        const label = markerEl.querySelector('.fire-label');
        if (label) {
          (label as HTMLElement).style.display = 'block';
        }

        if (onIncidentSelect) {
          onIncidentSelect({
            id: id.toString(),
            name: name,
            lat: lat,
            lon: lon,
          });
        }
      });

      const marker = new mapboxgl.Marker({ element: markerEl })
        .setLngLat([lon, lat])
        .addTo(mapRef.current!);

      markersRef.current.push(marker);
    });

  }, [liveIncidents, mapLoaded, selectedIncidentId, onIncidentSelect]);

  // Fit all live incidents when they load, unless one is selected
  useEffect(() => {
    if (!mapRef.current || !liveIncidents || liveIncidents.length === 0) return;
    if (incident) return;

    try {
      const bounds = new mapboxgl.LngLatBounds();
      liveIncidents.forEach((enriched) => {
        bounds.extend([enriched.incident.lon, enriched.incident.lat]);
      });

      mapRef.current.fitBounds(bounds, {
        padding: 100,
        maxZoom: 10,
        duration: 1000,
      });
    } catch (e) {
      console.error('[MapView] Error fitting bounds:', e);
    }
  }, [liveIncidents?.length, incident]);

  useEffect(() => {
    if (!mapRef.current || !incident) return;

    mapRef.current.flyTo({
      center: [incident.lon, incident.lat],
      zoom: 13,
      duration: 1500,
    });
  }, [incident?.id]);

  // deck.gl layers are static; rebuild only when their inputs change.
  useEffect(() => {
    if (!overlayRef.current || !mapLoaded) return;

    const layers: (GeoJsonLayer | ScatterplotLayer | TextLayer)[] = [];

    // Bottom to top: perimeter, 90% fill, 50% fill + line, 90% outline, labels, assets
    if (perimeterPolygon) {
      layers.push(
        new GeoJsonLayer({
          id: "fire-perimeter",
          data: {
            type: "Feature",
            geometry: perimeterPolygon,
            properties: { type: "perimeter" },
          },
          filled: true,
          stroked: true,
          getFillColor: [255, 69, 0, 60],
          getLineColor: [255, 69, 0, 220],
          getLineWidth: 3,
          lineWidthUnits: "pixels",
          pickable: true,
        })
      );
    }

    const shown = envelopes
      .filter((e) => e.tHours === horizonH)
      .sort((a, b) => b.coverage - a.coverage); // 90% first, so 50% draws on top
    const envLayer = (env: SpreadEnvelope, part: "fill" | "outline") => {
      const st = styleFor(env.coverage);
      return new GeoJsonLayer({
        id: `envelope-${env.tHours}h-${env.coverage}-${part}`,
        data: {
          type: "Feature",
          geometry: env.polygon,
          properties: { tHours: env.tHours, coverage: env.coverage },
        },
        filled: part === "fill",
        stroked: part === "outline" || env.coverage < 0.9,
        getFillColor: st.fill,
        getLineColor: [...st.line, 235],
        getLineWidth: st.width,
        lineWidthUnits: "pixels",
        pickable: part === "fill",
      });
    };
    for (const env of shown) layers.push(envLayer(env, "fill")); // 90% fill, then 50% fill + line
    for (const env of shown.filter((e) => e.coverage >= 0.9)) layers.push(envLayer(env, "outline"));

    // Labels on each ring at different bearings so they don't overlap
    if (shown.length > 0) {
      const labels = shown.map((env) => ({
        coverage: env.coverage,
        position: ringPointAtBearing(outerRing(env.polygon), env.coverage >= 0.9 ? 45 : 135),
        text: `${env.tHours} h · ${Math.round(env.coverage * 100)}%`,
      }));
      layers.push(
        new TextLayer({
          id: "envelope-labels",
          data: labels,
          getPosition: (d: { position: [number, number] }) => d.position,
          getText: (d: { text: string }) => d.text,
          getSize: 12,
          getColor: [255, 255, 255, 255],
          fontWeight: 600,
          background: true,
          getBackgroundColor: (d: { coverage: number }) =>
            [...styleFor(d.coverage).line.map((c) => Math.round(c * 0.45)), 230] as [number, number, number, number],
          backgroundPadding: [4, 2],
          getTextAnchor: "start",
          getAlignmentBaseline: "center",
          getPixelOffset: [6, 0],
        })
      );
    }

    if (assets.length > 0) {
      layers.push(
        new ScatterplotLayer({
          id: "assets",
          data: assets,
          getPosition: (d: Asset) => [d.lon, d.lat],
          getRadius: 200,
          getFillColor: (d: Asset) => [
            ...(PRIORITY_COLORS[d.priority] || [150, 150, 150]),
            180,
          ] as [number, number, number, number],
          getLineColor: [255, 255, 255, 255],
          getLineWidth: 2,
          stroked: true,
          lineWidthUnits: "pixels",
          radiusUnits: "meters",
          pickable: true,
        })
      );
    }

    overlayRef.current.setProps({ layers });
  }, [envelopes, assets, perimeterPolygon, mapLoaded, horizonH]);

  if (mapError) {
    return (
      <div className="absolute inset-0 w-full h-full bg-zinc-950 flex items-center justify-center">
        <div className="text-center space-y-2 p-4">
          <p className="text-red-400 text-sm font-medium">Map Error</p>
          <p className="text-zinc-500 text-xs max-w-md">{mapError}</p>
        </div>
      </div>
    );
  }

  return (
    <div ref={mapContainer} className="absolute inset-0 w-full h-full" style={{ minHeight: "100%" }} />
  );
}
