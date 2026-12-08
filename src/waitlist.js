// Lista oczekujących (etap IV).
//
// Wpis: waiting -> offered (ma zarezerwowane miejsce) -> done (kupił bilet) | missed (nie zapłacił na czas albo mail nie doszedł).
// Z waiting lub offered można też przejść do left (wypisał się).
//
// Miejsce dla osoby z kolejki to zwykła rezerwacja z etapu I. Ofertę wystawia jeden proces w tle (sweeper),
// więc nie zależy od ruchu w systemie: po restarcie zaczyna od zaległych, nic nie ginie.
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.js';
import { holdKey } from './holds.js';
import { takenSeatIds, isSoldOut } from './availability.js';
import { withLock } from './locks.js';
import { enqueue } from './jobs.js';
import { reserveSeat } from './reserve.js';
import { waitlistOfferEmail } from './mail.js';

const DUPLICATE_KEY = 11000;
const ACTIVE = ['waiting', 'offered'];

export function createWaitlist(collections, { mailer, config }) {
  const { events, seatHolds, waitlist, counters } = collections;

  async function position(entry) {
    if (entry.status !== 'waiting') return null;
    return 1 + (await waitlist.countDocuments({ eventId: entry.eventId, status: 'waiting', seq: { $lt: entry.seq } }));
  }

  async function join({ eventId, email, customerName }) {
    const event = await events.findOne({ _id: eventId }, { projection: { seats: 1 } });
    if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Nie ma takiego seansu');

    // Powtórzony zapis tego samego e-maila zwraca ten sam wpis, także gdy wydarzenie przestało już być wyprzedane
    const existing = await waitlist.findOne({ eventId, email, active: true });
    if (existing) return { waitlistId: existing._id, position: await position(existing), created: false };

    const taken = await takenSeatIds(seatHolds, eventId);
    if (!isSoldOut(event, taken)) throw new HttpError(409, 'NOT_SOLD_OUT', 'Na ten seans są jeszcze wolne miejsca, nie trzeba czekać na liście');

    const { seq } = await counters.findOneAndUpdate({ _id: `waitlist:${eventId}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    const entry = { _id: randomUUID(), eventId, email, customerName, status: 'waiting', active: true, seq, createdAt: new Date() };
    try {
      await waitlist.insertOne(entry);
    } catch (err) {
      if (err?.code !== DUPLICATE_KEY) throw err;
      // Drugie, równoległe żądanie tego samego e-maila było szybsze
      const winner = await waitlist.findOne({ eventId, email, active: true });
      if (!winner) throw err;
      return { waitlistId: winner._id, position: await position(winner), created: false };
    }
    return { waitlistId: entry._id, position: await position(entry), created: true };
  }

  async function get(id) {
    const entry = typeof id === 'string' ? await waitlist.findOne({ _id: id }) : null;
    if (!entry) throw new HttpError(404, 'WAITLIST_NOT_FOUND', 'Nie ma takiego wpisu na liście oczekujących');
    return entry;
  }

  // Miejsce wraca do puli od razu, bez czekania na expiresAt
  async function releaseSeat(entry) {
    if (!entry.reservationId) return;
    await seatHolds.updateOne(
      { _id: holdKey(entry.eventId, entry.seatId), reservationId: entry.reservationId, status: 'held' },
      { $set: { expiresAt: new Date() } },
    );
  }

  // Oferta przepada (mail nie doszedł albo klient nie zapłacił): status missed, miejsce wolne, kolejka idzie dalej
  async function failOffer(entry, reason) {
    const missed = await waitlist.findOneAndUpdate(
      { _id: entry._id, status: 'offered' },
      { $set: { status: 'missed', active: false, missedAt: new Date(), missedReason: reason } },
    );
    if (!missed) return false;
    await releaseSeat(entry);
    await promoteEvent(entry.eventId);
    return true;
  }

  async function leave(id) {
    const entry = await get(id);
    if (entry.status === 'done') throw new HttpError(409, 'ALREADY_PURCHASED', 'Ten wpis zakończył się zakupem biletu');
    if (entry.status === 'left' || entry.status === 'missed') return { status: entry.status };

    const left = await waitlist.findOneAndUpdate(
      { _id: entry._id, status: { $in: ACTIVE } },
      { $set: { status: 'left', active: false, leftAt: new Date() } },
      { returnDocument: 'before' },
    );
    if (!left) return { status: (await get(id)).status };
    if (left.status === 'offered') {
      await releaseSeat(left);
      await promoteEvent(left.eventId);
    }
    return { status: 'left' };
  }

  // Jedno wystawienie oferty: rezerwacja miejsca, zmiana wpisu i zlecenie maila w jednej transakcji
  async function offerSeat(entry, seatId) {
    const reservationId = randomUUID();
    try {
      await collections.transaction(async (session) => {
        const { expiresAt } = await reserveSeat(
          collections,
          { eventId: entry.eventId, seatId, customerName: entry.customerName, email: entry.email },
          { ttlMs: config.reservationTtlMs, reservationId, waitlistId: entry._id, session },
        );
        const claimed = await waitlist.updateOne(
          { _id: entry._id, status: 'waiting' },
          { $set: { status: 'offered', seatId, reservationId, offeredAt: new Date(), offerExpiresAt: expiresAt } },
          { session },
        );
        // Wpis zdążył się wypisać: wycofujemy też rezerwację
        if (!claimed.modifiedCount) throw new HttpError(409, 'ENTRY_CHANGED', 'Wpis zmienił stan');
        await enqueue(collections, `waitlist-offer:${reservationId}`, 'waitlist-offer-email', { reservationId }, { session });
      });
      return true;
    } catch (err) {
      if (err instanceof HttpError) return false; // miejsce zajęte albo wpis się zmienił: nic się nie zapisało
      throw err;
    }
  }

  async function settleOffers(eventId, now) {
    const offered = await waitlist.find({ eventId, status: 'offered' }).toArray();
    for (const entry of offered) {
      const hold = await seatHolds.findOne({ _id: holdKey(eventId, entry.seatId) });
      if (hold?.reservationId === entry.reservationId && hold.status === 'purchased') {
        await waitlist.updateOne({ _id: entry._id, status: 'offered' }, { $set: { status: 'done', active: false, doneAt: now } });
      } else if (entry.offerExpiresAt <= now) {
        await waitlist.updateOne(
          { _id: entry._id, status: 'offered' },
          { $set: { status: 'missed', active: false, missedAt: now, missedReason: 'nie zapłacił na czas' } },
        );
      }
    }
  }

  // Pod blokadą seansu, żeby dwa przebiegi naraz nie wystawiły dwóch ofert na jedno miejsce.
  // Wolne miejsca rozdajemy po kolei pierwszym osobom z kolejki: dwa miejsca to dwie różne osoby.
  async function promoteEvent(eventId) {
    const { busy } = await withLock(
      collections,
      `waitlist:${eventId}`,
      async () => {
        await settleOffers(eventId, new Date());

        const event = await events.findOne({ _id: eventId }, { projection: { seats: 1 } });
        if (!event) return;
        const taken = new Set(await takenSeatIds(seatHolds, eventId));
        for (const seatId of event.seats) {
          if (taken.has(seatId)) continue;
          // Kolejne osoby, dopóki któraś nie przyjmie oferty (wpis mógł się właśnie zmienić)
          for (let attempt = 0; attempt < 5; attempt++) {
            const next = await waitlist.findOne({ eventId, status: 'waiting' }, { sort: { seq: 1 } });
            if (!next) return;
            if (await offerSeat(next, seatId)) break;
            if (await isSeatTaken(eventId, seatId)) break;
          }
        }
      },
      { holdMs: 30_000, waitMs: 0 },
    );
    return !busy;
  }

  async function isSeatTaken(eventId, seatId) {
    return (await takenSeatIds(seatHolds, eventId)).includes(seatId);
  }

  async function sweep() {
    const eventIds = await waitlist.distinct('eventId', { active: true });
    for (const eventId of eventIds) await promoteEvent(eventId);
  }

  function startSweeper() {
    let stopped = false;
    let timer;
    const tick = async () => {
      if (stopped) return;
      try {
        await sweep();
      } catch (err) {
        console.error('Lista oczekujących:', err.message);
      }
      if (!stopped) {
        timer = setTimeout(tick, config.waitlistSweepMs);
        timer.unref();
      }
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  const handlers = {
    // Mail z ofertą. Klucz idempotencji Resend: powtórka zadania nie wyśle drugiego maila.
    async 'waitlist-offer-email'({ reservationId }) {
      const entry = await waitlist.findOne({ reservationId });
      // Oferta już nieaktualna (wypisał się, kupił, przepadła): nikogo nie męczymy
      if (!entry || entry.status !== 'offered') return;
      if (!mailer) return console.warn(`Brak Resend: pomijam mail z ofertą dla rezerwacji ${reservationId}`);

      const event = await events.findOne({ _id: entry.eventId });
      const mail = waitlistOfferEmail({
        title: event.title,
        startsAt: event.startsAt,
        hall: event.hall,
        seatId: entry.seatId,
        customerName: entry.customerName,
        offerExpiresAt: entry.offerExpiresAt,
        payUrl: `${config.publicUrl}/reservations/${reservationId}`,
      });
      let sent;
      try {
        sent = await mailer.send({
          to: entry.email,
          ...mail,
          idempotencyKey: `waitlist-offer:${reservationId}`,
          // Resend oddaje tag w webhooku, więc odbicie maila wiąże się z wpisem bez wyścigu o mailId
          tags: [{ name: 'reservation', value: reservationId }],
        });
      } catch (err) {
        // Resend odmawia na stałe (np. zły adres): kolejka idzie dalej od razu
        if (err?.retryable === false) {
          console.warn(`Mail z ofertą odrzucony (${err.message}), miejsce przechodzi dalej`);
          await failOffer(entry, 'mail odrzucony przez Resend');
          return;
        }
        throw err;
      }
      await waitlist.updateOne({ _id: entry._id }, { $set: { mailId: sent.id, mailSentAt: new Date() } });
    },
  };

  // Webhook Resenda: mail do tej osoby nie doszedł
  async function mailBounced({ reservationId, mailId }) {
    const entry = await waitlist.findOne({ status: 'offered', $or: [...(reservationId ? [{ reservationId }] : []), ...(mailId ? [{ mailId }] : [])] });
    if (!entry) return false;
    return failOffer(entry, 'mail nie doszedł');
  }

  return { join, get, leave, position, promoteEvent, startSweeper, handlers, mailBounced };
}
