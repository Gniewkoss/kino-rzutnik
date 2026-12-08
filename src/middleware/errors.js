import { HttpError } from '../errors.js';

// Partnerzy dostają błędy w formacie { error: { code, message } }, reszta API w płaskim { error, message }
const isPartnerRequest = (req) => /^\/api\/(partner\/|mcp(\/|\?|$))/.test(req.originalUrl);
const send = (req, res, status, code, message) => (isPartnerRequest(req)
  ? res.status(status).json({ error: { code, message } })
  : res.status(status).json({ error: code, message }));

export function notFoundApi(req, res) {
  send(req, res, 404, 'NOT_FOUND', 'Nie ma takiego endpointu');
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (err instanceof HttpError) {
    return send(req, res, err.status, err.code, err.message);
  }
  // Błędy parsera JSON (zły body, za duży body) to błąd klienta, nie serwera
  if (err?.type === 'entity.parse.failed') {
    return send(req, res, 400, 'INVALID_JSON', 'Niepoprawny JSON');
  }
  if (err?.type === 'entity.too.large') {
    return send(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Za duże żądanie');
  }
  if (err?.status >= 400 && err?.status < 500) {
    return send(req, res, err.status, 'BAD_REQUEST', err.message);
  }
  console.error(err);
  send(req, res, 500, 'INTERNAL', 'Błąd serwera');
}
