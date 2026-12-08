// Etap V, karta C: serwer MCP (Streamable HTTP) dla asystentów AI pod /api/mcp.
// Asystent może szukać wydarzeń, sprawdzać wolne miejsca i rezerwować. Płacić nie może:
// dostaje link do płatności, który przekazuje użytkownikowi.
import { Router } from 'express';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HttpError } from '../errors.js';
import { isReservationId } from '../validation.js';
import { takenSeatIds, isSoldOut } from '../availability.js';
import { reserveSeat } from '../reserve.js';
import { reservationState } from '../holds.js';

const TZ = 'Europe/Warsaw';
const localDate = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: TZ }); // RRRR-MM-DD
const zloty = (grosze) => `${(grosze / 100).toLocaleString('pl-PL', { minimumFractionDigits: grosze % 100 ? 2 : 0 })} zł`;
const normalize = (text) => String(text).toLocaleLowerCase('pl-PL').normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/ł/g, 'l');

const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const failure = (text) => ({ isError: true, content: [{ type: 'text', text }] });

export function mcpApi(collections, { auth, config }) {
  const { events, reservations, seatHolds } = collections;
  const paymentUrl = (reservationId) => `${config.publicUrl}/reservations/${reservationId}`;

  // Błąd narzędzia to wynik z isError, żeby asystent mógł go przeczytać i wyjaśnić użytkownikowi
  const tool = (fn) => async (args) => {
    try {
      return result(await fn(args));
    } catch (err) {
      if (err instanceof HttpError) return failure(`${err.code}: ${err.message}`);
      console.error('MCP:', err);
      return failure('INTERNAL: błąd serwera, spróbuj ponownie');
    }
  };

  async function describe(event) {
    const taken = await takenSeatIds(seatHolds, event._id);
    return {
      eventId: event._id,
      title: event.title,
      startsAt: event.startsAt,
      localDate: localDate(event.startsAt),
      weekday: new Date(event.startsAt).toLocaleDateString('pl-PL', { weekday: 'long', timeZone: TZ }),
      localTime: new Date(event.startsAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: TZ }),
      hall: event.hall,
      genre: event.genre,
      durationMin: event.durationMin,
      price: event.price,
      priceLabel: zloty(event.price),
      freeSeats: event.seats.length - taken.length,
      totalSeats: event.seats.length,
      soldOut: isSoldOut(event, taken),
    };
  }

  function buildServer(partner) {
    const server = new McpServer({ name: 'kino-rzutnik', version: '1.0.0' });

    server.registerTool(
      'search_events',
      {
        title: 'Szukaj wydarzeń',
        description: 'Wyszukuje seanse w kinie. Bez parametrów zwraca cały repertuar. Daty podawaj jako RRRR-MM-DD (czas warszawski). Wynik zawiera liczbę wolnych miejsc.',
        inputSchema: {
          query: z.string().max(100).optional().describe('Fragment tytułu, gatunku albo sali, np. "komedia"'),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Najwcześniejsza data seansu, RRRR-MM-DD'),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Najpóźniejsza data seansu, RRRR-MM-DD'),
          onlyWithFreeSeats: z.boolean().optional().describe('Tylko seanse, na które są wolne miejsca'),
        },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ query, from, to, onlyWithFreeSeats }) => {
        const all = await events.find({}).sort({ startsAt: 1 }).toArray();
        const needle = query ? normalize(query) : null;
        const matching = all.filter((e) => {
          const date = localDate(e.startsAt);
          if (from && date < from) return false;
          if (to && date > to) return false;
          return !needle || normalize(`${e.title} ${e.genre} ${e.hall}`).includes(needle);
        });
        const described = await Promise.all(matching.map(describe));
        return { events: onlyWithFreeSeats ? described.filter((e) => e.freeSeats > 0) : described };
      }),
    );

    server.registerTool(
      'get_seats',
      {
        title: 'Sprawdź wolne miejsca',
        description: 'Zwraca listę wolnych i zajętych foteli na seansie. Fotel ma id w formacie rząd + numer, np. "F7".',
        inputSchema: { eventId: z.string().min(1).max(200).describe('Id seansu z search_events') },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ eventId }) => {
        const event = await events.findOne({ _id: eventId });
        if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Nie ma takiego seansu');
        const taken = new Set(await takenSeatIds(seatHolds, eventId));
        return {
          eventId,
          title: event.title,
          price: event.price,
          priceLabel: zloty(event.price),
          freeSeats: event.seats.filter((s) => !taken.has(s)),
          takenSeats: event.seats.filter((s) => taken.has(s)),
          soldOut: isSoldOut(event, [...taken]),
        };
      }),
    );

    server.registerTool(
      'reserve_seat',
      {
        title: 'Zarezerwuj miejsce',
        description: 'Rezerwuje jedno miejsce dla użytkownika. Zwraca paymentUrl: link do płatności, który MUSISZ przekazać użytkownikowi, bo tylko on może zapłacić. Rezerwacja wygasa o expiresAt, wtedy miejsce wraca do puli. Zapytaj użytkownika o imię i e-mail, nie wymyślaj ich.',
        inputSchema: {
          eventId: z.string().min(1).max(200),
          seatId: z.string().min(1).max(20).describe('Np. "F7"'),
          customerName: z.string().min(1).max(100).describe('Imię i nazwisko osoby, która pójdzie do kina'),
          email: z.string().min(3).max(254).describe('E-mail użytkownika, na który przyjdzie bilet'),
        },
      },
      tool(async (args) => {
        const input = {
          eventId: args.eventId.trim(),
          seatId: args.seatId.trim(),
          customerName: args.customerName.trim(),
          email: args.email.trim().toLowerCase(),
        };
        if (!input.customerName) throw new HttpError(400, 'VALIDATION', 'Pole customerName nie może być puste');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) throw new HttpError(400, 'VALIDATION', 'Niepoprawny adres e-mail');
        const r = await reserveSeat(collections, input, { ttlMs: config.reservationTtlMs, partnerId: partner.id });
        return {
          reservationId: r.reservationId,
          expiresAt: r.expiresAt,
          amount: r.amount,
          amountLabel: zloty(r.amount),
          paymentUrl: paymentUrl(r.reservationId),
          note: 'Przekaż paymentUrl użytkownikowi. Miejsce jest jego do expiresAt, potem wraca do puli.',
        };
      }),
    );

    server.registerTool(
      'get_reservation',
      {
        title: 'Sprawdź rezerwację',
        description: 'Zwraca stan rezerwacji założonej przez tego partnera: held (czeka na płatność), paid (opłacona, jest kod biletu) albo expired (wygasła).',
        inputSchema: { reservationId: z.string().min(1).max(100) },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ reservationId }) => {
        const reservation = isReservationId(reservationId) ? await reservations.findOne({ _id: reservationId, partnerId: partner.id }) : null;
        if (!reservation) throw new HttpError(404, 'RESERVATION_NOT_FOUND', 'Nie ma takiej rezerwacji');
        const { state, hold } = await reservationState(seatHolds, reservation);
        const status = state === 'purchased' ? 'paid' : state;
        return {
          reservationId,
          eventId: reservation.eventId,
          seatId: reservation.seatId,
          status,
          expiresAt: reservation.expiresAt,
          ...(status === 'paid' && { code: hold.code }),
          ...(status === 'held' && { paymentUrl: paymentUrl(reservationId) }),
        };
      }),
    );

    return server;
  }

  const router = Router();
  router.use(auth);
  router.use(express.json({ limit: '100kb' }));

  // Tryb bezstanowy: każde żądanie dostaje własny serwer i transport, więc nic nie trzeba trzymać między żądaniami
  router.post('/', async (req, res) => {
    const server = buildServer(req.partner);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP:', err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Błąd serwera' }, id: null });
    }
  });

  // Bez sesji nie ma strumienia serwera do klienta
  const notAllowed = (req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Ten serwer MCP przyjmuje tylko POST' }, id: null });
  };
  router.get('/', notAllowed);
  router.delete('/', notAllowed);

  return router;
}
