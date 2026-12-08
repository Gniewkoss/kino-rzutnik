#!/usr/bin/env node
// Test etapów IV i V bez kont: sam uruchamia serwer (baza w pamięci), atrapę Stripe'a, Voucherify i Resend
// oraz odbiornik webhooków partnera. Atrapa nie zastępuje próby na prawdziwych usługach.
// Użycie: npm run chaos:stage45
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { startFakeServices } from './fake-services.mjs';
import { createPartnerAuth } from '../src/partner/auth.js';
import { parseWebhookUrl, isPrivateAddress, UrlRejected } from '../src/partner/urlGuard.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const PORT = 3200;
const FAKE_PORT = 4400;
const RECEIVER_PORT = 4500;
const STRIPE_SECRET = 'whsec_chaos';
const RESEND_SECRET = `whsec_${Buffer.from('chaos-resend-secret').toString('base64')}`;
const KEY_A = 'pk_test_chaos_a';
const KEY_B = 'pk_test_chaos_b';
const TTL_SECONDS = 3;
const BASE = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = await startFakeServices({
  port: FAKE_PORT,
  webhookUrl: `${BASE}/api/webhooks/stripe`,
  webhookSecret: STRIPE_SECRET,
  resendWebhookUrl: `${BASE}/api/webhooks/resend`,
  resendWebhookSecret: RESEND_SECRET,
});

// Odbiornik webhooków partnera: zapisuje żądania, pierwsze podejście do każdego zdarzenia odrzuca (500), żeby sprawdzić ponawianie
const received = [];
const seenOnce = new Set();
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const event = JSON.parse(body);
    received.push({ path: req.url, headers: req.headers, body, event });
    if (!seenOnce.has(event.id)) {
      seenOnce.add(event.id);
      res.writeHead(500);
      return res.end();
    }
    res.writeHead(200);
    res.end('ok');
  });
});
await new Promise((r) => receiver.listen(RECEIVER_PORT, r));

const server = spawn('node', ['src/server.js'], {
  stdio: ['ignore', 'ignore', process.env.CHAOS_LOGS ? 'inherit' : 'ignore'],
  env: {
    ...process.env,
    MONGODB_URI: '',
    PORT: String(PORT),
    RESERVATION_TTL_SECONDS: String(TTL_SECONDS),
    RATE_LIMIT_MAX: '1000',
    TRUST_PROXY: '1',
    PUBLIC_URL: BASE,
    STRIPE_SECRET_KEY: 'sk_test_chaos',
    STRIPE_WEBHOOK_SECRET: STRIPE_SECRET,
    STRIPE_API_BASE: `http://localhost:${FAKE_PORT}`,
    ALLOW_DIRECT_PURCHASE: '',
    VOUCHERIFY_APP_ID: 'chaos',
    VOUCHERIFY_APP_TOKEN: 'chaos',
    VOUCHERIFY_CAMPAIGN_ID: 'camp_chaos',
    VOUCHERIFY_API_URL: `http://localhost:${FAKE_PORT}`,
    RESEND_API_KEY: 're_chaos',
    RESEND_API_URL: `http://localhost:${FAKE_PORT}`,
    RESEND_WEBHOOK_SECRET: RESEND_SECRET,
    PARTNER_KEYS: `partner-a:${KEY_A},partner-b:${KEY_B}`,
    PARTNER_RATE_LIMIT_MAX: '1000',
    PARTNER_WEBHOOKS_ALLOW_PRIVATE: 'true',
    PARTNER_SWEEP_MS: '200',
    WAITLIST_SWEEP_MS: '200',
    WAITLIST_RATE_LIMIT_MAX: '30',
    WORKER_POLL_MS: '100',
    SAGA_SWEEP_MS: '200',
    JOB_RETRY_BASE_MS: '100',
    POINTS_VERIFY_DELAY_MS: '300',
  },
});

let failed = 0;
function check(name, ok, note = '') {
  if (!ok) failed++;
  console.log(`${ok ? '✅' : '❌'} ${name}${note ? `  ${note}` : ''}`);
}

let ipCounter = 0;
const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

async function call(method, path, body, { key, ip = freshIp(), headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(key && { Authorization: `Bearer ${key}` }), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, headers: res.headers };
}
const partner = (key) => (method, path, body, opts = {}) => call(method, `/api/partner/v1${path}`, body, { key, ...opts });
const A = partner(KEY_A);
const B = partner(KEY_B);

async function until(read, test, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!test(value) && Date.now() < deadline) {
    await sleep(100);
    value = await read();
  }
  return value;
}

const WL = 'waitlist-test';
const reserve = (eventId, seatId, who, extra = {}) => call('POST', '/api/reservations', { eventId, seatId, customerName: `Tester ${who}`, email: `${who}@example.com`, ...extra });
const join = (who, email = `${who}@example.com`, opts) => call('POST', `/api/events/${WL}/waitlist`, { email, customerName: `Klient ${who}` }, opts);
const entry = async (id) => (await call('GET', `/api/waitlist/${id}`)).data;
const offerMails = () => fake.state.emails.filter((m) => m.subject?.startsWith('Zwolniło się miejsce'));

try {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
    await sleep(300);
  }

  // ───────────── Etap IV ─────────────
  console.log('\n— Etap IV: lista oczekujących —');
  const list = (await call('GET', '/api/events')).data;
  const wlListed = list.find((e) => e._id === WL);
  check('IV: GET /api/events zawiera waitlist-test', Boolean(wlListed) && wlListed.seats === undefined);
  const wl0 = (await call('GET', `/api/events/${WL}`)).data;
  check('IV: waitlist-test ma dokładnie dwa miejsca, soldOut: false', wl0.event.seats.length === 2 && wl0.soldOut === false);

  check('IV.A2: zapis na niewyprzedane wydarzenie to 4xx', (await join('x')).status === 409);
  check('IV.A2: zapis na nieistniejące wydarzenie to 404', (await call('POST', '/api/events/nie-ma/waitlist', { email: 'a@example.com', customerName: 'A' })).status === 404);
  check('IV.A2: pusty i błędny e-mail to 400', (await join('x', '')).status === 400 && (await join('x', 'nie-email')).status === 400 && (await call('POST', `/api/events/${WL}/waitlist`, { email: { $gt: '' }, customerName: 'A' })).status === 400);
  check('IV.A2: pusta nazwa to 400', (await call('POST', `/api/events/${WL}/waitlist`, { email: 'a@example.com', customerName: '  ' })).status === 400);
  check('IV.A2: DELETE nieistniejącego wpisu to 404', (await call('DELETE', '/api/waitlist/00000000-0000-4000-8000-000000000000')).status === 404 && (await call('DELETE', '/api/waitlist/abc')).status === 404);
  check('IV.A2: GET nieistniejącego wpisu to 404', (await call('GET', '/api/waitlist/abc')).status === 404);

  const r1 = await reserve(WL, 'A1', 'seat1');
  const r2 = await reserve(WL, 'A2', 'seat2');
  const expiresAt = new Date(r2.data.expiresAt).getTime();
  const wlFull = (await call('GET', `/api/events/${WL}`)).data;
  check('IV: oba miejsca zarezerwowane to soldOut: true', r1.status === 201 && r2.status === 201 && wlFull.soldOut === true);

  const u = { 1: 'delivered+u1@resend.dev', 2: 'delivered+u2@resend.dev', 3: 'delivered+u3@resend.dev' };
  const [j1, j1b] = await Promise.all([join('u1', u[1], { ip: '10.1.1.1' }), join('u1', u[1], { ip: '10.1.1.1' })]);
  check('IV.A1: ten sam e-mail 2× równolegle: jeden wpis, ten sam waitlistId i pozycja', j1.data.waitlistId === j1b.data.waitlistId && j1.data.position === 1 && j1b.data.position === 1);
  const j1c = await join('u1', u[1], { ip: '10.1.1.1' });
  check('IV.A1: ten sam e-mail po kolei: ten sam waitlistId, 2xx', j1c.status < 300 && j1c.data.waitlistId === j1.data.waitlistId);
  const j2 = await join('u2', u[2]);
  const j3 = await join('u3', u[3]);
  check('IV.A: pozycje liczone od 1', j2.data.position === 2 && j3.data.position === 3 && j1.status === 201 || j1b.status === 201);
  check('IV.A: GET /api/waitlist/:id: status waiting i pozycja', (await entry(j3.data.waitlistId)).status === 'waiting' && (await entry(j3.data.waitlistId)).position === 3);

  const left = await call('DELETE', `/api/waitlist/${j2.data.waitlistId}`);
  check('IV: wypisanie to 2xx, status left', left.status === 200 && (await entry(j2.data.waitlistId)).status === 'left');
  check('IV: wypisanie przesuwa kolejkę', (await entry(j3.data.waitlistId)).position === 2);
  check('IV: powtórne wypisanie też jest 2xx', (await call('DELETE', `/api/waitlist/${j2.data.waitlistId}`)).status === 200);
  const rejoin = await join('u2', u[2]);
  check('IV: po wypisaniu można zapisać się ponownie (na koniec)', rejoin.status === 201 && rejoin.data.position === 3);
  const j2b = rejoin;

  // Rezerwacje wygasają, a my nie wysyłamy nic poza 20 odczytami w chwili wygaśnięcia
  await sleep(Math.max(0, expiresAt - Date.now()) + 50);
  await Promise.all(Array.from({ length: 20 }, () => call('GET', `/api/events/${WL}`)));
  const offered = await until(
    async () => [await entry(j1.data.waitlistId), await entry(j3.data.waitlistId)],
    ([a, b]) => a.status === 'offered' && b.status === 'offered',
  );
  const [o1, o3] = offered;
  check('IV.B1: pierwsza i druga osoba w kolejce mają status offered (u2 się wypisała, wróciła na koniec)', o1.status === 'offered' && o3.status === 'offered');
  check('IV.B2: dwa miejsca, dwie różne osoby i dwa różne miejsca', o1.reservationId !== o3.reservationId && o1.seatId !== o3.seatId && o1.reservationId && o3.reservationId);
  check('IV.B1: oferta z expiresAt zwykłej rezerwacji', Boolean(o1.offerExpiresAt));
  const res1 = (await call('GET', `/api/reservations/${o1.reservationId}`)).data;
  check('IV.B1: oferta to zwykła rezerwacja z etapu I (held)', res1.status === 'held' && res1.email === u[1] && new Date(res1.expiresAt).toISOString() === new Date(o1.offerExpiresAt).toISOString());
  check('IV.B: w kolejce została tylko osoba, która wróciła na koniec (pozycja 1)', (await entry(j2b.data.waitlistId)).position === 1);

  await sleep(1500);
  const mails = offerMails();
  check('IV.B3: 20 odczytów w chwili wygaśnięcia: jedna oferta i jeden mail na miejsce', mails.length === 2, `maile: ${mails.length}`);
  const mail1 = mails.find((m) => m.to.includes(u[1]));
  check('IV.C: mail ma nazwę wydarzenia, miejsce, link do zapłaty i godzinę', mail1 && mail1.text.includes('Pokaz testowy') && mail1.text.includes(`rząd ${o1.seatId[0]}, miejsce ${o1.seatId.slice(1)}`) && mail1.text.includes(`${BASE}/reservations/${o1.reservationId}`) && /do:/.test(mail1.text));

  // Płatność punktami za miejsce z listy oczekujących
  const checkout = await call('POST', `/api/reservations/${o3.reservationId}/checkout`, { points: 1000 });
  check('IV: płatność punktami za miejsce z listy (checkout z points)', checkout.status === 200 && checkout.data.url, `status ${checkout.status}`);
  const session = [...fake.state.sessions.values()].find((s) => s.client_reference_id === o3.reservationId);
  check('IV: sesja na kwotę pomniejszoną o punkty (3200 − 1000)', session?.amount_total === 2200);
  await fetch(`http://localhost:${FAKE_PORT}/pay/${session.id}/ok`, { redirect: 'manual' });
  const paid = await until(() => entry(j3.data.waitlistId), (e) => e.status === 'done', 5000);
  check('IV: opłacona oferta ma status done', paid.status === 'done');
  const paidRes = (await call('GET', `/api/reservations/${o3.reservationId}`)).data;
  check('IV: rezerwacja opłacona, jest kod biletu i punkty', paidRes.status === 'paid' && /^RZ-/.test(paidRes.code) && paidRes.pointsUsed === 1000);

  // Pierwsza osoba nie płaci; w kolejce: bounced@resend.dev, adres odrzucany przez Resend, zwykła osoba
  const q4 = await join('u4', 'bounced@resend.dev');
  const q6 = await join('u6', 'rejected@example.com');
  check('IV: kolejka na wyprzedanym seansie (miejsce kupione + oferta)', q4.status === 201 && q6.status === 201 && q4.data.position === 2 && q6.data.position === 3, `pozycje ${q4.data?.position}, ${q6.data?.position}`);
  const missed1 = await until(() => entry(j1.data.waitlistId), (e) => e.status === 'missed', 8000);
  check('IV.B4: niezapłacona oferta po offerExpiresAt: missed', missed1.status === 'missed');
  const chain = await until(() => entry(j2b.data.waitlistId), (e) => e.status === 'offered', 10000);
  check('IV.B4: oferta idzie dalej: osoba, która wróciła na koniec, ma teraz ofertę', chain.status === 'offered');

  // Webhook Resenda: podpis
  const forged = await call('POST', '/api/webhooks/resend', undefined, { raw: JSON.stringify({ type: 'email.bounced', data: { tags: { reservation: chain.reservationId } } }) });
  check('IV.C: webhook Resenda bez podpisu to 400, oferta bez zmian', forged.status === 400 && (await entry(j2b.data.waitlistId)).status === 'offered');

  // Wypisanie osoby z ofertą zwalnia miejsce. Dalej w kolejce: bounced@resend.dev, adres odrzucany przez Resend, zwykła osoba
  const q7 = await join('u7', 'delivered+u7@resend.dev');
  const leaving = await call('DELETE', `/api/waitlist/${j2b.data.waitlistId}`);
  check('IV: wypisanie osoby z ofertą zwalnia miejsce od razu', leaving.status === 200 && (await call('GET', `/api/reservations/${chain.reservationId}`)).data.status === 'expired');
  const tail = await until(
    async () => [await entry(q4.data.waitlistId), await entry(q6.data.waitlistId), await entry(q7.data.waitlistId)],
    ([a, b, c]) => a.status === 'missed' && b.status === 'missed' && c.status === 'offered',
    12000,
  );
  check('IV.C1: bounced@resend.dev: status missed po zgłoszeniu Resenda', tail[0].status === 'missed', `status ${tail[0].status}`);
  check('IV.C: adres odrzucony przez Resend: status missed', tail[1].status === 'missed', `status ${tail[1].status}`);
  check('IV.C1: oferta przechodzi do następnej osoby bez czekania na wygaśnięcie', tail[2].status === 'offered');

  // Nadmiar ruchu: 100 różnych adresów z jednego IP, drugi klient z innego IP
  await sleep(500);
  const flood = [];
  for (let i = 0; i < 100; i++) flood.push(await join(`f${i}`, `flood${i}@example.com`, { ip: '10.77.0.1' }));
  const throttled = flood.filter((r) => r.status === 429);
  check('IV.A3: po przekroczeniu limitu 429 z Retry-After', throttled.length > 0 && throttled.every((r) => Number(r.headers.get('retry-after')) >= 1), `${throttled.length}/100 odrzuconych`);
  check('IV.A3: żadnego 5xx w zalewie', flood.every((r) => r.status < 500));
  const other = await join('calm', 'calm@example.com', { ip: '10.77.0.2' });
  check('IV.A3: drugi klient z innej sieci zapisuje się normalnie', other.status < 300 || other.status === 409, `status ${other.status}`);

  // ───────────── Etap V ─────────────
  console.log('\n— Etap V: partnerzy —');
  const noKey = await call('GET', '/api/partner/v1/events');
  check('V.A: brak klucza to 401 z { error: { code, message } }', noKey.status === 401 && typeof noKey.data.error.code === 'string' && typeof noKey.data.error.message === 'string');
  check('V.A: zły klucz to 401', (await call('GET', '/api/partner/v1/events', undefined, { key: 'zly-klucz' })).status === 401);
  check('V.A: MCP bez klucza to 401', (await call('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status === 401);

  const events = await A('GET', '/events');
  const pub = (await call('GET', '/api/events')).data;
  check('V.A: GET /events to samo co publiczne', events.status === 200 && JSON.stringify(events.data) === JSON.stringify(pub));
  const EV = 'seans-2026-11-21-1800';
  const evOne = await A('GET', `/events/${EV}`);
  check('V.A: GET /events/:id ma event i takenSeats', evOne.status === 200 && evOne.data.event._id === EV && Array.isArray(evOne.data.takenSeats));
  check('V.A: GET /events/nie-ma to 404 w formacie partnera', (await A('GET', '/events/nie-ma')).status === 404 && (await A('GET', '/events/nie-ma')).data.error.code === 'EVENT_NOT_FOUND');

  // Odbiornik webhooków: rejestracja
  const hookUrl = `http://localhost:${RECEIVER_PORT}/hook`;
  const hook = await A('POST', '/webhooks', { url: hookUrl });
  check('V.B: rejestracja webhooka: 201 { webhookId, secret }', hook.status === 201 && hook.data.webhookId && hook.data.secret);
  const hookAgain = await A('POST', '/webhooks', { url: hookUrl });
  check('V.B: ten sam adres drugi raz: ten sam webhook', hookAgain.data.webhookId === hook.data.webhookId && hookAgain.data.secret === hook.data.secret);
  check('V.B: zły adres to 400', (await A('POST', '/webhooks', { url: 'ftp://example.com' })).status === 400 && (await A('POST', '/webhooks', { url: 'nie-url' })).status === 400 && (await A('POST', '/webhooks', {})).status === 400);
  const hookB = await B('POST', '/webhooks', { url: `http://localhost:${RECEIVER_PORT}/b` });
  check('V.B: partner B ma osobny webhook', hookB.status === 201 && hookB.data.webhookId !== hook.data.webhookId);

  // Rezerwacja z Idempotency-Key
  const body = { eventId: EV, seatId: 'F7', customerName: 'Jan Kowalski', email: 'jan@example.com' };
  const [k1, k2] = await Promise.all([A('POST', '/reservations', body, { headers: { 'Idempotency-Key': 'zam-1' } }), A('POST', '/reservations', body, { headers: { 'Idempotency-Key': 'zam-1' } })]);
  check('V.A: rezerwacja zwraca 201 { reservationId, expiresAt }', k1.status === 201 || k2.status === 201, `${k1.status}/${k2.status}`);
  check('V.A: Idempotency-Key 2× równolegle: ta sama rezerwacja', k1.data.reservationId === k2.data.reservationId && k1.status < 300 && k2.status < 300);
  const k3 = await A('POST', '/reservations', body, { headers: { 'Idempotency-Key': 'zam-1' } });
  check('V.A: powtórka z kluczem oddaje zapisaną odpowiedź', k3.data.reservationId === k1.data.reservationId && k3.headers.get('idempotent-replayed') === 'true');
  const k4 = await A('POST', '/reservations', { ...body, seatId: 'F8' }, { headers: { 'Idempotency-Key': 'zam-1' } });
  check('V.A: ten sam klucz z innymi danymi to 4xx', k4.status === 422);
  const k5 = await A('POST', '/reservations', body);
  check('V.A: identyczne żądanie bez klucza: ta sama rezerwacja', k5.status === 200 && k5.data.reservationId === k1.data.reservationId);
  const rid = k1.data.reservationId;

  const cross = await B('GET', `/reservations/${rid}`);
  check('V.A: partner B nie widzi rezerwacji partnera A (404)', cross.status === 404);
  check('V.A: partner B nie potwierdzi cudzej rezerwacji (404)', (await B('POST', `/reservations/${rid}/confirm`)).status === 404);
  const sameForB = await B('POST', '/reservations', body);
  check('V.A: identyczne żądanie partnera B nie dostaje rezerwacji A (409)', sameForB.status === 409);
  const publicRes = await reserve(EV, 'G1', 'publiczna');
  check('V.A: rezerwacja publiczna jest dla partnera niewidoczna', (await A('GET', `/reservations/${publicRes.data.reservationId}`)).status === 404);

  const race = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? A : B)('POST', '/reservations', { eventId: EV, seatId: 'H5', customerName: `Klient ${i}`, email: `race${i}@example.com` })));
  check('V.A: 20 równoległych rezerwacji tego miejsca: dokładnie jedna 2xx, reszta 4xx', race.filter((r) => r.status === 201).length === 1 && race.filter((r) => r.status === 409).length === 19);
  check('V.A: złe dane to 4xx i nic nie zapisane', (await A('POST', '/reservations', { ...body, seatId: 'Z99' })).status === 400 && (await A('POST', '/reservations', { ...body, eventId: 'nie-ma' })).status === 404 && (await A('POST', '/reservations', { ...body, email: '' })).status === 400);

  check('V.A: GET rezerwacji: held bez kodu', (await A('GET', `/reservations/${rid}`)).data.status === 'held' && (await A('GET', `/reservations/${rid}`)).data.code === undefined);
  const confirm = await A('POST', `/reservations/${rid}/confirm`);
  check('V.A: confirm zwraca { code }', confirm.status === 200 && /^RZ-/.test(confirm.data.code));
  const confirm2 = await A('POST', `/reservations/${rid}/confirm`);
  check('V.A: powtórny confirm: ten sam kod', confirm2.status === 200 && confirm2.data.code === confirm.data.code);
  const paidView = (await A('GET', `/reservations/${rid}`)).data;
  check('V.A: po sprzedaży status paid i kod', paidView.status === 'paid' && paidView.code === confirm.data.code);

  // Rezerwacja, która wygasa bez zakupu
  const exp = await A('POST', '/reservations', { eventId: EV, seatId: 'C3', customerName: 'Ewa', email: 'ewa@example.com' });
  await sleep(TTL_SECONDS * 1000 + 300);
  const late = await A('POST', `/reservations/${exp.data.reservationId}/confirm`);
  check('V.A: confirm po wygaśnięciu to 4xx (410)', late.status === 410);
  check('V.A: GET wygasłej: expired', (await A('GET', `/reservations/${exp.data.reservationId}`)).data.status === 'expired');

  // Zdarzenia na adres partnera
  const events1 = await until(async () => received.filter((r) => r.path === '/hook'), (list) => list.some((r) => r.event.type === 'ticket.purchased') && list.some((r) => r.event.type === 'reservation.expired'), 8000);
  const purchased = events1.find((r) => r.event.type === 'ticket.purchased' && r.event.data.reservationId === rid);
  check('V.B: ticket.purchased dochodzi po sprzedaży', Boolean(purchased) && purchased.event.data.code === confirm.data.code && typeof purchased.event.createdAt === 'string' && purchased.event.id.startsWith('evt_'));
  const expired = events1.find((r) => r.event.type === 'reservation.expired' && r.event.data.reservationId === exp.data.reservationId);
  check('V.B: reservation.expired dochodzi po wygaśnięciu', Boolean(expired));
  const sig = (p) => createHmac('sha256', hook.data.secret).update(`${p.headers['x-timestamp']}.${p.body}`).digest('hex');
  check('V.B: X-Signature to HMAC-SHA256 z „X-Timestamp.ciało” sekretem webhooka', events1.every((p) => p.headers['x-signature'] === sig(p)) && Math.abs(Date.now() / 1000 - Number(purchased.headers['x-timestamp'])) < 60);
  const attempts = received.filter((r) => r.event.id === purchased.event.id);
  check('V.B: odpowiedź 500 partnera to ponowienie tego samego zdarzenia (to samo id)', attempts.length >= 2 && attempts.at(-1).event.id === attempts[0].event.id, `próby: ${attempts.length}`);
  check('V.B: partner B nie dostaje zdarzeń partnera A', !received.some((r) => r.path === '/b' && [rid, exp.data.reservationId].includes(r.event.data.reservationId)));

  // MCP: asystent rezerwuje, użytkownik płaci, partner dostaje ticket.purchased
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${KEY_A}`, 'X-Forwarded-For': freshIp() } } }));
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  check('V.C: MCP wystawia search_events, get_seats, reserve_seat, get_reservation', tools.join() === 'get_reservation,get_seats,reserve_seat,search_events', tools.join());
  const parse = (r) => JSON.parse(r.content[0].text);
  const found = parse(await client.callTool({ name: 'search_events', arguments: { query: 'kosmiczna' } }));
  check('V.C: search_events znajduje seans po fragmencie tytułu', found.events.length === 1 && found.events[0].eventId === EV && found.events[0].freeSeats > 0);
  const byDate = parse(await client.callTool({ name: 'search_events', arguments: { from: '2026-11-22', to: '2026-11-22' } }));
  check('V.C: search_events filtruje po dacie', byDate.events.length === 1 && byDate.events[0].eventId === 'seans-2026-11-22-1630');
  const seats = parse(await client.callTool({ name: 'get_seats', arguments: { eventId: EV } }));
  check('V.C: get_seats: F7 zajęte, A5 wolne', seats.takenSeats.includes('F7') && seats.freeSeats.includes('A5'));
  const reserved = parse(await client.callTool({ name: 'reserve_seat', arguments: { eventId: EV, seatId: 'A5', customerName: 'Ola', email: 'ola@example.com' } }));
  check('V.C: reserve_seat zwraca reservationId, expiresAt i paymentUrl', reserved.reservationId && reserved.expiresAt && reserved.paymentUrl === `${BASE}/reservations/${reserved.reservationId}`);
  const taken = await client.callTool({ name: 'reserve_seat', arguments: { eventId: EV, seatId: 'A5', customerName: 'Inna', email: 'inna@example.com' } });
  check('V.C: zajęte miejsce to wynik isError z opisem', taken.isError === true && /SEAT_TAKEN/.test(taken.content[0].text));
  const got = parse(await client.callTool({ name: 'get_reservation', arguments: { reservationId: reserved.reservationId } }));
  check('V.C: get_reservation: held', got.status === 'held');
  const foreign = await client.callTool({ name: 'get_reservation', arguments: { reservationId: publicRes.data.reservationId } });
  check('V.C: get_reservation cudzej rezerwacji to isError', foreign.isError === true);
  await client.close();

  const mcpGet = await call('GET', '/api/mcp', undefined, { key: KEY_A });
  check('V.C: GET /api/mcp to 405 (serwer bezstanowy)', mcpGet.status === 405);

  const mcpCheckout = await call('POST', `/api/reservations/${reserved.reservationId}/checkout`);
  const mcpSession = [...fake.state.sessions.values()].find((s) => s.client_reference_id === reserved.reservationId);
  check('V.C: link z paymentUrl prowadzi do zwykłej płatności', mcpCheckout.status === 200 && mcpSession?.amount_total === 3200);
  await fetch(`http://localhost:${FAKE_PORT}/pay/${mcpSession.id}/ok`, { redirect: 'manual' });
  const mcpPaid = await until(() => A('GET', `/reservations/${reserved.reservationId}`), (r) => r.data.status === 'paid', 5000);
  check('V.C: po płatności użytkownika rezerwacja MCP jest paid z kodem', mcpPaid.data.status === 'paid' && /^RZ-/.test(mcpPaid.data.code));
  const mcpEvent = await until(async () => received.find((r) => r.event.type === 'ticket.purchased' && r.event.data.reservationId === reserved.reservationId), Boolean, 8000);
  check('V.B: płatność za miejsce z MCP daje partnerowi ticket.purchased', Boolean(mcpEvent) && mcpEvent.event.data.code === mcpPaid.data.code);

  // Partner sprzedał miejsce, a klient i tak zapłacił: zwrot
  const dbl = await A('POST', '/reservations', { eventId: EV, seatId: 'B2', customerName: 'Dwa Razy', email: 'dwa@example.com' });
  await call('POST', `/api/reservations/${dbl.data.reservationId}/checkout`);
  const dblSession = [...fake.state.sessions.values()].find((s) => s.client_reference_id === dbl.data.reservationId);
  const dblConfirm = await A('POST', `/reservations/${dbl.data.reservationId}/confirm`);
  await fetch(`http://localhost:${FAKE_PORT}/pay/${dblSession.id}/ok`, { redirect: 'manual' });
  await until(async () => fake.state.refunds.length, (n) => n > 0, 5000);
  check('V: sprzedaż partnera, a potem płatność Stripe: bilet jest jeden, płatność wraca', dblConfirm.status === 200 && fake.state.refunds.some((r) => r.payment_intent === `pi_${dblSession.id}`) && (await A('GET', `/reservations/${dbl.data.reservationId}`)).data.code === dblConfirm.data.code);

  // Wyłączenie webhooka
  check('V.B: partner B nie wyłączy cudzego webhooka (404)', (await B('DELETE', `/webhooks/${hook.data.webhookId}`)).status === 404);
  const del = await A('DELETE', `/webhooks/${hook.data.webhookId}`);
  check('V.B: DELETE webhooka to 2xx, powtórka też', del.status === 200 && (await A('DELETE', `/webhooks/${hook.data.webhookId}`)).status === 200);
  check('V.B: DELETE nieistniejącego webhooka to 404', (await A('DELETE', '/webhooks/wh_nie')).status === 404);
  const before = received.length;
  const quiet = await A('POST', '/reservations', { eventId: EV, seatId: 'D4', customerName: 'Cisza', email: 'cisza@example.com' });
  await A('POST', `/reservations/${quiet.data.reservationId}/confirm`);
  await sleep(1500);
  check('V.B: po wyłączeniu webhooka nic nie przychodzi', received.length === before);

  // Ochrona adresów webhooka (SSRF) i limit klucza
  const rejects = (url) => { try { parseWebhookUrl(url, { allowPrivate: false }); return false; } catch (e) { return e instanceof UrlRejected; } };
  check('V.B: adresy wewnętrzne i http są odrzucane (SSRF)', ['http://example.com/', 'https://localhost/', 'https://127.0.0.1/', 'https://169.254.169.254/latest/meta-data', 'https://10.0.0.5/', 'https://[::1]/', 'https://user:pass@example.com/'].every(rejects) && !rejects('https://example.com/hook'));
  check('V.B: adresy IPv6 mapowane na prywatne IPv4 są prywatne', isPrivateAddress('::ffff:10.0.0.1') && isPrivateAddress('fe80::1') && !isPrivateAddress('93.184.216.34'));

  const auth = createPartnerAuth({ partnerKeys: [{ id: 'a', key: 'ka' }, { id: 'b', key: 'kb' }], partnerRateLimitMax: 60, partnerRateLimitWindowMs: 60_000 });
  const hit = (key) => {
    const out = { headers: {} };
    const res = { set: (k, v) => { out.headers[k] = v; return res; }, status: (s) => { out.status = s; return res; }, json: () => res };
    let passed = false;
    auth({ ip: '1.1.1.1', get: () => `Bearer ${key}` }, res, () => { passed = true; });
    return { passed, ...out };
  };
  const results = Array.from({ length: 61 }, () => hit('ka'));
  check('V.A: limit 60 żądań na minutę na klucz: 61. to 429 z Retry-After', results.slice(0, 60).every((r) => r.passed) && results[60].status === 429 && Number(results[60].headers['Retry-After']) >= 1);
  check('V.A: limit jednego klucza nie blokuje drugiego', hit('kb').passed);
} finally {
  server.kill();
  fake.close();
  receiver.close();
}

console.log(failed ? `\n❌ Niezaliczone: ${failed}` : '\n✅ Wszystko zaliczone');
process.exit(failed ? 1 : 0);
