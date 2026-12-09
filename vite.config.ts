import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * API en servidor (solo desarrollo local): monta `server/api.ts` como middleware bajo /api.
 * El código de `server/` y `src/db.ts` NUNCA se importa desde `web/`, así que DATABASE_URL
 * no entra al bundle del cliente (y Vite solo expone variables con prefijo VITE_).
 */
function apiPlugin(): Plugin {
  return {
    name: "backmarket-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith("/api/")) return next();
        try {
          const mod = await server.ssrLoadModule("/server/api.ts");
          await mod.handle(req, res);
        } catch (e) {
          console.error("[api]", e);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
          }
          res.end(JSON.stringify({ error: "Error interno" }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), apiPlugin()],
  server: { host: "127.0.0.1", port: 5173, watch: { ignored: ["**/debug/**", "**/.env*"] } },
});
