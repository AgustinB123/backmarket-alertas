import pg from "pg";
import { cleanEnvValue } from "./env.js";

/**
 * Conexión a Neon (Postgres) con `pg`.
 * - Carga `.env.local` / `.env` si existen (en CI las variables vienen del entorno / GitHub Secrets).
 * - `DATABASE_URL` (pooled) para consultas normales; `DATABASE_URL_UNPOOLED` para migraciones/DDL.
 * Nunca imprimir la URL: contiene credenciales. Los errores nombran la variable y el problema, no el valor.
 *
 * Importante: `pg` interpreta cualquier valor que no sea una URL absoluta como relativo a "postgres://base" y termina
 * resolviendo el host literal "base" (`getaddrinfo EAI_AGAIN base`). Por eso se valida la URL acá y el Pool se crea con
 * campos explícitos (host, puerto, usuario, contraseña, base), sin pasar por el parser de `pg`.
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

/** Limpia y valida una URL de Postgres. */
export function checkDatabaseUrl(name: DbVar, raw = process.env[name]): DbUrlCheck {
  const { value, fixes } = cleanEnvValue(raw, name);
  const fail = (problem: string): DbUrlCheck => ({ ok: false, url: "", problem, fixes });
  if (!value) return fail(`${name} está vacía o no definida (en GitHub: el secreto debe llamarse exactamente así y estar en Repository secrets)`);
  if (/[\s'"“”‘’]/.test(value)) return fail(`${name} contiene espacios, saltos de línea o comillas dentro del valor (¿pegaste más de una variable, o el archivo .env completo? debe ser solo la URL postgresql://…)`);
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

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // p. ej. una contraseña con un '%' literal
  }
};

/** Campos de conexión derivados de una URL ya validada. */
export function connectionFields(url: string): pg.PoolConfig {
  const u = new URL(url);
  const sslmode = u.searchParams.get("sslmode");
  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : 5432,
    user: safeDecode(u.username),
    password: safeDecode(u.password),
    database: safeDecode(u.pathname.slice(1)),
    ssl: sslmode === "disable" ? false : true, // Neon exige TLS
  };
}

/** Host de la base (para diagnóstico de DNS). No es un secreto, pero tampoco se imprime en logs públicos. */
export function databaseHost(name: DbVar = "DATABASE_URL"): string | null {
  const c = checkDatabaseUrl(name);
  return c.ok ? new URL(c.url).hostname : null;
}

/** Reemplaza el host de la base en un texto (los logs de un repo público no deberían exponer el endpoint de Neon). */
export function maskDbHost(text: string): string {
  let out = text;
  for (const n of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"] as DbVar[]) {
    const h = databaseHost(n);
    if (h) out = out.split(h).join("<host-neon>");
  }
  return out;
}

export function getPool(opts: { unpooled?: boolean } = {}): pg.Pool {
  const name: DbVar = opts.unpooled ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  const check = checkDatabaseUrl(name);
  if (!check.ok) throw new Error(`${check.problem}. Local: se genera con \`neon deploy\` en .env.local.`);
  return new pg.Pool({ ...connectionFields(check.url), max: 3, connectionTimeoutMillis: 10_000 });
}
