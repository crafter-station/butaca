import { describe, expect, it, spyOn } from "bun:test";
import type { ParsedArgs } from "../src/args.js";
import { runCineplanet } from "../src/cineplanet.js";
import {
  CineplanetClient,
  type CpLayout,
  limaDate,
  normalizeCpSeats,
  renderCpSeats,
} from "../src/api-cineplanet.js";
import { sugerirGrupoButacas } from "../src/seat-map.js";
import { cleanSeatMap, cleanTerminalText } from "../src/text-safety.js";

describe("Cineplanet Perú", () => {
  it("inicia una sesión pública una vez y solo usa HEAD y GET", async () => {
    const calls: { url: string; method: string; cookie: string | null }[] = [];
    const request = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        cookie: new Headers(init?.headers).get("Cookie"),
      });
      if (init?.method === "HEAD")
        return new Response(null, {
          headers: {
            "Set-Cookie": "channel-token=public-test; Path=/; Secure",
          },
        });
      return Response.json({ cinemas: [], movies: [], sessions: [] });
    }) as typeof fetch;
    const client = new CineplanetClient(request);
    await client.catalog();
    expect(calls.filter((c) => c.method === "HEAD")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(3);
    expect(
      calls.slice(1).every((c) => c.cookie === "channel-token=public-test"),
    ).toBe(true);
    await expect(client.get("add-tickets")).rejects.toThrow("no permitida");
    expect(calls).toHaveLength(4);
  });

  it("renueva una sesión vencida una sola vez", async () => {
    let heads = 0;
    let gets = 0;
    const request = (async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        heads++;
        return new Response(null, {
          headers: { "Set-Cookie": `channel-token=test-${heads}; Path=/` },
        });
      }
      gets++;
      return new Response(null, { status: 403 });
    }) as typeof fetch;
    await expect(
      new CineplanetClient(request).get("cache/moviescache"),
    ).rejects.toThrow("403");
    expect(heads).toBe(2);
    expect(gets).toBe(2);
  });

  it("no confunde Lima con UTC ni acepta fechas imposibles", () => {
    const now = new Date("2026-11-10T02:00:00Z");
    expect(limaDate("hoy", now)).toBe("2026-11-09");
    expect(limaDate("mañana", now)).toBe("2026-11-10");
    expect(limaDate("mañana", new Date("2026-12-31T23:00:00Z"))).toBe(
      "2027-01-01",
    );
    expect(() => limaDate("2026-02-30", now)).toThrow("Fecha inválida");
  });

  it("preserva huecos y orienta filas desde la pantalla, sin recomendar ocupadas o accesibles", () => {
    const seat = (
      Id: string,
      Status: number,
      RowIndex: number,
      ColumnIndex: number,
    ) => ({ Id, Status, Position: { RowIndex, ColumnIndex } });
    const raw: CpLayout = {
      ResponseCode: "0",
      SeatLayoutData: {
        Areas: [
          {
            Number: 1,
            AreaCategoryCode: "regular",
            Rows: [
              {
                PhysicalName: "M",
                Seats: [
                  seat("1", 0, 0, 0),
                  seat("2", 0, 0, 2),
                  seat("3", 5, 0, 3),
                ],
              },
              {
                PhysicalName: "C",
                Seats: [
                  seat("0", 3, 10, 0),
                  seat("4", 1, 10, 1),
                  seat("5", 99, 10, 2),
                ],
              },
            ],
          },
        ],
      },
    };
    const map = normalizeCpSeats(raw);
    const seats = map.areas[0]?.seats ?? [];
    expect(seats.find((s) => s.row === "M")?.gridRow).toBe("11");
    expect(seats.find((s) => s.row === "C")?.gridRow).toBe("1");
    const rendered = renderCpSeats(map, true);
    expect(rendered.indexOf("C  ")).toBeLessThan(rendered.indexOf("M  "));
    const backRow =
      rendered.split("\n").find((line) => line.startsWith("M  ")) ?? "";
    expect(backRow.trim().split(/\s+/)).toEqual(["M", "3", "2", "1"]);
    expect(map.summary.available).toBe(2);
    expect(map.summary.accessible).toBe(1);
    expect(sugerirGrupoButacas(map, 2)).toEqual([]);
    expect(sugerirGrupoButacas(map, 1)[0]?.row).toBe("M");
  });

  it("rechaza disponibilidad inválida en lugar de inventar cero", async () => {
    const request = (async (_url: unknown, init?: RequestInit) =>
      init?.method === "HEAD"
        ? new Response(null, {
            headers: { "Set-Cookie": "channel-token=test; Path=/" },
          })
        : Response.json({
            "available-seats": -1,
            seatsTotal: 20,
          })) as typeof fetch;
    await expect(
      new CineplanetClient(request).availability("0000000007", "123"),
    ).rejects.toThrow("disponibilidad válida");
  });
  it("usa el mapa real cuando el contador excede la capacidad", async () => {
    const request = (async (url: unknown, init?: RequestInit) => {
      if (init?.method === "HEAD")
        return new Response(null, {
          headers: { "Set-Cookie": "channel-token=test; Path=/" },
        });
      if (String(url).includes("sessionavailable"))
        return Response.json({ "available-seats": 229, seatsTotal: 227 });
      return Response.json({
        ResponseCode: "0",
        SeatLayoutData: {
          Areas: [
            {
              Number: 1,
              AreaCategoryCode: "regular",
              Rows: [
                {
                  PhysicalName: "C",
                  Seats: [
                    {
                      Id: "1",
                      Status: 0,
                      Position: { RowIndex: 0, ColumnIndex: 0 },
                    },
                    {
                      Id: "2",
                      Status: 1,
                      Position: { RowIndex: 0, ColumnIndex: 1 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
    }) as typeof fetch;
    expect(
      await new CineplanetClient(request).availability("0000000007", "123"),
    ).toEqual({ available: 1, capacity: 2, pct: 50 });
  });
});

describe("salida humana de Cineplanet", () => {
  const args = (over: Partial<ParsedArgs>): ParsedArgs => ({
    command: null,
    positional: [],
    json: false,
    noCache: false,
    todas: false,
    todos: false,
    open: false,
    numeros: true,
    help: false,
    version: false,
    dryRun: false,
    yes: false,
    fields: null,
    cine: null,
    cadena: "cineplanet-pe",
    peli: null,
    fecha: null,
    formato: null,
    idioma: null,
    libres: null,
    asientos: null,
    asignada: false,
    orden: null,
    cantidad: 2,
    mejorAsiento: false,
    preflight: false,
    email: null,
    password: null,
    ...over,
  });

  async function capture(run: () => Promise<number>) {
    const out: string[] = [];
    const err: string[] = [];
    const outSpy = spyOn(process.stdout, "write").mockImplementation(((
      chunk: unknown,
    ) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const errSpy = spyOn(process.stderr, "write").mockImplementation(((
      chunk: unknown,
    ) => {
      err.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      return { code: await run(), out: out.join(""), err: err.join("") };
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  async function withFetch<T>(
    request: typeof fetch,
    run: () => Promise<T>,
  ): Promise<T> {
    const original = globalThis.fetch;
    globalThis.fetch = request;
    try {
      return await run();
    } finally {
      globalThis.fetch = original;
    }
  }

  // La fecha se arma en la zona de Lima: un ISO en UTC al que solo se le suman 24 horas cae fuera
  // del día que filtra `recomendar` cuando la hora UTC está entre las 00:00 y las 05:00.
  const limaDay = (days: number) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Lima",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(Date.now() + days * 86_400_000));
  const showtime = `${limaDay(1)}T20:00:00-05:00`;
  const hostile = {
    cinema: {
      ID: "7",
      name: "Cine\u001b[31mRojo\u001b[0m\u202eCentro\u0007",
      address: "Av. \u001b]0;pwned\u0007 Lima ",
      city: "Lima\u200f",
      secondAddress: "Per\u00fa\u2066",
      latitude: "-12.05",
      longitude: "-77.04",
      formattedCinemaName: "cp-centro-civico",
    },
    movie: {
      id: "m1",
      title: "Clay\u001b[2Jface\u202e",
      movieDetailsUrl: "clayface",
      runTime: 120,
      ratingDescription: "+14",
      formats: ["2D\u001b[0m"],
      isNewRelease: false,
      isComingSoon: false,
      isPreSale: false,
      cinemas: [{ cinemaId: "7", dates: [{ date: "", sessions: ["s1"] }] }],
    },
    session: {
      id: "s1",
      sessionId: "12345",
      showtime,
      screenName: "Sala\u0007 3",
      formats: ["2D"],
      languages: ["DOBLADA"],
    },
    layout: {
      ResponseCode: "0",
      SeatLayoutData: {
        Areas: [
          {
            Number: 1,
            AreaCategoryCode: "regular",
            Rows: [
              {
                PhysicalName: "M\u202e",
                Seats: [
                  {
                    Id: "1\u001b[2J",
                    Status: 0,
                    Position: { RowIndex: 0, ColumnIndex: 0 },
                  },
                  {
                    Id: "2\u0007",
                    Status: 0,
                    Position: { RowIndex: 0, ColumnIndex: 1 },
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  };

  const request = (async (url: unknown, init?: RequestInit) => {
    if (init?.method === "HEAD")
      return new Response(null, {
        headers: { "Set-Cookie": "channel-token=test; Path=/" },
      });
    const target = String(url);
    if (target.includes("cinemascache"))
      return Response.json({ cinemas: [hostile.cinema] });
    if (target.includes("moviescache"))
      return Response.json({ movies: [hostile.movie] });
    if (target.includes("sessioncache"))
      return Response.json({ sessions: [hostile.session] });
    if (target.includes("seatplan")) return Response.json(hostile.layout);
    return Response.json({});
  }) as typeof fetch;

  const FORBIDDEN = ["\u001b", "\u0007", "\u202e", "\u200f", "\u2066"];

  it("dibuja el catálogo sin controles, ANSI ni bidi", async () => {
    const result = await withFetch(request, () =>
      capture(() => runCineplanet(args({ command: "cines" }), null, false)),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("CineRojoCentro");
    for (const char of FORBIDDEN) expect(result.out.includes(char)).toBe(false);

    const cartelera = await withFetch(request, () =>
      capture(() =>
        runCineplanet(
          args({ command: "cartelera" }),
          "cp-centro-civico",
          false,
        ),
      ),
    );
    expect(cartelera.code).toBe(0);
    expect(cartelera.out).toContain("Clayface");
    for (const char of FORBIDDEN)
      expect(cartelera.out.includes(char)).toBe(false);
  });

  it("dibuja butacas y sugerencias sin controles del proveedor", async () => {
    const result = await withFetch(request, () =>
      capture(() =>
        runCineplanet(
          args({ command: "butacas", positional: ["12345"] }),
          "cp-centro-civico",
          false,
        ),
      ),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("Sugeridas:");
    for (const char of FORBIDDEN) expect(result.out.includes(char)).toBe(false);
    expect(result.out).toContain("M");
    expect(result.out).toContain("1");
  });

  it("mantiene el JSON del proveedor estructurado", async () => {
    const result = await withFetch(request, () =>
      capture(() => runCineplanet(args({ command: "cines" }), null, true)),
    );
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.out);
    expect(envelope.data[0].name).toBe(hostile.cinema.name);
  });

  it("rechaza medidas de mapa imposibles", () => {
    const withRows = (rows: unknown): CpLayout =>
      ({
        ResponseCode: "0",
        SeatLayoutData: {
          Areas: [{ Number: 1, AreaCategoryCode: "regular", Rows: rows }],
        },
      }) as CpLayout;
    const seat = (rowIndex: number, columnIndex: number) => ({
      Id: "1",
      Status: 0,
      Position: { RowIndex: rowIndex, ColumnIndex: columnIndex },
    });

    expect(() =>
      normalizeCpSeats(
        withRows([{ PhysicalName: "A", Seats: [seat(5000, 0)] }]),
      ),
    ).toThrow("posiciones válidas");
    expect(() =>
      normalizeCpSeats(withRows([{ PhysicalName: "A", Seats: [seat(0, -1)] }])),
    ).toThrow("posiciones válidas");
    expect(() =>
      normalizeCpSeats(
        withRows([
          {
            PhysicalName: "A",
            Seats: Array.from({ length: 5001 }, () => seat(0, 0)),
          },
        ]),
      ),
    ).toThrow("posiciones válidas");
    expect(() => normalizeCpSeats(withRows(undefined))).toThrow("legibles");
    expect(() => normalizeCpSeats(withRows([]))).toThrow("legibles");
    expect(() =>
      normalizeCpSeats({
        ResponseCode: "0",
        SeatLayoutData: { Areas: [] },
      } as unknown as CpLayout),
    ).toThrow("legibles");
  });

  it("no toca la red en comandos no soportados", async () => {
    let requests = 0;
    const counting = (async () => {
      requests += 1;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    for (const command of [
      "auth",
      "elegir",
      "reservar",
      "estrenos",
      "config",
    ]) {
      const result = await withFetch(counting, () =>
        capture(() => runCineplanet(args({ command }), null, false)),
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain("sin reservas ni precios");
    }
    const preflight = await withFetch(counting, () =>
      capture(() =>
        runCineplanet(args({ command: "cines", preflight: true }), null, false),
      ),
    );
    expect(preflight.code).toBe(1);
    expect(requests).toBe(0);
  });

  it("acota la cantidad de áreas y rechaza áreas vacías", () => {
    const seat = {
      Id: "1",
      Status: 0,
      Position: { RowIndex: 0, ColumnIndex: 0 },
    };
    const area = (number: number, rows: unknown) => ({
      Number: number,
      AreaCategoryCode: "regular",
      Rows: rows,
    });
    const layout = (areas: unknown[]) =>
      ({
        ResponseCode: "0",
        SeatLayoutData: { Areas: areas },
      }) as unknown as CpLayout;
    const row = { PhysicalName: "A", Seats: [seat] };

    const full = Array.from({ length: 10 }, (_, index) =>
      area(index + 1, [row]),
    );
    expect(normalizeCpSeats(layout(full)).summary.total).toBe(10);
    expect(() =>
      normalizeCpSeats(
        layout(
          Array.from({ length: 11 }, (_, index) => area(index + 1, [row])),
        ),
      ),
    ).toThrow("legibles");
    expect(() => normalizeCpSeats(layout([area(1, [])]))).toThrow("legibles");
    expect(() =>
      normalizeCpSeats(layout([area(1, [{ PhysicalName: "A", Seats: [] }])])),
    ).toThrow("legibles");
  });

  const collide = {
    cinemas: [{ ...hostile.cinema }],
    movies: [
      {
        ...hostile.movie,
        id: "m1",
        title: "Clay\u001b[31mface",
        movieDetailsUrl: "clayface",
        cinemas: [{ cinemaId: "7", dates: [{ date: "", sessions: ["s1"] }] }],
      },
      {
        ...hostile.movie,
        id: "m2",
        title: "Clayface 2\u202e",
        movieDetailsUrl: "clayface-2",
        cinemas: [{ cinemaId: "7", dates: [{ date: "", sessions: ["s1"] }] }],
      },
    ],
    sessions: [{ ...hostile.session, id: "s1", sessionId: "12345" }],
    // dos butacas que solo se distinguen por controles: limpiadas colapsan en "M-1"
    layout: {
      ResponseCode: "0",
      SeatLayoutData: {
        Areas: [
          {
            Number: 1,
            AreaCategoryCode: "regular",
            Rows: [
              {
                PhysicalName: "M\u202e",
                Seats: [
                  {
                    Id: "1\u001b[31m",
                    Status: 0,
                    Position: { RowIndex: 0, ColumnIndex: 0 },
                  },
                  {
                    Id: "1",
                    Status: 0,
                    Position: { RowIndex: 0, ColumnIndex: 1 },
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  };

  const collideRequest = (async (url: unknown, init?: RequestInit) => {
    if (init?.method === "HEAD")
      return new Response(null, {
        headers: { "Set-Cookie": "channel-token=test; Path=/" },
      });
    const target = String(url);
    if (target.includes("cinemascache"))
      return Response.json({ cinemas: collide.cinemas });
    if (target.includes("moviescache"))
      return Response.json({ movies: collide.movies });
    if (target.includes("sessioncache"))
      return Response.json({ sessions: collide.sessions });
    if (target.includes("sessionavailable"))
      return Response.json({ "available-seats": 2, seatsTotal: 2 });
    if (target.includes("seatplan")) return Response.json(collide.layout);
    return Response.json({});
  }) as typeof fetch;

  it("muestra los slugs como datos y no como comando para copiar", async () => {
    const result = await withFetch(collideRequest, () =>
      capture(() =>
        runCineplanet(
          args({ command: "recomendar", peli: "clay" }),
          "cp-centro-civico",
          true,
        ),
      ),
    );
    expect(result.code).toBe(1);
    const { hint, message } = JSON.parse(result.out).error;
    expect(message).toBe("Coinciden varias películas.");
    expect(hint.startsWith("Películas: ")).toBe(true);
    expect(hint).toContain("Clayface (clayface)");
    expect(hint).toContain("Clayface 2 (clayface-2)");
    expect(hint).not.toContain("--peli");
    for (const char of FORBIDDEN) expect(hint.includes(char)).toBe(false);
  });

  it("ordena con las etiquetas del proveedor y limpia solo lo dibujado", async () => {
    const run = (machine: boolean) =>
      withFetch(collideRequest, () =>
        capture(() =>
          runCineplanet(
            args({
              command: "recomendar",
              peli: "clayface-2",
              fecha: "mañana",
              cantidad: 2,
            }),
            "cp-centro-civico",
            machine,
          ),
        ),
      );
    const json = await run(true);
    const human = await run(false);
    expect(json.code).toBe(0);
    expect(human.code).toBe(0);

    const labels: string[] = JSON.parse(json.out).data.seats.map(
      (seat: { label: string }) => seat.label,
    );
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
    const line =
      human.out
        .split("\n")
        .find((item) => item.startsWith("Butacas sugeridas:")) ?? "";
    expect(line.replace("Butacas sugeridas: ", "").split(", ")).toEqual(
      labels.map(cleanTerminalText),
    );
    for (const char of FORBIDDEN) expect(human.out.includes(char)).toBe(false);
  });

  it("limpiar las etiquetas antes del ranking perdería un asiento", () => {
    const map = normalizeCpSeats(collide.layout as unknown as CpLayout);
    const raw = sugerirGrupoButacas(map, 2);
    const cleaned = sugerirGrupoButacas(cleanSeatMap(map), 2);
    expect(new Set(raw.map((seat) => seat.number))).toEqual(
      new Set(["1\u001b[31m", "1"]),
    );
    // las dos etiquetas colapsan en "M-1": el mapa de puntajes devuelve el mismo asiento dos veces
    expect(new Set(cleaned.map((seat) => seat.number)).size).toBe(1);
  });

  it("mantiene el orden de sugerencias de butacas en humano y JSON", async () => {
    const run = (machine: boolean) =>
      withFetch(request, () =>
        capture(() =>
          runCineplanet(
            args({ command: "butacas", positional: ["12345"] }),
            "cp-centro-civico",
            machine,
          ),
        ),
      );
    const json = await run(true);
    const human = await run(false);
    expect(json.code).toBe(0);
    expect(human.code).toBe(0);
    const labels: string[] = JSON.parse(json.out).data.sugeridas.map(
      (seat: { label: string }) => seat.label,
    );
    const line =
      human.out.split("\n").find((item) => item.startsWith("Sugeridas:")) ?? "";
    expect(line.replace("Sugeridas: ", "").split(", ")).toEqual(
      labels.map(cleanTerminalText),
    );
  });
});
