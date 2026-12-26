import { checkDatabaseUrl, maskDbHost } from "../src/db.js";
import { healthSignature } from "../src/health.js";
import { readHealthSent, readLastPass, writeHealthSent } from "../src/monitorState.js";
import { missingTelegramVars, notifyMonitorFailure, notifyMonitorHealth, notifyMonitorHeartbeat } from "../src/telegram.js";
import { pool } from "../server/repo.js";
import { lastScanData, runScanPass } from "../server/scan.js";

/**
 * Worker sin UI: una pasada completa (escaneo → reglas de Neon → anti-spam → Telegram → salud).
 *   npm run monitor                              -> pasada real (envía alertas a Telegram)
 *   npm run monitor -- --dry-run                 -> pasada sin enviar ni registrar alertas (solo diagnóstico)
 *   npm run monitor -- --dry-run --explain 32gb  -> además, desglose de "por qué no se alertó" lo que coincida con el texto
 * Sale con código 1 si la pasada falla (bloqueo, HTTP 200 sin resultados, Telegram...), para que CI lo marque en rojo.
 * Las anomalías "blandas" (cobertura truncada, caída fuerte vs corridas previas...) salen en 0 con ::warning:: y, en modo real,
 * un aviso de salud por Telegram (sin repetir el mismo aviso más de una vez cada MONITOR_HEALTH_REPEAT_HOURS, 6 por defecto).
 * Variables: DATABASE_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (de .env.local o del entorno de CI), MONITOR_STATE_DIR.
 */
const dryRun = process.argv.includes("--dry-run") || process.env.MONITOR_DRY_RUN === "1";
const explainIdx = process.argv.indexOf("--explain");
const explainMatch = explainIdx >= 0 ? (process.argv[explainIdx + 1] && !process.argv[explainIdx + 1].startsWith("--") ? process.argv[explainIdx + 1] : "") : null;
process.env.MONITOR_VERBOSE ??= "1";
const inActions = process.env.GITHUB_ACTIONS === "true";

// Sello: permite saber en el log de Actions qué commit corrió (un "Re-run" repite el commit original).
console.log(`Código: commit ${process.env.GITHUB_SHA?.slice(0, 7) ?? "local"} · intento ${process.env.GITHUB_RUN_ATTEMPT ?? "-"} · Node ${process.version} (${process.arch})`);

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
// En modo real, si la pasada falla (Chrome cerrado/crasheado, Turnstile, Neon...) se avisa por Telegram. En simulación nunca se envía nada.
const reportFailure = async (reason: string) => {
  if (dryRun) return;
  const ok = await notifyMonitorFailure(maskDbHost(reason));
  console.error(ok ? "Aviso de fallo enviado por Telegram." : "No se pudo enviar el aviso de fallo por Telegram.");
};
let s: Awaited<ReturnType<typeof runScanPass>>;
try {
  s = await runScanPass({ dryRun });
} catch (e) {
  const msg = (e as Error).message;
  console.error(`\nLA PASADA FALLÓ (excepción): ${maskDbHost(msg)}`);
  await reportFailure(msg);
  await pool().end().catch(() => {});
  process.exit(1);
}
for (const step of s.steps) console.log(" ·", maskDbHost(step));
console.log(`Resultados que cumplen alguna regla: ${s.matched}`);
if (s.alerts) console.log(`Alertas: ${JSON.stringify({ ...s.alerts, error: s.alerts.error ? maskDbHost(s.alerts.error) : null })}`);
console.log(`Duración: ${Math.round((Date.now() - t0) / 1000)} s`);

// ---- Salud de la pasada ----
const soft = (s.health ?? []).filter((a) => a.severity === "soft");
for (const a of s.health ?? []) {
  const line = `${a.severity === "hard" ? "FALLO" : "Aviso de salud"}${a.query ? ` [${a.query}]` : ""}: ${a.message}`;
  console.log(inActions ? `::warning title=Monitor::${line}` : `⚠ ${line}`);
}
if (soft.length) {
  const sig = healthSignature(soft);
  const prev = readHealthSent();
  const repeatH = Number(process.env.MONITOR_HEALTH_REPEAT_HOURS) || 6;
  const due = !prev || prev.signature !== sig || Date.now() - Date.parse(prev.sentAt) > repeatH * 3_600_000;
  if (dryRun) console.log(`[SIMULACIÓN] aviso de salud${due ? "" : " (igual al último, no se repetiría)"}: no se envía a Telegram.`);
  else if (!due) console.log(`Aviso de salud igual al enviado ${prev?.sentAt}: no se repite (cada ${repeatH} h como máximo).`);
  else if (await notifyMonitorHealth(soft)) {
    writeHealthSent({ signature: sig, sentAt: new Date().toISOString() });
    console.log("Aviso de salud enviado por Telegram.");
  } else console.log("Aviso de salud no enviado (Telegram no configurado o falló).");
}

// ---- Diagnóstico opcional (--explain) ----
if (explainMatch != null) {
  const { explain } = await import("../src/explain.js");
  const { listRules } = await import("../server/repo.js");
  const { pgAlertStore } = await import("../src/alertStore.js");
  const data = lastScanData();
  const rules = (await listRules()).filter((r) => r.active);
  const store = pgAlertStore(pool());
  const ram = explainMatch.match(/^(\d+)\s*gb$/i);
  console.log(
    "\n" +
      (await explain({
        scans: data.cache,
        pocs: data.pocs as Record<string, unknown> as Record<string, any>,
        rules,
        lastNotified: (r, e) => store.lastNotifiedPrice(r, e),
        previous: readLastPass(),
        filter: ram ? { ramGb: Number(ram[1]) } : explainMatch ? { match: explainMatch } : {},
      })),
  );
}

await pool().end();
const digestErrors = s.alerts?.digestErrors ?? 0;
if (s.error) {
  console.error(`\nLA PASADA FALLÓ: ${maskDbHost(s.error)}`);
  await reportFailure(s.error);
  process.exitCode = 1;
} else if (s.alerts?.telegram === "error" || digestErrors > 0) {
  // También cuenta un resumen "sin novedades" que no se pudo enviar (antes quedaba en verde y hasta mandaba un latido falso).
  const why = s.alerts?.error ?? "error desconocido";
  console.error(`\nLas alertas fallaron (${digestErrors} resumen(es) no enviados): ${maskDbHost(why)}`);
  await reportFailure(`Las alertas fallaron (${digestErrors} resumen(es) no enviados): ${why}`);
  process.exitCode = 1;
} else if (!dryRun && !s.alerts?.digests && s.alerts?.telegram !== "no-configurado") {
  // Cada pasada ya manda un resumen por regla (con o sin novedades). Si no hubo ninguno (p. ej. sin reglas activas), un "latido"
  // confirma igual que el monitor funciona (MONITOR_HEARTBEAT=0 lo apaga).
  const ok = await notifyMonitorHeartbeat("No hay reglas activas: no hay nada que revisar.", Math.round((Date.now() - t0) / 1000));
  console.log(ok ? "Latido enviado por Telegram (sin novedades)." : "Latido no enviado.");
}
