import { checkDatabaseUrl, maskDbHost } from "../src/db.js";
import { missingTelegramVars } from "../src/telegram.js";
import { pool } from "../server/repo.js";
import { runScanPass } from "../server/scan.js";

/**
 * Worker sin UI: una pasada completa (escaneo → reglas de Neon → anti-spam → Telegram).
 *   npm run monitor                 -> pasada real (envía alertas a Telegram)
 *   npm run monitor -- --dry-run    -> pasada sin enviar ni registrar alertas (solo diagnóstico)
 * Sale con código 1 si la pasada falla (p. ej. Back Market bloqueó con Turnstile), para que CI lo marque en rojo.
 * Variables: DATABASE_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (de .env.local o del entorno de CI).
 */
const dryRun = process.argv.includes("--dry-run") || process.env.MONITOR_DRY_RUN === "1";
process.env.MONITOR_VERBOSE ??= "1";

// Sello: permite saber en el log de Actions qué commit corrió (un "Re-run" repite el commit original).
console.log(`Código: commit ${process.env.GITHUB_SHA?.slice(0, 7) ?? "local"} · intento ${process.env.GITHUB_RUN_ATTEMPT ?? "-"} · Node ${process.version}`);

// Preflight: validar la configuración ANTES de abrir Chrome. Nunca se imprimen valores.
const db = checkDatabaseUrl("DATABASE_URL");
if (!db.ok) {
  console.error(`Configuración inválida: ${db.problem}`);
  process.exit(1);
}
if (db.fixes.length) console.log(`Aviso: DATABASE_URL traía ${db.fixes.join(", ")}; se limpió automáticamente (conviene corregir el secreto).`);
if (!dryRun && missingTelegramVars().length) {
  console.error(`Configuración inválida: faltan ${missingTelegramVars().join(", ")} (necesarias para enviar alertas; usá --dry-run para simular).`);
  process.exit(1);
}

console.log(`Inicio de pasada ${dryRun ? "(SIMULACIÓN: no se envía a Telegram)" : "(REAL: puede enviar alertas a Telegram)"}`);
const t0 = Date.now();
const s = await runScanPass({ dryRun });
for (const step of s.steps) console.log(" ·", maskDbHost(step));
console.log(`Resultados que cumplen alguna regla: ${s.matched}`);
if (s.alerts) console.log(`Alertas: ${JSON.stringify({ ...s.alerts, error: s.alerts.error ? "(ver arriba)" : null })}`);
console.log(`Duración: ${Math.round((Date.now() - t0) / 1000)} s`);

await pool().end();
if (s.error) {
  console.error(`\nLA PASADA FALLÓ: ${maskDbHost(s.error)}`);
  process.exitCode = 1;
} else if (s.alerts?.telegram === "error") {
  console.error(`\nLas alertas fallaron: ${maskDbHost(s.alerts.error ?? "")}`);
  process.exitCode = 1;
}
