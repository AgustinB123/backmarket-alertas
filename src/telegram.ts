import { cleanEnvValue } from "./env.js";
import type { Digest } from "./alerts.js";
import type { ListingRow } from "./types.js";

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

/**
 * Resumen de UNA regla: todo lo que hoy cumple, con links. Si no entra en un mensaje (límite de Telegram) se parte en varios,
 * cada uno con su encabezado. Marca 🆕 lo nuevo y 📉 las bajas de precio; las variantes cosméticas siempre se destacan.
 */
export function formatDigest(d: Digest): string[] {
  const n = d.entries.length;
  const newCount = d.entries.filter((e) => e.changed && e.previousPriceUsd == null).length;
  const dropCount = d.entries.filter((e) => e.changed && e.previousPriceUsd != null).length;
  const news = [newCount ? `${newCount} nueva${newCount > 1 ? "s" : ""}` : null, dropCount ? `${dropCount} con baja de precio` : null].filter(Boolean).join(" · ");
  const blocks = d.entries.map((e, i) => {
    const l = e.listing;
    const tag = !e.changed ? "" : e.previousPriceUsd != null ? "📉 " : "🆕 ";
    const title = SAFE_URL.test(l.url) ? `<a href="${esc(l.url)}">${esc(l.title)}</a>` : esc(l.title);
    const meta = [l.condition ? esc(l.condition) : null, specsOf(l).length ? esc(specsOf(l).join(" · ")) : null].filter(Boolean).join(" · ");
    return [
      `${i + 1}. ${tag}${title}`,
      `    💵 <b>${usd(l.price_usd)}</b>` + (e.previousPriceUsd != null ? ` (antes ${usd(e.previousPriceUsd)}, −${usd(e.previousPriceUsd - l.price_usd)})` : ""),
      meta ? `    🏷 ${meta}` : null,
      l.cosmetic_note ? `    ⚠️ <b>Variante cosmética: ${esc(l.cosmetic_note)}</b>` : null,
    ].filter((x) => x !== null).join("\n");
  });
  const header = (part: number, parts: number) =>
    `🔔 <b>Regla: ${esc(d.searchQuery)}</b> (hasta ${usd(d.maxPriceUsd)})${parts > 1 ? ` · parte ${part}/${parts}` : ""}\n` +
    `${n} resultado${n > 1 ? "s" : ""} bajo tu límite${news ? ` — ${news}` : ""}\n`;
  // Reparto en mensajes de <= MAX_LEN caracteres (reservando espacio para el encabezado).
  const room = MAX_LEN - 200;
  const chunks: string[][] = [[]];
  let size = 0;
  for (const b of blocks) {
    if (size + b.length + 2 > room && chunks[chunks.length - 1].length) { chunks.push([]); size = 0; }
    chunks[chunks.length - 1].push(b);
    size += b.length + 2;
  }
  return chunks.map((c, i) => (header(i + 1, chunks.length) + "\n" + c.join("\n\n")).slice(0, MAX_LEN));
}

async function call<T>(cfg: TelegramConfig, method: string, body?: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}/bot${cfg.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    // No se reenvía el mensaje original: podría incluir la URL con el token.
    throw new Error(`No se pudo contactar a Telegram (${(e as Error).name})`);
  }
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!res.ok || !json.ok) throw new Error(`Telegram respondió ${res.status}: ${json.description ?? "error desconocido"}`);
  return json.result as T;
}

/** Verifica el token sin enviar ningún mensaje. */
export const getMe = (cfg: TelegramConfig) => call<{ username: string; first_name: string }>(cfg, "getMe");

export const sendTelegramMessage = (cfg: TelegramConfig, html: string) =>
  call<{ message_id: number }>(cfg, "sendMessage", { chat_id: cfg.chatId, text: html.slice(0, MAX_LEN), parse_mode: "HTML", link_preview_options: { is_disabled: true } });

/**
 * Aviso de que el monitor no pudo correr (Chrome se cerró, Turnstile, Neon caído...). Nunca lanza: si Telegram falla solo lo informa.
 * `detail` se recorta y se escapa; el llamador debe haber enmascarado ya cualquier host de base de datos.
 */
export async function notifyMonitorFailure(detail: string, retryNote = "Se reintentará automáticamente en la próxima hora."): Promise<boolean> {
  const cfg = telegramConfig();
  if (!cfg) return false;
  const run = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `\n<a href="${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}">Ver corrida en GitHub Actions</a>`
    : "";
  const text = `⚠️ <b>BackMarket Alertas: la pasada no pudo completarse</b>\n<i>${esc(detail.replace(/\s+/g, " ").slice(0, 400))}</i>\n${retryNote}${run}`;
  try {
    await sendTelegramMessage(cfg, text);
    return true;
  } catch (e) {
    console.error(`No se pudo avisar el fallo por Telegram: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}
