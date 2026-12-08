// Karta A etapu IV: zapis na listę oczekujących, miejsce w kolejce i wypisanie
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { isReservationId, normalizeEmail } from '../validation.js';

function parseJoinBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'VALIDATION', 'Brak danych zapisu');
  const email = normalizeEmail(body.email);
  if (!email) throw new HttpError(400, 'VALIDATION', 'Niepoprawny adres e-mail');
  // typeof chroni też przed wstrzyknięciem operatorów Mongo
  const name = typeof body.customerName === 'string' ? body.customerName.trim() : '';
  if (!name) throw new HttpError(400, 'VALIDATION', 'Pole customerName jest wymagane');
  if (name.length > 100) throw new HttpError(400, 'VALIDATION', 'Pole customerName jest za długie');
  return { email, customerName: name };
}

export function waitlistRouter(collections, { waitlist, limiter }) {
  const router = Router();
  const { events } = collections;

  router.post('/events/:id/waitlist', limiter, async (req, res) => {
    const input = parseJoinBody(req.body);
    const { created, ...body } = await waitlist.join({ eventId: req.params.id, ...input });
    res.status(created ? 201 : 200).json(body);
  });

  router.get('/waitlist/:id', async (req, res) => {
    if (!isReservationId(req.params.id)) throw new HttpError(404, 'WAITLIST_NOT_FOUND', 'Nie ma takiego wpisu na liście oczekujących');
    const entry = await waitlist.get(req.params.id);
    const event = await events.findOne({ _id: entry.eventId }, { projection: { title: 1, startsAt: 1, hall: 1 } });
    res.json({
      status: entry.status,
      position: await waitlist.position(entry),
      reservationId: entry.status === 'offered' || entry.status === 'done' ? entry.reservationId : undefined,
      offerExpiresAt: entry.status === 'offered' ? entry.offerExpiresAt : undefined,
      seatId: entry.status === 'offered' || entry.status === 'done' ? entry.seatId : undefined,
      eventId: entry.eventId,
      event,
      serverTime: new Date(),
    });
  });

  router.delete('/waitlist/:id', limiter, async (req, res) => {
    if (!isReservationId(req.params.id)) throw new HttpError(404, 'WAITLIST_NOT_FOUND', 'Nie ma takiego wpisu na liście oczekujących');
    res.json(await waitlist.leave(req.params.id));
  });

  return router;
}
