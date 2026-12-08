// Lokalnie zmienne mogą leżeć w pliku .env (zmienne ustawione w środowisku mają pierwszeństwo)
try { process.loadEnvFile?.('.env'); } catch { /* brak pliku .env to normalna sytuacja */ }

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Zmienna ${name} musi być liczbą, jest: ${raw}`);
  return n;
}

const stripeSecretKey = process.env.STRIPE_SECRET_KEY || '';
// Projekt działa wyłącznie w trybie testowym: klucz produkcyjny zatrzymuje start serwera
if (/^(sk|rk)_live_/.test(stripeSecretKey)) throw new Error('STRIPE_SECRET_KEY: dozwolone są tylko klucze testowe (sk_test_…)');

// PARTNER_KEYS="partner-a:klucz1,partner-b:klucz2": id partnera i jego klucz API
function partnerKeys(raw) {
  return (raw || '').split(',').map((pair) => pair.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf(':');
    if (i < 1 || i === pair.length - 1) throw new Error('PARTNER_KEYS: oczekiwany format id:klucz,id:klucz');
    return { id: pair.slice(0, i), key: pair.slice(i + 1) };
  });
}

const port = int('PORT', 3000);

export const config = {
  port,
  mongoUri: process.env.MONGODB_URI || '',
  mongoDb: process.env.MONGODB_DB || 'kino',
  // 15 minut na produkcji; w trybie testowym ustawiamy 120 (2 minuty)
  reservationTtlMs: int('RESERVATION_TTL_SECONDS', 900) * 1000,
  rateLimitMax: int('RATE_LIMIT_MAX', 30),
  rateLimitWindowMs: int('RATE_LIMIT_WINDOW_MS', 10_000),
  trustProxy: int('TRUST_PROXY', 0),
  stripeSecretKey,
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  stripeApiBase: process.env.STRIPE_API_BASE || '',
  // Adresy powrotu ze Stripe'a. Nie bierzemy ich z nagłówka Host, bo ten ustawia klient.
  publicUrl: (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  // Zakup bez płatności z etapu I. Tylko do testów, np. npm run chaos
  allowDirectPurchase: process.env.ALLOW_DIRECT_PURCHASE === 'true',
  voucherifyAppId: process.env.VOUCHERIFY_APP_ID || '',
  voucherifyAppToken: process.env.VOUCHERIFY_APP_TOKEN || '',
  voucherifyCampaignId: process.env.VOUCHERIFY_CAMPAIGN_ID || '',
  voucherifyApiUrl: (process.env.VOUCHERIFY_API_URL || 'https://api.voucherify.io').replace(/\/$/, ''),
  resendApiKey: process.env.RESEND_API_KEY || '',
  resendApiUrl: (process.env.RESEND_API_URL || 'https://api.resend.com').replace(/\/$/, ''),
  mailFrom: process.env.MAIL_FROM || 'Kino Rzutnik <onboarding@resend.dev>',
  workerPollMs: int('WORKER_POLL_MS', 2000),
  sagaSweepMs: int('SAGA_SWEEP_MS', 5000),
  jobRetryBaseMs: int('JOB_RETRY_BASE_MS', 5000),
  // Saldo w Voucherify zmienia się asynchronicznie: tyle czekamy, zanim sprawdzimy, czy zmiana doszła
  // Etap IV: lista oczekujących
  waitlistSweepMs: int('WAITLIST_SWEEP_MS', 2000),
  waitlistRateLimitMax: int('WAITLIST_RATE_LIMIT_MAX', 30),
  waitlistRateLimitWindowMs: int('WAITLIST_RATE_LIMIT_WINDOW_MS', 60_000),
  // Webhook Resenda (Svix): sekret whsec_… z panelu Resenda
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET || '',
  // Etap V: partnerzy
  partnerKeys: partnerKeys(process.env.PARTNER_KEYS),
  partnerRateLimitMax: int('PARTNER_RATE_LIMIT_MAX', 60),
  partnerRateLimitWindowMs: int('PARTNER_RATE_LIMIT_WINDOW_MS', 60_000),
  // Tylko lokalnie: pozwala partnerowi podać adres http albo adres z sieci prywatnej (np. localhost)
  partnerWebhooksAllowPrivate: process.env.PARTNER_WEBHOOKS_ALLOW_PRIVATE === 'true',
  partnerSweepMs: int('PARTNER_SWEEP_MS', 3000),
  pointsVerifyDelayMs: int('POINTS_VERIFY_DELAY_MS', 30_000),
};
