import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, assertSameOriginJson, readJson, send } from "./http.js";
import { createRule, deleteRule, getRule, listRules, parseRuleInput, updateRule } from "./repo.js";
import { getListings, scanStatus, startScan, withCounts } from "./scan.js";

/**
 * Router de la API (/api/*). Se monta como middleware de Vite en desarrollo.
 * Neon guarda solo las reglas; /api/listings devuelve los resultados del último escaneo (en memoria), evaluados contra las reglas actuales.
 */
export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "");
    const method = req.method ?? "GET";
    if (method !== "GET") assertSameOriginJson(req);

    if (path === "/api/rules" && method === "GET") return send(res, 200, withCounts(await listRules()));
    if (path === "/api/rules" && method === "POST") return send(res, 201, withCounts([await createRule(parseRuleInput(await readJson(req), { creating: true }))])[0]);

    const m = path.match(/^\/api\/rules\/([^/]+)$/);
    if (m && method === "PUT") return send(res, 200, withCounts([await updateRule(m[1], parseRuleInput(await readJson(req)))])[0]);
    if (m && method === "DELETE") return await deleteRule(m[1]), send(res, 200, { ok: true });

    if (path === "/api/listings" && method === "GET")
      return send(res, 200, getListings(await listRules(), { ruleId: url.searchParams.get("ruleId") || undefined, onlyUnder: url.searchParams.get("onlyUnder") === "1" }));

    if (path === "/api/scan" && method === "GET") return send(res, 200, scanStatus());
    if (path === "/api/scan" && method === "POST") return send(res, startScan() ? 202 : 409, scanStatus());

    throw new HttpError(404, "No encontrado");
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error("[api]", e);
    send(res, 500, { error: "Error interno" });
  }
}
