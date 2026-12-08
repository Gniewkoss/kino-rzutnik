// Mail z biletem przez Resend. Resend obsługuje klucz idempotencji, więc powtórka nie wyśle drugiego maila.
import { ExternalError, fromResponse } from './external.js';

const TIMEOUT_MS = 10_000;

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const zloty = (grosze) => `${(grosze / 100).toLocaleString('pl-PL', { minimumFractionDigits: grosze % 100 ? 2 : 0 })} zł`;
const pointsLabel = (n) => `${n} pkt`;

export function ticketEmail({ code, title, startsAt, hall, seatId, customerName, cardAmount, pointsUsed, pointsEarned, ticketUrl }) {
  const when = new Date(startsAt).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw', dateStyle: 'long', timeStyle: 'short' });
  const seat = `rząd ${seatId[0]}, miejsce ${seatId.slice(1)}`;
  const lines = [
    ['Seans', title],
    ['Kiedy', when],
    ['Gdzie', `${hall}, ${seat}`],
    ['Widz', customerName],
    ['Kod biletu', code],
    ['Zapłacono kartą', zloty(cardAmount)],
    ['Zapłacono punktami', `${pointsLabel(pointsUsed)} (${zloty(pointsUsed)})`],
    ['Zebrane punkty', pointsLabel(pointsEarned)],
  ];
  return {
    subject: `Twój bilet: ${title}, kod ${code}`,
    text: `${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nBilet: ${ticketUrl}\nPokaż kod przy wejściu na salę.`,
    html: `<h1 style="font-family:sans-serif">Twój bilet</h1><table style="font-family:sans-serif;border-collapse:collapse">${lines
      .map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#555">${escapeHtml(k)}</td><td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`)
      .join('')}</table><p style="font-family:sans-serif"><a href="${escapeHtml(ticketUrl)}">Otwórz bilet</a>. Pokaż kod przy wejściu na salę.</p>`,
  };
}

// Oferta miejsca dla pierwszej osoby z listy oczekujących
export function waitlistOfferEmail({ title, startsAt, hall, seatId, customerName, offerExpiresAt, payUrl }) {
  const when = new Date(startsAt).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw', dateStyle: 'long', timeStyle: 'short' });
  const until = new Date(offerExpiresAt).toLocaleString('pl-PL', { timeZone: 'Europe/Warsaw', dateStyle: 'long', timeStyle: 'medium' });
  const seat = `rząd ${seatId[0]}, miejsce ${seatId.slice(1)}`;
  const lines = [
    ['Seans', title],
    ['Kiedy', when],
    ['Gdzie', `${hall}, ${seat}`],
    ['Miejsce czeka do', until],
  ];
  return {
    subject: `Zwolniło się miejsce: ${title}, ${seat}`,
    text: ['Dzień dobry ' + customerName + ',', '', 'zwolniło się miejsce, na które czekasz.', '', ...lines.map(([k, v]) => `${k}: ${v}`), '', `Zapłać tutaj: ${payUrl}`, 'Po tej godzinie miejsce dostanie następna osoba z kolejki.'].join(String.fromCharCode(10)),
    html: `<h1 style="font-family:sans-serif">Zwolniło się miejsce</h1><p style="font-family:sans-serif">Dzień dobry ${escapeHtml(customerName)}, miejsce, na które czekasz, jest teraz Twoje.</p><table style="font-family:sans-serif;border-collapse:collapse">${lines
      .map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#555">${escapeHtml(k)}</td><td style="padding:4px 0"><strong>${escapeHtml(v)}</strong></td></tr>`)
      .join('')}</table><p style="font-family:sans-serif"><a href="${escapeHtml(payUrl)}">Zapłać za bilet</a></p><p style="font-family:sans-serif;color:#555">Po godzinie ${escapeHtml(until)} miejsce dostanie następna osoba z kolejki.</p>`,
  };
}

export function createMailer(config) {
  if (!config.resendApiKey) return null;
  return {
    async send({ to, subject, text, html, idempotencyKey, tags }) {
      let res;
      try {
        res = await fetch(`${config.resendApiUrl}/emails`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.resendApiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({ from: config.mailFrom, to: [to], subject, text, html, ...(tags && { tags }) }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        throw new ExternalError('Resend', err.message, { unknownOutcome: true });
      }
      if (res.ok) return res.json();
      const body = await res.text().catch(() => '');
      const error = fromResponse('Resend', res, body);
      // Ten sam klucz w trakcie obsługi: to tylko chwila, spróbujemy znowu
      if (res.status === 409 && body.includes('concurrent_idempotent_requests')) error.retryable = true;
      throw error;
    },
  };
}
