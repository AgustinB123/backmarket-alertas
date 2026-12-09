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
- **Fase 3 (UI web): EN CURSO** — `web/` (React + Vite + Tailwind v4) y `server/` (API con `pg`). `npm run dev` levanta todo en http://127.0.0.1:5173. "Escanear ahora" lanza la PoC con Chrome visible. Las variantes cosméticas se muestran siempre con su `cosmetic_note`. Sigue pendiente el bot (Fase 4) y el cron (Fase 5).
- **Fase 2 (ya hecha):** — esquema Supabase, normalización de specs (RAM/SSD/chip a partir de `pickers`), reglas de filtrado y lógica anti-spam.
- **No tocar todavía** el bot (Fase 4) ni el cron/GitHub Actions (Fase 5).
- Acceso a Back Market: solo funciona con Chrome real (`channel: "chrome"`), `headless: false` y perfil persistente `debug/chrome-profile`; el Chromium headless recibe 403 (Cloudflare Turnstile). El scheduler en runners sin pantalla es un riesgo abierto que debe probarse antes de la Fase 5.
- Fuentes de datos: Algolia (semillas) y `/product-page/products/{uuid}/pickers` (listings por condición y variantes); el DOM es solo fallback no válido para listings.

## Reglas de Desarrollo

- Seguir el orden de fases definido en `PLAN.md`. Trabajo actual: Fase 3 (UI web); Fases 1 y 2 completadas. UI (Fase 3) en curso; nada de bot (Fase 4) ni cron (Fase 5) hasta pedido explícito. `supabase/schema.sql` se mantiene en el repo pero no se aplica a un proyecto Supabase sin confirmación.
- **Variantes cosméticas especiales:** títulos como `"Ugly MacBook Pro (2021, M1 series) with sticker marks"` o `"MacBook Pro With sticker marks (2021) 14-inch - Apple M1 Pro ..."` suelen ser los más baratos (< $600–$700). **Nunca** descartarlos en el parser, la extracción de semillas/variantes ni el matcher por contener `Ugly` o `with sticker marks`; solo se excluyen si el usuario lo pide en `excluded_terms`. El normalizador debe extraer sus specs ignorando el prefijo/nota y exponer `cosmetic_note` para mostrarlo en la alerta de Telegram y en la tabla.
- Mantener el código modular, tipado en TypeScript estricto y sin dependencias innecesarias.
- Nunca hardcodear credenciales (`TELEGRAM_BOT_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, etc.); usar `.env` / `.env.local` y mantenerlos en `.gitignore`.
- En el scraper de Back Market (`https://www.backmarket.com/en-us`):
  - Priorizar la intercepción de respuestas JSON internas de búsqueda/API o el parseo limpio del DOM renderizado sobre selectores frágiles.
  - Guardar evidencia de debug (ej. screenshot o HTML en carpeta `debug/` ignorada por git) si ocurre un bloqueo 403, DataDome o captcha.
