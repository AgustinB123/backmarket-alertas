import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { evaluate } from "../src/matcher.js";
import { normalizeSpecs } from "../src/normalizer.js";
import type { AlertRule, RawListing, ScanStatus } from "../src/types.js";
import { pool } from "./repo.js";

/**
 * "Escanear ahora": por cada `search_query` de las reglas activas ejecuta la PoC
 * (`scripts/poc-backmarket.ts`, Chrome real visible), lee `debug/poc-results.json`,
 * normaliza specs, evalúa cada regla y hace upsert en `listings`.
 * Es secuencial porque comparte el perfil de Chrome `debug/chrome-profile`.
 */
const g = globalThis as unknown as { __bmScan?: ScanStatus };
const state = (): ScanStatus =>
  (g.__bmScan ??= { running: false, startedAt: null, finishedAt: null, steps: [], error: null, upserted: 0 });

export const scanStatus = (): ScanStatus => state();

const BM_PRODUCT_URL = /^https:\/\/www\.backmarket\.com\/en-us\/p\/[^/]+\/([0-9a-f-]{36})(?:\?l=(\d+))?/;
const SCAN_TIMEOUT_MS = 5 * 60_000;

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

async function upsert(ruleId: string, l: RawListing, specs: ReturnType<typeof normalizeSpecs>): Promise<boolean> {
  const m = l.url.match(BM_PRODUCT_URL);
  if (!m || l.priceUsd == null || l.priceUsd <= 0) return false; // solo listings con URL de Back Market y precio numérico
  await pool().query(
    `insert into listings (rule_id, external_id, title, price_usd, condition, url, ram_gb, storage_gb, chip, screen_inch, cosmetic_note)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     on conflict (rule_id, external_id) do update set
       title=excluded.title, price_usd=excluded.price_usd, condition=excluded.condition, url=excluded.url,
       ram_gb=excluded.ram_gb, storage_gb=excluded.storage_gb, chip=excluded.chip, screen_inch=excluded.screen_inch,
       cosmetic_note=excluded.cosmetic_note, last_seen_at=now()`,
    [ruleId, `${m[1]}:${m[2] ?? "0"}`, l.title, l.priceUsd, l.condition, l.url, specs.ram_gb, specs.storage_gb, specs.chip, specs.screen_inch, specs.cosmetic_note],
  );
  return true;
}

async function scan(): Promise<void> {
  const s = state();
  const { rows } = await pool().query(
    "select id, search_query, required_terms, excluded_terms, max_price_usd::float8 as max_price_usd, active from alert_rules where active",
  );
  const rules = rows as (AlertRule & { id: string })[];
  if (!rules.length) {
    s.steps.push("No hay reglas activas.");
    return;
  }
  const queries = [...new Set(rules.map((r) => r.search_query))];
  for (const q of queries) {
    s.steps.push(`Buscando "${q}" en Back Market (se abrirá Chrome)...`);
    await runPoc(q);
    const out = JSON.parse(await readFile("debug/poc-results.json", "utf8")) as { query: string; blocked: boolean; httpStatus: number | null; listings: RawListing[] };
    if (out.query !== q) throw new Error(`Resultado inesperado para "${q}"`);
    if (out.blocked || !out.listings.length) throw new Error(`Back Market bloqueó o no devolvió resultados para "${q}" (HTTP ${out.httpStatus}). Ver debug/blocked.png`);
    let n = 0;
    for (const rule of rules.filter((r) => r.search_query === q)) {
      for (const l of out.listings) {
        const specs = normalizeSpecs(l);
        if (evaluate(l, specs, rule).matches && (await upsert(rule.id, l, specs))) n++;
      }
    }
    s.upserted += n;
    s.steps.push(`"${q}": ${out.listings.length} listings leídos, ${n} guardados/actualizados.`);
  }
}

/** Inicia el escaneo en segundo plano; devuelve false si ya hay uno en curso. */
export function startScan(): boolean {
  const s = state();
  if (s.running) return false;
  Object.assign(s, { running: true, startedAt: new Date().toISOString(), finishedAt: null, steps: [], error: null, upserted: 0 });
  scan()
    .catch((e: Error) => (s.error = e.message))
    .finally(() => {
      s.running = false;
      s.finishedAt = new Date().toISOString();
    });
  return true;
}
