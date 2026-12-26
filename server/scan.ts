import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { evaluate } from "../src/matcher.js";
import { normalizeSpecs } from "../src/normalizer.js";
import { nextPreviousPass, planDigests, runAlerts } from "../src/alerts.js";
import { pgAlertStore } from "../src/alertStore.js";
import { coverageLine, evaluateHealth, metricsFromPoc, type QueryMetrics } from "../src/health.js";
import { appendHistory, readHistory, readLastPass, updateKnownProducts, writeLastPass, writeSeedFile } from "../src/monitorState.js";
import { termsToSpecs } from "../src/ruleSpecs.js";
import { formatDigest, sendTelegramMessage, telegramConfig } from "../src/telegram.js";
import type { AlertRule, AlertSummary, ListingRow, NormalizedSpecs, PocOutcome, QueryFailure, RawListing, RuleRecord, RuleRow, ScanStatus } from "../src/types.js";
import { pool } from "./repo.js";

/**
 * Escaneo SIN persistencia de listings en Neon.
 * - "Escanear ahora" y el worker (`scripts/run-monitor.ts`) ejecutan la PoC (`scripts/poc-backmarket.ts`, Chrome real visible) por
 *   cada `search_query` de las reglas activas y guardan los resultados normalizados en memoria (y en `debug/last-scan.json`,
 *   ignorado por git, para sobrevivir a reinicios del servidor de desarrollo y para `npm run monitor:explain`).
 * - Los resultados se evalúan contra las reglas ACTUALES cada vez que se consultan, así editar una regla se refleja sin re-escanear.
 * - Neon solo guarda las reglas (`alert_rules`) y el registro anti-spam (`alert_logs`). El estado entre corridas (historial de
 *   cobertura, productos conocidos, última pasada) vive en MONITOR_STATE_DIR (src/monitorState.ts), fuera de Neon.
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
const g = globalThis as unknown as { __bmScan?: ScanStatus; __bmCache?: Cache; __bmPoc?: Record<string, unknown> };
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
/** Datos de la última pasada en memoria (para el modo --explain del worker). */
export const lastScanData = () => ({ cache: cache(), pocs: (g.__bmPoc ??= {}) as Record<string, unknown> });

const PRODUCT_URL = /^https:\/\/www\.backmarket\.com\/en-us\/p\/[^/]+\/([0-9a-f-]{36})(?:\?l=(\d+))?/;
const posInt = (v: string | undefined, def: number) => (v && Number(v) > 0 ? Math.floor(Number(v)) : def);
/** Corte duro por búsqueda (la PoC corta su propio recorrido 60 s antes y guarda lo parcial). */
const SCAN_TIMEOUT_MS = posInt(process.env.SCAN_TIMEOUT_MS, 10 * 60_000);
const slugOf = (q: string) => q.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "query";

/** Evalúa los resultados cacheados contra una regla (misma lógica que usa el worker de alertas). */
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

export function getListings(rules: RuleRecord[], opts: { ruleId?: string; onlyUnder?: boolean; limit?: number }): ListingRow[] {
  return rules
    .filter((r) => !opts.ruleId || r.id === opts.ruleId)
    .flatMap(resultsFor)
    .filter((l) => !opts.onlyUnder || l.price_usd <= l.max_price_usd)
    .sort((a, b) => a.price_usd - b.price_usd)
    .slice(0, opts.limit ?? 500);
}

export function withCounts(rules: RuleRecord[]): RuleRow[] {
  return rules.map((r) => {
    const l = resultsFor(r);
    return { ...r, listing_count: l.length, under_count: l.filter((x) => x.price_usd <= x.max_price_usd).length, scanned_at: cache()[r.search_query]?.scannedAt ?? null };
  });
}

const HINTS: Record<PocOutcome, string> = {
  ok: "",
  partial: "",
  blocked: "Cloudflare (Turnstile) no dejó pasar: en la Mac, desde backmarket-alertas, corré npm run profile:warmup.",
  "no-results": "HTTP 200 pero 0 resultados: posible cambio de la página/JSON de Back Market (ver debug/blocked.html y el artefacto debug-<run>).",
  "network-error": "Error de red: ¿la Mac estaba dormida o sin internet?",
  "launch-failed": "Chrome no arrancó: ¿la Mac estaba dormida o con la tapa cerrada?",
  "profile-locked": "El perfil de Chrome está en uso (¿quedó abierto el Chrome del warmup?): cerralo.",
  timeout: "La búsqueda superó el tiempo máximo (SCAN_TIMEOUT_MS).",
  crash: "Error inesperado de la PoC (ver el log de la corrida).",
};
const classifyText = (t: string): PocOutcome =>
  /ProcessSingleton|already in use/i.test(t) ? "profile-locked" : /testchallengepage|challenge/i.test(t) ? "blocked" : /net::ERR_|ECONN|ENOTFOUND|EAI_AGAIN/.test(t) ? "network-error" : "crash";

class PocError extends Error {
  constructor(message: string, readonly kind: PocOutcome) {
    super(message);
  }
}

/**
 * Grupos de procesos de PoC vivos. Como corren en su propio grupo (detached), un Ctrl+C en la terminal ya no les llega: al salir
 * el proceso padre (o al recibir SIGINT/SIGTERM) se les reenvía SIGTERM, así Chrome no queda abierto con el perfil bloqueado.
 */
const livePocGroups = new Set<number>();
let exitHooksInstalled = false;
function installExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  const killAll = () => {
    for (const pid of livePocGroups) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {}
    }
  };
  process.on("exit", killAll);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(sig, () => {
      killAll();
      // Si nadie más maneja la señal (p. ej. el worker), se reenvía para terminar como siempre; si otro la maneja (Vite), él sale.
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    });
}

/** Ejecuta la PoC para una búsqueda y devuelve su resultado (poc-results), aunque la PoC haya terminado con error. */
function runPoc(query: string, env: Record<string, string>): Promise<any> {
  return new Promise((resolve, reject) => {
    const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const slug = slugOf(query);
    const out = `debug/poc-results-${slug}.json`;
    // Sin shell: la query viaja como argumento. detached = grupo de procesos propio (npx -> tsx -> node), así el corte por tiempo
    // llega al script real y no solo a npx (antes la PoC seguía viva y se descartaba su resultado como "código null").
    const child = spawn("npx", ["tsx", "scripts/poc-backmarket.ts", query], {
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
      env: {
        ...process.env,
        ...env,
        POC_RUN_ID: runId,
        POC_OUT: out,
        POC_NET_OUT: `debug/network-${slug}.json`,
        POC_DEADLINE_MS: process.env.POC_DEADLINE_MS ?? String(Math.max(60_000, SCAN_TIMEOUT_MS - 60_000)),
      },
    });
    installExitHooks();
    if (child.pid) livePocGroups.add(child.pid);
    let err = "";
    let settled = false;
    let timedOut = false;
    const timers: NodeJS.Timeout[] = [];
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {}
    };
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-20_000);
      if (process.env.MONITOR_VERBOSE === "1") process.stderr.write(d); // diagnóstico en CI: [home] HTTP ..., [bfs] ..., [final] ...
    });
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      fn();
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM"); // la PoC corta el recorrido y guarda lo parcial; Playwright cierra Chrome
        timers.push(setTimeout(() => killGroup("SIGKILL"), 20_000));
        timers.push(setTimeout(() => done(() => reject(new PocError(`La búsqueda "${query}" superó ${SCAN_TIMEOUT_MS / 1000} s y no terminó`, "timeout"))), 35_000));
      }, SCAN_TIMEOUT_MS),
    );
    child.on("error", (e) => {
      if (child.pid) livePocGroups.delete(child.pid);
      done(() => reject(new PocError(`No se pudo lanzar la PoC: ${e.message}`, "crash")));
    });
    child.on("close", async (code, signal) => {
      if (child.pid) livePocGroups.delete(child.pid);
      const o = await readFile(out, "utf8").then((t) => JSON.parse(t)).catch(() => null);
      done(() => {
        if (o && o.runId === runId) {
          if (timedOut && o.outcome === "ok") o.outcome = "partial";
          return resolve(o);
        }
        const tail = err.split("\n").filter((l) => /error|Error|\[final\]|challenge|Timeout/.test(l)).slice(-3).join(" | ").slice(-300) || err.slice(-300);
        reject(new PocError(timedOut ? `La búsqueda "${query}" superó ${SCAN_TIMEOUT_MS / 1000} s` : `PoC terminó con código ${code ?? signal}: ${tail}`, timedOut ? "timeout" : classifyText(err)));
      });
    });
  });
}

const FAIL_OUTCOMES = new Set<PocOutcome>(["blocked", "no-results", "network-error", "launch-failed", "profile-locked", "timeout", "crash"]);
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);

async function scan(opts: { dryRun?: boolean } = {}): Promise<void> {
  const s = state();
  const dryRun = opts.dryRun ?? false;
  const { rows: all } = await pool().query("select id, search_query, required_terms, excluded_terms, max_price_usd::float8 as max_price_usd, active from alert_rules where active");
  const activeRules = (all as RuleRecord[]).map((r) => ({ ...r, ...termsToSpecs(r.required_terms) }));
  const queries = [...new Set(activeRules.map((r) => r.search_query))];
  if (!queries.length) {
    s.steps.push("No hay reglas activas.");
    return;
  }
  const history = readHistory();
  const metrics: QueryMetrics[] = [];
  const failures: QueryFailure[] = [];
  const coverage: Record<string, string> = {};
  for (const q of queries) {
    s.steps.push(`Buscando "${q}" en Back Market (se abrirá Chrome)...`);
    const rulesQ = activeRules.filter((r) => r.search_query === q);
    const baseline = median(
      history.flatMap((h) => h.queries.filter((x) => x.query === q && (x.outcome === "ok" || x.outcome === "partial")).map((x) => x.relevantListings)).slice(-5),
    );
    const env: Record<string, string> = {};
    const seedFile = writeSeedFile(q, slugOf(q));
    if (seedFile) env.POC_SEED_FILE = seedFile;
    if (baseline) env.POC_BASELINE_LISTINGS = String(baseline);
    const ramPrio = [...new Set(rulesQ.map((r) => r.ram_gb).filter((x): x is number => x != null))];
    if (ramPrio.length && !process.env.POC_PRIORITY_RAM) env.POC_PRIORITY_RAM = ramPrio.join(",");
    try {
      const out = await runPoc(q, env);
      (g.__bmPoc ??= {})[q] = out;
      const m = metricsFromPoc(out);
      if (out.query !== q) throw new PocError(`Resultado inesperado para "${q}"`, "crash");
      if (FAIL_OUTCOMES.has(m.outcome) || m.relevantListings === 0) {
        const kind: PocOutcome = FAIL_OUTCOMES.has(m.outcome) ? m.outcome : "no-results";
        metrics.push({ ...m, outcome: kind });
        throw new PocError(`Back Market: ${kind} para "${q}" (HTTP ${out.httpStatus ?? "?"}${out.error ? `; ${out.error}` : ""}). ${HINTS[kind]}`, kind);
      }
      metrics.push(m);
      cache()[q] = { scannedAt: new Date().toISOString(), listings: (out.listings as RawListing[]).map((raw) => ({ raw, specs: normalizeSpecs(raw, raw.pickerSpecs) })) };
      updateKnownProducts(q, (out.explored ?? []).map((e: any) => ({ id: e.id, slug: e.slug, cosmeticNote: e.cosmeticNote, ram: e.ram })), out.diagnostics?.bfs?.staleKnown ?? []);
      coverage[q] = coverageLine(m);
      s.steps.push(`"${q}": ${out.listings.length} listings leídos · ${coverage[q]}${m.outcome === "partial" ? " · pasada parcial" : ""}.`);
    } catch (e) {
      const kind = e instanceof PocError ? e.kind : "crash";
      const message = e instanceof PocError && e.message.includes(HINTS[kind]) ? e.message : `${(e as Error).message} ${HINTS[kind]}`.trim();
      failures.push({ query: q, kind, message });
      s.steps.push(`"${q}": FALLÓ (${kind}). ${message}`);
    }
  }
  s.failures = failures;
  s.coverage = coverage;
  s.health = evaluateHealth({ current: metrics.filter((m) => !failures.some((f) => f.query === m.query)), failures, history, rules: activeRules, maxGapHours: Number(process.env.MONITOR_MAX_GAP_HOURS) || 3 });
  try {
    appendHistory({ at: new Date().toISOString(), dryRun, queries: metrics, failures });
  } catch (e) {
    s.steps.push(`No se pudo guardar el historial (${(e as Error).message}).`);
  }
  const okQueries = new Set(queries.filter((q) => !failures.some((f) => f.query === q)));
  if (!okQueries.size) throw new Error(failures.map((f) => f.message).join(" · "));
  if (failures.length) s.error = `Fallaron ${failures.length} de ${queries.length} búsquedas: ${failures.map((f) => f.message).join(" · ")}`;

  await mkdir("debug", { recursive: true });
  await writeFile(CACHE_FILE, JSON.stringify(cache()));
  // Las reglas de búsquedas que fallaron no reciben resumen (su caché sería de una pasada vieja).
  const rulesOk = activeRules.filter((r) => okQueries.has(r.search_query));
  s.matched = rulesOk.reduce((n, r) => n + resultsFor(r).length, 0);
  s.steps.push(`${s.matched} resultados cumplen alguna regla activa.`);
  // Todo lo que cumple (bajo y SOBRE el límite): lo de encima del límite se guarda para detectar "volvió bajo el límite".
  await sendAlerts(getListings(rulesOk, { limit: 100_000 }), rulesOk, dryRun, coverage);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Tras evaluar los resultados contra las reglas activas, envía por Telegram UN resumen por regla en cada pasada: novedades arriba
 * (🆕 nuevo, 📉 bajó respecto del último aviso o de la pasada anterior, 🔁 volvió bajo el límite) y lo que sigue vigente abajo.
 * Un fallo de Telegram o del registro NO hace fallar el escaneo: se informa en el estado (y el worker lo trata como fallo).
 */
async function sendAlerts(seen: ListingRow[], rules: RuleRecord[], dryRun: boolean, coverage: Record<string, string>): Promise<void> {
  const listings = seen.filter((l) => l.price_usd <= l.max_price_usd);
  const previous = readLastPass();
  const planOpts = { always: true, rules, previous, coverage, backCooldownHours: Number(process.env.MONITOR_BACK_COOLDOWN_HOURS) || 24 };
  const s = state();
  const empty = { candidates: 0, sent: 0, failed: 0, skippedAlreadyNotified: 0, deferred: 0, error: null };
  if (dryRun) {
    // Simulación: calcula qué se enviaría (lectura de alert_logs y de la última pasada) sin enviar ni escribir nada.
    try {
      const plan = await planDigests(listings, pgAlertStore(pool()), planOpts);
      const changed = plan.digests.reduce((n, d) => n + d.entries.filter((e) => e.changed).length, 0);
      s.alerts = { ...empty, telegram: "simulado", candidates: changed, skippedAlreadyNotified: plan.unchanged };
      s.steps.push(
        `SIMULACIÓN (sin envío): ${plan.digests.length} resumen(es) por regla (${plan.digests.filter((d) => d.entries.some((e) => e.changed)).length} con novedades; ${changed} artículos nuevos, con baja o que volvieron), ${plan.unchanged} ya notificados sin cambios.` +
          plan.digests.map((d) => ` · "${d.searchQuery}" ≤ $${d.maxPriceUsd}: ${d.entries.length} resultados, ${formatDigest(d).length} mensaje(s)`).join(""),
      );
    } catch (e) {
      s.alerts = { ...empty, telegram: "error", error: (e as Error).message };
      s.steps.push(`No se pudo simular las alertas: ${(e as Error).message}`);
    }
    return;
  }
  const cfg = telegramConfig();
  if (!cfg) {
    s.alerts = { ...empty, telegram: "no-configurado" };
    s.steps.push("Telegram no configurado (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID): alertas omitidas.");
    return;
  }
  try {
    const r = await runAlerts({
      ...planOpts,
      listings,
      store: pgAlertStore(pool()),
      send: async (digest) => {
        for (const text of formatDigest(digest)) {
          await sendTelegramMessage(cfg, text);
          await sleep(400); // Telegram limita ~1 mensaje/segundo por chat
        }
      },
    });
    // Estado para la próxima pasada: solo de las reglas con resumen confirmado; lo no visto se arrastra (ver nextPreviousPass).
    try {
      writeLastPass(nextPreviousPass(previous, seen, r.sentDigests));
    } catch (e) {
      s.steps.push(`No se pudo guardar la última pasada (${(e as Error).message}).`);
    }
    const summary: AlertSummary = { telegram: "enviadas", ...r, digests: r.digests, digestErrors: r.failedDigests, error: r.errors[0] ?? null };
    s.alerts = summary;
    s.steps.push(
      `Alertas: ${r.digests} resumen(es) enviado(s) (${r.sent} artículos nuevos, con baja o que volvieron), ${r.failedDigests} resumen(es) fallido(s), ${r.skippedAlreadyNotified} siguen vigentes sin cambios.` +
        (r.errors.length ? ` Error de Telegram: ${r.errors[0]}` : ""),
    );
  } catch (e) {
    const error = (e as Error).message;
    s.alerts = { ...empty, telegram: "error", error };
    s.steps.push(`No se pudieron procesar las alertas: ${error}`);
  }
}

/**
 * Una pasada completa: escaneo → evaluación contra reglas activas → alertas (anti-spam) → salud.
 * Es la misma lógica que usa "Escanear ahora" y el worker sin UI (`scripts/run-monitor.ts`).
 * Devuelve el estado final; `error` indica si la pasada falló (toda o alguna búsqueda).
 */
export async function runScanPass(opts: { dryRun?: boolean } = {}): Promise<ScanStatus> {
  const s = state();
  Object.assign(s, { running: true, startedAt: new Date().toISOString(), finishedAt: null, steps: [], error: null, matched: 0, alerts: null, health: [], coverage: {}, failures: [] });
  try {
    await scan(opts);
  } catch (e) {
    s.error = (e as Error).message;
  } finally {
    s.running = false;
    s.finishedAt = new Date().toISOString();
  }
  return s;
}

/** Inicia el escaneo en segundo plano (botón "Escanear ahora"); devuelve false si ya hay uno en curso. */
export function startScan(): boolean {
  if (state().running) return false;
  state().running = true; // reserva inmediata para evitar carreras entre dos clics
  void runScanPass();
  return true;
}
