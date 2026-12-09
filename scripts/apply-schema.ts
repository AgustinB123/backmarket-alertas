import { readFile } from "node:fs/promises";
import { getPool } from "../src/db.js";

// Aplica db/schema.sql (idempotente) en una transacción, usando la conexión directa (sin pooler).
const sql = await readFile("db/schema.sql", "utf8");
const pool = getPool({ unpooled: true });
const client = await pool.connect();
try {
  const { rows } = await client.query("select current_database() as db");
  console.log(`Aplicando db/schema.sql en "${rows[0].db}"...`);
  await client.query("begin");
  await client.query(sql);
  await client.query("commit");
  console.log("Esquema aplicado.");
} catch (e) {
  await client.query("rollback").catch(() => {});
  console.error("Error, se hizo rollback:", (e as Error).message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
