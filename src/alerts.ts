import { shouldNotify } from "./matcher.js";
import type { AlertLogEntry, ListingRow } from "./types.js";

/**
 * Alertas en formato resumen por regla, con anti-spam, sin depender de una tabla de listings.
 * Por cada regla se arma UN mensaje con TODO lo que hoy cumple (price_usd <= max_price_usd), pero solo se envía si hay algo
 * nuevo: un artículo sin aviso previo o con precio menor al último notificado (según `alert_logs`). Si todo sigue igual, no se
 * envía nada. El "último precio notificado" lo aporta el `store` (en producción: `alert_logs`, ver src/alertStore.ts).
 */
export interface AlertStore {
  /** Precio de la última alerta enviada (status 'sent') de este artículo en esta regla; null si nunca se notificó. */
  lastNotifiedPrice(ruleId: string, externalId: string): Promise<number | null>;
  record(entry: AlertLogEntry): Promise<void>;
}

export interface DigestEntry {
  listing: ListingRow;
  externalId: string;
  /** Último precio notificado (si es una baja de precio); null si el artículo es nuevo para esta regla. */
  previousPriceUsd: number | null;
  /** true si es nuevo o bajó de precio (lo que dispara el envío); false si ya estaba notificado y se muestra por contexto. */
  changed: boolean;
}

export interface Digest {
  ruleId: string;
  searchQuery: string;
  maxPriceUsd: number;
  /** Todo lo que cumple la regla hoy, del más barato al más caro. */
  entries: DigestEntry[];
}

export interface AlertSender {
  (digest: Digest): Promise<void>;
}

/** Id estable de un artículo: "{productId}:{grado}" (igual que `?l=` de la URL). */
export function externalIdFromUrl(url: string): string | null {
  const m = url.match(/\/p\/[^/]+\/([0-9a-f-]{36})(?:\?l=(\d+))?/);
  return m ? `${m[1]}:${m[2] ?? "0"}` : null;
}

/**
 * Decide qué resúmenes merecen envío (sin enviar nada). Un resumen por regla, solo si hay algún artículo nuevo o con baja de
 * precio. Incluye variantes cosméticas.
 */
export interface PlanOptions {
  /**
   * true: un resumen por regla en CADA pasada, aunque no haya novedades (muestra lo que sigue vigente y confirma que el monitor
   * funciona). false (por defecto): solo las reglas con algo nuevo o con baja de precio.
   */
  always?: boolean;
  /** Reglas activas: con `always`, las que hoy no tienen nada bajo el límite también reciben su resumen (vacío). */
  rules?: { id: string; search_query: string; max_price_usd: number }[];
}

export async function planDigests(
  listings: ListingRow[],
  store: Pick<AlertStore, "lastNotifiedPrice">,
  opts: PlanOptions = {},
): Promise<{ digests: Digest[]; unchanged: number }> {
  const byRule = new Map<string, DigestEntry[]>();
  const meta = new Map<string, { searchQuery: string; maxPriceUsd: number }>();
  const seen = new Set<string>();
  let unchanged = 0;
  for (const listing of listings) {
    const externalId = externalIdFromUrl(listing.url);
    if (!externalId || listing.price_usd > listing.max_price_usd) continue;
    const key = `${listing.rule_id}|${externalId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const previous = await store.lastNotifiedPrice(listing.rule_id, externalId);
    const changed = shouldNotify(listing.price_usd, listing.max_price_usd, previous);
    if (!changed) unchanged++;
    meta.set(listing.rule_id, { searchQuery: listing.search_query, maxPriceUsd: listing.max_price_usd });
    (byRule.get(listing.rule_id) ?? byRule.set(listing.rule_id, []).get(listing.rule_id)!).push({ listing, externalId, previousPriceUsd: changed ? previous : null, changed });
  }
  if (opts.always)
    for (const r of opts.rules ?? [])
      if (!byRule.has(r.id)) {
        byRule.set(r.id, []);
        meta.set(r.id, { searchQuery: r.search_query, maxPriceUsd: r.max_price_usd });
      }
  const digests: Digest[] = [];
  for (const [ruleId, entries] of byRule) {
    if (!opts.always && !entries.some((e) => e.changed)) continue; // nada nuevo -> silencio
    entries.sort((a, b) => a.listing.price_usd - b.listing.price_usd);
    digests.push({ ruleId, ...meta.get(ruleId)!, entries });
  }
  return { digests, unchanged };
}

export interface RunResult {
  /** Artículos nuevos o con baja de precio incluidos en los resúmenes. */
  candidates: number;
  /** Artículos notificados (los de resúmenes confirmados por Telegram). */
  sent: number;
  /** Resúmenes enviados (uno por regla con novedades). */
  digests: number;
  failed: number;
  /** Artículos que cumplen pero ya estaban notificados al mismo precio o menor. */
  skippedAlreadyNotified: number;
  deferred: number; // sin uso (ya no hay tope por corrida); se mantiene por compatibilidad con la UI
  errors: string[];
}

/**
 * Envía un resumen por regla con novedades (o por cada regla, con `always`). Solo registra 'sent' (de los artículos nuevos o con baja) si Telegram confirmó
 * el envío, así un fallo no consume el anti-spam y se reintenta en la próxima pasada.
 */
export async function runAlerts(opts: { listings: ListingRow[]; store: AlertStore; send: AlertSender } & PlanOptions): Promise<RunResult> {
  const { digests, unchanged } = await planDigests(opts.listings, opts.store, opts);
  const result: RunResult = { candidates: 0, sent: 0, digests: 0, failed: 0, skippedAlreadyNotified: unchanged, deferred: 0, errors: [] };
  for (const d of digests) {
    const changed = d.entries.filter((e) => e.changed);
    result.candidates += changed.length;
    const records = changed.map((c) => ({
      rule_id: c.listing.rule_id,
      external_id: c.externalId,
      title: c.listing.title,
      url: c.listing.url,
      condition: c.listing.condition,
      cosmetic_note: c.listing.cosmetic_note,
      price_usd: c.listing.price_usd,
      max_price_usd: c.listing.max_price_usd,
    }));
    try {
      await opts.send(d);
      for (const r of records) await opts.store.record({ ...r, status: "sent" });
      result.sent += changed.length;
      result.digests++;
    } catch (e) {
      const msg = (e as Error).message;
      result.failed += changed.length;
      result.errors.push(msg);
      for (const r of records) await opts.store.record({ ...r, status: "failed", error: msg.slice(0, 300) }).catch(() => {});
    }
  }
  return result;
}
