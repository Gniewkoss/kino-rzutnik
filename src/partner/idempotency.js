// Idempotency-Key jak w API Stripe'a: ten sam klucz i te same parametry oddają zapisaną odpowiedź,
// ten sam klucz z innymi parametrami to błąd. Klucze są osobne dla każdego partnera.
import { createHash } from 'node:crypto';
import { HttpError } from '../errors.js';

const DUPLICATE_KEY = 11000;
const STALE_MS = 30_000;
const WAIT_MS = 10_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseIdempotencyKey(header) {
  if (header === undefined) return null;
  if (!/^[\x21-\x7e]{1,255}$/.test(header)) throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key: 1 do 255 znaków ASCII bez spacji');
  return header;
}

export const fingerprintOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// exec zwraca { status, body }. Wynik 2xx i 4xx jest zapisywany, 5xx i 429 nie (powtórka ma wtedy sens).
export async function withIdempotency({ partnerIdempotency }, partnerId, key, fingerprint, exec) {
  const _id = `${partnerId}:${key}`;
  const deadline = Date.now() + WAIT_MS;

  for (;;) {
    try {
      await partnerIdempotency.insertOne({ _id, fingerprint, state: 'processing', createdAt: new Date() });
      break;
    } catch (err) {
      if (err?.code !== DUPLICATE_KEY) throw err;
      const doc = await partnerIdempotency.findOne({ _id });
      if (!doc) continue;
      if (doc.fingerprint !== fingerprint) {
        throw new HttpError(422, 'IDEMPOTENCY_KEY_REUSED', 'Ten Idempotency-Key był już użyty z innymi parametrami');
      }
      if (doc.state === 'done') return { ...doc.response, replayed: true };
      // Pierwsze żądanie jeszcze trwa. Czekamy chwilę, a gdy padło, przejmujemy klucz.
      if (Date.now() - doc.createdAt.getTime() > STALE_MS) {
        await partnerIdempotency.deleteOne({ _id, state: 'processing', createdAt: doc.createdAt });
        continue;
      }
      if (Date.now() > deadline) throw new HttpError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Żądanie z tym Idempotency-Key jeszcze trwa. Spróbuj za chwilę.');
      await sleep(100);
    }
  }

  let response;
  try {
    response = await exec();
  } catch (err) {
    // Odmowa 4xx to też wynik: powtórka dostaje to samo. Awaria serwera nie jest zapisywana.
    if (err instanceof HttpError) response = { status: err.status, body: { error: { code: err.code, message: err.message } } };
    else {
      await partnerIdempotency.deleteOne({ _id }).catch(() => {});
      throw err;
    }
  }
  if (response.status >= 500 || response.status === 429) await partnerIdempotency.deleteOne({ _id }).catch(() => {});
  else await partnerIdempotency.updateOne({ _id }, { $set: { state: 'done', response } });
  return response;
}
