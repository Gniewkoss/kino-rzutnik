// Zdarzenia dla partnerów: ticket.purchased i reservation.expired.
// Zlecenie wysyłki zapisuje się w outboxie, w tej samej transakcji co zmiana, która je wywołała.
import { createHash } from 'node:crypto';
import { enqueue } from '../jobs.js';

// Stałe id zdarzenia: ta sama sprzedaż albo to samo wygaśnięcie zawsze ma to samo id, także przy ponowieniu
export const partnerEventId = (type, reservationId) => `evt_${createHash('sha256').update(`${type}:${reservationId}`).digest('hex').slice(0, 24)}`;

export async function emitPartnerEvent(collections, { partnerId, type, reservationId, data, session }) {
  const id = partnerEventId(type, reservationId);
  const event = { id, type, createdAt: new Date().toISOString(), data };
  const hooks = await collections.partnerWebhooks.find({ partnerId, active: true }, { session }).toArray();
  for (const hook of hooks) {
    await enqueue(collections, `pwh:${id}:${hook._id}`, 'partner-webhook', { webhookId: hook._id, event }, { session });
  }
}
