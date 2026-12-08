// Rezerwacja fotela: wspólna dla API publicznego, API partnerów, serwera MCP i listy oczekujących.
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
import { holdKey, holdState } from './holds.js';

const DUPLICATE_KEY = 11000;

// Zwraca { reservationId, expiresAt, amount, created }. created=false: powtórzone identyczne żądanie.
// Z session (transakcja) zderzenie z cudzą rezerwacją kończy się 409 od razu, bo transakcja i tak jest przerwana.
export async function reserveSeat(collections, input, { ttlMs, partnerId, waitlistId, reservationId: presetId, session } = {}) {
  const { events, reservations, seatHolds } = collections;

  const event = await events.findOne({ _id: input.eventId }, { projection: { seats: 1, price: 1 }, session });
  if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Nie ma takiego seansu');
  if (!event.seats.includes(input.seatId)) {
    throw new HttpError(400, 'SEAT_NOT_FOUND', 'Nie ma takiego fotela w tej sali');
  }

  const key = holdKey(input.eventId, input.seatId);
  const owner = partnerId ?? null;

  // Dwie próby: jeśli między zderzeniem a odczytem cudza rezerwacja akurat wygasła
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const reservationId = presetId ?? randomUUID();

    const set = {
      eventId: input.eventId,
      seatId: input.seatId,
      reservationId,
      customerName: input.customerName,
      email: input.email,
      status: 'held',
      amount: event.price,
      expiresAt,
      createdAt: now,
    };
    const unset = { code: '', purchasedAt: '' };
    if (partnerId) set.partnerId = partnerId;
    else unset.partnerId = '';

    try {
      // Atomowo: fotel wolny (brak dokumentu) albo trzymany przez wygasłą rezerwację.
      // Jeśli fotel jest zajęty, filtr nie pasuje, upsert próbuje wstawić ten sam _id
      // i baza zwraca duplicate key. Dzięki temu z 20 równoległych prób wygrywa jedna.
      await seatHolds.updateOne({ _id: key, status: 'held', expiresAt: { $lte: now } }, { $set: set, $unset: unset }, { upsert: true, session });
    } catch (err) {
      if (err?.code !== DUPLICATE_KEY) throw err;
      if (session) throw new HttpError(409, 'SEAT_TAKEN', 'Ten fotel jest już zajęty');

      const hold = await seatHolds.findOne({ _id: key });
      const state = holdState(hold, new Date());
      if (state === 'free') continue;

      // Idempotencja: ten sam klient powtórzył to samo żądanie, oddajemy tę samą rezerwację.
      // Rezerwacja innego partnera (albo publiczna) nigdy nie jest „tą samą”.
      if (state === 'held' && (hold.partnerId ?? null) === owner && hold.email === input.email && hold.customerName === input.customerName) {
        return { reservationId: hold.reservationId, expiresAt: hold.expiresAt, amount: hold.amount ?? event.price, created: false };
      }
      throw new HttpError(409, 'SEAT_TAKEN', 'Ten fotel jest już zajęty');
    }

    const doc = {
      _id: reservationId,
      ...input,
      amount: event.price,
      status: 'held',
      expiresAt,
      createdAt: now,
      ...(partnerId && { partnerId }),
      ...(waitlistId && { waitlistId }),
    };
    try {
      await reservations.insertOne(doc, { session });
    } catch (err) {
      // Nie zostawiamy fotela zablokowanego przez rezerwację, której nie ma
      if (!session) await seatHolds.deleteOne({ _id: key, reservationId, status: 'held' }).catch(() => {});
      throw err;
    }

    return { reservationId, expiresAt, amount: event.price, created: true };
  }

  throw new HttpError(409, 'SEAT_TAKEN', 'Ten fotel jest już zajęty');
}
