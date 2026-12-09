import type { AlertStore } from "./alerts.js";
import { getPool } from "./db.js";

/**
 * Registro anti-spam en Neon (`alert_logs`). REQUIERE aplicar antes db/migrations/001_alert_logs_antispam.sql
 * (columnas external_id, title, url, condition, cosmetic_note).
 */
export function pgAlertStore(pool = getPool()): AlertStore {
  return {
    async lastNotifiedPrice(ruleId, externalId) {
      const { rows } = await pool.query(
        "select price_usd::float8 as p from alert_logs where rule_id = $1 and external_id = $2 and status = 'sent' order by sent_at desc limit 1",
        [ruleId, externalId],
      );
      return rows[0]?.p ?? null;
    },
    async record(e) {
      await pool.query(
        `insert into alert_logs (rule_id, external_id, title, url, condition, cosmetic_note, price_usd, max_price_usd, status, error)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [e.rule_id, e.external_id, e.title, e.url, e.condition, e.cosmetic_note, e.price_usd, e.max_price_usd, e.status, e.error ?? null],
      );
    },
  };
}

/** Store en memoria para pruebas y simulaciones (no toca la base). */
export function memoryAlertStore(): AlertStore & { log: import("./types.js").AlertLogEntry[] } {
  const log: import("./types.js").AlertLogEntry[] = [];
  return {
    log,
    async lastNotifiedPrice(ruleId, externalId) {
      const last = [...log].reverse().find((x) => x.rule_id === ruleId && x.external_id === externalId && x.status === "sent");
      return last?.price_usd ?? null;
    },
    async record(e) {
      log.push(e);
    },
  };
}
