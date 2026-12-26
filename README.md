# BackMarket Alertas

<p align="center"><img src="public/logo.png" alt="BackMarket Alertas" width="120" /></p>

Monitorea precios en `https://www.backmarket.com/en-us` y avisa por Telegram cuando un listing cumple una regla (precio máximo + specs). Corre cada hora en un runner self-hosted de GitHub Actions en una Mac.

## Cómo funciona
1. **Reglas** (búsqueda, precio máximo, RAM/SSD/pantalla, términos excluidos): se guardan en Neon (`alert_rules`) y se editan en la web local.
2. **Worker** (`npm run monitor`): abre Chrome real (visible, perfil persistente), busca en Back Market, lee los listings (Algolia o HTML SSR + `/pickers`), los evalúa contra las reglas activas de Neon y envía por Telegram los que cumplen.
3. **Un resumen por regla en cada pasada** (Telegram): cada hora llega UN mensaje por regla activa con **todo lo que hoy cumple** (precio ≤ límite, con links y la hora de revisión). Si hay novedades dice 🔥 "¡Hay ofertas nuevas!" y las muestra arriba (🆕 nuevas, 📉 bajas de precio) y debajo "También siguen vigentes". Si no hay, dice ✅ "Sin novedades" y lista lo que sigue vigente. Así cada mensaje confirma además que el monitor funciona. Si es largo se parte en varios mensajes numerados. ⚠️ marca variantes cosméticas. `alert_logs` registra lo avisado para saber qué es nuevo o bajó de precio.
4. **Fallos:** si la pasada no puede completarse (Chrome cerrado, Turnstile, Neon caído…) y el envío real está activo, llega un mensaje ⚠️ por Telegram. El siguiente `schedule` horario lo reintenta solo. Los envíos a Telegram se reintentan 3 veces (3 s, 10 s, 30 s) ante cortes de red.
5. **Si no llega ningún mensaje en una hora, el monitor está caído.** Sin reglas activas llega igual un ✅ "pasada OK" (se apaga con `MONITOR_HEARTBEAT=0`).
6. **Cobertura y salud:** cada resumen dice cuántas variantes se revisaron ("🔎 Revisadas N variantes · cobertura completa" o "⚠️ Cobertura parcial"). Si la pasada sale rara, llega un 🩺 **aviso de salud** (solo en modo real, sin repetirse más de una vez cada 6 h). Casos: recorrido truncado (con el precio más bajo que quedó sin revisar), caída fuerte de resultados vs. las últimas pasadas, desaparece una RAM habitual (p. ej. 0 equipos de 32 GB), Algolia ausente, errores en `/pickers`, cambio de formato o más de 3 h sin pasada exitosa. `HTTP 200` con 0 resultados cuenta como **fallo**, no como "sin novedades".
7. **Novedades:** 🆕 nuevo, 📉 más barato que el último aviso, y 🔁 **volvió bajo tu límite**: la última vez que se lo vio estaba por encima. Antes quedaba oculto como "ya avisado". Hay un máximo de un 🔁 por artículo cada 24 h (`MONITOR_BACK_COOLDOWN_HOURS`). Que un artículo falte en una pasada parcial no genera avisos.

## Cambiar las reglas (precios, specs, búsquedas)
Las reglas **no están en el código ni en variables**: se cambian en la web.
```bash
npm run dev        # http://127.0.0.1:5173  (necesita DATABASE_URL en .env.local)
```
Crear/editar/pausar/borrar reglas ahí. **RAM y almacenamiento pueden ser exactos o "o más"** (casilla debajo de cada campo; por defecto "o más" en reglas nuevas). Una regla de "16 GB exacta" **no** avisa de un equipo de 32 GB. Poné RAM/SSD/pantalla en los campos y no en el texto de búsqueda (p. ej. búsqueda `MacBook Pro M1 Pro`, RAM 32). Quedan en Neon y el worker horario las lee en cada pasada (no hay que hacer commit ni push). "Escanear ahora" en la web lanza un escaneo con Chrome visible y **envía alertas reales** por Telegram.

## Cambiar variables y ajustes
| Qué | Dónde |
|---|---|
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (local) | `.env.local` (ignorado por git; plantilla en `.env.example`) |
| Esos mismos 4 valores (en GitHub) | Settings → Secrets and variables → Actions → **Secrets** (pegar sin comillas) |
| Envío real programado | Settings → Secrets and variables → Actions → **Variables** → `MONITOR_SEND_ALERTS` = `true` (sin ella o con otro valor, las corridas horarias son simulación) |
| Frecuencia | `cron` en `.github/workflows/test-worker.yml` (hoy `7 * * * *`, cada hora) |
| Espera del challenge de Cloudflare | `CHALLENGE_WAIT_MS` en el workflow (90000 ms) |
| Perfil de Chrome del runner | `CHROME_PROFILE_DIR` (workflow: `~/.backmarket-alertas/chrome-profile`) |
| Estado entre pasadas (historial, productos conocidos, última pasada) | `MONITOR_STATE_DIR` (workflow: `~/.backmarket-alertas/state`; local: `debug/state`) |
| Tope de variantes / tiempo del recorrido | `POC_MAX_PRODUCTS` (150) · `POC_DEADLINE_MS` (8 min) · `SCAN_TIMEOUT_MS` (10 min por búsqueda) |
| Búsquedas extra solo como semillas (opt-in) | `POC_EXTRA_QUERIES="MacBook Pro 14 M1 Pro\|MacBook Pro 16 M1 Pro"` (máx. 2; más navegación = más riesgo de Turnstile) |
| Avisos de salud | `MONITOR_HEALTH_REPEAT_HOURS` (6) · `MONITOR_MAX_GAP_HOURS` (3) · `MONITOR_BACK_COOLDOWN_HOURS` (24) |

## Ejecutar en local
```bash
npm install
cp .env.example .env.local        # completar DATABASE_URL y Telegram
npm run dev                       # web + API (reglas)
npm run monitor -- --dry-run      # pasada SIN enviar ni registrar nada
npm run monitor                   # pasada REAL (envía a Telegram)
npm run env:check                 # valida variables y conexión a Neon (sin imprimir secretos)
npm run db:check                  # chequeo de solo lectura de Neon
npm run typecheck && npm run build
npm run verify                    # pruebas offline (recorrido, alertas, salud), sin Chrome ni Neon ni Telegram
```

### "¿Por qué no me avisó de X?"
```bash
npm run monitor:explain -- --ram 32 --max-price 800          # usa debug/last-scan.json + poc-results*.json y reglas de Neon (solo lectura)
npm run monitor:explain -- --match "sticker" --no-db --rule '{"search_query":"MacBook Pro M1 Pro","max_price_usd":750,"ram_gb":16,"ram_min":true}'
npm run monitor:explain -- --product 661fa903 --dir ruta/al/artefacto/debug
npm run monitor -- --dry-run --explain 32gb                  # pasada en simulación + desglose al final
```
Muestra la cobertura (truncada o no), los motivos de descarte por regla, el anti-spam (si ya se notificó y a qué precio), las variantes que **no se revisaron** y el más barato por RAM. No envía ni escribe nada.

## Automatización (runner self-hosted en la Mac)
GitHub-hosted runners (IP de datacenter) no pasan Cloudflare Turnstile, por eso el workflow usa `runs-on: [self-hosted, macOS]`.

**Una sola vez**
1. Instalar el runner: repo → Settings → Actions → Runners → New self-hosted runner → macOS; seguir los comandos que muestra GitHub, **fuera de la carpeta del proyecto** (p. ej. `~/actions-runner`).
2. `npm run profile:warmup` (cierra antes todo Chrome): prepara `~/.backmarket-alertas/chrome-profile` (lo siembra desde `debug/chrome-profile` si está vacío) y espera a que resuelvas el challenge a mano si aparece.
3. Cargar los 4 secretos. Probar el workflow a mano en simulación (Actions → Monitor → Run workflow, `send_alerts` sin marcar).
4. Probar **una** corrida real manual (`send_alerts` marcado) y revisar Telegram.
5. Activar el envío programado creando la variable `MONITOR_SEND_ALERTS=true`.

**Para que corra cada hora**: Mac encendida y sin reposo, sesión iniciada, `./run.sh` activo en la carpeta del runner (o `./svc.sh install`), Chrome instalado en `/Applications`. Chrome se abre visible en cada pasada. Con la tapa cerrada a batería la Mac duerme (Power Nap no alcanza): conviene enchufada y `sudo pmset -a powernap 0`, `sudo pmset -c sleep 0`.

**Seguridad:** un runner self-hosted ejecuta código del repo en tu Mac. No agregar triggers `pull_request`/`pull_request_target` mientras el repo sea público; exigir aprobación a colaboradores externos (Settings → Actions → General) o pasar el repo a privado.

**Limitaciones:** los `schedule` solo corren desde la rama por defecto, GitHub puede retrasarlos o **saltearlos** (en diciembre de 2026 hubo días con ~3 pasadas en vez de 24) y los desactiva tras 60 días sin actividad. El aviso de salud "gap" avisa si pasan más de 3 h sin una pasada exitosa. Si Turnstile pide interacción en cada corrida, la ejecución desatendida no es fiable.

## Estructura
- `src/` normalizador, matcher, anti-spam, Telegram, DB y entorno · `server/` API y lógica de escaneo · `web/` UI React + Vite + Tailwind v4
- `public/` archivos estáticos de la web (`public/logo.png`: logo; Vite lo sirve en `/logo.png`, lo usan el encabezado y el favicon; nunca guardar el logo en `debug/`, que está ignorado por git)
- `scripts/` PoC del scraper, worker (`run-monitor.ts`), utilidades · `db/` esquema y migraciones (Neon) · `PLAN.md` plan y decisiones · `CLAUDE.md` guía para Claude Code
