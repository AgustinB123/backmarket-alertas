import { shouldNotify } from "./matcher.js";
import type { AlertLogEntry, ListingRow } from "./types.js";

/**
 * Orquestación de alertas con anti-spam, sin depender de una tabla de listings.
 * Regla: notificar si price_usd <= max_price_usd y (sin notificación previa o price_usd < último precio notificado).
 * El "último precio notificado" lo aporta el `store` (en producción: `alert_logs`, ver src/alertStore.ts).
 */
export interface AlertStore {
  /** Precio de la última alerta enviada (status 'sent') de este artículo en esta regla; null si nunca se notificó. */
  lastNotifiedPrice(ruleId: string, externalId: string): Promise<number | null>;
  record(entry: AlertLogEntry): Promise<void>;
}

export interface AlertSender {
  (listing: ListingRow, previousPriceUsd: number | null): Promise<void>;
}

/** Id estable de un artículo: "{productId}:{grado}" (igual que `?l=` de la URL). */
export function externalIdFromUrl(url: string): string | null {
  const m = url.match(/\/p\/[^/]+\/([0-9a-f-]{36})(?:\?l=(\d+))?/);
  return m ? `${m[1]}:${m[2] ?? "0"}` : null;
}

export interface Candidate {
  listing: ListingRow;
  externalId: string;
  previousPriceUsd: number | null;
}

/** Decide qué listings merecen alerta (sin enviar nada). Incluye variantes cosméticas. */
export async function planAlerts(listings: ListingRow[], store: Pick<AlertStore, "lastNotifiedPrice">): Promise<{ candidates: Candidate[]; skippedAlreadyNotified: number }> {
  const candidates: Candidate[] = [];
  let skippedAlreadyNotified = 0;
  for (const listing of listings) {
    const externalId = externalIdFromUrl(listing.url);
    if (!externalId || listing.price_usd > listing.max_price_usd) continue;
    const previous = await store.lastNotifiedPrice(listing.rule_id, externalId);
    if (shouldNotify(listing.price_usd, listing.max_price_usd, previous)) candidates.push({ listing, externalId, previousPriceUsd: previous });
    else skippedAlreadyNotified++;
  }
  // Primero las más baratas respecto de su límite.
  candidates.sort((a, b) => a.listing.price_usd - a.listing.max_price_usd - (b.listing.price_usd - b.listing.max_price_usd));
  return { candidates, skippedAlreadyNotified };
}

export interface RunResult {
  candidates: number;
  sent: number;
  failed: number;
  skippedAlreadyNotified: number;
  deferred: number; // candidatas que superaron el tope por corrida (se enviarán en la próxima)
  errors: string[];
}

/**
 * Envía las alertas pendientes. Solo registra 'sent' si Telegram confirmó el envío, así un fallo no consume el anti-spam.
 * `maxPerRun` evita inundar el chat; las restantes quedan para la próxima corrida (siguen siendo candidatas).
 */
export async function runAlerts(opts: { listings: ListingRow[]; store: AlertStore; send: AlertSender; maxPerRun?: number }): Promise<RunResult> {
  const { candidates, skippedAlreadyNotified } = await planAlerts(opts.listings, opts.store);
  const max = opts.maxPerRun ?? 10;
  const batch = candidates.slice(0, max);
  const result: RunResult = { candidates: candidates.length, sent: 0, failed: 0, skippedAlreadyNotified, deferred: candidates.length - batch.length, errors: [] };
  for (const c of batch) {
    const base = {
      rule_id: c.listing.rule_id,
      external_id: c.externalId,
      title: c.listing.title,
      url: c.listing.url,
      condition: c.listing.condition,
      cosmetic_note: c.listing.cosmetic_note,
      price_usd: c.listing.price_usd,
      max_price_usd: c.listing.max_price_usd,
    };
    try {
      await opts.send(c.listing, c.previousPriceUsd);
      await opts.store.record({ ...base, status: "sent" });
      result.sent++;
    } catch (e) {
      const msg = (e as Error).message;
      result.failed++;
      result.errors.push(msg);
      await opts.store.record({ ...base, status: "failed", error: msg.slice(0, 300) }).catch(() => {});
    }
  }
  return result;
}
