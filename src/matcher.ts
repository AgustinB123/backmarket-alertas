import { haystack, normalizeText, parseChip } from "./normalizer.js";
import type { AlertRule, MatchResult, NormalizedSpecs, RawListing } from "./types.js";

/** Cada palabra de la query debe aparecer en orden (como subsecuencia) en el texto del listing. */
export function matchesQuery(text: string, query: string): boolean {
  const words = text.split(" ");
  let i = 0;
  for (const tok of normalizeText(query).split(" ")) {
    const j = words.indexOf(tok, i);
    if (j === -1) return false;
    i = j + 1;
  }
  return true;
}

/**
 * Evalúa un término (required/excluded) contra specs normalizadas o texto libre.
 *  "16GB"   -> RAM (≤128 GB)      "512GB"/"1TB" -> almacenamiento (>128 GB o TB)
 *  "M1 Pro" -> chip exacto        '14"'/"14-inch" -> pantalla
 *  otro     -> palabra completa en título/slug ("Air", "M2")
 */
export function termMatches(term: string, specs: NormalizedSpecs, text: string): boolean {
  const t = normalizeText(term);
  const size = t.match(/^(\d+(?:\.\d)?)\s?(gb|tb)$/);
  if (size) {
    const gb = size[2] === "tb" ? Number(size[1]) * 1024 : Number(size[1]);
    if (size[2] === "gb" && gb <= 128) return specs.ram_gb === gb;
    return specs.storage_gb === (gb >= 1000 && gb % 1000 === 0 ? (gb / 1000) * 1024 : gb);
  }
  const inch = t.match(/^(\d+(?:\.\d)?)\s?(?:inch|in)$/);
  if (inch) return specs.screen_inch === Number(inch[1]);
  if (/^m[1-9](?: (?:pro|max|ultra))?$/.test(t) && t.includes(" ")) return specs.chip?.toLowerCase() === t;
  return new RegExp(`(^| )${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`).test(text);
}

/** Regla anti-spam: notificar si price <= max y (sin notificación previa o price < última notificada). */
export function shouldNotify(priceUsd: number, maxPriceUsd: number, lastNotifiedPriceUsd: number | null): boolean {
  return priceUsd <= maxPriceUsd && (lastNotifiedPriceUsd == null || priceUsd < lastNotifiedPriceUsd);
}

export function evaluate(
  listing: RawListing,
  specs: NormalizedSpecs,
  rule: AlertRule,
  lastNotifiedPriceUsd: number | null = null,
): MatchResult {
  const reasons: string[] = [];
  const text = haystack(listing);
  if (!rule.active) reasons.push("regla inactiva");
  if (listing.priceUsd == null) reasons.push("sin precio");
  if (!matchesQuery(text, rule.search_query)) reasons.push("no coincide con search_query");
  for (const t of rule.required_terms) if (!termMatches(t, specs, text)) reasons.push(`falta "${t}"`);
  for (const t of rule.excluded_terms) if (termMatches(t, specs, text)) reasons.push(`excluido "${t}"`);
  const matches = reasons.length === 0;
  const withinPrice = listing.priceUsd != null && listing.priceUsd <= rule.max_price_usd;
  return {
    matches,
    reasons,
    withinPrice,
    shouldNotify: matches && listing.priceUsd != null && shouldNotify(listing.priceUsd, rule.max_price_usd, lastNotifiedPriceUsd),
  };
}

export { parseChip };
