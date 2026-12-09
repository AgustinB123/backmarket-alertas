import { loadedEnvFiles } from "../src/env.js";
import { formatAlert, getMe, missingTelegramVars, sendTelegramMessage, telegramConfig } from "../src/telegram.js";

/**
 * Prueba de Telegram.
 *   npm run telegram:test            -> vista previa del formato + verifica el token (getMe). NO envía mensajes.
 *   npm run telegram:test -- --send  -> además envía UN mensaje de verificación al chat configurado.
 */
const send = process.argv.includes("--send");

const sample = formatAlert({
  listing: {
    title: "MacBook Pro With sticker marks (2021) 14-inch - Apple M1 Pro 8-core and 14-core GPU - 16GB RAM - SSD 512GB - Standard display",
    price_usd: 679,
    max_price_usd: 700,
    condition: "Fair",
    cosmetic_note: "with sticker marks",
    url: "https://www.backmarket.com/en-us/p/macbook-pro-14-space-gray-2021-512-ssd-m1-pro-8-core-14-core-gpu-16-standard-display/f54d5cc2-f32c-443f-a003-a103edcc9a80?l=12",
    chip: "M1 Pro",
    ram_gb: 16,
    storage_gb: 512,
    screen_inch: 14,
    search_query: "MacBook Pro M1 Pro",
  },
  previousPriceUsd: 719,
});
console.log("── Vista previa (HTML de Telegram) ──\n" + sample + "\n");

const missing = missingTelegramVars();
if (missing.length) {
  console.log(`Faltan variables de entorno: ${missing.join(", ")}.`);
  console.log(`Archivos de entorno leídos: ${loadedEnvFiles.join(", ") || "ninguno"}. Si ya las agregaste, guardá el archivo (Cmd+S) y verificá que sean líneas NOMBRE=valor.`);
  console.log("Creá el bot con @BotFather, escribile un mensaje y obtené tu chat id; luego agregalas a .env.local (ver .env.example).");
  process.exitCode = send ? 1 : 0;
} else {
  const cfg = telegramConfig()!;
  try {
    const me = await getMe(cfg);
    console.log(`Token válido: bot @${me.username}. (No se envió ningún mensaje.)`);
    if (send) {
      await sendTelegramMessage(cfg, "✅ <b>BackMarket Alertas</b>: prueba de conexión correcta.");
      console.log("Mensaje de verificación enviado al chat configurado.");
    } else console.log("Para enviar un mensaje de verificación: npm run telegram:test -- --send");
  } catch (e) {
    console.error("Error:", (e as Error).message);
    process.exitCode = 1;
  }
}
