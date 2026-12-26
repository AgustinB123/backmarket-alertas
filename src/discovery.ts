import { normalizeText, parseCosmeticNote, ramFromSlug } from "./normalizer.js";
import { extractPickerSpecs } from "./pickers.js";
import type { PickerSpecs } from "./types.js";

/**
 * Recorrido del grafo de variantes de Back Market vía `/product-page/products/{uuid}/pickers` (sin Playwright: el acceso a la red
 * lo inyecta quien llama, así se puede reproducir offline con las capturas de debug/).
 *
 * Lecciones de la auditoría del 24/12 (ver PLAN.md):
 *  - El tope de 40 con cola FIFO cortaba en silencio casi solo variantes de 32 GB: ahora el tope es un seguro anti-bucle (150 por
 *    defecto), la cola se ordena por el precio de la arista (= precio Fair del destino) y se informa `truncated` + la frontera.
 *  - El grupo `grades` puede mostrar la oferta de OTRO producto (alias cuando falta stock en ese grado). Antes se registraba con la
 *    URL/specs del producto consultado (≈28 % de los listings, con cruces 16↔32 GB); ahora se encola el producto real y su oferta
 *    se registra cuando se explora su propio nodo.
 *  - La familia "with sticker marks" es un componente del grafo sin aristas hacia la normal: la nota cosmética de la semilla se
 *    hereda a todo lo que se alcanza desde ella (los títulos sacados del slug no la mencionan).
 */

export interface PickerItem {
  label?: string;
  productId?: string;
  available?: boolean;
  acquirable?: boolean;
  selected?: boolean;
  price?: { amount?: string | number | null } | null;
  slug?: string;
  parameters?: { grade?: { value?: number; name?: string } | null } | null;
}
export interface PickerGroup {
  id: string;
  items?: PickerItem[];
}
export interface PickersPayload {
  pickerGroups?: PickerGroup[];
  isOutOfStock?: boolean;
  priceMatrix?: unknown;
}

/** Resultado de pedir `/pickers` de un producto. `status` numérico = HTTP; "exception" = fetch/evaluate lanzó; "timeout". */
export type FetchResult = { ok: true; data: PickersPayload } | { ok: false; status: number | "exception" | "timeout"; message?: string };

export type SeedSource = "algolia" | "ssr" | "extra-query" | "known";

export interface Seed {
  id: string;
  slug?: string;
  title?: string;
  source: SeedSource;
  cosmeticNote?: string | null;
}

export interface DiscoveredListing {
  title: string;
  priceUsd: number | null;
  condition: string | null;
  url: string;
  productId: string;
  source: "pickers";
  valid: true;
  pickerSpecs: PickerSpecs;
  cosmeticNote: string | null;
}

export interface ExploredProduct {
  id: string;
  slug: string | null;
  ram: number | null;
  cosmeticNote: string | null;
  source: SeedSource | "edge" | "alias";
  order: number;
}

export interface FrontierProduct {
  id: string;
  slug: string | null;
  ram: number | null;
  /** Precio de la arista (precio Fair del producto según el vecino); null si se conoce solo como semilla guardada. */
  edgePriceUsd: number | null;
  via: string;
}

export type Truncation = false | "cap" | "deadline" | "rate-limited" | "aborted";

export interface DiscoveryStats {
  requested: number;
  ok: number;
  /** Errores por estado HTTP o "exception"/"timeout". */
  errors: Record<string, number>;
  /** Semillas guardadas (known) que ya no existen (404/410): se pueden olvidar. */
  staleKnown: string[];
  /** Cuántas de `staleKnown` fueron errores HTTP (404/410) y por lo tanto están contadas también en `errors`. */
  staleKnownErrors: number;
  noGroups: number;
  noSelfSlug: number;
  /** Ofertas del grupo grades que eran de OTRO producto y se redirigieron a su producto real. */
  aliasRedirected: number;
  /** Alias que apuntaban a un producto de otra familia (p. ej. M1 Max) y se descartaron. */
  aliasFilteredOut: number;
  /** Variantes vecinas descartadas por no ser de la familia buscada (M1 de 13", M1 Max...). */
  filteredByQuery: number;
  filteredSample: string[];
  /** Ítems de grado con precio numérico (si es 0 con respuestas OK, cambió el formato de /pickers). */
  gradeItemsPriced: number;
}

export interface DiscoveryResult {
  listings: DiscoveredListing[];
  explored: ExploredProduct[];
  frontier: FrontierProduct[];
  truncated: Truncation;
  stats: DiscoveryStats;
}

export interface DiscoveryOptions {
  seeds: Seed[];
  fetchPickers: (id: string) => Promise<FetchResult>;
  /** Familia buscada, evaluada sobre el slug de cada variante (ver familyFilterFor). */
  familyFilter: (slug: string) => boolean;
  /** Seguro anti-bucle: productos explorados con éxito como máximo. */
  maxProducts: number;
  /** Momento (epoch ms) a partir del cual no se piden más productos (el resto queda en la frontera). */
  deadlineAt?: number;
  now?: () => number;
  /** RAM a priorizar (p. ej. [32] si una regla la pide): se exploran antes, a igualdad de nivel. */
  priorityRamGb?: number[];
  /** Devuelve un motivo para cortar (p. ej. SIGTERM); null para seguir. */
  shouldStop?: () => string | null;
  /** Respuestas 403/429 seguidas tras las cuales se corta (probable bloqueo/rate limit). */
  maxConsecutiveBlocks?: number;
  base?: string;
}

const BASE = "https://www.backmarket.com";
export const GRADE_CODES: Record<string, number> = { Fair: 12, Good: 11, Excellent: 10, Premium: 9 };

export const parseUsd = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

export const titleFromSlug = (slug: string) =>
  slug.split("-").map((w) => (/^\d/.test(w) || w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(" ");

const SPEC_TOKEN = /^(\d+(\.\d+)?(gb|tb|"|in)?|gb|tb|ram|ssd|inch|in|core|gpu)$/;

/**
 * Filtro de familia para el BFS: las palabras de la búsqueda deben aparecer en orden en el slug, IGNORANDO los tokens de specs
 * ("32GB", "RAM", "512GB", "SSD", "14-inch"...). Las specs las filtran los campos de la regla (required_terms); si se usaran acá,
 * "MacBook Pro M1 Pro 32GB" descartaría la familia "with sticker marks", cuyos slugs dicen "-32-standard-display".
 */
export function familyFilterFor(query: string): (slug: string) => boolean {
  const all = normalizeText(query).split(" ").filter(Boolean);
  const tokens = all.filter((t) => !SPEC_TOKEN.test(t));
  const words = tokens.length ? tokens : all;
  return (slug: string) => {
    const hay = normalizeText(slug).split(" ");
    let i = 0;
    for (const t of words) {
      const j = hay.indexOf(t, i);
      if (j === -1) return false;
      i = j + 1;
    }
    return true;
  };
}

interface QueueEntry {
  id: string;
  slug: string | null;
  title?: string;
  /** 0 = semilla de búsqueda; 1 = RAM prioritaria; 2 = resto; 3 = semilla guardada sin precio conocido. */
  tier: number;
  price: number;
  seq: number;
  via: string;
  source: ExploredProduct["source"];
  cosmeticNote: string | null;
  ram: number | null;
}

export async function discover(opts: DiscoveryOptions): Promise<DiscoveryResult> {
  const now = opts.now ?? Date.now;
  const base = opts.base ?? BASE;
  const prio = new Set(opts.priorityRamGb ?? []);
  const maxBlocks = opts.maxConsecutiveBlocks ?? 3;
  const queue = new Map<string, QueueEntry>();
  const seen = new Set<string>();
  const filtered = new Set<string>();
  const explored: ExploredProduct[] = [];
  const byKey = new Map<string, DiscoveredListing>();
  const stats: DiscoveryStats = {
    requested: 0, ok: 0, errors: {}, staleKnown: [], staleKnownErrors: 0, noGroups: 0, noSelfSlug: 0, aliasRedirected: 0, aliasFilteredOut: 0,
    filteredByQuery: 0, filteredSample: [], gradeItemsPriced: 0,
  };
  let seq = 0;

  const enqueue = (e: Omit<QueueEntry, "seq" | "tier" | "ram"> & { tier?: number }) => {
    if (seen.has(e.id)) return;
    const ram = e.slug ? ramFromSlug(e.slug) : null;
    const tier = e.tier ?? (ram != null && prio.has(ram) ? 1 : 2);
    const prev = queue.get(e.id);
    if (!prev) {
      queue.set(e.id, { ...e, tier, ram, seq: seq++ });
      return;
    }
    // Ya encolado: conservar la mejor prioridad conocida (y completar slug/nota si faltaban).
    if (tier < prev.tier || (tier === prev.tier && e.price < prev.price)) Object.assign(prev, { tier, price: e.price, via: e.via });
    prev.slug ??= e.slug;
    prev.ram ??= ram;
    prev.cosmeticNote ??= e.cosmeticNote;
    prev.title ??= e.title;
  };
  const pop = (): QueueEntry | undefined => {
    let best: QueueEntry | undefined;
    for (const q of queue.values())
      if (!best || q.tier < best.tier || (q.tier === best.tier && (q.price < best.price || (q.price === best.price && q.seq < best.seq)))) best = q;
    if (best) queue.delete(best.id);
    return best;
  };

  for (const s of opts.seeds)
    enqueue({
      id: s.id, slug: s.slug ?? null, title: s.title, price: s.source === "known" ? Infinity : -Infinity, via: `semilla:${s.source}`,
      source: s.source, cosmeticNote: s.cosmeticNote ?? (s.title ? parseCosmeticNote(s.title) : null), tier: s.source === "known" ? 3 : 0,
    });

  let truncated: Truncation = false;
  let consecutiveBlocks = 0;
  while (queue.size) {
    const stop = opts.shouldStop?.();
    if (stop) { truncated = "aborted"; break; }
    if (stats.ok >= opts.maxProducts) { truncated = "cap"; break; }
    if (opts.deadlineAt != null && now() >= opts.deadlineAt) { truncated = "deadline"; break; }
    if (consecutiveBlocks >= maxBlocks) { truncated = "rate-limited"; break; }
    const entry = pop()!;
    seen.add(entry.id);
    stats.requested++;
    const res = await opts.fetchPickers(entry.id);
    if (!res.ok) {
      const k = String(res.status);
      stats.errors[k] = (stats.errors[k] ?? 0) + 1;
      if (res.status === 403 || res.status === 429) consecutiveBlocks++;
      else consecutiveBlocks = 0;
      if (entry.source === "known" && (res.status === 404 || res.status === 410)) {
        stats.staleKnown.push(entry.id);
        stats.staleKnownErrors++;
      }
      continue;
    }
    consecutiveBlocks = 0;
    const groups = res.data?.pickerGroups;
    if (!Array.isArray(groups) || !groups.length) {
      stats.noGroups++;
      if (entry.source === "known") stats.staleKnown.push(entry.id);
      continue;
    }
    stats.ok++;
    const items = groups.flatMap((g) => g.items ?? []);
    const self = items.find((i) => i.productId === entry.id && i.slug);
    const slug = self?.slug ?? entry.slug;
    if (!self?.slug) stats.noSelfSlug++;
    const cosmeticNote = entry.cosmeticNote;
    explored.push({ id: entry.id, slug: slug ?? null, ram: slug ? ramFromSlug(slug) : entry.ram, cosmeticNote, source: entry.source, order: explored.length + 1 });
    const pickerSpecs = extractPickerSpecs(res.data as never, entry.id);
    const title = entry.title ?? (slug ? titleFromSlug(slug) : entry.id);

    for (const g of groups.find((x) => x.id === "grades")?.items ?? []) {
      if (!g.available || !g.acquirable) continue;
      const code = g.parameters?.grade?.value ?? (g.label ? GRADE_CODES[g.label] : undefined);
      const price = parseUsd(g.price?.amount);
      if (price != null) stats.gradeItemsPriced++;
      if (!code) continue; // sin código de grado la URL saldría con ?l=undefined
      if (g.productId && g.productId !== entry.id) {
        // Alias: la oferta es de otro producto. Se explora ese producto (si es de la familia) en vez de atribuírsela a este.
        if (g.slug && opts.familyFilter(g.slug)) {
          stats.aliasRedirected++;
          enqueue({ id: g.productId, slug: g.slug, price: price ?? Infinity, via: `${entry.id} grades:${g.label}`, source: "alias", cosmeticNote });
        } else stats.aliasFilteredOut++;
        continue;
      }
      if (!slug) continue;
      const listing: DiscoveredListing = {
        title, priceUsd: price, condition: g.label ?? null, url: `${base}/en-us/p/${slug}/${entry.id}?l=${code}`, productId: entry.id,
        source: "pickers", valid: true, pickerSpecs, cosmeticNote,
      };
      const key = `${entry.id}|${code}`;
      const prev = byKey.get(key);
      if (!prev || (price != null && (prev.priceUsd == null || price < prev.priceUsd))) byKey.set(key, listing);
    }

    for (const g of groups) {
      if (g.id === "grades") continue;
      for (const it of g.items ?? []) {
        if (!it.productId || !it.available || !it.slug || it.productId === entry.id || seen.has(it.productId)) continue;
        if (!opts.familyFilter(it.slug)) {
          if (!filtered.has(it.productId)) {
            filtered.add(it.productId);
            if (stats.filteredSample.length < 10) stats.filteredSample.push(it.slug);
          }
          continue;
        }
        // RAM prioritaria por el label del grupo memory (más fiable que el slug) o por el slug del destino.
        const ramLabel = g.id === "memory" ? Number((it.label ?? "").match(/^(\d+)\s*GB/i)?.[1]) : NaN;
        const tier = prio.has(ramLabel) ? 1 : undefined;
        enqueue({ id: it.productId, slug: it.slug, price: parseUsd(it.price?.amount) ?? Infinity, via: `${entry.id} ${g.id}:${it.label ?? ""}`, source: "edge", cosmeticNote, tier });
      }
    }
  }
  stats.filteredByQuery = filtered.size;
  const frontier = [...queue.values()]
    .sort((a, b) => a.price - b.price)
    .map((q) => ({ id: q.id, slug: q.slug, ram: q.ram, edgePriceUsd: Number.isFinite(q.price) ? q.price : null, via: q.via }));
  return { listings: [...byKey.values()], explored, frontier, truncated, stats };
}
