// Zajętość sali liczona w chwili odczytu: kupione albo z ważną rezerwacją.
// Wygasłe rezerwacje nie liczą się, więc fotel wraca do puli dokładnie o expiresAt, bez sprzątania.
export async function takenSeatIds(seatHolds, eventId, now = new Date()) {
  const taken = await seatHolds
    .find({ eventId, $or: [{ status: 'purchased' }, { status: 'held', expiresAt: { $gt: now } }] }, { projection: { seatId: 1 } })
    .toArray();
  return taken.map((h) => h.seatId);
}

export const isSoldOut = (event, takenSeats) => event.seats.length > 0 && takenSeats.length >= event.seats.length;
