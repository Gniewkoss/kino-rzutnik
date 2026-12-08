// Limit żądań w przesuwnym oknie czasowym.
// Trzymany w pamięci procesu, więc aplikacja musi działać jako jedna instancja.

// Okno zliczania: osobno od middleware, bo partnerzy liczą po kluczu, a nie po IP
export function createWindow({ max, windowMs }) {
  const hits = new Map(); // klucz -> tablica znaczników czasu

  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of hits) {
      if (times[times.length - 1] <= cutoff) hits.delete(key);
    }
  }, windowMs);
  sweep.unref();

  const recent = (key, now) => {
    const times = (hits.get(key) || []).filter((t) => t > now - windowMs);
    hits.set(key, times);
    return times;
  };
  const wait = (times, now) => Math.max(1, Math.ceil((times[0] + windowMs - now) / 1000));

  return {
    max,
    // Zalicza żądanie. Zwraca 0, gdy przeszło, albo liczbę sekund do ponowienia.
    hit(key) {
      const now = Date.now();
      const times = recent(key, now);
      if (times.length >= max) return wait(times, now);
      times.push(now);
      return 0;
    },
    // Sprawdza bez zaliczania (np. limit nieudanych logowań)
    peek(key) {
      const now = Date.now();
      const times = recent(key, now);
      return times.length >= max ? wait(times, now) : 0;
    },
    add(key) {
      recent(key, Date.now()).push(Date.now());
    },
  };
}

export function rateLimit({ max, windowMs, message = 'Za dużo rezerwacji' }) {
  const window = createWindow({ max, windowMs });

  return function rateLimitMiddleware(req, res, next) {
    const retryAfterSec = window.hit(req.ip || 'unknown');
    if (retryAfterSec) {
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: `${message}. Spróbuj ponownie za ${retryAfterSec} s.`,
      });
    }
    next();
  };
}
