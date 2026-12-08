// Wysyłka zdarzenia na adres partnera. Podpis: X-Signature = HMAC-SHA256 (hex) z "X-Timestamp.ciało", kluczem jest sekret webhooka.
import http from 'node:http';
import https from 'node:https';
import { createHmac } from 'node:crypto';
import { ExternalError } from '../external.js';
import { guardedLookup, parseWebhookUrl, UrlRejected } from './urlGuard.js';

const TIMEOUT_MS = 10_000;

export const signEvent = (secret, timestamp, body) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

function post(url, body, headers, allowPrivate) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, timeout: TIMEOUT_MS, lookup: guardedLookup(allowPrivate) },
      (res) => {
        res.resume(); // treści odpowiedzi nie potrzebujemy, a nie chcemy ściągać gigabajtów
        resolve(res);
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(body);
  });
}

export function createDelivery({ partnerWebhooks }, config) {
  return {
    async 'partner-webhook'({ webhookId, event }) {
      const hook = await partnerWebhooks.findOne({ _id: webhookId });
      // Partner wyłączył adres po zlecenie wysyłki: nic nie wysyłamy
      if (!hook?.active) return;

      let url;
      try {
        url = parseWebhookUrl(hook.url, { allowPrivate: config.partnerWebhooksAllowPrivate });
      } catch (err) {
        if (err instanceof UrlRejected) throw new ExternalError('Partner', err.message, { retryable: false });
        throw err;
      }

      const body = JSON.stringify(event);
      const timestamp = String(Math.floor(Date.now() / 1000));
      let res;
      try {
        res = await post(
          url,
          body,
          {
            'Content-Type': 'application/json',
            'User-Agent': 'KinoRzutnik-Webhooks/1',
            'X-Timestamp': timestamp,
            'X-Signature': signEvent(hook.secret, timestamp, body),
          },
          config.partnerWebhooksAllowPrivate,
        );
      } catch (err) {
        // Adres prowadzi do sieci wewnętrznej: ponawianie nic nie zmieni
        throw new ExternalError('Partner', `${url.host}: ${err.message}`, { retryable: err.code !== 'EBLOCKED' });
      }
      if (res.statusCode >= 200 && res.statusCode < 300) return;
      // 410 Gone: partner prosi, żeby tu nie pisać. Reszta (też 4xx i przekierowania) to ponawianie z odstępami.
      throw new ExternalError('Partner', `${url.host} odpowiedział ${res.statusCode}`, { status: res.statusCode, retryable: res.statusCode !== 410 });
    },
  };
}
