// Powiadomienie partnera, że jego rezerwacja wygasła. Nikt nie wysyła żądań w chwili wygaśnięcia, więc proces w tle
// sprawdza je co kilka sekund. Znacznik expiryNotifiedAt w tej samej transakcji co zlecenie wysyłki daje „raz”.
import { holdKey } from '../holds.js';
import { emitPartnerEvent } from './events.js';

const BATCH = 50;

export function startPartnerSweeper(collections, config) {
  const { reservations, seatHolds } = collections;
  let stopped = false;
  let timer;

  async function sweep() {
    const now = new Date();
    const due = await reservations
      .find({ partnerId: { $exists: true }, status: 'held', expiryNotifiedAt: { $exists: false }, expiresAt: { $lte: now } })
      .limit(BATCH)
      .toArray();
    for (const reservation of due) {
      const hold = await seatHolds.findOne({ _id: holdKey(reservation.eventId, reservation.seatId) });
      // Bilet już wystawiony (reservations.status jeszcze się nie zmieniło): to nie wygaśnięcie
      if (hold?.reservationId === reservation._id && hold.status === 'purchased') continue;
      await collections.transaction(async (session) => {
        const claimed = await reservations.updateOne(
          { _id: reservation._id, status: 'held', expiryNotifiedAt: { $exists: false } },
          { $set: { expiryNotifiedAt: new Date() } },
          { session },
        );
        if (!claimed.modifiedCount) return;
        await emitPartnerEvent(collections, {
          partnerId: reservation.partnerId,
          type: 'reservation.expired',
          reservationId: reservation._id,
          data: { reservationId: reservation._id, eventId: reservation.eventId, seatId: reservation.seatId, expiredAt: reservation.expiresAt },
          session,
        });
      });
    }
  }

  const tick = async () => {
    if (stopped) return;
    try {
      await sweep();
    } catch (err) {
      console.error('Powiadomienia partnerów:', err.message);
    }
    if (!stopped) {
      timer = setTimeout(tick, config.partnerSweepMs);
      timer.unref();
    }
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
