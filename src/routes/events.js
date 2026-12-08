// Karta A: wydarzenia (seanse) i mapa miejsc
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { takenSeatIds, isSoldOut } from '../availability.js';

export function eventsRouter({ events, seatHolds }) {
  const router = Router();

  router.get('/', async (req, res) => {
    const list = await events.find({}, { projection: { seats: 0 } }).sort({ startsAt: 1 }).toArray();
    res.json(list);
  });

  router.get('/:id', async (req, res) => {
    const event = await events.findOne({ _id: req.params.id });
    if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Nie ma takiego seansu');

    const taken = await takenSeatIds(seatHolds, event._id);
    res.json({ event, takenSeats: taken, soldOut: isSoldOut(event, taken) });
  });

  return router;
}
