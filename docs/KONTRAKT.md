# Kontrakt (etapy III–V)

Zmiana kontraktu tylko za zgodą lidera.

## API wspólne dla wszystkich firm

| Metoda | Ścieżka | Body | Sukces | Odmowa |
|---|---|---|---|---|
| GET | `/api/events` | | `200` lista seansów (bez `seats`), każdy z `price` w groszach | |
| GET | `/api/events/:id` | | `200 { event, takenSeats, soldOut }`, `event.price` w groszach; `soldOut: true`, gdy każde miejsce jest kupione albo ma ważną rezerwację | `404` brak seansu |
| POST | `/api/reservations` | `{ eventId, seatId, customerName, email }` | `201 { reservationId, expiresAt, amount }`; powtórzone identyczne żądanie: `200` z tą samą rezerwacją | `400` złe dane / brak fotela, `404` brak seansu, `409` fotel zajęty, `429` + `Retry-After` |
| GET | `/api/loyalty?email=…` | | `200 { email, points }`; e-mail, który nic nie kupił, ma 1000 | `400` zły e-mail, `429` + `Retry-After`, `503` Voucherify niedostępny |
| GET | `/api/reservations/:id` | | `200 { status: "held" \| "paid" \| "expired", amount, expiresAt, code?, pointsUsed, pointsEarned? }` (`pointsEarned` po opłaceniu) oraz pola dla naszego frontendu (niżej) | `404` brak rezerwacji / złe id |
| POST | `/api/reservations/:id/checkout` | opcjonalnie `{ points }` | `200 { url }`: strona płatności Stripe'a na `amount - points`; te same punkty zwracają tę samą sesję, inne zamykają starą i tworzą nową | `400` zła liczba punktów lub ponad połowę `amount`, `404` brak rezerwacji, `409` już opłacona, za mało punktów albo checkout w toku, `410` wygasła, `429` + `Retry-After`, `502` Stripe nie odpowiada, `503` brak kluczy lub Voucherify niedostępny |
| POST | `/api/webhooks/stripe` | surowe zdarzenie Stripe'a z nagłówkiem `Stripe-Signature` | `200 { received: true }` | `400` zły podpis, `500` nasz zapis się nie udał (Stripe ponowi), `503` brak kluczy |
| POST | `/api/reservations/:id/purchase` | | `200 { code }` dla opłaconej rezerwacji (ten sam kod) | `402` nieopłacona, `404` brak rezerwacji / złe id, `410` rezerwacja wygasła |

### Etap IV: lista oczekujących

| Metoda | Ścieżka | Body | Sukces | Odmowa |
|---|---|---|---|---|
| POST | `/api/events/:id/waitlist` | `{ email, customerName }` | `201 { waitlistId, position }` (od 1); powtórzony zapis tego e-maila: `200` z tym samym `waitlistId` | `400` zły e-mail albo imię, `404` brak seansu, `409` seans nie jest wyprzedany, `429` + `Retry-After` |
| GET | `/api/waitlist/:id` | | `200 { status, position, reservationId?, offerExpiresAt? }` oraz `seatId`, `eventId`, `event`, `serverTime` dla naszego frontendu | `404` |
| DELETE | `/api/waitlist/:id` | | `200 { status: "left" }`, powtórka też `200` | `404`, `409` wpis zakończył się zakupem |
| POST | `/api/webhooks/resend` | zdarzenie Resenda z nagłówkami `svix-id`, `svix-timestamp`, `svix-signature` | `200 { received: true }` | `400` zły podpis, `503` brak sekretu |

`status`: `waiting` (czeka, `position` od 1), `offered` (ma miejsce: `reservationId`, `offerExpiresAt`), `done` (kupił bilet), `missed` (nie zapłacił na czas albo mail nie doszedł), `left`. `position` to `null` poza `waiting`. Wydarzenie `waitlist-test` ma dokładnie dwa miejsca (`A1`, `A2`).

Miejsce dla osoby z listy to zwykła rezerwacja z etapu I (`expiresAt` = `offerExpiresAt`); link w mailu prowadzi do `/reservations/:reservationId`, gdzie można płacić z punktami albo bez.

### Etap V: API partnerów (`/api/partner/v1`, nagłówek `Authorization: Bearer <klucz>`)

Opis dla partnerów jest na stronie `/docs`. Odmowa `4xx` ma ciało `{ error: { code, message } }`, limit to 60 żądań na minutę na klucz (`429` + `Retry-After`).

| Metoda | Ścieżka | Body | Sukces | Odmowa |
|---|---|---|---|---|
| GET | `/events`, `/events/:id` | | jak publiczne | `401`, `404` |
| POST | `/reservations` | `{ eventId, seatId, customerName, email }`, opcjonalnie `Idempotency-Key` | `201 { reservationId, expiresAt, amount }`; powtórka: `200` (bez klucza) albo zapisana odpowiedź (z kluczem) | `400`, `404`, `409`, `422` klucz użyty z innymi danymi |
| POST | `/reservations/:id/confirm` | | `200 { code }` (powtórka: ten sam kod) | `404`, `410` wygasła |
| GET | `/reservations/:id` | | `200 { status, expiresAt, code? }` (+ `reservationId`, `eventId`, `seatId`) | `404` (także cudza) |
| POST | `/webhooks` | `{ url }` | `201 { webhookId, secret }` | `400`, `409` za dużo adresów |
| DELETE | `/webhooks/:id` | | `200 { webhookId, active: false }` | `404` |
| POST | `/api/mcp` | JSON-RPC (MCP, Streamable HTTP, bezstanowy) | narzędzia `search_events`, `get_seats`, `reserve_seat`, `get_reservation` | `401`, `405` dla GET |

Zdarzenie dla partnera: `POST` z `{ id, type, createdAt, data }` (`type`: `ticket.purchased` albo `reservation.expired`), nagłówki `X-Timestamp` (sekundy) i `X-Signature` = hex HMAC-SHA256 z `"<X-Timestamp>.<ciało>"` sekretem webhooka. Zdarzenia dotyczą rezerwacji założonych tym kluczem, także przez MCP. Partner odpowiada `2xx`; inaczej ponawiamy (do 12 prób), `410` kończy.

`takenSeats` = fotele kupione + fotele z rezerwacją, której `expiresAt` jest w przyszłości.

`amount` to cena zapisana w chwili rezerwacji i już się nie zmienia. Waluta to PLN, kwoty w groszach (`3200` = 32 zł).

Z `ALLOW_DIRECT_PURCHASE=true` (tylko testy) `purchase` działa jak w etapie I: `200 { code }` bez płatności.

## API wewnętrzne (tylko nasz frontend)

| Metoda | Ścieżka | Zwraca |
|---|---|---|
| GET | `/api/reservations/:id` | dodatkowo `{ reservationId, eventId, seatId, customerName, email, cardAmount?, pointsReturned?, refunded?, createdAt, serverTime, event }` |
| GET | `/api/tickets/:code` | `{ code, eventId, seatId, customerName, purchasedAt, amount, cardAmount, pointsUsed, pointsEarned, event }` |
| GET | `/api/health` | `{ ok: true, stripe, stripeWebhook, voucherify, resend, deadLetters, ip, forwardedFor }`; pola usług mówią tylko, czy klucze są ustawione |

## Płatność

- Sesja Checkout ma `client_reference_id` = id rezerwacji, kwotę `amount` i walutę PLN. Metody płatności ustawia się w panelu Stripe'a.
- Bilet powstaje wyłącznie w webhooku po `checkout.session.completed` z `payment_status: "paid"` (albo `checkout.session.async_payment_succeeded` dla metod z opóźnieniem).
- Płatność po czasie: fotel wolny → bilet; fotel zajęty → zwrot pieniędzy i punktów, `status: "expired"`, `refunded: true`.

## Punkty

- Saldo jest tylko w Voucherify. U nas leży krótki podgląd (30 s) i numer karty klienta.
- Identyfikator klienta to e-mail. Kartę zakładamy przy pierwszej zmianie salda, kampania daje na start 1000 pkt.
- 1 punkt = 1 grosz. Punktami najwyżej `floor(amount / 2)`. Za zakup `floor(kartą / 100) * 10`.
- **Użyte i zebrane punkty zapisujemy w dokumencie `sagas`**, tak jak postęp zakupu.
- Licznik w nagłówku pamięta e-mail w `localStorage` tej przeglądarki. To nie jest logowanie z hasłem, bo kontrakt API go nie ma: saldo może sprawdzić każdy, kto zna e-mail.
- Punkty schodzą przy checkoucie, zbierane są po płatności. Szczegóły: [NIEZAWODNOSC.md](NIEZAWODNOSC.md).

## Strony

| Adres | Ekran | Karta |
|---|---|---|
| `/` | repertuar | A |
| `/events/:id` | mapa sali, klik w wolny fotel → `/reserve` | A |
| `/reserve?eventId=…&seatId=…` | formularz rezerwacji | B |
| `/reservations/:reservationId` | licznik „Trzymamy Twój fotel jeszcze…”, cena, „Zapłać 32 zł” | A |
| `/reservations/:reservationId/payment` | powrót po zapłacie (`success_url`): „Płatność w toku…”, sama zamienia się w bilet | C |
| `/reservations/:reservationId?payment=canceled` | powrót po przerwaniu (`cancel_url`): komunikat i ponowna płatność | C |
| `/tickets/:code` | bilet: film, sala, rząd, miejsce, kod | C |
| `/waitlist/:id` | miejsce w kolejce, oferta z licznikiem, „Wypisz mnie” | IV A |
| `/docs` | dokumentacja API partnerów, webhooków i MCP | V A |

## Model danych (MongoDB)

```js
// events
{ _id: "seans-2026-11-21-1800", title, startsAt, hall, durationMin, genre, price: 3200, seats: ["A1", …, "H10"] }

// reservations: historia rezerwacji (kto, co, kiedy)
{ _id: "<uuid>", eventId, seatId, customerName, email, amount, status: "held" | "purchased", createdAt, expiresAt, code?, purchasedAt?, stripeSessionId?, paymentIntent?, refundedAt?, refundId?, mailId?, mailSentAt? }

// seatHolds: źródło prawdy o zajętości. Jeden dokument na fotel na seansie.
{ _id: "<eventId>|<seatId>", eventId, seatId, reservationId, customerName, email, amount, status: "held" | "purchased", expiresAt, code?, purchasedAt? }

// waitlist (etap IV): jeden wpis na osobę, active = czeka albo ma ofertę (unikalny indeks eventId + email)
{ _id: "<uuid>", eventId, email, customerName, status: "waiting" | "offered" | "done" | "missed" | "left", active, seq, createdAt, seatId?, reservationId?, offerExpiresAt?, mailId?, mailSentAt?, missedReason? }

// partnerWebhooks (etap V)
{ _id: "wh_…", partnerId, url, secret, active, createdAt }

// partnerIdempotency (etap V): odpowiedzi na Idempotency-Key, TTL 24 h
{ _id: "<partnerId>:<klucz>", fingerprint, state: "processing" | "done", response: { status, body } }

// reservations i seatHolds partnera mają dodatkowo partnerId; reservations: soldVia?, expiryNotifiedAt?, waitlistId?

// sagas: postęp zakupu, _id = id rezerwacji
{ _id, type: "ticket-purchase", status: "running" | "paying" | "completed" | "compensating" | "compensated", email, amount, expiresAt, attempt, pointsUsed, pointsEarned?, cardAmount?, completed: ["points", "session", "charge"], compensatedSteps, failedStep?, pendingOp?, results: { sessionId, sessionUrl, paymentIntent, pointsCredited, pointsReturned } }

// jobs: outbox
{ _id: "earn:<rezerwacja>", task, input, visibleAt, totalTried, completedAt, hasError, lastError }

// inbox: obsłużone zdarzenia Stripe'a, TTL 7 dni
{ _id: "evt_…", type, processedAt }

// pointsOps: dziennik zmian salda
{ _id: "<rezerwacja>:earn", email, delta, reason, status: "pending" | "applied", uncertain, lastAttemptAt }

// loyaltyMembers: e-mail -> numer karty
{ _id: "<email>", memberId, updatedAt }
```

W bazie opłacona rezerwacja ma status `purchased`, a API pokazuje go jako `paid`.

`seatId` w formacie rząd + numer: `"F7"`. Sale 8×10: rzędy A–H, miejsca 1–10.
