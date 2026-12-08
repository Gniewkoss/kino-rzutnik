// Etap IV: miejsce w kolejce, oferta z licznikiem i wypisanie
import { api, fmtTime, fmtDate, seatLabel, showMessage, setBusy } from './common.js';

const waitlistId = location.pathname.split('/').pop();
const statusNode = document.getElementById('status');
const msg = document.getElementById('msg');
const pay = document.getElementById('pay');
const leave = document.getElementById('leave');
const chip = document.getElementById('chip');

let timer;
let skew = 0; // różnica między zegarem serwera a naszym
let inFlight = false;

function offerCountdown(until) {
  clearInterval(timer);
  const tick = () => {
    const left = Math.max(0, Math.round((new Date(until).getTime() - (Date.now() + skew)) / 1000));
    statusNode.textContent = `Miejsce czeka na Ciebie jeszcze ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}. Zapłać, zanim zniknie.`;
    if (left === 0) { clearInterval(timer); load(); }
  };
  tick();
  timer = setInterval(tick, 1000);
}

async function showTicket(reservationId) {
  const { ok, data } = await api(`/api/reservations/${reservationId}`);
  if (ok && data.code) {
    pay.href = `/tickets/${data.code}`;
    pay.textContent = 'Zobacz bilet';
    pay.classList.remove('hidden');
  }
}

async function load() {
  const { ok, status, data } = await api(`/api/waitlist/${encodeURIComponent(waitlistId)}`);
  if (!ok) {
    statusNode.textContent = status === 404 ? 'Nie ma takiego wpisu na liście oczekujących.' : 'Nie udało się wczytać listy. Spróbuję ponownie.';
    return;
  }
  skew = new Date(data.serverTime).getTime() - Date.now();
  if (data.event) {
    document.getElementById('title').textContent = data.event.title;
    document.getElementById('meta').textContent = `${fmtDate(data.event.startsAt)}, ${fmtTime(data.event.startsAt)}, ${data.event.hall}`;
    document.getElementById('back').href = `/events/${encodeURIComponent(data.eventId)}`;
  }
  pay.classList.add('hidden');
  leave.classList.add('hidden');
  clearInterval(timer);

  if (data.status === 'waiting') {
    chip.textContent = `#${data.position}`;
    statusNode.textContent = data.position === 1
      ? 'Jesteś pierwszy w kolejce. Gdy miejsce się zwolni, dostaniesz mail z linkiem do zapłaty.'
      : `Twoje miejsce w kolejce: ${data.position}. Gdy miejsce się zwolni, dostaniesz mail z linkiem do zapłaty.`;
    leave.classList.remove('hidden');
  } else if (data.status === 'offered') {
    chip.textContent = data.seatId;
    document.getElementById('meta').textContent += `, ${seatLabel(data.seatId)}`;
    offerCountdown(data.offerExpiresAt);
    pay.href = `/reservations/${data.reservationId}`;
    pay.textContent = 'Zapłać za miejsce';
    pay.classList.remove('hidden');
    leave.classList.remove('hidden');
  } else if (data.status === 'done') {
    chip.textContent = '✓';
    statusNode.textContent = 'Masz bilet. Dziękujemy!';
    await showTicket(data.reservationId);
  } else if (data.status === 'missed') {
    chip.textContent = '–';
    statusNode.textContent = 'Nie zdążyłeś zapłacić albo mail z ofertą nie dotarł, więc miejsce dostała następna osoba. Możesz zapisać się ponownie.';
  } else {
    chip.textContent = '–';
    statusNode.textContent = 'Wypisano z listy oczekujących.';
  }
}

leave.addEventListener('click', async () => {
  if (inFlight) return;
  inFlight = true;
  setBusy(leave, true, 'Wypisz mnie', 'Wypisuję');
  try {
    const res = await api(`/api/waitlist/${encodeURIComponent(waitlistId)}`, { method: 'DELETE' });
    if (!res.ok) showMessage(msg, res.data?.message || 'Nie udało się wypisać.', 'notice error');
    else msg.className = 'hidden';
  } catch {
    showMessage(msg, 'Brak połączenia. Spróbuj ponownie.', 'notice error');
  }
  inFlight = false;
  setBusy(leave, false, 'Wypisz mnie');
  load().catch(() => {});
});

load().catch(() => { statusNode.textContent = 'Brak połączenia z kinem.'; });
// Kolejka i oferta zmieniają się bez udziału klienta, więc odświeżamy
setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 4000);
