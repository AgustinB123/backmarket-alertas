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

export interface CleanedValue {
  value: string;
  /** Qué hubo que limpiar (p. ej. comillas pegadas junto con el secreto). Vacío si el valor ya era limpio. */
  fixes: string[];
}

/**
 * Normaliza un valor de variable de entorno pegado a mano (típico en GitHub Secrets): `process.loadEnvFile` quita las
 * comillas de un archivo .env, pero un secreto pegado con comillas, con el prefijo `NOMBRE=` o como `psql '...'` llega tal cual.
 * Devuelve el valor limpio y la lista de arreglos aplicados (sin incluir el valor).
 */
export function cleanEnvValue(raw: string | undefined, name: string): CleanedValue {
  const fixes: string[] = [];
  let v = (raw ?? "").trim();
  if (v !== (raw ?? "")) fixes.push("espacios/saltos de línea alrededor");
  const unquote = () => {
    const m = v.match(/^(['"])(.*)\1$/s) ?? v.match(/^([“‘])(.*)[”’]$/s);
    if (m) {
      v = m[2].trim();
      if (!fixes.includes("comillas")) fixes.push("comillas");
    }
  };
  unquote();
  if (/^psql\s+/i.test(v)) {
    v = v.replace(/^psql\s+/i, "").trim();
    fixes.push("prefijo 'psql'");
    unquote();
  }
  if (v.startsWith(`${name}=`)) {
    v = v.slice(name.length + 1).trim();
    fixes.push(`prefijo '${name}='`);
    unquote();
  }
  return { value: v, fixes };
}
