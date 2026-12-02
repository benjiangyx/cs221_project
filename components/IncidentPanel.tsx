"use client";

import { Incident, Weather, NwsEnrichment } from "@/lib/types";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { fuelLabel } from "@/lib/landfire";
import { formatMph, hotspotCount, satelliteLabel } from "@/lib/utils";

interface IncidentPanelProps {
  incident: Incident | null;
  weather: Weather | null;
  calfire?: {
    acres: number | null;
    containmentPct: number | null;
    county: string;
    url: string;
  } | null;
  nws?: NwsEnrichment | null;
  perimeter?: {
    geometry: { type: "Polygon"; coordinates: number[][][] } | null;
    acres: number | null;
    displayStatus: string;
    source: string;
    incidentNumber: string | null;
  } | null;
  firms?: {
    pointCount: number;
    maxFrp: number;
    lastSeen: string;
    satellites: string[];
  } | null;
}

function WindArrow({ degrees }: { degrees: number }) {
  // windDirDeg is the "from" direction; the arrow points downwind
  const rotation = (degrees + 180) % 360;
  return (
    <span
      className="inline-block text-xl"
      style={{ transform: `rotate(${rotation}deg)` }}
      title={`Wind from ${degrees}°`}
    >
      ↑
    </span>
  );
}

export default function IncidentPanel({
  incident,
  weather,
  calfire,
  nws,
  perimeter,
  firms,
}: IncidentPanelProps) {
  if (!incident) {
    return (
      <Card className="ic-card text-white">
        <CardContent className="p-4">
          <p className="text-zinc-400 text-base">Select a live incident to begin.</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="ic-card text-white">
      <CardHeader className="pb-2 pt-3 px-4">
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            <CardTitle className="text-lg font-bold truncate">
              {incident.name}
            </CardTitle>
          </div>
        </div>
        {nws && (nws.hasRedFlagWarning || nws.hasWindAdvisory || nws.alerts.length > 0) && (
          <div className="flex flex-wrap gap-1 mt-1.5">
            {nws.hasRedFlagWarning && (
              <Badge className="bg-red-700 text-[12px] px-1.5 py-0">
                RED FLAG WARNING
              </Badge>
            )}
            {nws.hasWindAdvisory && (
              <Badge className="bg-amber-700 text-[12px] px-1.5 py-0">
                WIND ADVISORY
              </Badge>
            )}
            {nws.alerts
              .filter(
                (a) =>
                  !a.event.toLowerCase().includes("red flag") &&
                  !a.event.toLowerCase().includes("wind")
              )
              .slice(0, 2)
              .map((alert) => (
                <Badge
                  key={alert.id}
                  variant="outline"
                  className="text-[12px] px-1.5 py-0 border-amber-600 text-amber-400"
                >
                  {alert.event}
                </Badge>
              ))}
          </div>
        )}
      </CardHeader>
      <CardContent className="px-4 pb-3 space-y-3">
        {calfire && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
              {calfire.acres != null && (
                <div className="flex items-center gap-1.5">
                  <span className="ic-label">Acres</span>
                  <span className="text-orange-400 font-bold text-base tabular-nums">
                    {calfire.acres.toLocaleString()}
                  </span>
                </div>
              )}
              {calfire.county && (
                <span className="text-zinc-500 text-sm">{calfire.county} County</span>
              )}
              {calfire.url && (
                <a
                  href={calfire.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-400 hover:text-blue-300 underline text-sm"
                >
                  CAL FIRE
                </a>
              )}
            </div>

            {calfire.containmentPct != null && (
              <div className="bg-zinc-800/50 rounded-lg p-2.5 border border-zinc-700/50">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="ic-label">CONTAINMENT</span>
                  <span
                    className={`ic-value-critical tabular-nums ${
                      calfire.containmentPct >= 80
                        ? "text-green-400"
                        : calfire.containmentPct >= 50
                          ? "text-yellow-400"
                          : "text-red-400"
                    }`}
                  >
                    {calfire.containmentPct}%
                  </span>
                </div>
                <div className="h-2 bg-zinc-900 rounded-full overflow-hidden border border-zinc-700/50">
                  <div
                    className={`h-full transition-all duration-500 ${
                      calfire.containmentPct >= 80
                        ? "bg-gradient-to-r from-green-600 to-green-400"
                        : calfire.containmentPct >= 50
                          ? "bg-gradient-to-r from-yellow-600 to-yellow-400"
                          : "bg-gradient-to-r from-red-600 to-red-400"
                    }`}
                    style={{ width: `${calfire.containmentPct}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {perimeter && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
            <Badge
              variant="outline"
              className={`text-[12px] px-1.5 py-0 ${
                perimeter.displayStatus === "Active"
                  ? "border-red-500 text-red-400"
                  : "border-zinc-600 text-zinc-400"
              }`}
            >
              {perimeter.displayStatus}
            </Badge>
            {perimeter.acres != null && perimeter.acres > 0 && (
              <div className="flex items-center gap-1">
                <span className="text-zinc-400">Perimeter:</span>
                <span className="text-orange-400 font-semibold">
                  {perimeter.acres.toFixed(1)} acres
                </span>
              </div>
            )}
            {perimeter.geometry && (
              <Badge className="bg-green-800 text-[12px] px-1.5 py-0">
                HAS POLYGON
              </Badge>
            )}
            <span className="text-zinc-600 text-[12px]">
              via {perimeter.source}
            </span>
          </div>
        )}

        {firms && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
            <span className="text-zinc-200 font-semibold">{hotspotCount(firms.pointCount)}</span>
            <div className="flex items-center gap-1">
              <span className="text-zinc-400">Last seen:</span>
              <span className="text-zinc-200">
                {new Date(firms.lastSeen).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </div>
            {firms.satellites.length > 0 && (
              <span className="text-zinc-600 text-[12px]">
                via {firms.satellites.map(satelliteLabel).join(", ")}
              </span>
            )}
          </div>
        )}

        <div className="text-sm text-zinc-400 space-y-1">
          <div className="flex justify-between">
            <span>Location</span>
            <span className="text-zinc-200">
              {incident.lat.toFixed(3)}°N, {Math.abs(incident.lon).toFixed(3)}°W
            </span>
          </div>
          <div className="flex justify-between">
            <span>Start</span>
            <span className="text-zinc-200">
              {new Date(incident.startTimeISO).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </span>
          </div>
          <div className="flex justify-between">
            <span>Fuel</span>
            <span className="flex items-center gap-1.5">
              <Badge
                variant="outline"
                className="text-[12px] px-1.5 py-0 border-orange-600 text-orange-400"
              >
                {fuelLabel(incident.fuelProxy)}
              </Badge>
              <span className="text-[12px] text-zinc-500">
                {incident.fuelSource === "LANDFIRE" ? "LANDFIRE" : "estimated"}
              </span>
            </span>
          </div>
          <div className="flex justify-between">
            <span>Detection footprint</span>
            <span className="text-zinc-200">
              {incident.perimeter.radiusMeters} m radius
            </span>
          </div>
        </div>

        {incident.notes && (
          <p className="text-sm text-zinc-500 italic border-l-2 border-zinc-700 pl-2">
            {incident.notes}
          </p>
        )}

        {nws && nws.forecastPeriods.length > 0 && (
          <div className="border-t border-zinc-700 pt-2">
            <div className="text-sm font-semibold text-zinc-300 mb-1">
              NWS Forecast
            </div>
            <ul className="space-y-1.5">
              {nws.forecastPeriods.map((p) => (
                <li key={p.number} className="text-[13px] leading-snug">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-medium text-zinc-200">{p.name}</span>
                    <span className="text-zinc-300 tabular-nums">
                      {p.isDaytime ? "High" : "Low"} {p.temperature}°{p.temperatureUnit}
                    </span>
                  </div>
                  <div className="text-zinc-400">
                    {p.shortForecast.replace(/ And /g, " & ")}
                    {" · "}
                    Wind from {p.windDirection} {p.windSpeed.replace(/(\d+) to (\d+)/, "$1–$2")}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {weather && (
          <div className="border-t border-zinc-700 pt-2">
            <div className="text-sm font-semibold text-zinc-300 mb-1.5">
              {weather.source === "climatology"
                ? "Typical Weather (live data unavailable)"
                : weather.source === "nws"
                  ? "Weather (NWS forecast, this hour)"
                  : "Current Weather"}
            </div>
            {weather.source === "climatology" && (
              <p className="text-[13px] text-amber-400 leading-relaxed mb-1.5">
                Not observed conditions. Median weather during{" "}
                {weather.climatology?.scope === "nearby"
                  ? `${weather.climatology.fires} past fires within ${weather.climatology.radiusKm} km`
                  : `${weather.climatology?.fires ?? "past"} past California fires`}{" "}
                in {weather.climatology?.months ?? "this season"} (ERA5, 2018–2024).
              </p>
            )}
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <div className="flex justify-between">
                <span className="text-zinc-400">Wind</span>
                <span className="text-zinc-200 flex items-center gap-1">
                  {formatMph(weather.windSpeedMps)}
                  <WindArrow degrees={weather.windDirDeg} />
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-400">Gust</span>
                <span className="text-zinc-200">
                  {formatMph(weather.windGustMps)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-400">Temp</span>
                <span className="text-zinc-200">
                  {((weather.temperatureC * 9/5) + 32).toFixed(0)}°F
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-zinc-400">Humidity</span>
                <span
                  className={`font-medium ${
                    weather.humidityPct < 20
                      ? "text-red-400"
                      : weather.humidityPct < 30
                        ? "text-orange-400"
                        : "text-zinc-200"
                  }`}
                >
                  {Math.round(weather.humidityPct)}%
                </span>
              </div>
            </div>
          </div>
        )}

      </CardContent>
    </Card>
  );
}
