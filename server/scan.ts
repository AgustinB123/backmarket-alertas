import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { evaluate } from "../src/matcher.js";
import { normalizeSpecs } from "../src/normalizer.js";
import { runAlerts } from "../src/alerts.js";
import { pgAlertStore } from "../src/alertStore.js";
import { formatAlert, sendTelegramMessage, telegramConfig } from "../src/telegram.js";
import type { AlertRule, AlertSummary, ListingRow, NormalizedSpecs, RawListing, RuleRecord, RuleRow, ScanStatus } from "../src/types.js";
import { pool } from "./repo.js";

/**
 * Escaneo SIN persistencia de listings en Neon.
 * - "Escanear ahora" ejecuta la PoC (`scripts/poc-backmarket.ts`, Chrome real visible) por cada `search_query`
 *   de las reglas activas y guarda los resultados normalizados en memoria (y en `debug/last-scan.json`, ignorado por git,
 *   solo para sobrevivir a reinicios del servidor de desarrollo).
 * - Los resultados se evalúan contra las reglas ACTUALES cada vez que se consultan, así editar una regla se refleja sin re-escanear.
 * - Neon solo guarda las reglas (`alert_rules`); el registro anti-spam de notificaciones llega con la Fase 4.
 */
interface CachedListing {
  raw: RawListing;
  specs: NormalizedSpecs;
}
interface QueryScan {
  scannedAt: string;
  listings: CachedListing[];
}
type Cache = Record<string, QueryScan>; // clave: search_query

const CACHE_FILE = "debug/last-scan.json";
const g = globalThis as unknown as { __bmScan?: ScanStatus; __bmCache?: Cache };
const state = (): ScanStatus => (g.__bmScan ??= { running: false, startedAt: null, finishedAt: null, steps: [], error: null, matched: 0, alerts: null });
const cache = (): Cache => {
  if (!g.__bmCache) {
    try {
      g.__bmCache = existsSync(CACHE_FILE) ? (JSON.parse(readFileSync(CACHE_FILE, "utf8")) as Cache) : {};
    } catch {
      g.__bmCache = {};
    }
  }
  return g.__bmCache;
};

export const scanStatus = (): ScanStatus => state();

const PRODUCT_URL = /^https:\/\/www\.backmarket\.com\/en-us\/p\/[^/]+\/([0-9a-f-]{36})(?:\?l=(\d+))?/;
const SCAN_TIMEOUT_MS = 5 * 60_000;

/** Evalúa los resultados cacheados contra una regla (misma lógica que usará el worker de alertas). */
function resultsFor(rule: RuleRecord): ListingRow[] {
  const scan = cache()[rule.search_query];
  if (!scan) return [];
  const ruleForMatch: AlertRule = { ...rule, active: true };
  const out: ListingRow[] = [];
  for (const { raw, specs } of scan.listings) {
    const m = raw.url.match(PRODUCT_URL);
    if (!m || raw.priceUsd == null || raw.priceUsd <= 0) continue; // solo precio numérico y URL de Back Market
    if (!evaluate(raw, specs, ruleForMatch).matches) continue;
    out.push({
      id: `${rule.id}:${m[1]}:${m[2] ?? "0"}`,
      rule_id: rule.id,
      search_query: rule.search_query,
      max_price_usd: rule.max_price_usd,
      title: raw.title,
      price_usd: raw.priceUsd,
      condition: raw.condition,
      url: raw.url,
      ram_gb: specs.ram_gb,
      storage_gb: specs.storage_gb,
      chip: specs.chip,
      screen_inch: specs.screen_inch,
      cosmetic_note: specs.cosmetic_note,
      scanned_at: scan.scannedAt,
    });
  }
  return out;
}

export function getListings(rules: RuleRecord[], opts: { ruleId?: string; onlyUnder?: boolean }): ListingRow[] {
  return rules
    .filter((r) => !opts.ruleId || r.id === opts.ruleId)
    .flatMap(resultsFor)
    .filter((l) => !opts.onlyUnder || l.price_usd <= l.max_price_usd)
    .sort((a, b) => a.price_usd - b.price_usd)
    .slice(0, 500);
}

export function withCounts(rules: RuleRecord[]): RuleRow[] {
  return rules.map((r) => {
    const l = resultsFor(r);
    return { ...r, listing_count: l.length, under_count: l.filter((x) => x.price_usd <= x.max_price_usd).length, scanned_at: cache()[r.search_query]?.scannedAt ?? null };
  });
}

function runPoc(query: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Sin shell: la query viaja como argumento, no se interpola en un comando.
    const child = spawn("npx", ["tsx", "scripts/poc-backmarket.ts", query], { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), SCAN_TIMEOUT_MS);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(`PoC terminó con código ${code}: ${err.slice(-300)}`));
    });
  });
}

async function scan(): Promise<void> {
  const s = state();
  const { rows } = await pool().query("select distinct search_query from alert_rules where active");
  const queries = rows.map((r) => r.search_query as string);
  if (!queries.length) {
    s.steps.push("No hay reglas activas.");
    return;
  }
  for (const q of queries) {
    s.steps.push(`Buscando "${q}" en Back Market (se abrirá Chrome)...`);
    await runPoc(q);
    const out = JSON.parse(await readFile("debug/poc-results.json", "utf8")) as { query: string; blocked: boolean; httpStatus: number | null; listings: RawListing[] };
    if (out.query !== q) throw new Error(`Resultado inesperado para "${q}"`);
    if (out.blocked || !out.listings.length) throw new Error(`Back Market bloqueó o no devolvió resultados para "${q}" (HTTP ${out.httpStatus}). Ver debug/blocked.png`);
    cache()[q] = { scannedAt: new Date().toISOString(), listings: out.listings.map((raw) => ({ raw, specs: normalizeSpecs(raw) })) };
    s.steps.push(`"${q}": ${out.listings.length} listings leídos.`);
  }
  await mkdir("debug", { recursive: true });
  await writeFile(CACHE_FILE, JSON.stringify(cache()));
  const { rows: all } = await pool().query("select id, search_query, required_terms, excluded_terms, max_price_usd::float8 as max_price_usd, active from alert_rules where active");
  const activeRules = all as RuleRecord[];
  const matched = getListings(activeRules, {});
  s.matched = matched.length;
  s.steps.push(`${s.matched} resultados cumplen alguna regla activa.`);
  await sendAlerts(matched);
}

const MAX_ALERTS_PER_RUN = 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tras evaluar los resultados contra las reglas activas, envía por Telegram las alertas que cumplen el anti-spam
 * (sin aviso previo o precio menor al último notificado, según `alert_logs`) con un tope por corrida.
 * Un fallo de Telegram o del registro NO hace fallar el escaneo: se informa en el estado.
 */
async function sendAlerts(listings: ListingRow[]): Promise<void> {
  const s = state();
  const empty = { candidates: 0, sent: 0, failed: 0, skippedAlreadyNotified: 0, deferred: 0, error: null };
  const cfg = telegramConfig();
  if (!cfg) {
    s.alerts = { ...empty, telegram: "no-configurado" };
    s.steps.push("Telegram no configurado (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID): alertas omitidas.");
    return;
  }
  try {
    const r = await runAlerts({
      listings,
      store: pgAlertStore(pool()),
      maxPerRun: MAX_ALERTS_PER_RUN,
      send: async (listing, previousPriceUsd) => {
        await sendTelegramMessage(cfg, formatAlert({ listing, previousPriceUsd }));
        await sleep(400); // Telegram limita ~1 mensaje/segundo por chat
      },
    });
    const summary: AlertSummary = { telegram: "enviadas", ...r, error: r.errors[0] ?? null };
    s.alerts = summary;
    s.steps.push(
      `Alertas: ${r.sent} enviadas, ${r.failed} fallidas, ${r.skippedAlreadyNotified} ya notificadas` + (r.deferred ? `, ${r.deferred} pendientes para la próxima corrida (tope ${MAX_ALERTS_PER_RUN}).` : "."),
    );
  } catch (e) {
    const error = (e as Error).message;
    s.alerts = { ...empty, telegram: "error", error };
    s.steps.push(`No se pudieron procesar las alertas: ${error}`);
  }
}

/** Inicia el escaneo en segundo plano; devuelve false si ya hay uno en curso. */
export function startScan(): boolean {
  const s = state();
  if (s.running) return false;
  Object.assign(s, { running: true, startedAt: new Date().toISOString(), finishedAt: null, steps: [], error: null, matched: 0, alerts: null });
  scan()
    .catch((e: Error) => (s.error = e.message))
    .finally(() => {
      s.running = false;
      s.finishedAt = new Date().toISOString();
    });
  return true;
}
