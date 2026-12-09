import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Carga `.env.local` y luego `.env` desde la RAÍZ del proyecto (no depende del directorio desde el que se ejecute).
 * Las variables ya definidas en el entorno (p. ej. secretos de CI) tienen prioridad y no se pisan.
 * Nunca imprimir valores.
 */
const root = fileURLToPath(new URL("..", import.meta.url));

export const loadedEnvFiles: string[] = [];
for (const f of [".env.local", ".env"]) {
  if (existsSync(root + f)) {
    process.loadEnvFile(root + f);
    loadedEnvFiles.push(f);
  }
}
