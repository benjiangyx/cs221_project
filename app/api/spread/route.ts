import { NextRequest, NextResponse } from "next/server";
import { computeLearnedEnvelopes, modelWeather, SPREAD_SHAPES, type FirmsSummary, type SpreadShape } from "@/lib/spread-gbdt";
import { fetchPrevGrowth } from "@/lib/prev-growth";
import { fetchSlopeAlongWind } from "@/lib/landfire";
import { Incident, Weather } from "@/lib/types";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const {
      incident,
      weather,
      horizonHours = 3,
      firms,
      shape,
    }: {
      incident: Incident;
      weather: Weather;
      horizonHours?: number;
      firms?: FirmsSummary | null;
      shape?: SpreadShape;
    } = body;

    if (!incident || !weather) {
      return NextResponse.json(
        { error: "Missing incident or weather data" },
        { status: 400 }
      );
    }

    // Server-side model inputs; each is left missing (trees handle NaN) if its service fails.
    const growth = await fetchPrevGrowth({
      lat: incident.lat,
      lon: incident.lon,
      radiusMeters: incident.perimeter.radiusMeters,
    });
    // Training measured slope at the active front (latest-pass detections), not the incident centroid.
    const front = growth?.front ?? incident;
    // A climatological wind direction is a guess, so leave the slope missing rather than orient it.
    const mw = modelWeather(weather);
    const slopeAlongWind =
      mw.source === "climatology" ? null : await fetchSlopeAlongWind(front.lat, front.lon, mw.windFromDeg);

    // No fallback: null means the model file is missing or the prediction was non-finite.
    const result = computeLearnedEnvelopes({
      incident,
      weather,
      firms,
      horizonHours,
      prevRateKmh: growth?.prevRateKmh ?? null,
      prevDtH: growth?.prevDtH ?? null,
      footprint: growth?.footprint ?? null,
      footprintCount: growth?.footprintCount ?? null,
      slopeAlongWind,
      // Per-request override; else SPREAD_SHAPE env var, default circle.
      shape: shape && SPREAD_SHAPES.includes(shape) ? shape : undefined,
    });
    if (!result) {
      console.error("Spread model unavailable or produced a non-finite prediction");
      return NextResponse.json(
        { error: "Spread model unavailable" },
        { status: 500 }
      );
    }

    return NextResponse.json(result);
  } catch (error) {
    console.error("Error computing spread:", error);
    return NextResponse.json(
      { error: "Failed to compute spread" },
      { status: 500 }
    );
  }
}
