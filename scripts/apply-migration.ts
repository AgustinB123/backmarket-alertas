import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { getPool } from "../src/db.js";

/** Aplica UNA migración de db/migrations/ en una transacción, con la conexión directa (sin pooler). Solo tras confirmación del usuario. */
const file = process.argv[2];
const dir = resolve("db/migrations") + sep;
if (!file || !resolve(file).startsWith(dir) || !file.endsWith(".sql")) {
  console.error("Uso: npm run db:migrate -- db/migrations/<archivo>.sql");
  process.exitCode = 1;
} else {
  const sql = await readFile(resolve(file), "utf8");
  const pool = getPool({ unpooled: true });
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(sql);
    await client.query("commit");
    console.log(`Migración aplicada: ${file}`);
  } catch (e) {
    await client.query("rollback").catch(() => {});
    console.error("Error, rollback:", (e as Error).message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}
