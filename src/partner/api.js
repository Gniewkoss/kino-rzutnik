// Etap V, karta A i B: API partnerów pod /api/partner/v1
import { Router } from 'express';
import express from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { parseReservationBody, isReservationId } from '../validation.js';
import { reserveSeat } from '../reserve.js';
import { reservationState } from '../holds.js';
import { issueTicket } from '../tickets.js';
import { eventsRouter } from '../routes/events.js';
import { fingerprintOf, parseIdempotencyKey, withIdempotency } from './idempotency.js';
import { parseWebhookUrl, resolvesPublicly, UrlRejected } from './urlGuard.js';

const MAX_WEBHOOKS = 5;
const WEBHOOK_ID = /^wh_[0-9a-f]{32}$/;

export function partnerApi(collections, { auth, config }) {
  const { reservations, seatHolds, sagas, partnerWebhooks } = collections;
  const router = Router();

  // Uwierzytelnienie przed czytaniem ciała: bez klucza nikt nie obciąża parsera
  router.use(auth);
  router.use(express.json({ limit: '10kb' }));

  router.use('/events', eventsRouter(collections));

  // Partner widzi tylko własne rezerwacje: cudzą i publiczną traktujemy jak nieistniejącą
  async function ownReservation(req) {
    const { id } = req.params;
    const reservation = isReservationId(id) ? await reservations.findOne({ _id: id, partnerId: req.partner.id }) : null;
    if (!reservation) throw new HttpError(404, 'RESERVATION_NOT_FOUND', 'Nie ma takiej rezerwacji');
    return reservation;
  }

  router.post('/reservations', async (req, res) => {
    const input = parseReservationBody(req.body);
    const key = parseIdempotencyKey(req.get('idempotency-key'));
    const run = async () => {
      const { created, ...body } = await reserveSeat(collections, input, { ttlMs: config.reservationTtlMs, partnerId: req.partner.id });
      return { status: created ? 201 : 200, body };
    };

    const result = key ? await withIdempotency(collections, req.partner.id, key, fingerprintOf(input), run) : await run();
    if (result.replayed) res.set('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  });

  router.get('/reservations/:id', async (req, res) => {
    const reservation = await ownReservation(req);
    const { state, hold } = await reservationState(seatHolds, reservation);
    const status = state === 'purchased' ? 'paid' : state;
    res.json({
      reservationId: reservation._id,
      eventId: reservation.eventId,
      seatId: reservation.seatId,
      status,
      expiresAt: reservation.expiresAt,
      ...(status === 'paid' && { code: hold.code }),
    });
  });

  // Sprzedaż przez partnera: rozliczamy się z nim raz w miesiącu, więc bez płatności Stripe'a
  router.post('/reservations/:id/confirm', async (req, res) => {
    const reservation = await ownReservation(req);
    const { state, hold } = await reservationState(seatHolds, reservation);
    if (state === 'purchased') return res.json({ code: hold.code });
    if (state === 'expired') throw new HttpError(410, 'RESERVATION_EXPIRED', 'Rezerwacja wygasła, fotel wrócił do puli');

    // Bilet, saga i zdarzenie dla partnera w jednej transakcji
    const ticket = await collections.transaction(async (session) => {
      const issued = await issueTicket(collections, reservation, {
        holdFilter: { expiresAt: { $gt: new Date() } },
        details: { soldVia: 'partner', partnerConfirmedAt: new Date() },
        session,
      });
      if (issued) await sagas.updateOne({ _id: reservation._id, status: 'running' }, { $set: { status: 'completed' } }, { session });
      return issued;
    });
    if (!ticket) throw new HttpError(410, 'RESERVATION_EXPIRED', 'Rezerwacja wygasła, fotel wrócił do puli');
    res.json({ code: ticket.code });
  });

  router.post('/webhooks', async (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpError(400, 'VALIDATION', 'Brak danych webhooka');
    let url;
    try {
      url = parseWebhookUrl(req.body.url, { allowPrivate: config.partnerWebhooksAllowPrivate });
    } catch (err) {
      if (err instanceof UrlRejected) throw new HttpError(400, 'INVALID_URL', err.message);
      throw err;
    }
    if (!(await resolvesPublicly(url.hostname, { allowPrivate: config.partnerWebhooksAllowPrivate }))) {
      throw new HttpError(400, 'INVALID_URL', 'Nie udało się połączyć z tym adresem albo wskazuje on sieć wewnętrzną');
    }

    // Ten sam adres drugi raz: oddajemy istniejący webhook, żeby partner nie dostawał każdego zdarzenia podwójnie
    const href = url.href;
    const existing = await partnerWebhooks.findOne({ partnerId: req.partner.id, url: href, active: true });
    if (existing) return res.status(200).json({ webhookId: existing._id, secret: existing.secret });

    if ((await partnerWebhooks.countDocuments({ partnerId: req.partner.id, active: true })) >= MAX_WEBHOOKS) {
      throw new HttpError(409, 'TOO_MANY_WEBHOOKS', `Najwyżej ${MAX_WEBHOOKS} aktywnych adresów. Wyłącz któryś przez DELETE.`);
    }
    const hook = { _id: `wh_${randomUUID().replaceAll('-', '')}`, partnerId: req.partner.id, url: href, secret: `whsec_${randomBytes(24).toString('hex')}`, active: true, createdAt: new Date() };
    await partnerWebhooks.insertOne(hook);
    res.status(201).json({ webhookId: hook._id, secret: hook.secret });
  });

  router.delete('/webhooks/:id', async (req, res) => {
    const found = WEBHOOK_ID.test(req.params.id) ? await partnerWebhooks.findOne({ _id: req.params.id, partnerId: req.partner.id }) : null;
    if (!found) throw new HttpError(404, 'WEBHOOK_NOT_FOUND', 'Nie ma takiego webhooka');
    // Powtórne wyłączenie też jest sukcesem. Zadania już zlecone sprawdzą active przed wysyłką.
    await partnerWebhooks.updateOne({ _id: found._id }, { $set: { active: false, disabledAt: new Date() } });
    res.json({ webhookId: found._id, active: false });
  });

  router.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Nie ma takiego endpointu' } }));
  return router;
}
