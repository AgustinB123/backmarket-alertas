import pg from "pg";
import { getPool } from "../src/db.js";
import { specsToTerms, termsToSpecs } from "../src/ruleSpecs.js";
import type { AlertRule, RuleInput, RuleRecord, RuleSpecs } from "../src/types.js";
import { HttpError } from "./http.js";

const g = globalThis as unknown as { __bmPool?: pg.Pool };
export const pool = (): pg.Pool => (g.__bmPool ??= getPool());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertUuid(id: string): string {
  if (!UUID.test(id)) throw new HttpError(400, "id inválido");
  return id;
}

/** Tamaños de RAM que el normalizador reconoce (src/normalizer.ts VALID_RAM). */
const VALID_RAM_GB = [4, 8, 16, 18, 24, 32, 36, 48, 64, 96, 128];

/** Número opcional: vacío/null -> null; si viene, debe ser numérico y estar dentro de [min, max]. */
function optionalNumber(v: unknown, name: string, min: number, max: number, integer: boolean): number | null {
  if (v == null || (typeof v === "string" && v.trim() === "")) return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(",", "."));
  if (!Number.isFinite(n)) throw new HttpError(400, `${name} debe ser un número válido`);
  if (n < min || n > max) throw new HttpError(400, `${name} debe estar entre ${min} y ${max}`);
  if (integer && !Number.isInteger(n)) throw new HttpError(400, `${name} debe ser un número entero`);
  if (!integer && Math.abs(n * 10 - Math.round(n * 10)) > 1e-9) throw new HttpError(400, `${name} admite como máximo un decimal`);
  return n;
}

/** Valida y normaliza el cuerpo de una regla (nunca confiar en el cliente). */
export function parseRuleInput(body: unknown, opts: { creating?: boolean } = {}): RuleInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const search_query = typeof b.search_query === "string" ? b.search_query.trim().replace(/\s+/g, " ") : "";
  if (search_query.length < 2 || search_query.length > 120) throw new HttpError(400, "search_query debe tener entre 2 y 120 caracteres");
  const excluded = b.excluded_terms ?? [];
  if (!Array.isArray(excluded) || excluded.length > 30 || excluded.some((x) => typeof x !== "string" || x.length > 60)) throw new HttpError(400, "excluded_terms inválido");
  const max_price_usd = Number(b.max_price_usd);
  if (!Number.isFinite(max_price_usd) || max_price_usd <= 0 || max_price_usd > 100_000) throw new HttpError(400, "max_price_usd debe ser un número entre 0 y 100000");
  const ram_gb = optionalNumber(b.ram_gb, "Memoria RAM (GB)", 1, 512, true);
  // Solo al crear: una regla vieja con otro valor tiene que poder pausarse/editarse igual.
  if (opts.creating && ram_gb != null && !VALID_RAM_GB.includes(ram_gb))
    throw new HttpError(400, `Memoria RAM (GB) debe ser uno de: ${VALID_RAM_GB.join(", ")} (otro valor nunca coincidiría con nada)`);
  const storage_gb = optionalNumber(b.storage_gb, "Almacenamiento (GB)", 16, 16384, true);
  return {
    search_query,
    excluded_terms: [...new Set((excluded as string[]).map((x) => x.trim()).filter(Boolean))],
    max_price_usd: Math.round(max_price_usd * 100) / 100,
    active: b.active === undefined ? true : b.active === true,
    ram_gb,
    storage_gb,
    screen_inch: optionalNumber(b.screen_inch, "Pantalla (pulgadas)", 5, 30, false),
    // "o más": solo tiene sentido si hay valor; por defecto la RAM/SSD es exacta (como las reglas existentes).
    ram_min: ram_gb != null && b.ram_min === true,
    storage_min: storage_gb != null && b.storage_min === true,
  };
}

const toRule = (input: RuleInput): AlertRule => ({
  search_query: input.search_query,
  required_terms: specsToTerms(input),
  excluded_terms: input.excluded_terms,
  max_price_usd: input.max_price_usd,
  active: input.active,
});

const RULE_COLS = "id, search_query, required_terms, excluded_terms, max_price_usd::float8 as max_price_usd, active, created_at";

const withSpecs = (row: Omit<RuleRecord, keyof RuleSpecs>): RuleRecord => ({ ...row, ...termsToSpecs(row.required_terms) });

export async function listRules(): Promise<RuleRecord[]> {
  return (await pool().query(`select ${RULE_COLS} from alert_rules order by created_at desc`)).rows.map(withSpecs);
}

export async function getRule(id: string): Promise<RuleRecord> {
  const { rows } = await pool().query(`select ${RULE_COLS} from alert_rules where id = $1`, [assertUuid(id)]);
  if (!rows[0]) throw new HttpError(404, "Regla no encontrada");
  return withSpecs(rows[0]);
}

export async function createRule(input: RuleInput): Promise<RuleRecord> {
  const r = toRule(input);
  const { rows } = await pool().query(
    "insert into alert_rules (search_query, required_terms, excluded_terms, max_price_usd, active) values ($1,$2,$3,$4,$5) returning id",
    [r.search_query, r.required_terms, r.excluded_terms, r.max_price_usd, r.active],
  );
  return getRule(rows[0].id);
}

/** Edita una regla. Los resultados del escaneo no se guardan, así que no hay nada más que sincronizar. */
export async function updateRule(id: string, input: RuleInput): Promise<RuleRecord> {
  const r = toRule(input);
  const { rowCount } = await pool().query(
    "update alert_rules set search_query=$2, required_terms=$3, excluded_terms=$4, max_price_usd=$5, active=$6 where id=$1",
    [assertUuid(id), r.search_query, r.required_terms, r.excluded_terms, r.max_price_usd, r.active],
  );
  if (!rowCount) throw new HttpError(404, "Regla no encontrada");
  return getRule(id);
}

export async function deleteRule(id: string): Promise<void> {
  const { rowCount } = await pool().query("delete from alert_rules where id = $1", [assertUuid(id)]);
  if (!rowCount) throw new HttpError(404, "Regla no encontrada");
}
