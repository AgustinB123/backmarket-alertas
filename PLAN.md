# PLAN.md — BackMarket Alertas (`AgustinB123/backmarket-alertas`)

Sistema web + scraper + bot de Telegram para buscar modelos de computadoras en **Back Market (`https://www.backmarket.com/en-us`)**, consultar precios y enlaces directos, configurar reglas de alerta por especificaciones y precio objetivo (ej. _MacBook Pro M1 Pro_ `< $600 USD`, _16GB RAM_ `< $600 USD` o _32GB RAM_ `< $800 USD`) y ejecutar chequeos automáticos cada **1 hora**.

---

## 1. Stack Tecnológico Recomendado

- **Frontend & Dashboard:** React + TypeScript + Vite + Tailwind CSS v4 (desplegado en **Vercel**).
- **Base de Datos & Persistencia:** **Supabase** (PostgreSQL + Row Level Security).
- **Extracción de Datos (Scraper):** **Playwright** (Node.js o Python en modo _headless_ con configuración _stealth_ e intercepción de respuestas JSON / DOM) para validar acceso real a `backmarket.com/en-us` evitando bloqueos anti-bot.
- **Notificaciones:** **Bot de Telegram** (`TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID`) con enlace directo al artículo.
- **Scheduler (Cada 1 Hora):** **GitHub Actions** (`cron: '0 * * * *'`) ejecutando el script de chequeo y actualización en Supabase, complementado o respaldado por **Vercel / `cron-job.org`** según corresponda.
- **Entorno de Desarrollo:** VS Code + **Claude Code**.

---

## 2. Arquitectura General del Sistema

1. **Scraper / Extractor:** Busca modelos en `https://www.backmarket.com/en-us`, extrae título, precio en USD, estado/condición, especificaciones relevantes y URL directa del producto.
2. **Motor de Filtrado y Reglas:** Evalúa cada resultado contra las alertas configuradas por el usuario (texto de búsqueda, palabras clave obligatorias como `16GB` o `32GB`, palabras excluidas y `max_price_usd`).
3. **Base de Datos (Supabase):**
   - `alert_rules`: reglas de monitoreo y precios objetivo.
   - `listings`: artículos detectados, último precio visto, enlace directo y estado de notificación.
   - `alert_logs`: historial de alertas enviadas para evitar spam repetitivo.
4. **Dashboard Web (React + Vite + Tailwind v4):** Permite cargar modelos/reglas, ver listado actual con precios y links directos, filtrar y disparar escaneos manuales.
5. **Worker de Telegram + Cron (Cada 1 Hora):** Revisa las reglas activas cada hora y envía mensaje a Telegram únicamente cuando aparece un producto válido nuevo o cuando un producto válido baja de precio respecto a la última notificación.

---

## 3. Plan de Ejecución por Fases

### Fase 1: Prueba de Concepto (PoC) del Scraper en Local _(Primer paso obligatorio)_

- **Objetivo:** Verificar si es posible consultar `https://www.backmarket.com/en-us` sin bloqueos (`403` / captcha / challenge) y extraer datos reales.
- **Tareas:**
  1. Inicializar el proyecto en `AgustinB123/backmarket-alertas` y configurar `CLAUDE.md` con reglas de trabajo para Claude Code.
  2. Crear un script aislado de prueba (ej. `scripts/poc-backmarket.ts` o `.py`) usando **Playwright**.
  3. Ejecutar una búsqueda de prueba (ej. `"MacBook Pro M1 Pro"`).
  4. Extraer por ítem:
     - Nombre / título del producto
     - Precio numérico en USD
     - Condición / estado (si está disponible)
     - URL directa del producto en Back Market
  5. Imprimir el resultado en consola/JSON y documentar si hay bloqueos o estructura dinámica que requiera ajustes de headers, espera de red o proxy.
- **Criterio de salida:** Obtener al menos un listado real de productos con nombre, precio y link directo funcionando desde local.

### Fase 2: Motor de Coincidencia (Matching) y Modelo de Datos en Supabase

- **Objetivo:** Filtrar con precisión lo que realmente querés comprar y persistir precios sin duplicar alertas.
- **Tareas:**
  1. Crear el esquema SQL en **Supabase**:
     - `alert_rules`: `id`, `search_query`, `required_terms` (array/texto, ej. `16GB`, `32GB`), `excluded_terms` (ej. `Air`, `M2`, `M3`), `max_price_usd`, `active`, `created_at`.
     - `listings`: `id`, `rule_id`, `external_id_or_url` (único), `title`, `price_usd`, `condition`, `url`, `last_notified_price_usd`, `last_seen_at`, `updated_at`.
  2. Implementar lógica de filtrado por regla:
     - Ejemplo A: `search_query = "MacBook Pro M1 Pro"`, `required_terms = ["16GB"]`, `max_price_usd = 600`.
     - Ejemplo B: `search_query = "MacBook Pro M1 Pro"`, `required_terms = ["32GB"]`, `max_price_usd = 800`.
  3. Definir regla anti-spam de notificación:
     - Notificar si `price_usd <= max_price_usd` y (`last_notified_price_usd` es `NULL` o `price_usd < last_notified_price_usd`).

### Fase 3: Interfaz Web en React + TypeScript + Vite + Tailwind CSS v4

- **Objetivo:** Contar con una web clara para administrar modelos, ver precios actuales y abrir artículos al instante.
- **Tareas:**
  1. Crear formulario para agregar, editar, pausar o eliminar reglas de búsqueda y precio objetivo en USD.
  2. Construir vista de resultados con:
     - Nombre del modelo y especificaciones detectadas
     - Precio actual en USD y comparación contra el precio objetivo
     - Enlace directo (`target="_blank" rel="noopener noreferrer"`) al producto en Back Market
     - Filtro rápido por regla o por ofertas debajo del límite
  3. Agregar botón de **"Escanear ahora"** para pruebas manuales desde la interfaz.
  4. Configurar variables de entorno en local (`.env.local`) y en **Vercel**.

### Fase 4: Integración con Bot de Telegram

- **Objetivo:** Recibir alertas instantáneas con el link directo de compra cuando se cumpla la condición de precio.
- **Tareas:**
  1. Registrar el bot con `@BotFather` y obtener `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID`.
  2. Crear el módulo de envío de mensajes con formato claro:
     - Nombre del equipo
     - Precio detectado vs. precio objetivo en USD
     - Condición / especificaciones clave
     - Link directo al producto en Back Market
  3. Probar el envío de mensajes desde un script de test antes de conectarlo al scheduler.

### Fase 5: Automatización Cada 1 Hora y Despliegue

- **Objetivo:** Dejar el monitoreo corriendo automáticamente cada 1 hora con la web publicada.
- **Tareas:**
  1. Configurar **GitHub Actions** (`.github/workflows/monitor.yml`) con schedule cada 1 hora (`0 * * * *`) y disparador manual (`workflow_dispatch`).
  2. Cargar secretos en GitHub Actions (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, y variables de scraping si aplican).
  3. Desplegar el frontend en **Vercel** conectado a `AgustinB123/backmarket-alertas`.
  4. Verificar en logs de GitHub Actions y Supabase una corrida completa de punta a punta (búsqueda -> guardado -> alerta Telegram -> no duplicado en la siguiente hora sin baja de precio).

---

## 4. Variables de Entorno Previstas

```env
# Supabase
VITE_SUPABASE_URL=
VITE_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=

# Telegram
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=

# Scraping / Opcionales
BACKMARKET_BASE_URL=[https://www.backmarket.com/en-us](https://www.backmarket.com/en-us)
```
