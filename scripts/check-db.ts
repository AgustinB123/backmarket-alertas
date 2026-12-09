import { getPool } from "../src/db.js";

// Chequeo de SOLO LECTURA: no crea ni modifica nada.
const pool = getPool();
try {
  const t0 = Date.now();
  const info = await pool.query("select version() as version, current_database() as db, current_user as usr, now() as now");
  const ms = Date.now() - t0;
  const tables = await pool.query(
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1",
  );
  const r = info.rows[0];
  console.log(`Conexión OK en ${ms} ms`);
  console.log(`  versión : ${String(r.version).split(" on ")[0]}`);
  console.log(`  base    : ${r.db} (usuario ${r.usr})`);
  console.log(`  tablas en public: ${tables.rowCount === 0 ? "ninguna (esquema sin aplicar)" : tables.rows.map((x) => x.table_name).join(", ")}`);
  const expected = ["alert_rules", "listings", "alert_logs"];
  const have = new Set(tables.rows.map((x) => x.table_name));
  const missing = expected.filter((t) => !have.has(t));
  if (have.size > 0) {
    console.log(`  tablas esperadas: ${missing.length ? "FALTAN " + missing.join(", ") : "alert_rules, listings, alert_logs OK"}`);
    const cols = await pool.query("select column_name from information_schema.columns where table_schema='public' and table_name='listings'");
    console.log(`  listings.cosmetic_note: ${cols.rows.some((c) => c.column_name === "cosmetic_note") ? "OK" : "FALTA"} (${cols.rowCount} columnas)`);
    const logCols = new Set((await pool.query("select column_name from information_schema.columns where table_schema='public' and table_name='alert_logs'")).rows.map((c) => c.column_name));
    const need = ["external_id", "title", "url", "condition", "cosmetic_note", "price_usd", "max_price_usd", "status", "sent_at"];
    const lacking = need.filter((c) => !logCols.has(c));
    console.log(`  alert_logs: ${lacking.length ? "FALTAN columnas " + lacking.join(", ") + " (aplicar db/migrations/001)" : "columnas anti-spam OK"}; listing_id ${logCols.has("listing_id") ? "AÚN EXISTE" : "eliminada"}`);
    const idx = (await pool.query("select indexname from pg_indexes where tablename='alert_logs' and indexname='alert_logs_antispam_idx'")).rowCount;
    console.log(`  índice alert_logs_antispam_idx: ${idx ? "OK" : "FALTA"}`);
    for (const t of expected.filter((t) => have.has(t))) {
      const n = await pool.query(`select count(*)::int as n from ${t}`);
      console.log(`  filas en ${t}: ${n.rows[0].n}`);
    }
    if (missing.length) process.exitCode = 1;
  }
} catch (e) {
  console.error("Fallo la conexión:", (e as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
