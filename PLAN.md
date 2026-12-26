# PLAN.md — BackMarket Alertas (`AgustinB123/backmarket-alertas`)

Sistema web + scraper + bot de Telegram para buscar modelos de computadoras en **Back Market (`https://www.backmarket.com/en-us`)**, consultar precios y enlaces directos, configurar reglas de alerta por especificaciones y precio objetivo (ej. _MacBook Pro M1 Pro_ `< $600 USD`, _16GB RAM_ `< $600 USD` o _32GB RAM_ `< $800 USD`) y ejecutar chequeos automáticos cada **1 hora**.

---

## 1. Stack Tecnológico Recomendado

- **Frontend & Dashboard:** React + TypeScript + Vite + Tailwind CSS v4 (desplegado en **Vercel**).
- **Base de Datos & Persistencia:** **Neon** (PostgreSQL 18, acceso con `pg`; esquema en `db/schema.sql`, sin RLS: el acceso lo controla el backend/worker). _Reemplaza a Supabase; `supabase/schema.sql` queda solo como referencia. Para el dashboard de la Fase 3 se decidirá si se accede vía API propia o `@neondatabase/serverless` en Vercel._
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

### Fase 1: Prueba de Concepto (PoC) del Scraper en Local ✅ _COMPLETADA_

- **Objetivo:** Verificar si es posible consultar `https://www.backmarket.com/en-us` sin bloqueos (`403` / captcha / challenge) y extraer datos reales.
- **Resultado:** `scripts/poc-backmarket.ts` extrae **136 listings válidos (44 productos, 0 descartados)** para `"MacBook Pro M1 Pro"`, con precios de **$679 a $3,899 USD**, condiciones `Fair`/`Good`/`Excellent`/`Premium`, título y URL directa. Hoy ninguno cumple `<= $600`.
- **Acceso (hallazgos):**
  - Chromium headless de Playwright → **403** + redirección a `/testchallengepage` (Cloudflare Turnstile). No es DataDome.
  - **Funciona:** Google Chrome real (`channel: "chrome"`), `headless: false`, perfil persistente `debug/chrome-profile` (`launchPersistentContext`) y `--disable-blink-features=AutomationControlled`. La home devuelve 403 un instante y el challenge se resuelve solo (espera de hasta 15 s a salir de `/testchallengepage`).
- **Cómo se extraen los datos (por orden de prioridad):**
  1. **Semillas vía Algolia:** `search.backmarket.com/1/indexes/*/queries`, índice `prod_us_index_backbox_model_en-us`. Devuelve solo ~6 hits (uno por modelo/familia) con `title`, `price` (mínimo), `backbox_grade_label` y `link_grade_v2.href`. Sirve para obtener los `uuid` iniciales; no basta como listado.
  2. **`GET /product-page/products/{uuid}/pickers`**, ejecutado con `fetch` desde la página (reutiliza las cookies del perfil persistente). Se recorre `pickerGroups`:
     - `grades`: condición (`Fair`, `Good`, `Excellent`, `Premium`) con `price.amount`, `available` y `acquirable` → un listing por condición.
     - `screen_size`, `processor_type_and_graphic_card`, `memory`, `storage`, `color`: variantes vecinas (`productId` + `slug` + precio) que alimentan un recorrido BFS filtrado por la query.
     - URL del listing: `https://www.backmarket.com/en-us/p/{slug}/{uuid}?l={grado}` (`l`: Fair=12, Good=11, Excellent=10, Premium=9).
  3. **DOM:** solo fallback. Las tarjetas de `/search` son de *familia* con precio "desde", por lo que se marcan `valid: false` y no se tratan como listings directos.
- **Limitaciones conocidas (pasan a Fase 2):** títulos de variantes derivados del slug (RAM como número suelto, ej. `16 Standard Display`), tope de 40 productos en el recorrido y solo el mejor precio por producto/condición.
- **Evidencia local (ignorada por git):** `debug/poc-results.json`, `debug/network-json.json`, `debug/blocked.png|html` (solo si hay bloqueo).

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
  4. **Normalizar especificaciones** (RAM, SSD, chip, pantalla, condición) en campos estructurados (`ram_gb`, `storage_gb`, `chip`, `screen_inch`):
     - Los títulos de Algolia traen `16GB RAM`, pero los derivados del slug traen la RAM como número suelto (ej. `... 16 Standard Display`, `... 512 Ssd ...`). No se puede hacer matching de `16GB`/`32GB` sobre ese texto.
     - Usar los datos de `pickers` como fuente de verdad: el grupo `memory` (label `16 GB`/`32 GB`), `storage`, `processor_type_and_graphic_card` y `screen_size` indican las specs del `productId` seleccionado. Complementar con normalización de texto (regex sobre título/slug) como respaldo.
     - Validar con listings reales de `debug/poc-results.json` (p. ej. que `required_terms = ["16GB"]` y `["32GB"]` clasifiquen bien los 136 listings).
  5. **Recorrido de variantes (`MAX_PRODUCTS = 40`) — evaluado:**
     - **Medición (2026-12-09, query `"MacBook Pro M1 Pro"`):** con el tope subido a 400, el BFS termina solo en **51 productos / 164 listings (~20 s, ~51 requests a `pickers`)**, frente a 40 productos / 136 listings con el tope actual. **El límite de 40 NO es suficiente**: cortó ~14 productos (~40 listings). En esa corrida no se perdió ninguna oferta relevante (el mínimo sigue en $679 y lo omitido más barato era un M2 de $726), pero el corte es arbitrario y podría ocultar una oferta de 32GB.
     - **Cola actual:** FIFO, sin prioridad (semillas → variantes de cada grupo en el orden en que `pickers` las devuelve).
     - **Estrategia recomendada para el worker (no implementada en la PoC):**
       1. Tratar el tope solo como **seguro anti-bucle** (≈150 productos) y registrar `truncated: true` y la cola restante si se alcanza; no usarlo como filtro. El BFS ya está acotado por `matchesQuery` sobre el slug.
       2. **Cola con prioridad:** primero las variantes que cumplen los `required_terms` de las reglas activas (p. ej. grupo `memory` = `32 GB`), después el resto ordenado por precio ascendente (el `price.amount` de cada ítem de picker es el del grado más barato, `Fair`).
       3. **Poda por precio (solo para el worker de alertas):** una variante cuyo precio mínimo (`Fair`) ya supera el `max_price_usd` más alto de las reglas activas no puede disparar alerta y no hace falta expandirla. No aplicar esta poda al "Escanear ahora"/tabla completa de la Fase 3.
       4. Pausa pequeña (200–500 ms) entre requests y reutilizar el `pickerGroups` de cada producto para no repetir llamadas; si hay muchas reglas, compartir un único recorrido por `search_query`.
     - **Alcance de la captura:** se obtiene el **mejor precio por producto/variante y condición** (`Fair`/`Good`/`Excellent`/`Premium`), no todas las ofertas de distintos vendedores para el mismo producto.
  6. **Integración `pickers` → normalizador (lista para el worker):** `extractPickerSpecs(respuestaPickers, productId)` (`src/pickers.ts`) toma el ítem `selected` de los grupos `memory`, `storage`, `processor_type_and_graphic_card` y `screen_size` y devuelve un `PickerSpecs`; `normalizeSpecs(listing, pickerSpecs)` lo usa como fuente de verdad y cae al regex campo por campo si falta o es ilegible. `sources` indica el origen de cada spec. La PoC todavía no guarda esos specs en `poc-results.json`; el worker deberá pasarlos.

### Fase 3: Interfaz Web en React + TypeScript + Vite + Tailwind CSS v4 🚧 _EN CURSO (MVP local funcionando)_

- **Avance (2026-12-09):** app en `web/` (React 19 + Vite 8 + Tailwind v4) con API en servidor en `server/` (middleware de Vite bajo `/api`, `pg` contra Neon). Arranque local: `npm run dev` → http://127.0.0.1:5173.
  - ✅ CRUD de reglas (crear, editar, pausar/activar, borrar) con validación en servidor. Solo `search_query` y `max_price_usd` son obligatorios; **RAM (GB), pantalla (pulgadas) y almacenamiento (GB) son campos numéricos opcionales** (vacío = no filtra). Se guardan en la regla, sin cambiar el esquema, como términos en `required_terms` (`16GB RAM`, `512GB SSD`, `14 inch`; `src/ruleSpecs.ts`) y la API los devuelve como `ram_gb`/`storage_gb`/`screen_inch`. Los resultados no se guardan, así que al editar una regla la tabla se recalcula al instante con el último escaneo.
  - ✅ Tabla de listings con precio, comparación contra `max_price_usd`, condición, specs normalizadas, `cosmetic_note` visible (badge ámbar; nunca se ocultan por defecto), enlace directo (`target="_blank" rel="noopener noreferrer"`, solo URLs de Back Market), filtro por regla y "solo bajo el límite".
  - ✅ "Refrescar" y "Escanear ahora": ejecuta `scripts/poc-backmarket.ts` (Chrome real visible) por cada `search_query` activa, normaliza, evalúa reglas y devuelve los resultados a la interfaz (en memoria, sin escribir en Neon). Verificado: 127 listings leídos → 112 cumplen la regla `MacBook Pro M1 Pro` (RAM 16 GB), 22 bajo $700.
  - Seguridad: credenciales solo en el servidor (`DATABASE_URL` nunca llega al bundle; verificado con grep sobre `dist`); mutaciones exigen `application/json` y mismo origen.
  - ⏳ Pendiente: despliegue en Vercel (la API de `server/` hay que convertirla a funciones serverless; **"Escanear ahora" necesita Chrome visible y por ahora solo funciona en local**, ver riesgo de Fase 5), autenticación del dashboard si se expone públicamente, y, para el cron de la Fase 5, que el worker evalúe los resultados sin depender de la interfaz.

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

### Fase 4: Integración con Bot de Telegram ✅ _COMPLETADA y validada en local_

- **Hecho (2026-12-09):**
  - `src/telegram.ts`: envío por Bot API (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` desde `.env.local`) y formato HTML de alerta: título, precio vs. límite (y "antes: $X" si bajó), condición, **`cosmetic_note` siempre visible**, specs, regla y enlace directo. El token nunca se imprime ni viaja en errores.
  - `src/alerts.ts`: anti-spam modular (`price_usd <= max_price_usd` y sin notificación previa o `price_usd < último notificado`), por regla y por artículo (`external_id = {productId}:{grado}`). Un envío fallido no consume el anti-spam; tope de 10 alertas por corrida (las restantes quedan para la siguiente).
  - `src/alertStore.ts`: store sobre `alert_logs` (Neon) y store en memoria para pruebas.
  - Esquema: `db/schema.sql` ya describe `alert_logs` sin `listing_id` (con `external_id`, `title`, `url`, `condition`, `cosmetic_note`). Para la base existente: **`db/migrations/001_alert_logs_antispam.sql` (lista, NO aplicada)**.
  - Pruebas: `npm run verify:alerts` (lógica anti-spam), `npm run alerts:dry-run` (reglas de Neon + último escaneo, sin enviar ni escribir) y `npm run telegram:test [-- --send]` (vista previa, `getMe` y, con `--send`, un mensaje de verificación).
- **Confirmado y aplicado (2026-12-09):** migración `001_alert_logs_antispam.sql` aplicada en Neon (`alert_logs` con `external_id`, `title`, `url`, `condition`, `cosmetic_note`; sin `listing_id`; índice `alert_logs_antispam_idx`); bot `@agus_backmarket_bot` verificado con un mensaje de prueba.
- **Conectado al escaneo:** `server/scan.ts` → tras evaluar los resultados contra las reglas activas de Neon, `sendAlerts()` envía por Telegram las alertas que pasan el anti-spam (`alert_logs`), con tope de **10 por corrida** (las demás quedan pendientes: siguen siendo candidatas en la próxima) y 400 ms entre mensajes. Si Telegram no está configurado o falla, el escaneo no falla: el estado informa `no-configurado`/`error` y la web muestra el resumen ("📨 Telegram: N enviadas, M ya notificadas…"). Cada "Escanear ahora" puede enviar mensajes reales.
- **Validación de punta a punta (2026-12-09, local):** escaneo real de `"MacBook Pro M1 Pro"` (regla: 16 GB RAM, 512 GB SSD, máx. $750) → 127 listings leídos, 40 cumplen la regla (12 bajo el límite) → **10 alertas enviadas** a `@agus_backmarket_bot` (0 fallidas, tope por corrida) y **2 pendientes**; 10 filas `sent` en `alert_logs` (incluye las variantes `with sticker marks` a $679). Re-evaluación sin cambios de precio: 10 omitidas por anti-spam y solo las 2 pendientes como candidatas; ningún artículo notificado dos veces.
- **Limitación conocida:** las alertas solo se envían cuando alguien presiona "Escanear ahora" en la web local (Chrome visible). El disparo automático cada hora es la **Fase 5**.

- **Objetivo:** Recibir alertas instantáneas con el link directo de compra cuando se cumpla la condición de precio.
- **Tareas:**
  1. Registrar el bot con `@BotFather` y obtener `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID`.
  2. Crear el módulo de envío de mensajes con formato claro:
     - Nombre del equipo
     - Precio detectado vs. precio objetivo en USD
     - Condición / especificaciones clave
     - Link directo al producto en Back Market
  3. Probar el envío de mensajes desde un script de test antes de conectarlo al scheduler.

### Fase 5: Automatización Cada 1 Hora y Despliegue ✅ _COMPLETADA (runner self-hosted en la Mac)_

- **Punto de partida:** el flujo completo (escaneo → reglas de Neon → anti-spam en `alert_logs` → Telegram) ya funciona en local, pero depende de Chrome real visible con perfil persistente (`channel: "chrome"`, `headless: false`, `debug/chrome-profile`), que Cloudflare Turnstile deja pasar; el Chromium headless recibe 403. **La primera tarea es decidir dónde corre el chequeo horario**, antes que el workflow: GitHub Actions (sin pantalla, IPs de datacenter, sin perfil persistente) puede ser bloqueado; alternativas: `xvfb-run` + Chrome en el runner, `patchright`/stealth, runner self-hosted (Mac local o VPS con proxy residencial) o `launchd`/cron en la Mac local.
- **Worker sin UI (hecho):** `npm run monitor [-- --dry-run]` (`scripts/run-monitor.ts`) ejecuta una pasada completa con `runScanPass()` de `server/scan.ts` (la misma lógica de "Escanear ahora"): escaneo → reglas activas de Neon → anti-spam (`alert_logs`) → Telegram. Sale con código 1 si Back Market bloquea o falla Telegram. En `--dry-run` calcula las candidatas sin enviar ni registrar nada. Probado en local en simulación: 127 listings, 40 cumplen la regla, 2 candidatas, 10 ya notificadas, 18 s.
- **Prueba del Camino B (GitHub Actions, manual):** `.github/workflows/test-worker.yml`, solo `workflow_dispatch` (sin `schedule`). Instala Node 22, Google Chrome (`playwright install --with-deps chrome`) y Xvfb, corre `xvfb-run -a npm run monitor` con los secretos `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, y sube `debug/` (sin el perfil de Chrome) como artefacto. Por defecto corre en **simulación** (input `send_alerts` = false). Objetivo: diagnosticar si Turnstile deja pasar al runner (`[home] HTTP ...` en el log; `blocked.png` en el artefacto). **Resultado (2026-12-09, run con commit `0051d87`):** secretos y Neon OK; **la home pasó el challenge de Turnstile desde el runner (HTTP 200)**, pero la navegación a `/search` volvió a recibir 403 + `/testchallengepage` y no se resolvió en 15 s. Ajustes posteriores en la PoC: espera configurable (`CHALLENGE_WAIT_MS`, 45 s en el workflow) con log de cuánto tardó, pausa breve antes de buscar, un reintento desde la home, y corrección de un falso bloqueo (el 403 inicial de la página de challenge se arrastraba como estado final aunque el challenge se resolviera). **Segundo run (commit `961ac23`, `CHALLENGE_WAIT_MS=45000`): el challenge de `/search` NO se resolvió en dos intentos de 45 s (127 s en total), mientras la home sí pasó (HTTP 200). Conclusión: el Camino B (runner alojado por GitHub, IP de datacenter) no es viable de forma estable con esta técnica.** Sin automatizar clics sobre el challenge. Siguiente decisión: ejecutar el monitor desde la Mac del usuario (IP residencial, donde Chrome real pasa de forma estable): runner self-hosted de GitHub Actions o `launchd` cada hora; el worker (`npm run monitor`) sirve sin cambios. Limitación: la Mac debe estar encendida y con sesión iniciada (Chrome visible).
- **Decisión (2026-12-09): `runs-on: self-hosted` en la Mac del usuario.** `.github/workflows/test-worker.yml` corre ahora en `runs-on: [self-hosted, macOS]` (sin Xvfb ni instalación de dependencias de sistema: usa el Google Chrome ya instalado en `/Applications`, y verifica que exista). Sigue siendo solo `workflow_dispatch`, con `send_alerts` en `false` por defecto (simulación) y **sin `schedule` horario**.
  - **Requisitos de la Mac:** sesión de macOS iniciada (Chrome se abre visible), sin suspensión (el usuario ya configuró la energía para evitar el reposo con corriente; el paso además usa `caffeinate -dimu`), Google Chrome en `/Applications`, y el runner en ejecución (`./run.sh`, o instalado como servicio de usuario con `./svc.sh install` para que arranque al iniciar sesión).
  - **Perfil de Chrome:** `CHROME_PROFILE_DIR=$HOME/.backmarket-alertas/chrome-profile` (fuera del workspace, porque `actions/checkout` borra los archivos ignorados como `debug/`); la PoC lo respeta y por defecto sigue usando `debug/chrome-profile`. Conviene resolver el challenge una vez a mano con ese perfil.
  - **Primer run self-hosted (commit `4c593e1`, 2026-12-09):** la home dio `[home] HTTP 403` y quedó en `/testchallengepage` 45 s. Causa probable: el perfil `~/.backmarket-alertas/chrome-profile` era nuevo y vacío (sin la cookie de Cloudflare que tiene `debug/chrome-profile`, que ya pasó el challenge). El lanzamiento de Chrome y la herencia de `CHROME_PROFILE_DIR` por `server/scan.ts` (spawn hereda env) son correctos. Solución: `npm run profile:warmup` (abre Chrome visible con ese perfil y espera a que el challenge se resuelva, a mano si es interactivo; sin clics automáticos) y repetir la simulación.
  - **Siguiente ajuste (mismo día):** `npm run profile:warmup` ahora siembra el perfil del runner copiando `debug/chrome-profile` (el que ya pasó el challenge) si el del runner está vacío, y el workflow espera hasta 90 s el challenge (`CHALLENGE_WAIT_MS`) por si hay que resolverlo a mano. Si Turnstile pide interacción en cada corrida, la ejecución desatendida cada hora no será fiable: en ese caso evaluar otra vía en vez de automatizar clics.
  - **Runner self-hosted funcionando (2026-12-09):** tras sembrar el perfil (`profile:warmup`) y leer las semillas del HTML SSR, el worker corrió bien en el runner de la Mac (Turnstile pasa, listings reales). **Se habilita la ejecución periódica:** el workflow (renombrado "Monitor") tiene `schedule: "7 * * * *"` (cada hora) además de `workflow_dispatch`. **Envío real seguro:** manual → input `send_alerts` (false por defecto); programado → simulación salvo que exista la variable del repo `MONITOR_SEND_ALERTS=true` (Settings → Secrets and variables → Actions → Variables). Activar esa variable solo tras revisar una corrida real manual. Notas: la Mac debe estar encendida con sesión iniciada y el runner activo (si no, el job espera en cola); Chrome se abre visible cada hora; GitHub desactiva los `schedule` tras 60 días sin actividad en el repo; las corridas programadas solo ocurren desde la rama por defecto; el anti-spam evita duplicados entre horas.
  - **Instalar el runner:** repo → Settings → Actions → Runners → New self-hosted runner → macOS (ARM64/x64); seguir los comandos que muestra GitHub (`./config.sh --url ... --token ...`, token de un solo uso).
  - **Orden de adopción:** (1) correr varias veces en simulación y comprobar `[home]`/`[search]` HTTP 200 y resultados; (2) recién entonces correr con `send_alerts=true` una vez; (3) solo después, y a pedido del usuario, agregar `schedule` (`0 * * * *`).
  - **Seguridad:** un runner self-hosted ejecuta el código del repo en la Mac. El repo es público: no usar triggers `pull_request`/`pull_request_target` en workflows que corran ahí, exigir aprobación para colaboradores externos (Settings → Actions → General) o pasar el repo a privado.

- **Objetivo:** Dejar el monitoreo corriendo automáticamente cada 1 hora con la web publicada.
- **Estado final (2026-12-09):** el monitor corre cada hora (`schedule: "7 * * * *"`) en un runner self-hosted de la Mac, con envío real programado solo si existe la variable de repo `MONITOR_SEND_ALERTS=true`. **Aviso de fallos:** si la pasada real no puede completarse (Chrome cerrado, bloqueo de Turnstile, Neon caído, excepción) `scripts/run-monitor.ts` envía un mensaje ⚠️ por Telegram (`notifyMonitorFailure` en `src/telegram.ts`, con enlace a la corrida) y sale con código 1; un paso del workflow (`npm run monitor:notify-failure`) cubre los fallos previos al monitor (npm ci, Chrome ausente, secretos). El reintento es el siguiente `schedule` horario (no hay reintento inmediato). En simulación nunca se envía nada. Si el fallo persiste, llega un aviso por hora. Cómo ejecutar, cambiar reglas y variables: ver `README.md`. Las reglas se cambian solo desde la web (`npm run dev`), no desde el workflow.
- **Resúmenes por regla (2026-12-09):** el envío cambió de un mensaje por listing (tope 10 por pasada) a **un resumen por regla** con todo lo que cumple, solo cuando hay novedades (listing nuevo o baja de precio vs. el último `sent` de `alert_logs`); sin novedades no se envía nada. `src/alerts.ts` (`planDigests`, `runAlerts`), `src/telegram.ts` (`formatDigest`, partición en mensajes de ≤ 4096 caracteres), `server/scan.ts`. Se eliminó el tope `MAX_ALERTS_PER_RUN`. Sin cambios de esquema: solo se registran en `alert_logs` los artículos nuevos o con baja; los ya notificados al mismo precio se muestran en el resumen sin registrarse de nuevo. Verificación: `npm run verify:alerts`. Nota: los artículos ya registrados en `alert_logs` por corridas anteriores cuentan como "ya notificados": el primer resumen tras este cambio llegará cuando aparezca algo nuevo o baje un precio (para forzar un resumen completo habría que vaciar `alert_logs`, previa confirmación del usuario).
- **Tareas (histórico; las 1, 2 y 4 se resolvieron como se describe arriba, el despliegue en Vercel quedó fuera de alcance por ahora):**
  1. Configurar **GitHub Actions** (`.github/workflows/monitor.yml`) con schedule cada 1 hora (`0 * * * *`) y disparador manual (`workflow_dispatch`).
  2. Cargar secretos en GitHub Actions (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, y variables de scraping si aplican).
  3. Desplegar el frontend en **Vercel** conectado a `AgustinB123/backmarket-alertas`.
  4. **Riesgo a validar ANTES de cerrar la automatización:** el acceso funciona con Chrome real, visible y con perfil persistente. Un runner de GitHub Actions no tiene pantalla ni sesión persistente, usa IPs de datacenter y Cloudflare Turnstile podría bloquearlo. Probar en un workflow de prueba (`xvfb-run` + Chrome instalado, caché del perfil, o `playwright-extra`/`patchright`). Si falla, alternativas: runner self-hosted (Mac local o VPS con proxy residencial) o ejecutar el cron en la máquina local.
  5. Verificar en logs de GitHub Actions y Supabase una corrida completa de punta a punta (búsqueda -> guardado -> alerta Telegram -> no duplicado en la siguiente hora sin baja de precio).

---

## 2.1 Auditoría 2026-12-24: el MacBook Pro M1 Pro 32 GB a USD 730 que no alertó

**Causas encontradas (verificadas con `debug/measure-net.json` del 9/12 y `debug/network-json.json` del 24/12):**
1. **Truncamiento silencioso**: BFS FIFO con `MAX_PRODUCTS = 40` sobre un grafo de 51–60 productos. Los cortados eran casi todos de 32 GB (9 de 11 el 9/12; 18–19 de 20–21 el 24/12). Entre ellos estaba `661fa903` (16" M1 Pro 32/512, Fair $765, el 32 GB más barato). Nada lo reportaba.
2. **Semántica de reglas**: la RAM era siempre exacta. Una regla "16 GB, máx. $700" excluye un 32 GB por RAM y por precio. Esto es inferido: Neon no se consultó.
3. **Alias de grados**: un ítem de `grades` puede pertenecer a OTRO productId. Se registraba con la URL/specs del producto consultado (~28 % de los listings, con cruces 16↔32 GB y de SSD).
4. **Frecuencia real**: el `schedule` de GitHub creó ~3 corridas/día; el 23/12 hubo 2 fallidas y ~21 h sin pasada OK. La Mac además dormía.
5. **Fallos silenciosos**: el timeout mataba solo `npx` (la PoC seguía y su resultado se descartaba), los jobs cancelados no avisaban, un resumen fallido no marcaba la corrida y podía mandar un latido falso, y el status 200 era sintético tras un challenge.
6. **Búsqueda como filtro**: tokens de specs en la query ("32GB") dejaban fuera la familia sticker (slug "-32-standard-display"). El matcher concatenaba título + slug, lo que daba falsos positivos (M1 13", M1 Max).

**Cambios:**
- `src/discovery.ts`: BFS puro con prioridad (semillas → RAM de las reglas → precio de arista). Tope solo de seguridad (150) y deadline. El tope cuenta solo éxitos. Los alias se redirigen a su producto real. Reporta `truncated` y la frontera no revisada con precios. Hay semillas de productos conocidos (`known-products.json`, TTL 14 días) para no depender de un solo seed por componente. Se propaga `cosmeticNote`. Verificado offline con `npm run verify:discovery`: 51/51 productos el 9/12; `661fa903` se pide el 24/12.
- `scripts/poc-backmarket.ts`: `outcome` explícito (ok/partial/blocked/no-results/network-error/…), status real del documento, espera de Algolia sin carrera, reintentos en `/pickers`, presupuesto total de challenge (240 s), paginación acotada, `POC_EXTRA_QUERIES` opt-in, y evidencia `debug/evidence-<query>.html/png` si el resultado no es ok o cae < 50 % del habitual.
- `server/scan.ts`: timeout con SIGTERM al grupo de procesos y cierre ordenado; aislamiento por búsqueda; `HTTP 200` + 0 listings = fallo; historial y salud (`src/health.ts`, `src/monitorState.ts`); línea de cobertura en cada resumen.
- Reglas: `ram_min`/`storage_min` ("16GB+ RAM", sin cambio de esquema; las reglas viejas siguen exactas). La query se compara contra el título O el slug.
- Anti-spam: la clave `{productId}:{grado}` se mantiene (el uuid identifica la configuración: 0 colisiones). Ahora también es novedad (🔁) un artículo visto por encima del límite que vuelve a estar bajo él (`last-pass.json`, con enfriamiento de 24 h). Se descartó "baja vs. pasada anterior": con precios que oscilan re-alertaba cada 2 h. La ausencia en una pasada parcial no cuenta.
- `npm run monitor:explain` y `npm run monitor -- --dry-run --explain …`: diagnóstico de "por qué no se alertó".
- Workflow: `timeout-minutes` 25/18, `MONITOR_STATE_DIR`, aviso también en `cancelled()`, estado copiado al artefacto.

**Pendiente / propuesto (no implementado):** scheduler local con `launchd` como alternativa al `schedule` de GitHub; corregir la regla en Neon (RAM 32 o "16 o más", máximo ≥ $750–800), que la hace el usuario desde la web.

## 3.0 Decisión de persistencia (2026-12-09): Neon guarda solo reglas

Los listings y sus links **no se guardan de forma permanente** en Neon:
- **Neon (`alert_rules`)** es la única persistencia de datos del usuario: reglas editables, activables/pausables y eliminables.
- **Resultados del escaneo** (título, specs normalizadas, `cosmetic_note`, precio vs. límite, URL directa) viven en memoria del servidor y en `debug/last-scan.json` (ignorado por git, solo para sobrevivir a reinicios del servidor de desarrollo). Cada consulta a `/api/listings` los evalúa contra las reglas *actuales*: editar una regla se refleja sin re-escanear.
- **Anti-spam (Fase 4):** si hace falta evitar alertas repetidas, se persistirá únicamente un registro mínimo de notificaciones (`alert_logs` o una clave de última alerta enviada por regla + `external_id` del artículo, `{productId}:{grado}`, con el último precio notificado). `alert_logs` hoy referencia `listing_id`; al llegar a la Fase 4 se propondrá el ajuste de esquema (p. ej. columna `external_id`/`last_notified_price_usd` en `alert_logs`) y **requerirá confirmación antes de aplicarse**.
- La tabla `listings` de `db/schema.sql` queda **sin uso** (el código ya no la lee ni escribe). No se elimina de Neon sin confirmación explícita; las filas que hayan quedado de pruebas anteriores son inofensivas.

## 3.1 Regla transversal: variantes cosméticas especiales

Back Market publica variantes con nota cosmética en el título, p. ej. `"Ugly MacBook Pro (2021, M1 series) with sticker marks"` o `"MacBook Pro With sticker marks (2021) 14-inch - Apple M1 Pro ..."`. Suelen tener **los precios más bajos** (por debajo de $600–$700 USD; en la PoC, el mínimo de $679 fue un `With sticker marks`).

- **No descartarlas** en ninguna etapa (semillas Algolia, recorrido de variantes `pickers`, normalizador, matcher) por contener `Ugly` o `with sticker marks` al inicio o en medio del título. Solo se excluyen si el usuario las agrega a `excluded_terms` de una regla.
- El normalizador (`ram_gb`, `storage_gb`, `chip`, `screen_inch`) debe tolerar prefijos y notas cosméticas, y extraer `cosmetic_note` (`"ugly"`, `"with sticker marks"`; ambas si aplica) para mostrarlo claro en la alerta de Telegram (Fase 4) y en la tabla (Fase 3). Se persiste en `listings.cosmetic_note`.
- Los slugs de estas variantes tienen otro formato (p. ej. `macbook-pro-14-space-gray-2021-512-ssd-m1-pro-...-16-standard-display`); el parseo de specs usa título + slug.

## 4. Variables de Entorno

Vigentes: `DATABASE_URL`, `DATABASE_URL_UNPOOLED` (Neon), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`; opcionales `CHALLENGE_WAIT_MS`, `CHALLENGE_BUDGET_MS`, `CHROME_PROFILE_DIR`, `MONITOR_DRY_RUN`, `MONITOR_VERBOSE`, `MONITOR_STATE_DIR`, `MONITOR_HEALTH_REPEAT_HOURS`, `MONITOR_MAX_GAP_HOURS`, `MONITOR_BACK_COOLDOWN_HOURS`, `SCAN_TIMEOUT_MS`, `POC_MAX_PRODUCTS`, `POC_DEADLINE_MS`, `POC_MAX_SEARCH_PAGES`, `POC_EXTRA_QUERIES`; variable de repo `MONITOR_SEND_ALERTS`. Dónde se cambia cada una: `README.md`. El bloque siguiente es el plan original (Supabase, ya no se usa):

```env
# Supabase (obsoleto: la base real es Neon)
VITE_SUPABASE_URL=
VITE_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=

# Telegram
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=

# Scraping / Opcionales
BACKMARKET_BASE_URL=[https://www.backmarket.com/en-us](https://www.backmarket.com/en-us)
```

## 5. Assets

El logo del proyecto va en `public/logo.png` (PNG cuadrado, idealmente ≥ 256×256, fondo transparente). Lo muestran el encabezado de la web (`web/App.tsx`, se oculta solo si el archivo no existe), el favicon (`index.html`) y el README. `public/` se versiona; `debug/` no.
