import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

export async function readJson(req: IncomingMessage, limit = 100_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, "Cuerpo demasiado grande");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "JSON inválido");
  }
}

/**
 * Defensa básica contra CSRF desde otras páginas: las mutaciones exigen `application/json`
 * (fuerza preflight CORS, que este servidor no concede) y, si hay Origin, que coincida con el Host.
 */
export function assertSameOriginJson(req: IncomingMessage): void {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "Content-Type debe ser application/json");
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, "Origen no permitido");
}
