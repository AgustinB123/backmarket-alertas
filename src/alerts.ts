import { shouldNotify } from "./matcher.js";
import type { AlertLogEntry, ListingRow } from "./types.js";

/**
 * Alertas en formato resumen por regla, con anti-spam, sin depender de una tabla de listings.
 * Clave de deduplicación: `{productId}:{grado}` por regla. El uuid de Back Market identifica una configuración concreta
 * (chip, RAM, SSD, pantalla, color y familia "sticker"), así que dos configuraciones nunca comparten clave; el precio no forma
 * parte de la clave a propósito: una baja de precio es un CAMBIO de la misma clave (ver classifyChange), no un artículo nuevo.
 * Por cada regla se arma UN mensaje con TODO lo que hoy cumple (price_usd <= max_price_usd), pero solo se envía si hay algo
 * nuevo: un artículo sin aviso previo o con precio menor al último notificado (según `alert_logs`). Si todo sigue igual, no se
 * envía nada. El "último precio notificado" lo aporta el `store` (en producción: `alert_logs`, ver src/alertStore.ts).
 */
export interface AlertStore {
  /** Precio de la última alerta enviada (status 'sent') de este artículo en esta regla; null si nunca se notificó. */
  lastNotifiedPrice(ruleId: string, externalId: string): Promise<number | null>;
  record(entry: AlertLogEntry): Promise<void>;
}

/** Por qué una entrada es novedad: nueva para la regla, bajó de precio, o volvió a estar bajo el límite tras no estarlo. */
export type ChangeKind = "new" | "drop" | "back";

export interface DigestEntry {
  listing: ListingRow;
  externalId: string;
  /** Precio del último aviso si es una baja; null si no lo es. */
  previousPriceUsd: number | null;
  /** true si es novedad (lo que dispara el envío); false si ya estaba notificado y se muestra por contexto. */
  changed: boolean;
  kind?: ChangeKind | null;
}

export interface Digest {
  ruleId: string;
  searchQuery: string;
  maxPriceUsd: number;
  /** Todo lo que cumple la regla hoy, del más barato al más caro. */
  entries: DigestEntry[];
  /** Línea de cobertura de la pasada para esta búsqueda (productos revisados / truncado). */
  coverage?: string;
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
  /**
   * Estado de la última pasada REAL (MONITOR_STATE_DIR/last-pass.json). Con él también es novedad (🔁) un artículo que se vio POR
   * ENCIMA del límite en una pasada anterior y hoy vuelve a estar bajo el límite, aunque su precio no baje del último avisado
   * (antes quedaba oculto como "ya avisado"). Sin él (por defecto) el comportamiento es el histórico: "nuevo" o "más barato que
   * el último notificado". La ausencia en una pasada NO cuenta (una pasada parcial no genera 🔁 falsos).
   */
  previous?: PreviousPass | null;
  /** Horas mínimas entre dos 🔁 del mismo artículo (precio oscilando alrededor del límite). Por defecto 24. */
  backCooldownHours?: number;
  now?: Date;
  /** search_query -> línea de cobertura para el encabezado de cada resumen. */
  coverage?: Record<string, string>;
}

/** Estado persistido entre pasadas reales (claves `${ruleId}|${externalId}`). */
export interface PreviousPass {
  at?: string;
  rules: string[];
  /** Precio visto bajo el límite (informativo). */
  prices: Record<string, number>;
  /** Precio visto POR ENCIMA del límite la última vez que se vio el artículo (se arrastra mientras no se lo vuelva a ver). */
  over?: Record<string, number>;
  /** Último 🔁 enviado por artículo (ISO). */
  backAt?: Record<string, string>;
}

export function previousFor(prev: PreviousPass | null | undefined, ruleId: string, externalId: string) {
  const key = `${ruleId}|${externalId}`;
  return { overLimit: prev?.over?.[key] != null, overPriceUsd: prev?.over?.[key] ?? null, backAt: prev?.backAt?.[key] ?? null };
}

/**
 * Clasifica una entrada bajo el límite. null = sin cambios (va en "siguen vigentes").
 *  - new: nunca se avisó en esta regla. drop: más barato que el último aviso (anti-spam histórico: un precio que oscila no
 *    re-alerta). back: la última vez que se vio estaba por encima del límite (con enfriamiento por artículo).
 */
export function classifyChange(
  price: number,
  lastNotified: number | null,
  prev: { overLimit: boolean; overPriceUsd?: number | null; backAt?: string | null },
  opts: { now?: Date; backCooldownHours?: number } = {},
): { kind: ChangeKind; previousPriceUsd: number | null } | null {
  if (lastNotified == null) return { kind: "new", previousPriceUsd: null };
  if (price < lastNotified) return { kind: "drop", previousPriceUsd: lastNotified };
  if (prev.overLimit) {
    const cooldownMs = (opts.backCooldownHours ?? 24) * 3_600_000;
    const now = (opts.now ?? new Date()).getTime();
    if (!prev.backAt || now - Date.parse(prev.backAt) >= cooldownMs) return { kind: "back", previousPriceUsd: null };
  }
  return null;
}

/**
 * Estado para la próxima pasada. Solo se actualizan las reglas cuyo resumen se confirmó (si un envío falla, un 🔁 pendiente no se
 * pierde); lo que esta pasada no vio (pasada parcial, producto sin stock) se arrastra tal cual. `seen` = todo lo que cumple las
 * reglas, bajo o sobre el límite.
 */
export function nextPreviousPass(prev: PreviousPass | null, seen: ListingRow[], sentDigests: Digest[], now = new Date()): PreviousPass {
  const sentRules = new Set(sentDigests.map((d) => d.ruleId));
  const prices = { ...(prev?.prices ?? {}) };
  const over = { ...(prev?.over ?? {}) };
  const backAt: Record<string, string> = {};
  for (const [k, t] of Object.entries(prev?.backAt ?? {})) if (now.getTime() - Date.parse(t) < 7 * 86_400_000) backAt[k] = t;
  for (const k of Object.keys(prices)) if (sentRules.has(k.split("|")[0])) delete prices[k];
  const best = new Map<string, { price: number; max: number }>();
  for (const l of seen) {
    if (!sentRules.has(l.rule_id)) continue;
    const ext = externalIdFromUrl(l.url);
    if (!ext) continue;
    const key = `${l.rule_id}|${ext}`;
    const b = best.get(key);
    if (!b || l.price_usd < b.price) best.set(key, { price: l.price_usd, max: l.max_price_usd });
  }
  for (const [key, { price, max }] of best) {
    if (price > max) {
      over[key] = price;
      delete prices[key];
    } else {
      prices[key] = price;
      delete over[key];
    }
  }
  for (const d of sentDigests) for (const e of d.entries) if (e.changed && e.kind === "back") backAt[`${d.ruleId}|${e.externalId}`] = now.toISOString();
  return { at: now.toISOString(), rules: [...new Set([...(prev?.rules ?? []), ...sentRules])], prices, over, backAt };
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
    let entry: DigestEntry;
    if (opts.previous) {
      const c = classifyChange(listing.price_usd, previous, previousFor(opts.previous, listing.rule_id, externalId), opts);
      entry = { listing, externalId, previousPriceUsd: c?.previousPriceUsd ?? null, changed: c != null, kind: c?.kind ?? null };
    } else {
      const changed = shouldNotify(listing.price_usd, listing.max_price_usd, previous);
      entry = { listing, externalId, previousPriceUsd: changed ? previous : null, changed, kind: changed ? (previous == null ? "new" : "drop") : null };
    }
    if (!entry.changed) unchanged++;
    meta.set(listing.rule_id, { searchQuery: listing.search_query, maxPriceUsd: listing.max_price_usd });
    (byRule.get(listing.rule_id) ?? byRule.set(listing.rule_id, []).get(listing.rule_id)!).push(entry);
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
    const m = meta.get(ruleId)!;
    digests.push({ ruleId, ...m, entries, coverage: opts.coverage?.[m.searchQuery] });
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
  /** Resúmenes cuyo envío falló (cuenta también los que no tenían novedades, a diferencia de `failed`). */
  failedDigests: number;
  /** Resúmenes confirmados por Telegram (para guardar la "última pasada" solo de lo que de verdad se vio). */
  sentDigests: Digest[];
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
  const result: RunResult = { candidates: 0, sent: 0, digests: 0, failed: 0, failedDigests: 0, skippedAlreadyNotified: unchanged, deferred: 0, errors: [], sentDigests: [] };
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
      result.sentDigests.push(d);
    } catch (e) {
      const msg = (e as Error).message;
      result.failed += changed.length;
      result.failedDigests++;
      result.errors.push(msg);
      for (const r of records) await opts.store.record({ ...r, status: "failed", error: msg.slice(0, 300) }).catch(() => {});
    }
  }
  return result;
}
