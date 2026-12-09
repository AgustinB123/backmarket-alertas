/**
 * Prepara (una vez) el perfil de Chrome del runner self-hosted: abre Chrome visible con CHROME_PROFILE_DIR, entra a Back Market
 * y espera a que resuelvas el challenge de Cloudflare A MANO si aparece. No hace clics automáticos ni scraping.
 * Uso: npm run profile:warmup   (cierra la ventana de Chrome, o espera, al terminar)
 */
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const dir = process.env.CHROME_PROFILE_DIR || `${homedir()}/.backmarket-alertas/chrome-profile`;
const WAIT_MS = Number(process.env.WARMUP_WAIT_MS ?? 180_000);

await mkdir(dir, { recursive: true });
console.log(`Perfil: ${dir}`);
const context = await chromium.launchPersistentContext(dir, {
  channel: "chrome",
  headless: false,
  viewport: { width: 1366, height: 850 },
  locale: "en-US",
  args: ["--disable-blink-features=AutomationControlled"],
});
const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://www.backmarket.com/en-us", { waitUntil: "domcontentloaded", timeout: 60_000 }).catch((e) => console.log("goto:", e.message));
console.log("Si ves un challenge, resuélvelo en la ventana (hasta " + WAIT_MS / 1000 + " s)...");
await page.waitForURL((u) => !u.pathname.includes("/testchallengepage"), { timeout: WAIT_MS }).catch(() => {});
console.log(page.url().includes("/testchallengepage") ? "Sigue en el challenge: no se resolvió." : `OK: ${page.url()}`);
await page.goto("https://www.backmarket.com/en-us/search?q=macbook%20pro", { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
await page.waitForURL((u) => !u.pathname.includes("/testchallengepage"), { timeout: WAIT_MS }).catch(() => {});
console.log(page.url().includes("/testchallengepage") ? "Búsqueda: sigue en el challenge." : `Búsqueda OK: ${page.url()}`);
await context.close();
