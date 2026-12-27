import { ApiError, nowIso, source } from "./api.js";
import {
  anchoVisible,
  bold,
  dim,
  errDim,
  errRed,
  padVisible,
} from "./style.js";
import { cleanTerminalText } from "./text-safety.js";
import type { Envelope, EnvelopeMeta } from "./types.js";

export interface Flags {
  json: boolean;
  noCache: boolean;
  todas: boolean;
  todos: boolean;
  open: boolean;
  numeros: boolean;
  help: boolean;
  version: boolean;
  fields: string[] | null;
}

export function resolveMachineMode(flags: Flags): boolean {
  return flags.json || !process.stdout.isTTY;
}

/**
 * Host que se reporta en `meta.source`.
 *
 * Es estado de módulo por la misma razón que `setNoCache`: `ok()` se llama desde
 * todos los comandos y pasarle el provider a cada uno solo para nombrar la
 * fuente sería ruido en veinte firmas. El CLI lo fija una vez al resolver la
 * cadena. Sin fijarlo queda el de Cinemark, que era el único host cuando se
 * escribió el envelope.
 */
let sourceActivo = source;

export function setSource(host: string): void {
  sourceActivo = host;
}

/**
 * Fuente de los comandos que no salen a la red. `config`, `cadenas` y `schema`
 * leen prefs del disco y el registro compilado; reportar el host de una cadena
 * ahí es una afirmación falsa, y `meta` existe justamente para que un agente
 * sepa de dónde salió el dato. `cached` queda en false porque no hay caché de
 * CDN que evitar: el disco se lee siempre.
 */
export const SOURCE_LOCAL = "local";

export function setSourceLocal(): void {
  sourceActivo = SOURCE_LOCAL;
}

export function ok<T>(data: T, nextSteps?: string[]): Envelope<T> {
  const meta: EnvelopeMeta = {
    source: sourceActivo,
    fetchedAt: nowIso(),
    cached: false,
  };
  if (nextSteps && nextSteps.length > 0) {
    meta.nextSteps = nextSteps;
  }
  return { ok: true, data, meta };
}

export function fail(error: ApiError): Envelope<never> {
  const metadata = {
    ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
    ...(error.sideEffect === undefined ? {} : { sideEffect: error.sideEffect }),
  };
  return {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      hint: error.hint,
      ...metadata,
    },
  };
}

const EXIT_1_CODES = new Set([
  "BAD_INPUT",
  "NOT_FOUND",
  "AUTH_REQUIRED",
  "AUTH_EXPIRED",
  "AUTH_FAILED",
  "PRICES_UNAVAILABLE",
  "SEATS_UNAVAILABLE",
]);

export function exitCodeFor(envelope: Envelope<unknown>): number {
  if (envelope.ok) return 0;
  if (EXIT_1_CODES.has(envelope.error.code)) {
    return 1;
  }
  return 2;
}

export function printEnvelope(envelope: Envelope<unknown>): void {
  process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
}

export function reportError(machineMode: boolean, error: ApiError): number {
  const envelope = fail(error);
  if (machineMode) {
    // El envelope de error es salida estructurada, no diagnóstico: va a stdout
    // como el de éxito. Si va a stderr, un `--json | jq` recibe stdout vacío y
    // el agente pierde el code y el hint que existen para que se recupere.
    process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
  } else {
    // El rojo marca el estado, el code lo nombra para que se pueda buscar, y
    // el hint va en dim porque es la salida, no el problema. El mensaje y el
    // hint pueden citar texto del proveedor, así que se limpian antes de ir a
    // la terminal.
    process.stderr.write(
      `${errRed("Error")} ${errDim(`[${error.code}]`)} ${cleanTerminalText(error.message)}\n`,
    );
    process.stderr.write(`  ${errDim(cleanTerminalText(error.hint))}\n`);
  }
  return exitCodeFor(envelope);
}

export function applyFields<T extends Record<string, unknown>>(
  rows: T[],
  fields: string[] | null,
): Array<Record<string, unknown>> {
  if (!fields || fields.length === 0) return rows;

  // Un campo inexistente devolvía objetos vacíos sin avisar. Los nombres válidos
  // difieren entre JSON y tabla, así que el error tiene que nombrarlos.
  const first = rows[0];
  if (first) {
    const validos = Object.keys(first);
    const invalidos = fields.filter((f) => !validos.includes(f));
    if (invalidos.length > 0) {
      throw new ApiError(
        "BAD_INPUT",
        `Campo desconocido: ${invalidos.join(", ")}`,
        `Campos disponibles: ${validos.join(", ")}`,
      );
    }
  }

  return rows.map((row) => {
    const picked: Record<string, unknown> = {};
    for (const field of fields) {
      if (field in row) {
        picked[field] = row[field];
      }
    }
    return picked;
  });
}

export function renderTable(
  rows: Array<Record<string, unknown>>,
  columns: string[],
): string {
  if (rows.length === 0) {
    return "Sin resultados.";
  }

  const headers = columns;
  const cellValues = rows.map((row) =>
    headers.map((header) => stringifyCell(row[header])),
  );

  // Ancho visible, no .length: las celdas pueden traer escapes ANSI que no
  // ocupan columnas pero sí cuentan como caracteres.
  const widths = headers.map((header, i) => {
    const lengths = [
      anchoVisible(header),
      ...cellValues.map((cells) => anchoVisible(cells[i] ?? "")),
    ];
    return Math.max(...lengths);
  });

  const headerLine = headers
    .map((header, i) => padVisible(bold(header), widths[i] ?? 0))
    .join("  ")
    .trimEnd();
  const separatorLine = dim(widths.map((w) => "─".repeat(w)).join("  "));
  const bodyLines = cellValues.map((cells) =>
    cells
      .map((cell, i) => padVisible(cell, widths[i] ?? 0))
      .join("  ")
      .trimEnd(),
  );

  return [headerLine, separatorLine, ...bodyLines].join("\n");
}

function stringifyCell(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}
