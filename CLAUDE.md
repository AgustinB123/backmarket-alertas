# CLAUDE.md — BackMarket Alertas

## Descripción del Proyecto

Aplicación web + worker de monitoreo de precios para `https://www.backmarket.com/en-us` con alertas por Telegram cada 1 hora.
El plan completo por fases está documentado en `PLAN.md`.

## Stack Técnico

- **Lenguaje principal:** TypeScript (Node.js v22+ en macOS).
- **Scraping (Fase 1 & Worker):** Playwright (`playwright` + `tsx` para ejecución directa).
- **Frontend (Fase 3):** React + TypeScript + Vite + Tailwind CSS v4 (Vercel).
- **Base de datos (Fase 2):** Supabase (PostgreSQL).
- **Notificaciones (Fase 4):** Telegram Bot API.
- **Automatización (Fase 5):** GitHub Actions (`cron: '0 * * * *'`).

## Estado actual

- **Fase 1 (PoC del scraper): COMPLETADA y validada** — 136 listings reales ($679–$3,899 USD). Detalle en `PLAN.md`. `scripts/poc-backmarket.ts` no se modifica salvo pedido explícito.
- **Próximo trabajo: Fase 2** — esquema Supabase, normalización de specs (RAM/SSD/chip a partir de `pickers`), reglas de filtrado y lógica anti-spam.
- **No tocar todavía** la UI (Fase 3), el bot (Fase 4) ni el cron/GitHub Actions (Fase 5).
- Acceso a Back Market: solo funciona con Chrome real (`channel: "chrome"`), `headless: false` y perfil persistente `debug/chrome-profile`; el Chromium headless recibe 403 (Cloudflare Turnstile). El scheduler en runners sin pantalla es un riesgo abierto que debe probarse antes de la Fase 5.
- Fuentes de datos: Algolia (semillas) y `/product-page/products/{uuid}/pickers` (listings por condición y variantes); el DOM es solo fallback no válido para listings.

## Reglas de Desarrollo

- Seguir el orden de fases definido en `PLAN.md`. Trabajo actual: Fase 2 (normalización, matching, esquema Supabase). Nada de UI (Fase 3), bot (Fase 4) ni cron (Fase 5) hasta pedido explícito. `supabase/schema.sql` se mantiene en el repo pero no se aplica a un proyecto Supabase sin confirmación.
- **Variantes cosméticas especiales:** títulos como `"Ugly MacBook Pro (2021, M1 series) with sticker marks"` o `"MacBook Pro With sticker marks (2021) 14-inch - Apple M1 Pro ..."` suelen ser los más baratos (< $600–$700). **Nunca** descartarlos en el parser, la extracción de semillas/variantes ni el matcher por contener `Ugly` o `with sticker marks`; solo se excluyen si el usuario lo pide en `excluded_terms`. El normalizador debe extraer sus specs ignorando el prefijo/nota y exponer `cosmetic_note` para mostrarlo en la alerta de Telegram y en la tabla.
- Mantener el código modular, tipado en TypeScript estricto y sin dependencias innecesarias.
- Nunca hardcodear credenciales (`TELEGRAM_BOT_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, etc.); usar `.env` / `.env.local` y mantenerlos en `.gitignore`.
- En el scraper de Back Market (`https://www.backmarket.com/en-us`):
  - Priorizar la intercepción de respuestas JSON internas de búsqueda/API o el parseo limpio del DOM renderizado sobre selectores frágiles.
  - Guardar evidencia de debug (ej. screenshot o HTML en carpeta `debug/` ignorada por git) si ocurre un bloqueo 403, DataDome o captcha.
