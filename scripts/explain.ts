import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { explain, type ExplainRule } from "../src/explain.js";
import { readLastPass } from "../src/monitorState.js";
import { specsToTerms } from "../src/ruleSpecs.js";

/**
 * Diagnóstico: "¿por qué NO se alertó X?". Lee el último escaneo y su cobertura de debug/ (o de un artefacto debug-<run> bajado
 * de GitHub Actions) y desglosa por regla y por compuerta. NUNCA envía nada ni escribe en la base.
 *
 *   npm run monitor:explain -- --ram 32 --max-price 800
 *   npm run monitor:explain -- --match "16-inch.*32gb" --dir ~/Downloads/debug-51432280537
 *   npm run monitor:explain -- --product https://www.backmarket.com/en-us/p/.../661fa903-61af-4854-90bb-dcb5f0920bcf
 *   npm run monitor:explain -- --no-db --rule '{"search_query":"MacBook Pro M1 Pro","ram_gb":16,"storage_gb":512,"max_price_usd":700}'
 *
 * Reglas: por defecto las activas de Neon (SOLO LECTURA: SELECT de alert_rules y de alert_logs para el anti-spam).
 * Con --no-db no se toca la base: usá --rule (repetible) o --rules-file reglas.json para reglas hipotéticas.
 */
const argv = process.argv.slice(2);
const opt = (k: string) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : undefined;
};
const all = (k: string) => argv.flatMap((a, i) => (a === k && argv[i + 1] ? [argv[i + 1]] : []));
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
  process.exit(0);
}
const dir = opt("--dir") ?? "debug";
const noDb = argv.includes("--no-db");
const num = (v?: string) => (v != null && Number.isFinite(Number(v)) ? Number(v) : undefined);

const scanFile = join(dir, "last-scan.json");
const scans = existsSync(scanFile) ? JSON.parse(readFileSync(scanFile, "utf8")) : {};
// poc-results por búsqueda: el más reciente de debug/poc-results*.json para cada query.
const pocs: Record<string, any> = {};
const mtimes: Record<string, number> = {};
for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => /^poc-results.*\.json$/.test(x)) : []) {
  try {
    const o = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const t = statSync(join(dir, f)).mtimeMs;
    if (o?.query && (!(o.query in mtimes) || t > mtimes[o.query])) {
      pocs[o.query] = o;
      mtimes[o.query] = t;
    }
  } catch {}
}
const only = opt("--query");
if (only) for (const k of Object.keys(scans)) if (k !== only) delete scans[k];
if (only) for (const k of Object.keys(pocs)) if (k !== only) delete pocs[k];

type RuleLike = Partial<ExplainRule> & { ram_gb?: number | null; storage_gb?: number | null; screen_inch?: number | null; ram_min?: boolean; storage_min?: boolean; active?: boolean };
const toRule = (r: RuleLike, i: number): ExplainRule => ({
  id: r.id ?? `hipotetica-${i + 1}`,
  search_query: r.search_query ?? "MacBook Pro M1 Pro",
  required_terms: r.required_terms ?? specsToTerms({ ram_gb: r.ram_gb ?? null, storage_gb: r.storage_gb ?? null, screen_inch: r.screen_inch ?? null, ram_min: r.ram_min, storage_min: r.storage_min }),
  excluded_terms: r.excluded_terms ?? [],
  max_price_usd: Number(r.max_price_usd ?? 0),
});
let rules: ExplainRule[] = [];
const fileRules = opt("--rules-file");
const cliRules = all("--rule");
if (fileRules || cliRules.length) {
  const raw: RuleLike[] = [...(fileRules ? JSON.parse(readFileSync(fileRules, "utf8")) : []), ...cliRules.map((r) => JSON.parse(r))];
  rules = raw.filter((r) => r.active !== false).map(toRule);
}

let lastNotified: ((ruleId: string, ext: string) => Promise<number | null>) | undefined;
let closeDb = async () => {};
if (!noDb) {
  // Solo lectura: listRules (SELECT) y lastNotifiedPrice (SELECT). No se registra ni se envía nada.
  const repo = await import("../server/repo.js");
  const { pgAlertStore } = await import("../src/alertStore.js");
  if (!rules.length) rules = (await repo.listRules()).filter((r) => r.active).map((r, i) => toRule(r, i));
  const store = pgAlertStore(repo.pool());
  lastNotified = (ruleId, ext) => (/^hipotetica-/.test(ruleId) ? Promise.resolve(null) : store.lastNotifiedPrice(ruleId, ext));
  closeDb = () => repo.pool().end();
}

try {
  console.log(
    await explain({
      scans,
      pocs,
      rules,
      lastNotified,
      previous: readLastPass(),
      filter: { match: opt("--match"), ramGb: num(opt("--ram")), maxPrice: num(opt("--max-price")), product: opt("--product") },
    }),
  );
} finally {
  await closeDb().catch(() => {});
}
