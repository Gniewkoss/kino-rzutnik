// Karta B: rezerwacja fotela (trzymany przez RESERVATION_TTL_SECONDS)
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { parseReservationBody, isReservationId } from '../validation.js';
import { reservationState } from '../holds.js';
import { reserveSeat } from '../reserve.js';

export function reservationsRouter(collections, { ttlMs, limiter }) {
  const { events, reservations, seatHolds, sagas } = collections;
  const router = Router();

  router.post('/', limiter, async (req, res) => {
    const input = parseReservationBody(req.body);
    const result = await reserveSeat(collections, input, { ttlMs });
    const { created, ...body } = result;
    res.status(created ? 201 : 200).json(body);
  });

  // Stan rezerwacji: status to "held", "paid" albo "expired" (w bazie opłacona rezerwacja ma status purchased)
  router.get('/:id', async (req, res) => {
    if (!isReservationId(req.params.id)) throw new HttpError(404, 'RESERVATION_NOT_FOUND', 'Nie ma takiej rezerwacji');
    const reservation = await reservations.findOne({ _id: req.params.id });
    if (!reservation) throw new HttpError(404, 'RESERVATION_NOT_FOUND', 'Nie ma takiej rezerwacji');

    const now = new Date();
    const { state, hold } = await reservationState(seatHolds, reservation, now);
    const status = state === 'purchased' ? 'paid' : state;

    const event = await events.findOne(
      { _id: reservation.eventId },
      { projection: { title: 1, startsAt: 1, hall: 1, durationMin: 1, price: 1 } },
    );
    const saga = await sagas.findOne({ _id: reservation._id });

    res.json({
      reservationId: reservation._id,
      eventId: reservation.eventId,
      seatId: reservation.seatId,
      customerName: reservation.customerName,
      status,
      amount: reservation.amount ?? event?.price,
      refunded: reservation.refundedAt ? true : undefined,
      email: reservation.email,
      pointsUsed: saga?.pendingOp?.target ?? saga?.pointsUsed ?? 0,
      pointsEarned: status === 'paid' ? (saga?.pointsEarned ?? 0) : undefined,
      cardAmount: status === 'paid' ? (saga?.cardAmount ?? reservation.amount) : undefined,
      pointsReturned: saga?.results?.pointsReturned,
      createdAt: reservation.createdAt,
      expiresAt: reservation.expiresAt,
      serverTime: now,
      code: status === 'paid' ? hold.code : undefined,
      event,
    });
  });

  return router;
}
