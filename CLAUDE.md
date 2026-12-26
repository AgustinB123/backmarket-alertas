# CLAUDE.md — BackMarket Alertas

## Descripción del Proyecto

Aplicación web + worker de monitoreo de precios para `https://www.backmarket.com/en-us` con alertas por Telegram cada 1 hora.
El plan completo por fases está documentado en `PLAN.md`.

## Stack Técnico

- **Lenguaje principal:** TypeScript (Node.js v22+ en macOS).
- **Scraping (Fase 1 & Worker):** Playwright (`playwright` + `tsx` para ejecución directa).
- **Frontend (Fase 3):** React + TypeScript + Vite + Tailwind CSS v4 (Vercel).
- **Base de datos (Fase 2):** Neon (PostgreSQL 18) vía `pg` (`src/db.ts`). Proyecto `backmarket-alertas` (`dawn-lake-94131352`), rama `production`, enlazado con `neon init` (`neon.ts`, `.neon`). Credenciales en `.env.local` (`DATABASE_URL`, `DATABASE_URL_UNPOOLED`), ignorado por git. Esquema en `db/schema.sql` (reemplaza a `supabase/schema.sql`, que queda como referencia). `db/schema.sql` ya está aplicado en `production` (2026-12-09; tablas `alert_rules`, `listings`, `alert_logs`; se reaplica con `npm run db:apply`, idempotente, vía `DATABASE_URL_UNPOOLED`). **No aplicar SQL nuevo ni cambios de esquema a Neon sin confirmación explícita del usuario.** Chequeo de solo lectura: `npm run db:check`.
- **Notificaciones (Fase 4):** Telegram Bot API.
- **Automatización (Fase 5):** GitHub Actions (`cron: '0 * * * *'`).

## Estado actual

- **Fase 1 (PoC del scraper): COMPLETADA y validada** — 136 listings reales ($679–$3,899 USD). Detalle en `PLAN.md`. `scripts/poc-backmarket.ts` no se modifica salvo pedido explícito.
- **Auditoría 2026-12-24 (pedida por el usuario; ver `PLAN.md` §2.1):** el recorrido de variantes vive en `src/discovery.ts` (prioridad por RAM de las reglas, tope 150 solo de seguridad, alias de grados redirigidos, `truncated` + frontera reportados). La PoC informa `outcome` y guarda evidencia en `debug/`. El estado entre pasadas está en `MONITOR_STATE_DIR` (runner: `~/.backmarket-alertas/state`). Salud: `src/health.ts`, avisos 🩺 solo en modo real. Reglas con RAM/SSD mínima: términos `16GB+ RAM` / `512GB+ SSD`; los viejos siguen exactos. Diagnóstico: `npm run monitor:explain`. Pruebas offline: `npm run verify`.
- **Fase 3 (UI web): EN CURSO** — `web/` (React + Vite + Tailwind v4) y `server/` (API con `pg`). `npm run dev` levanta todo en http://127.0.0.1:5173. "Escanear ahora" lanza la PoC con Chrome visible. Las variantes cosméticas se muestran siempre con su `cosmetic_note`. Sigue pendiente el bot (Fase 4) y el cron (Fase 5).
- **Fase 2 (ya hecha):** esquema (Neon), normalización de specs (RAM/SSD/chip a partir de `pickers`), reglas de filtrado y lógica anti-spam.
- **Fase 4 (Telegram): COMPLETADA y validada en local** — `src/telegram.ts`, `src/alerts.ts`, `src/alertStore.ts`; migración `001_alert_logs_antispam.sql` aplicada en Neon. Validada con un escaneo real (anti-spam verificado, filas `sent` en `alert_logs`). El envío es **un resumen por regla activa en cada pasada** (pedido del usuario, 2026-12-17): novedades (🆕/📉) arriba y "siguen vigentes" abajo, o "Sin novedades" + lo vigente; sirve además de señal de que el monitor funciona. `alert_logs` solo decide qué es nuevo/baja. Sin tope por pasada. "Escanear ahora" (`server/scan.ts`) envía alertas REALES por Telegram: no ejecutar escaneos ni `telegram:test --send` sin avisar al usuario, y no aplicar más SQL sin su confirmación.
- **Fase 5 (automatización): COMPLETADA con runner self-hosted en la Mac.** Contexto histórico del plan: automatización cada hora y despliegue. Riesgo principal: Turnstile/Chrome visible con perfil persistente vs. runners sin pantalla (GitHub Actions); definir dónde corre el chequeo horario y extraer un worker sin UI antes de crear el workflow. Existe `.github/workflows/test-worker.yml` (solo `workflow_dispatch`, simulación por defecto) para diagnosticar Turnstile en GitHub Actions; el worker sin UI es `npm run monitor [-- --dry-run]`. El `schedule` horario (`7 * * * *`) ya está habilitado en el runner self-hosted; el envío real programado requiere la variable de repo `MONITOR_SEND_ALERTS=true` (por defecto simulación). Aviso de fallos por Telegram implementado (`notifyMonitorFailure`; solo en modo real; reintento = siguiente hora). Documentación de uso: `README.md`. Decisión: el workflow corre en `runs-on: [self-hosted, macOS]` en la Mac del usuario (sesión iniciada, sin suspensión, perfil `CHROME_PROFILE_DIR`); simular primero (`send_alerts=false`) antes de alertas reales; detalles en `PLAN.md`.
- Acceso a Back Market: solo funciona con Chrome real (`channel: "chrome"`), `headless: false` y perfil persistente `debug/chrome-profile`; el Chromium headless recibe 403 (Cloudflare Turnstile). El scheduler en runners sin pantalla es un riesgo abierto que debe probarse antes de la Fase 5.
- **Persistencia:** Neon guarda solo las reglas (`alert_rules`). Los listings/links NO se persisten: los resultados del escaneo viven en memoria del servidor (+ `debug/last-scan.json`, ignorado por git) y se evalúan contra las reglas actuales al consultarlos. La tabla `listings` está sin uso (no eliminarla sin confirmación). El anti-spam usa solo `alert_logs` (registro mínimo de notificaciones, sin `listing_id`); cualquier cambio de esquema requiere confirmación.
- Fuentes de datos: Algolia (semillas) y `/product-page/products/{uuid}/pickers` (listings por condición y variantes); el DOM es solo fallback no válido para listings.

## Reglas de Desarrollo

- Seguir el orden de fases definido en `PLAN.md`. Fases 1 a 5 completadas (la 3, UI, como MVP local); Fase 5 completada; el trabajo siguiente solo se hace cuando el usuario lo pida (p. ej. Vercel). `supabase/schema.sql` se mantiene en el repo como referencia (la base real es Neon: `db/schema.sql` + `db/migrations/`); no se aplica SQL a Neon sin confirmación explícita.
- **Variantes cosméticas especiales:** títulos como `"Ugly MacBook Pro (2021, M1 series) with sticker marks"` o `"MacBook Pro With sticker marks (2021) 14-inch - Apple M1 Pro ..."` suelen ser los más baratos (< $600–$700). **Nunca** descartarlos en el parser, la extracción de semillas/variantes ni el matcher por contener `Ugly` o `with sticker marks`; solo se excluyen si el usuario lo pide en `excluded_terms`. El normalizador debe extraer sus specs ignorando el prefijo/nota y exponer `cosmetic_note` para mostrarlo en la alerta de Telegram y en la tabla.
- Mantener el código modular, tipado en TypeScript estricto y sin dependencias innecesarias.
- Nunca hardcodear credenciales (`TELEGRAM_BOT_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, etc.); usar `.env` / `.env.local` y mantenerlos en `.gitignore`.
- En el scraper de Back Market (`https://www.backmarket.com/en-us`):
  - Priorizar la intercepción de respuestas JSON internas de búsqueda/API o el parseo limpio del DOM renderizado sobre selectores frágiles.
  - Guardar evidencia de debug (ej. screenshot o HTML en carpeta `debug/` ignorada por git) si ocurre un bloqueo 403, DataDome o captcha.
