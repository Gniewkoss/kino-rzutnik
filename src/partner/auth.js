// Klucz API partnera w nagłówku Authorization: Bearer <klucz>, wspólny dla API i MCP.
// Limit 60 żądań na minutę liczymy na klucz, a nie na IP: partner może wołać z wielu serwerów.
import { createHash } from 'node:crypto';
import { createWindow } from '../middleware/rateLimit.js';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export function partnerError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

export function createPartnerAuth(config) {
  // Porównujemy skróty, więc nie ma czasowego wycieku długości prawidłowego klucza
  const byHash = new Map(config.partnerKeys.map(({ id, key }) => [sha256(key), { id }]));
  const limit = createWindow({ max: config.partnerRateLimitMax, windowMs: config.partnerRateLimitWindowMs });
  // Zgadywanie kluczy: kilka nieudanych prób z jednego adresu i przerwa
  const failures = createWindow({ max: 20, windowMs: 60_000 });

  return function partnerAuth(req, res, next) {
    const blocked = failures.peek(req.ip || 'unknown');
    if (blocked) {
      res.set('Retry-After', String(blocked));
      return partnerError(res, 429, 'TOO_MANY_REQUESTS', `Za dużo nieudanych prób uwierzytelnienia. Spróbuj za ${blocked} s.`);
    }

    const token = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
    const partner = token && byHash.get(sha256(token));
    if (!partner) {
      failures.add(req.ip || 'unknown');
      res.set('WWW-Authenticate', 'Bearer');
      return partnerError(res, 401, 'UNAUTHORIZED', 'Brakuje klucza API albo jest niepoprawny. Wyślij nagłówek Authorization: Bearer <klucz>.');
    }

    const retryAfter = limit.hit(partner.id);
    res.set('X-RateLimit-Limit', String(limit.max));
    if (retryAfter) {
      res.set('Retry-After', String(retryAfter));
      return partnerError(res, 429, 'RATE_LIMITED', `Limit ${limit.max} żądań na minutę na klucz. Spróbuj ponownie za ${retryAfter} s.`);
    }
    req.partner = partner;
    next();
  };
}
