// Webhook Resenda: informacja, że mail do kogoś nie doszedł. Podpisany (Svix), tak jak webhook Stripe'a.
import { HttpError } from '../errors.js';
import { verifySvix } from '../svix.js';

// Maile, które na pewno nie trafią do odbiorcy
const UNDELIVERED = new Set(['email.bounced', 'email.failed', 'email.suppressed']);

// Resend oddaje tagi jako obiekt albo jako tablicę { name, value }
function tagValue(tags, name) {
  if (Array.isArray(tags)) return tags.find((t) => t?.name === name)?.value;
  return tags?.[name];
}

export function resendWebhook({ waitlist, secret }) {
  return async (req, res) => {
    if (!secret) throw new HttpError(503, 'WEBHOOK_UNAVAILABLE', 'Webhook Resenda nie jest skonfigurowany');

    const raw = req.body.toString('utf8');
    if (!verifySvix(raw, req.headers, secret)) throw new HttpError(400, 'INVALID_SIGNATURE', 'Niepoprawny podpis webhooka');

    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'INVALID_JSON', 'Niepoprawny JSON');
    }

    // Powtórka jest nieszkodliwa: oferta zmienia stan tylko raz (offered -> missed)
    if (UNDELIVERED.has(event?.type)) {
      const reservationId = tagValue(event.data?.tags, 'reservation');
      await waitlist.mailBounced({
        reservationId: typeof reservationId === 'string' ? reservationId : undefined,
        mailId: typeof event.data?.email_id === 'string' ? event.data.email_id : undefined,
      });
    }
    res.json({ received: true });
  };
}
