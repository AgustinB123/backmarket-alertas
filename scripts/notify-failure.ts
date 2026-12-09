import "../src/env.js";
import { notifyMonitorFailure } from "../src/telegram.js";

/** Avisa por Telegram de un fallo ocurrido ANTES de que el monitor arranque (npm ci, Chrome ausente, secretos). Uso en el workflow. */
const ok = await notifyMonitorFailure(process.argv[2] ?? "Falló un paso previo al monitor (instalación, Chrome o secretos).");
console.log(ok ? "Aviso enviado por Telegram." : "No se envió el aviso (faltan credenciales de Telegram o falló el envío).");
