import { cleanEnvValue } from "./env.js";
import type { Digest } from "./alerts.js";
import type { Anomaly, ListingRow } from "./types.js";

/** Envío a Telegram (Bot API). Credenciales solo desde el entorno; el token nunca se imprime ni viaja en errores. */
const API = "https://api.telegram.org";
const MAX_LEN = 4096;

export interface TelegramConfig {
  token: string;
  chatId: string;
}

export function telegramConfig(): TelegramConfig | null {
  const token = cleanEnvValue(process.env.TELEGRAM_BOT_TOKEN, "TELEGRAM_BOT_TOKEN").value;
  const chatId = cleanEnvValue(process.env.TELEGRAM_CHAT_ID, "TELEGRAM_CHAT_ID").value;
  return token && chatId ? { token, chatId } : null;
}

export const missingTelegramVars = (): string[] =>
  ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"].filter((k) => !cleanEnvValue(process.env[k], k).value);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const SAFE_URL = /^https:\/\/www\.backmarket\.com\/en-us\/p\//;

export interface AlertMessageInput {
  listing: Pick<ListingRow, "title" | "price_usd" | "max_price_usd" | "condition" | "cosmetic_note" | "url" | "chip" | "ram_gb" | "storage_gb" | "screen_inch" | "search_query">;
  /** Último precio notificado de este artículo (si es una baja de precio). */
  previousPriceUsd?: number | null;
}

/** Texto HTML de una alerta. Las variantes cosméticas se muestran siempre, de forma destacada. */
export function formatAlert({ listing: l, previousPriceUsd }: AlertMessageInput): string {
  const under = l.max_price_usd - l.price_usd;
  const specs = [
    l.chip,
    l.ram_gb != null ? `${l.ram_gb} GB RAM` : null,
    l.storage_gb != null ? (l.storage_gb >= 1024 ? `${l.storage_gb / 1024} TB` : `${l.storage_gb} GB`) + " SSD" : null,
    l.screen_inch != null ? `${l.screen_inch}"` : null,
  ].filter(Boolean);
  const lines = [
    previousPriceUsd != null ? "📉 <b>Bajó de precio</b>" : "🔔 <b>Nueva oferta bajo tu límite</b>",
    "",
    `<b>${esc(l.title)}</b>`,
    "",
    `💵 <b>${usd(l.price_usd)}</b> · límite ${usd(l.max_price_usd)} (✓ ${usd(Math.max(under, 0))} bajo el límite)` +
      (previousPriceUsd != null ? `\n    antes: ${usd(previousPriceUsd)} (−${usd(previousPriceUsd - l.price_usd)})` : ""),
    l.condition ? `🏷 Condición: ${esc(l.condition)}` : null,
    l.cosmetic_note ? `⚠️ <b>Variante cosmética: ${esc(l.cosmetic_note)}</b>` : null,
    specs.length ? `⚙️ ${esc(specs.join(" · "))}` : null,
    `🔎 Regla: ${esc(l.search_query)}`,
    "",
    SAFE_URL.test(l.url) ? `🔗 <a href="${esc(l.url)}">Ver en Back Market</a>` : null,
  ];
  return lines.filter((x) => x !== null).join("\n").slice(0, MAX_LEN);
}

const specsOf = (l: Pick<ListingRow, "chip" | "ram_gb" | "storage_gb" | "screen_inch">) =>
  [
    l.chip,
    l.ram_gb != null ? `${l.ram_gb} GB RAM` : null,
    l.storage_gb != null ? (l.storage_gb >= 1024 ? `${l.storage_gb / 1024} TB` : `${l.storage_gb} GB`) + " SSD" : null,
    l.screen_inch != null ? `${l.screen_inch}"` : null,
  ].filter(Boolean) as string[];

const horaAR = () =>
  new Date().toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/Argentina/Buenos_Aires" });

/**
 * Resumen de UNA regla, enviado en cada pasada: arriba lo nuevo (🆕) y las bajas de precio (📉), abajo lo que sigue vigente
 * (ya avisado, mismo precio). Si no hay novedades lo dice, así cada mensaje confirma además que el monitor funciona.
 * Si no entra en un mensaje (límite de Telegram) se parte en varios, cada uno con su encabezado. Las variantes cosméticas
 * siempre se destacan.
 */
export function formatDigest(d: Digest): string[] {
  const n = d.entries.length;
  const fresh = d.entries.filter((e) => e.changed);
  const still = d.entries.filter((e) => !e.changed);
  const kindOf = (e: Digest["entries"][number]) => e.kind ?? (e.previousPriceUsd != null ? "drop" : "new");
  const newCount = fresh.filter((e) => kindOf(e) === "new").length;
  const dropCount = fresh.filter((e) => kindOf(e) === "drop").length;
  const backCount = fresh.filter((e) => kindOf(e) === "back").length;
  const block = (e: Digest["entries"][number], i: number) => {
    const l = e.listing;
    const tag = !e.changed ? "" : ({ new: "🆕 ", drop: "📉 ", back: "🔁 " } as const)[kindOf(e)];
    const title = SAFE_URL.test(l.url) ? `<a href="${esc(l.url)}">${esc(l.title)}</a>` : esc(l.title);
    const meta = [l.condition ? esc(l.condition) : null, specsOf(l).length ? esc(specsOf(l).join(" · ")) : null].filter(Boolean).join(" · ");
    return [
      `${i + 1}. ${tag}${title}`,
      `    💵 <b>${usd(l.price_usd)}</b>` + (e.previousPriceUsd != null ? ` (antes ${usd(e.previousPriceUsd)}, −${usd(e.previousPriceUsd - l.price_usd)})` : ""),
      meta ? `    🏷 ${meta}` : null,
      l.cosmetic_note ? `    ⚠️ <b>Variante cosmética: ${esc(l.cosmetic_note)}</b>` : null,
    ].filter((x) => x !== null).join("\n");
  };
  const news = [
    newCount ? `${newCount} nueva${newCount > 1 ? "s" : ""}` : null,
    dropCount ? `${dropCount} bajó de precio` : null,
    backCount ? `${backCount} volvió bajo tu límite` : null,
  ].filter(Boolean).join(" · ");
  const status = fresh.length
    ? `🔥 <b>¡Hay ofertas nuevas!</b> (${news})`
    : n
      ? `✅ <b>Sin novedades</b>: nada nuevo ni bajó de precio.`
      : `✅ <b>Sin novedades</b>: por ahora no hay nada bajo tu límite.`;
  // Bloques en orden: sección de novedades, luego la de vigentes (cada una con su título).
  const blocks: string[] = [];
  if (fresh.length) blocks.push("<b>Novedades:</b>", ...fresh.map(block));
  if (still.length)
    blocks.push(fresh.length ? `<b>También siguen vigentes (${still.length}):</b>` : `<b>Siguen vigentes (${still.length}):</b>`, ...still.map(block));
  const header = (part: number, parts: number) =>
    `🔔 <b>Regla: ${esc(d.searchQuery)}</b> (hasta ${usd(d.maxPriceUsd)})${parts > 1 ? ` · parte ${part}/${parts}` : ""}\n` +
    `🕐 Revisado ${horaAR()} · ${n} resultado${n === 1 ? "" : "s"} bajo tu límite\n` +
    (d.coverage ? `${esc(d.coverage)}\n` : "") +
    `${status}\n`;
  if (!blocks.length) return [header(1, 1)];
  // Reparto en mensajes de <= MAX_LEN caracteres, reservando el largo REAL del encabezado (con la línea de cobertura) + margen
  // para "parte N/M". Nunca se corta HTML a la mitad: un bloque más largo que el espacio (imposible en la práctica) se recorta
  // por texto plano.
  const room = MAX_LEN - header(99, 99).length - 2;
  const chunks: string[][] = [[]];
  let size = 0;
  for (const b of blocks) {
    if (size + b.length + 2 > room && chunks[chunks.length - 1].length) { chunks.push([]); size = 0; }
    chunks[chunks.length - 1].push(b);
    size += b.length + 2;
  }
  return chunks.map((c, i) => {
    const msg = header(i + 1, chunks.length) + "\n" + c.join("\n\n");
    return msg.length <= MAX_LEN ? msg : msg.replace(/<[^>]+>/g, "").slice(0, MAX_LEN);
  });
}

class RetryableError extends Error {}
const RETRY_DELAYS_MS = [3_000, 10_000, 30_000]; // cortes de red breves (p. ej. la Mac recién despertada) o 429/5xx

async function callOnce<T>(cfg: TelegramConfig, method: string, body?: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}/bot${cfg.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    // No se reenvía el mensaje original: podría incluir la URL con el token. El código de la causa (ENOTFOUND, ECONNRESET...) es seguro.
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    throw new RetryableError(`No se pudo contactar a Telegram (${(e as Error).name}${cause ? `: ${cause}` : ""})`);
  }
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } };
  if (!res.ok || !json.ok) {
    const msg = `Telegram respondió ${res.status}: ${json.description ?? "error desconocido"}`;
    throw res.status === 429 || res.status >= 500 ? new RetryableError(msg) : new Error(msg);
  }
  return json.result as T;
}

async function call<T>(cfg: TelegramConfig, method: string, body?: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce<T>(cfg, method, body);
    } catch (e) {
      if (!(e instanceof RetryableError) || attempt >= RETRY_DELAYS_MS.length) throw e;
      console.error(`${e.message}; reintento ${attempt + 1}/${RETRY_DELAYS_MS.length} en ${RETRY_DELAYS_MS[attempt] / 1000} s`);
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** Verifica el token sin enviar ningún mensaje. */
export const getMe = (cfg: TelegramConfig) => call<{ username: string; first_name: string }>(cfg, "getMe");

export const sendTelegramMessage = (cfg: TelegramConfig, html: string) =>
  call<{ message_id: number }>(cfg, "sendMessage", { chat_id: cfg.chatId, text: html.slice(0, MAX_LEN), parse_mode: "HTML", link_preview_options: { is_disabled: true } });

const runLink = () =>
  process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `\n<a href="${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}">Ver corrida en GitHub Actions</a>`
    : "";

/**
 * "Latido" para cuando la pasada corrió bien pero no hubo ningún resumen que mandar (p. ej. no hay reglas activas): confirma que
 * el monitor funciona. Nunca lanza. Se desactiva con MONITOR_HEARTBEAT=0.
 */
export async function notifyMonitorHeartbeat(detail: string, seconds: number): Promise<boolean> {
  const cfg = telegramConfig();
  if (!cfg || process.env.MONITOR_HEARTBEAT === "0") return false;
  const text = `✅ <b>BackMarket Alertas: pasada OK (${horaAR()})</b>\n${esc(detail)}\nDuración: ${seconds} s${runLink()}`;
  try {
    await sendTelegramMessage(cfg, text);
    return true;
  } catch (e) {
    console.error(`No se pudo enviar el latido por Telegram: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}

/**
 * Aviso de que el monitor no pudo correr (Chrome se cerró, Turnstile, Neon caído...). Nunca lanza: si Telegram falla solo lo informa.
 * `detail` se recorta y se escapa; el llamador debe haber enmascarado ya cualquier host de base de datos.
 */
export async function notifyMonitorFailure(detail: string, retryNote = "Se reintentará en la próxima pasada programada."): Promise<boolean> {
  const cfg = telegramConfig();
  if (!cfg) return false;
  const text = `⚠️ <b>BackMarket Alertas: la pasada no pudo completarse</b>\n<i>${esc(detail.replace(/\s+/g, " ").slice(0, 400))}</i>\n${retryNote}${runLink()}`;
  try {
    await sendTelegramMessage(cfg, text);
    return true;
  } catch (e) {
    console.error(`No se pudo avisar el fallo por Telegram: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}

/**
 * Aviso de salud: la pasada terminó pero algo indica que pudo perderse una oferta (cobertura truncada, caída fuerte vs corridas
 * previas, cambio de formato, horas sin pasadas). Solo lo llama el worker en modo REAL. Nunca lanza.
 */
export async function notifyMonitorHealth(anomalies: Anomaly[]): Promise<boolean> {
  const cfg = telegramConfig();
  if (!cfg || !anomalies.length) return false;
  const lines = anomalies.slice(0, 12).map((a) => `• ${a.query ? `<b>${esc(a.query)}</b>: ` : ""}${esc(a.message)}`);
  const text =
    `🩺 <b>BackMarket Alertas: aviso de salud (${horaAR()})</b>\nLa pasada terminó, pero:\n${lines.join("\n")}\n` +
    `<i>Diagnóstico: npm run monitor:explain -- --ram 32 --max-price 800</i>${runLink()}`;
  try {
    await sendTelegramMessage(cfg, text);
    return true;
  } catch (e) {
    console.error(`No se pudo enviar el aviso de salud por Telegram: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}
