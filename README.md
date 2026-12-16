# BackMarket Alertas

<p align="center"><img src="public/logo.png" alt="BackMarket Alertas" width="120" /></p>

Monitorea precios en `https://www.backmarket.com/en-us` y avisa por Telegram cuando un listing cumple una regla (precio máximo + specs). Corre cada hora en un runner self-hosted de GitHub Actions en una Mac.

## Cómo funciona
1. **Reglas** (búsqueda, precio máximo, RAM/SSD/pantalla, términos excluidos): se guardan en Neon (`alert_rules`) y se editan en la web local.
2. **Worker** (`npm run monitor`): abre Chrome real (visible, perfil persistente), busca en Back Market, lee los listings (Algolia o HTML SSR + `/pickers`), los evalúa contra las reglas activas de Neon y envía por Telegram los que cumplen.
3. **Un resumen por regla** (Telegram): por cada regla con novedades llega UN mensaje con **todo lo que hoy cumple** (precio ≤ límite, del más barato al más caro, con links; 🆕 lo nuevo, 📉 las bajas de precio, ⚠️ variantes cosméticas). Si es largo se parte en varios mensajes numerados de la misma regla. **Anti-spam** (`alert_logs`): si a la hora siguiente todo sigue igual no se envía nada; si aparece un listing nuevo (o uno baja de precio) se reenvía el resumen completo de esa regla. Una suba de precio o un listing que desaparece no genera mensaje.
4. **Fallos:** si la pasada no puede completarse (Chrome cerrado, Turnstile, Neon caído…) y el envío real está activo, llega un mensaje ⚠️ por Telegram. El siguiente `schedule` horario lo reintenta solo. Los envíos a Telegram se reintentan 3 veces (3 s, 10 s, 30 s) ante cortes de red.
5. **Sin novedades:** si la pasada corre bien pero no hay nada nuevo, llega un ✅ "pasada OK, sin novedades" (latido). Así, si no llega ningún mensaje en una hora, el monitor está caído. Se apaga con `MONITOR_HEARTBEAT=0`.

## Cambiar las reglas (precios, specs, búsquedas)
Las reglas **no están en el código ni en variables**: se cambian en la web.
```bash
npm run dev        # http://127.0.0.1:5173  (necesita DATABASE_URL en .env.local)
```
Crear/editar/pausar/borrar reglas ahí. Quedan en Neon y el worker horario las lee en cada pasada (no hay que hacer commit ni push). "Escanear ahora" en la web lanza un escaneo con Chrome visible y **envía alertas reales** por Telegram.

## Cambiar variables y ajustes
| Qué | Dónde |
|---|---|
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (local) | `.env.local` (ignorado por git; plantilla en `.env.example`) |
| Esos mismos 4 valores (en GitHub) | Settings → Secrets and variables → Actions → **Secrets** (pegar sin comillas) |
| Envío real programado | Settings → Secrets and variables → Actions → **Variables** → `MONITOR_SEND_ALERTS` = `true` (sin ella o con otro valor, las corridas horarias son simulación) |
| Frecuencia | `cron` en `.github/workflows/test-worker.yml` (hoy `7 * * * *`, cada hora) |
| Espera del challenge de Cloudflare | `CHALLENGE_WAIT_MS` en el workflow (90000 ms) |
| Perfil de Chrome del runner | `CHROME_PROFILE_DIR` (workflow: `~/.backmarket-alertas/chrome-profile`) |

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
```

## Automatización (runner self-hosted en la Mac)
GitHub-hosted runners (IP de datacenter) no pasan Cloudflare Turnstile, por eso el workflow usa `runs-on: [self-hosted, macOS]`.

**Una sola vez**
1. Instalar el runner: repo → Settings → Actions → Runners → New self-hosted runner → macOS; seguir los comandos que muestra GitHub, **fuera de la carpeta del proyecto** (p. ej. `~/actions-runner`).
2. `npm run profile:warmup` (cierra antes todo Chrome): prepara `~/.backmarket-alertas/chrome-profile` (lo siembra desde `debug/chrome-profile` si está vacío) y espera a que resuelvas el challenge a mano si aparece.
3. Cargar los 4 secretos. Probar el workflow a mano en simulación (Actions → Monitor → Run workflow, `send_alerts` sin marcar).
4. Probar **una** corrida real manual (`send_alerts` marcado) y revisar Telegram.
5. Activar el envío programado creando la variable `MONITOR_SEND_ALERTS=true`.

**Para que corra cada hora**: Mac encendida y sin reposo, sesión iniciada, `./run.sh` activo en la carpeta del runner (o `./svc.sh install`), Chrome instalado en `/Applications`. Chrome se abre visible en cada pasada.

**Seguridad:** un runner self-hosted ejecuta código del repo en tu Mac. No agregar triggers `pull_request`/`pull_request_target` mientras el repo sea público; exigir aprobación a colaboradores externos (Settings → Actions → General) o pasar el repo a privado.

**Limitaciones:** los `schedule` solo corren desde la rama por defecto, GitHub puede retrasarlos unos minutos y los desactiva tras 60 días sin actividad. Si Turnstile pide interacción en cada corrida, la ejecución desatendida no es fiable.

## Estructura
- `src/` normalizador, matcher, anti-spam, Telegram, DB y entorno · `server/` API y lógica de escaneo · `web/` UI React + Vite + Tailwind v4
- `public/` archivos estáticos de la web (`public/logo.png`: logo; Vite lo sirve en `/logo.png`, lo usan el encabezado y el favicon; nunca guardar el logo en `debug/`, que está ignorado por git)
- `scripts/` PoC del scraper, worker (`run-monitor.ts`), utilidades · `db/` esquema y migraciones (Neon) · `PLAN.md` plan y decisiones · `CLAUDE.md` guía para Claude Code
