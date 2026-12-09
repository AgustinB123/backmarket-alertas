import pg from "pg";
import "./env.js";

/**
 * Conexión a Neon (Postgres) con `pg`.
 * - Carga `.env.local` / `.env` si existen (en CI las variables vienen del entorno).
 * - `DATABASE_URL` (pooled) para consultas normales; `DATABASE_URL_UNPOOLED` para migraciones/DDL.
 * Nunca imprimir la URL: contiene credenciales.
 */
export function getPool(opts: { unpooled?: boolean } = {}): pg.Pool {
  const url = opts.unpooled ? process.env.DATABASE_URL_UNPOOLED : process.env.DATABASE_URL;
  if (!url) throw new Error(`Falta ${opts.unpooled ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL"} (ver .env.local; se genera con \`neon deploy\`).`);
  return new pg.Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 10_000 });
}
