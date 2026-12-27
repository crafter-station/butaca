/**
 * Texto que viene de un proveedor y se dibuja en la terminal.
 *
 * Una sala, una película o un asiento con secuencias de escape podrían mover el
 * cursor, borrar la línea anterior o cambiar el color de lo que sigue, y con
 * caracteres de control bidireccional podrían invertir el orden visible de un
 * mensaje. Nada de eso es información que el usuario pidió, así que se quita en
 * el borde de la salida humana. La salida JSON no se toca: ahí cada valor va
 * escapado y el agente lee el dato crudo.
 */

import type { SeatMap } from "./seat-map.js";

/** Secuencias de escape ANSI: CSI, OSC y las de un byte. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences from provider strings
const ANSI = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/g;
/** Controles C0 y C1, incluidos ESC, tab, retorno de carro y salto de línea. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/C1 control characters from provider strings
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/** Marcas bidireccionales que reordenan lo que se ve. */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function cleanTerminalText(value: string): string {
  return value.replace(ANSI, "").replace(CONTROL, "").replace(BIDI, "");
}

function cleanValue(value: unknown): unknown {
  if (typeof value === "string") return cleanTerminalText(value);
  if (Array.isArray(value)) return value.map(cleanValue);
  return value;
}

/** Copia de una fila con sus strings (y los de sus arrays) limpios. */
export function cleanTerminalRow<T extends Record<string, unknown>>(row: T): T {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row))
    clean[key] = cleanValue(value);
  return clean as T;
}

/** Copia del mapa con las etiquetas de fila y número tal como se dibujan. */
export function cleanSeatMap(map: SeatMap): SeatMap {
  return {
    ...map,
    areas: map.areas.map((area) => ({
      ...area,
      seats: area.seats.map((seat) => ({
        ...seat,
        row: cleanTerminalText(seat.row),
        number: cleanTerminalText(seat.number),
      })),
    })),
  };
}
