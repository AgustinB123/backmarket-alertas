import pg from "pg";
import { cleanEnvValue } from "./env.js";

/**
 * Conexión a Neon (Postgres) con `pg`.
 * - Carga `.env.local` / `.env` si existen (en CI las variables vienen del entorno / GitHub Secrets).
 * - `DATABASE_URL` (pooled) para consultas normales; `DATABASE_URL_UNPOOLED` para migraciones/DDL.
 * Nunca imprimir la URL: contiene credenciales. Los errores nombran la variable y el problema, no el valor.
 */
export type DbVar = "DATABASE_URL" | "DATABASE_URL_UNPOOLED";

export interface DbUrlCheck {
  ok: boolean;
  url: string;
  /** Problema detectado (sin incluir el valor); null si ok. */
  problem: string | null;
  /** Limpiezas aplicadas al valor (comillas, prefijos...). */
  fixes: string[];
}

/** Limpia y valida una URL de Postgres. Si `pg` recibe un valor mal formado cae en host "base" (EAI_AGAIN base): se evita validando antes. */
export function checkDatabaseUrl(name: DbVar, raw = process.env[name]): DbUrlCheck {
  const { value, fixes } = cleanEnvValue(raw, name);
  const fail = (problem: string): DbUrlCheck => ({ ok: false, url: "", problem, fixes });
  if (!value) return fail(`${name} está vacía o no definida (en GitHub: crear el secreto con ese nombre exacto)`);
  if (!/^postgres(ql)?:\/\//i.test(value)) return fail(`${name} no empieza con postgresql:// (revisá que pegaste solo la URL de conexión)`);
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return fail(`${name} no es una URL válida (¿la contraseña tiene caracteres especiales sin codificar como @, / o #?)`);
  }
  if (!u.hostname.includes(".")) return fail(`${name} tiene un host inválido (debería ser tipo ep-xxxx.region.aws.neon.tech)`);
  if (!u.username || !u.password) return fail(`${name} no incluye usuario y contraseña`);
  if (u.pathname.length <= 1) return fail(`${name} no incluye el nombre de la base de datos`);
  return { ok: true, url: value, problem: null, fixes };
}

export function getPool(opts: { unpooled?: boolean } = {}): pg.Pool {
  const name: DbVar = opts.unpooled ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  const check = checkDatabaseUrl(name);
  if (!check.ok) throw new Error(`${check.problem}. Local: se genera con \`neon deploy\` en .env.local.`);
  return new pg.Pool({ connectionString: check.url, max: 3, connectionTimeoutMillis: 10_000 });
}
