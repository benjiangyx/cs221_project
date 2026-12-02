"use client";

import { EnrichedIncident, NwsEnrichment, SpreadResult } from "@/lib/types";
import { Card, CardContent } from "@/components/ui/card";

interface ExplainPanelProps {
  spreadExplain: SpreadResult["explain"] | null;
  nws: NwsEnrichment | null;
  firms: EnrichedIncident["firms"] | null;
  /** True when CAL FIRE has reported this incident (matched to the satellite cluster). */
  agencyReported: boolean;
}

const RAIN = /rain|shower|thunderstorm|drizzle|snow/i;
// Thresholds for the "spread unlikely" flag: near-saturated air with precipitation forecast.
const WET_RH_WITH_RAIN = 85;
const WET_RH_ALONE = 95;
// FIRMS FRP below this (MW) is a weak heat signal, often a small burn, flare or false positive.
const WEAK_FRP_MW = 5;

/** Plain-language "spread unlikely" warning, or null when conditions do not suppress spread. */
function wetConditionsFlag(
  explain: SpreadResult["explain"],
  nws: NwsEnrichment | null,
  firms: EnrichedIncident["firms"] | null,
  agencyReported: boolean
): string | null {
  const rh = explain.drivers.rhPct;
  const rainSoon = (nws?.forecastPeriods ?? []).slice(0, 2).some((p) => RAIN.test(p.shortForecast));
  if (!((rh >= WET_RH_WITH_RAIN && rainSoon) || rh >= WET_RH_ALONE)) return null;

  const why = [`humidity ${Math.round(rh)}%`, ...(rainSoon ? ["rain in forecast"] : [])];
  const maxFrp = firms?.latestPass.maxFrp;
  if (!agencyReported && maxFrp != null && maxFrp < WEAK_FRP_MW) {
    why.push("weak heat signal");
    return `Likely a non-fire or low-threat detection: ${why.join(", ")}.`;
  }
  return `Wet conditions, spread unlikely: ${why.join(", ")}.`;
}

/** Spread forecast for crews: how far it could spread in the next 1-3 h. */
export default function ExplainPanel({ spreadExplain, nws, firms, agencyReported }: ExplainPanelProps) {
  if (!spreadExplain) return null;

  const { growthKm, growthKmByLevel, drivers } = spreadExplain;
  const growth50 = growthKmByLevel?.["0.5"];
  const fmtKm = (km: number) => (km < 0.1 ? "<0.1" : km.toFixed(1));
  const flag = wetConditionsFlag(spreadExplain, nws, firms, agencyReported);

  const weatherCaveat =
    drivers.weatherBasis === "climatology"
      ? "Live weather unavailable: using typical weather for this area and season"
      : drivers.weatherBasis === "current"
        ? "No forecast available: using current conditions only"
        : null;

  return (
    <Card className="ic-card text-white">
      <CardContent className="p-3 space-y-2.5">
        <h3 className="text-sm font-semibold text-zinc-300 uppercase tracking-wider">
          Spread Forecast
        </h3>

        {flag && (
          <p className="text-sm text-sky-300 bg-sky-950/60 border border-sky-800 rounded px-2 py-1.5 leading-snug">
            {flag}
          </p>
        )}

        <div>
          <div className="text-[12px] text-zinc-400 mb-1">
            Spread beyond current edge: 90% upper bound{growth50 && (
              <>
                {" "}(<span className="text-red-300">50% below in red</span>)
              </>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {growthKm.map((km, i) => (
              <div key={i} className="bg-zinc-800/60 rounded px-2 py-1 text-center">
                <div className="text-lg font-bold text-orange-400 tabular-nums leading-tight">
                  {fmtKm(km)}
                  <span className="text-[12px] font-normal text-zinc-400"> km</span>
                </div>
                {growth50 && (
                  <div className="text-[12px] text-red-300 tabular-nums">50%: {fmtKm(growth50[i])} km</div>
                )}
                <div className="text-[12px] text-zinc-500">{i + 1} h</div>
              </div>
            ))}
          </div>
        </div>

        {weatherCaveat && <p className="text-[12px] text-amber-400">{weatherCaveat}</p>}
      </CardContent>
    </Card>
  );
}
