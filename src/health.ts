import type { Anomaly, PocOutcome, QueryFailure } from "./types.js";

/**
 * Salud de una pasada (módulo puro, sin red ni archivos): compara la cobertura actual con la de corridas previas y marca lo que
 * explica un "no alertó" silencioso. hard = la búsqueda falló (ya se trata como fallo); soft = la pasada sirve pero algo anda raro.
 */
export interface QueryMetrics {
  query: string;
  outcome: PocOutcome;
  httpStatus: number | null;
  /** Listings de /pickers (los que sirven para alertar). */
  relevantListings: number;
  explored: number;
  truncated: string | false;
  queueRemaining: number;
  pickersRequested: number;
  pickersErrors: number;
  /** Productos explorados por RAM ("16", "32"...). */
  byRam: Record<string, number>;
  seedsBySource: Record<string, number>;
  algoliaHits: number;
  /** Precio de arista más bajo entre las variantes que quedaron SIN revisar. */
  frontierCheapestUsd: number | null;
  gradeItemsPriced: number;
}

export interface HistoryEntry {
  at: string;
  dryRun: boolean;
  queries: QueryMetrics[];
  failures?: QueryFailure[];
}

/** Métricas a partir del JSON de la PoC (poc-results). Tolera el formato viejo (sin `bfs`). */
export function metricsFromPoc(out: any): QueryMetrics {
  const bfs = out?.diagnostics?.bfs ?? {};
  const errors = Object.values((bfs.errors ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0) - (bfs.staleKnownErrors ?? bfs.staleKnown?.length ?? 0);
  return {
    query: out?.query ?? "",
    outcome: out?.outcome ?? (out?.blocked ? "blocked" : "ok"),
    httpStatus: out?.httpStatus ?? null,
    relevantListings: out?.diagnostics?.relevantListings ?? (out?.listings ?? []).filter((l: any) => l.source === "pickers").length,
    explored: bfs.explored ?? out?.diagnostics?.productsExplored ?? 0,
    truncated: bfs.truncated ?? false,
    queueRemaining: bfs.queueRemaining ?? 0,
    pickersRequested: bfs.requested ?? 0,
    pickersErrors: Math.max(0, errors),
    byRam: bfs.exploredByRam ?? {},
    seedsBySource: out?.diagnostics?.seeds ?? {},
    algoliaHits: out?.diagnostics?.algolia?.hits ?? out?.diagnostics?.algoliaHits ?? 0,
    frontierCheapestUsd: (bfs.frontierCheapest ?? []).find((f: any) => f.edgePriceUsd != null)?.edgePriceUsd ?? null,
    gradeItemsPriced: bfs.gradeItemsPriced ?? 0,
  };
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const usd = (n: number) => `$${Math.round(n)}`;

export interface HealthInput {
  current: QueryMetrics[];
  failures: QueryFailure[];
  history: HistoryEntry[];
  rules: { search_query: string; max_price_usd: number; ram_gb?: number | null }[];
  now?: Date;
  /** Horas sin pasada exitosa a partir de las cuales se avisa (MONITOR_MAX_GAP_HOURS, por defecto 3). */
  maxGapHours?: number;
}

export function evaluateHealth(input: HealthInput): Anomaly[] {
  const out: Anomaly[] = [];
  const now = input.now ?? new Date();
  for (const f of input.failures) out.push({ code: f.kind, severity: "hard", query: f.query, message: f.message });

  for (const m of input.current) {
    const q = m.query;
    const okPast = input.history
      .flatMap((h) => h.queries.filter((x) => x.query === q && (x.outcome === "ok" || x.outcome === "partial")))
      .slice(-5);
    if (m.truncated)
      out.push({
        code: "truncated", severity: "soft", query: q,
        message: `Cobertura incompleta (${m.truncated}): quedaron ${m.queueRemaining} variantes sin revisar${m.frontierCheapestUsd != null ? `, desde ${usd(m.frontierCheapestUsd)}` : ""}.`,
      });
    const rulesQ = input.rules.filter((r) => r.search_query === q);
    if (m.truncated && m.frontierCheapestUsd != null && rulesQ.some((r) => m.frontierCheapestUsd! <= r.max_price_usd))
      out.push({ code: "unreviewed-under-max", severity: "soft", query: q, message: `Hay una variante SIN revisar a ${usd(m.frontierCheapestUsd)}, bajo el límite de una regla: puede ser una oferta no alertada.` });
    if (m.pickersRequested >= 5 && m.pickersErrors / m.pickersRequested > 0.1)
      out.push({ code: "pickers-errors", severity: "soft", query: q, message: `${m.pickersErrors} de ${m.pickersRequested} consultas de variantes fallaron (¿rate limit o bloqueo parcial?).` });
    if (m.explored > 0 && m.gradeItemsPriced === 0)
      out.push({ code: "schema-change", severity: "soft", query: q, message: "Las variantes respondieron pero sin precios por condición: Back Market pudo cambiar el formato de /pickers." });
    const baseListings = median(okPast.map((x) => x.relevantListings));
    if (baseListings != null && baseListings >= 10 && m.relevantListings < baseListings * 0.5)
      out.push({ code: "drop", severity: "soft", query: q, message: `Caída fuerte: ${m.relevantListings} resultados vs ~${Math.round(baseListings)} habituales (últimas ${okPast.length} pasadas).` });
    const ramKeys = new Set(okPast.flatMap((x) => Object.keys(x.byRam)));
    for (const ram of ramKeys) {
      if (ram === "?") continue;
      const base = median(okPast.map((x) => x.byRam[ram] ?? 0));
      if (base != null && base >= 3 && (m.byRam[ram] ?? 0) === 0)
        out.push({ code: `ram-missing-${ram}`, severity: "soft", query: q, message: `No apareció ningún equipo de ${ram} GB (habitual ~${Math.round(base)}).` });
    }
    const baseAlgolia = median(okPast.map((x) => x.algoliaHits));
    if (baseAlgolia != null && baseAlgolia > 0 && m.algoliaHits === 0)
      out.push({ code: "algolia-missing", severity: "soft", query: q, message: "La búsqueda no devolvió datos de Algolia (las semillas salieron del HTML): posible cambio en la página de búsqueda." });
  }

  // Huecos entre pasadas exitosas (el schedule de GitHub es best-effort: hubo días con ~3 pasadas).
  const maxGap = input.maxGapHours ?? 3;
  const lastOk = [...input.history].reverse().find((h) => h.queries.some((x) => x.outcome === "ok" || x.outcome === "partial"));
  if (lastOk) {
    const hours = (now.getTime() - Date.parse(lastOk.at)) / 3_600_000;
    if (hours > maxGap) out.push({ code: "gap", severity: "soft", message: `La pasada exitosa anterior fue hace ${hours.toFixed(1)} h (se esperaba cada hora).` });
  }
  return out;
}

/** Firma estable de un conjunto de anomalías (para no repetir el mismo aviso). */
export const healthSignature = (a: Anomaly[]) => [...new Set(a.map((x) => `${x.code}:${x.query ?? ""}`))].sort().join("|");

/** Línea de cobertura para el resumen de Telegram y la consola. */
export function coverageLine(m: QueryMetrics): string {
  const ram = Object.entries(m.byRam)
    .filter(([k]) => k !== "?")
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, v]) => `${v}×${k} GB`)
    .join(", ");
  if (m.truncated)
    return `⚠️ Cobertura parcial: ${m.explored} variantes revisadas, ${m.queueRemaining} sin revisar${m.frontierCheapestUsd != null ? ` (desde ${usd(m.frontierCheapestUsd)})` : ""}`;
  return `🔎 Revisadas ${m.explored} variantes${ram ? ` (${ram})` : ""} · cobertura completa`;
}
