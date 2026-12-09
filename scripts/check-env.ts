import { lookup } from "node:dns/promises";
import { checkDatabaseUrl, databaseHost, getPool, maskDbHost, type DbVar } from "../src/db.js";
import { loadedEnvFiles, cleanEnvValue } from "../src/env.js";

/**
 * Verifica las variables de entorno SIN imprimir valores: nombre, estado y qué se limpió.
 *   npm run env:check                    -> base de datos (+ Telegram informativo) y un `select 1` a Neon
 *   REQUIRE_TELEGRAM=1 npm run env:check -> además exige TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID válidos
 * Úsalo al inicio de un workflow: falla en segundos si un secreto falta o está mal pegado.
 */
const requireTelegram = process.env.REQUIRE_TELEGRAM === "1";
let failed = false;
const line = (ok: boolean, msg: string) => console.log(`${ok ? "✔" : "✘"} ${msg}`);

console.log(`Código: commit ${process.env.GITHUB_SHA?.slice(0, 7) ?? "local"} · intento ${process.env.GITHUB_RUN_ATTEMPT ?? "-"} · Node ${process.version}`);
console.log(`Archivos de entorno leídos: ${loadedEnvFiles.join(", ") || "ninguno (se usan solo variables del entorno)"}`);

for (const name of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"] as DbVar[]) {
  const c = checkDatabaseUrl(name);
  if (c.ok) line(true, `${name}: formato válido${c.fixes.length ? ` (se limpió: ${c.fixes.join(", ")}; conviene volver a pegar el secreto sin eso)` : ""}`);
  else {
    line(false, c.problem!);
    failed = true;
  }
}

const tg: [string, RegExp, string][] = [
  ["TELEGRAM_BOT_TOKEN", /^\d{6,}:[\w-]{30,}$/, "debería verse como 123456789:AA... (el token de @BotFather)"],
  ["TELEGRAM_CHAT_ID", /^(-?\d+|@\w+)$/, "debería ser un número (o @canal)"],
];
for (const [name, re, hint] of tg) {
  const { value, fixes } = cleanEnvValue(process.env[name], name);
  const ok = re.test(value);
  const msg = !value ? `${name}: vacía o no definida` : ok ? `${name}: formato válido${fixes.length ? ` (se limpió: ${fixes.join(", ")})` : ""}` : `${name}: formato inesperado (${hint})`;
  if (ok) line(true, msg);
  else if (requireTelegram) {
    line(false, msg);
    failed = true;
  } else console.log(`• ${msg} — no requerida en simulación`);
}

if (!failed) {
  // DNS primero: distingue "el host no resuelve en este runner" de "la configuración está mal".
  const host = databaseHost()!;
  const region = host.match(/\.([a-z]{2}-[a-z]+-\d)\./)?.[1] ?? "?";
  try {
    const { address } = await lookup(host);
    line(true, `DNS del host de Neon resuelve (${host.length} caracteres, región ${region}, ${address.includes(":") ? "IPv6" : "IPv4"})`);
  } catch (e) {
    line(false, `DNS: el host de Neon (${host.length} caracteres, región ${region}) no resuelve desde este equipo: ${(e as NodeJS.ErrnoException).code}`);
    failed = true;
  }
}

if (!failed) {
  const pool = getPool();
  try {
    const t0 = Date.now();
    await pool.query("select 1");
    line(true, `Conexión a Neon OK (${Date.now() - t0} ms)`);
  } catch (e) {
    line(false, `No se pudo conectar a Neon: ${maskDbHost((e as Error).message)}`);
    failed = true;
  } finally {
    await pool.end();
  }
}
process.exitCode = failed ? 1 : 0;
