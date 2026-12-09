import pg from "pg";
import { getPool } from "../src/db.js";
import type { AlertRule, ListingRow, RuleRow } from "../src/types.js";
import { HttpError } from "./http.js";

const g = globalThis as unknown as { __bmPool?: pg.Pool };
export const pool = (): pg.Pool => (g.__bmPool ??= getPool());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertUuid(id: string): string {
  if (!UUID.test(id)) throw new HttpError(400, "id inválido");
  return id;
}

/** Valida y normaliza el cuerpo de una regla (nunca confiar en el cliente). */
export function parseRuleInput(body: unknown): Omit<AlertRule, "id"> {
  const b = (body ?? {}) as Record<string, unknown>;
  const search_query = typeof b.search_query === "string" ? b.search_query.trim().replace(/\s+/g, " ") : "";
  if (search_query.length < 2 || search_query.length > 120) throw new HttpError(400, "search_query debe tener entre 2 y 120 caracteres");
  const terms = (v: unknown, name: string): string[] => {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > 30 || v.some((x) => typeof x !== "string" || x.length > 60)) throw new HttpError(400, `${name} inválido`);
    return [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))];
  };
  const max_price_usd = Number(b.max_price_usd);
  if (!Number.isFinite(max_price_usd) || max_price_usd <= 0 || max_price_usd > 100_000) throw new HttpError(400, "max_price_usd debe ser un número entre 0 y 100000");
  return {
    search_query,
    required_terms: terms(b.required_terms, "required_terms"),
    excluded_terms: terms(b.excluded_terms, "excluded_terms"),
    max_price_usd: Math.round(max_price_usd * 100) / 100,
    active: b.active === undefined ? true : b.active === true,
  };
}

const RULE_COLS = `r.id, r.search_query, r.required_terms, r.excluded_terms, r.max_price_usd::float8 as max_price_usd, r.active, r.created_at,
  (select count(*)::int from listings l where l.rule_id = r.id) as listing_count,
  (select count(*)::int from listings l where l.rule_id = r.id and l.price_usd <= r.max_price_usd) as under_count`;

export async function listRules(): Promise<RuleRow[]> {
  return (await pool().query(`select ${RULE_COLS} from alert_rules r order by r.created_at desc`)).rows;
}

export async function createRule(input: Omit<AlertRule, "id">): Promise<RuleRow> {
  const { rows } = await pool().query(
    "insert into alert_rules (search_query, required_terms, excluded_terms, max_price_usd, active) values ($1,$2,$3,$4,$5) returning id",
    [input.search_query, input.required_terms, input.excluded_terms, input.max_price_usd, input.active],
  );
  return getRule(rows[0].id);
}

export async function getRule(id: string): Promise<RuleRow> {
  const { rows } = await pool().query(`select ${RULE_COLS} from alert_rules r where r.id = $1`, [assertUuid(id)]);
  if (!rows[0]) throw new HttpError(404, "Regla no encontrada");
  return rows[0];
}

export async function updateRule(id: string, input: Omit<AlertRule, "id">): Promise<RuleRow> {
  const { rowCount } = await pool().query(
    "update alert_rules set search_query=$2, required_terms=$3, excluded_terms=$4, max_price_usd=$5, active=$6 where id=$1",
    [assertUuid(id), input.search_query, input.required_terms, input.excluded_terms, input.max_price_usd, input.active],
  );
  if (!rowCount) throw new HttpError(404, "Regla no encontrada");
  return getRule(id);
}

export async function deleteRule(id: string): Promise<void> {
  const { rowCount } = await pool().query("delete from alert_rules where id = $1", [assertUuid(id)]);
  if (!rowCount) throw new HttpError(404, "Regla no encontrada");
}

export async function listListings(opts: { ruleId?: string; onlyUnder?: boolean }): Promise<ListingRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.ruleId) {
    params.push(assertUuid(opts.ruleId));
    where.push(`l.rule_id = $${params.length}`);
  }
  if (opts.onlyUnder) where.push("l.price_usd <= r.max_price_usd");
  const { rows } = await pool().query(
    `select l.id, l.rule_id, r.search_query, r.max_price_usd::float8 as max_price_usd, l.title, l.price_usd::float8 as price_usd,
            l.condition, l.url, l.ram_gb, l.storage_gb, l.chip, l.screen_inch::float8 as screen_inch, l.cosmetic_note,
            l.last_notified_price_usd::float8 as last_notified_price_usd, l.first_seen_at, l.last_seen_at
       from listings l join alert_rules r on r.id = l.rule_id
      ${where.length ? "where " + where.join(" and ") : ""}
      order by l.price_usd asc, l.last_seen_at desc
      limit 500`,
    params,
  );
  return rows;
}
