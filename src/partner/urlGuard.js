// Adres webhooka podaje partner, a my wysyłamy na niego żądania z naszego serwera. Bez ochrony to SSRF:
// partner mógłby kazać nam łączyć się z localhostem, siecią wewnętrzną hostingu albo metadanymi chmury (169.254.169.254).
import dns from 'node:dns';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32]]) blocked.addSubnet(addr, prefix, 'ipv6');

export function isPrivateAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  const family = net.isIP(address);
  if (!family) return true; // nie adres IP: nie ufamy
  return blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export class UrlRejected extends Error {}

// Sprawdza sam adres (bez sieci). Zwraca URL albo rzuca UrlRejected z komunikatem dla partnera.
export function parseWebhookUrl(value, { allowPrivate }) {
  if (typeof value !== 'string' || !value.trim()) throw new UrlRejected('Pole url jest wymagane');
  if (value.length > 2048) throw new UrlRejected('Adres jest za długi');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new UrlRejected('Niepoprawny adres url');
  }
  if (url.username || url.password) throw new UrlRejected('Adres nie może zawierać loginu ani hasła');
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) throw new UrlRejected('Adres musi zaczynać się od https://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local'))) {
    throw new UrlRejected('Ten adres wskazuje sieć wewnętrzną');
  }
  if (!allowPrivate && net.isIP(host) && isPrivateAddress(host)) throw new UrlRejected('Ten adres wskazuje sieć wewnętrzną');
  return url;
}

// Wyszukiwanie DNS, które odrzuca adresy prywatne w chwili łączenia. Sprawdza to, z czym naprawdę się łączymy,
// więc nie da się obejść ochrony zmianą odpowiedzi DNS między rejestracją a wysyłką (DNS rebinding).
export function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!allowPrivate && addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(Object.assign(new Error('Adres wskazuje sieć wewnętrzną'), { code: 'EBLOCKED' }));
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// Przy rejestracji sprawdzamy też, czy host w ogóle istnieje i nie prowadzi do sieci wewnętrznej
export function resolvesPublicly(hostname, { allowPrivate }) {
  return new Promise((resolve) => {
    guardedLookup(allowPrivate)(hostname.replace(/^\[|\]$/g, ''), { all: true }, (err) => resolve(!err));
  });
}
