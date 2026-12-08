/**
 * A STUN responder (RFC 8489 Binding only), ADR 0023 Step 1: tells an app its public address and
 * port as this server sees them, over IPv4 and IPv6. It answers Binding requests and nothing else:
 * no relaying, no state beyond a per-address rate limit. Media never passes through it.
 *
 * Why our own, next to Google's: an IPv6 answer (Google's servers may give none), so a phone's public
 * IPv6 address reaches the other side even when the browser hides its local addresses; and a second
 * operator's view of the NAT, which makes the strict-NAT diagnosis (several public ports) firmer.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { log } from './log.js';

export const MAGIC_COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const XOR_MAPPED_ADDRESS = 0x0020;
const HEADER_BYTES = 20;

/**
 * Rate limits. A browser gathering candidates sends a request, up to ~7 retransmits, then a
 * keep-alive about every 25 s per socket; a room of 4 on one NAT with 3 connections each and 2
 * address families is about 4 × 3 × 2 = 24 sockets: 20 requests a second per address leaves room
 * for all of them gathering at once. The global cap bounds the answer traffic: 2000 × 44 bytes
 * (the IPv6 answer) ≈ 88 kB/s, harmless on the smallest VM.
 */
export const STUN_LIMITS = {
  perAddressPerSecond: 20,
  globalPerSecond: 2000
};

/**
 * The transaction id of a STUN Binding request, or null for anything else (pure).
 * Checks: header size, the two zero bits, the type, the magic cookie, a length that is a multiple
 * of 4 and matches the packet. Attributes in the request are ignored (none change the answer).
 * @param {Buffer} buf
 * @returns {Buffer | null}
 */
export function parseBindingRequest(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_BYTES) return null;
  const type = buf.readUInt16BE(0);
  const length = buf.readUInt16BE(2);
  if ((type & 0xc000) !== 0 || type !== BINDING_REQUEST) return null;
  if (buf.readUInt32BE(4) !== MAGIC_COOKIE) return null;
  if (length % 4 !== 0 || length !== buf.length - HEADER_BYTES) return null;
  return Buffer.from(buf.subarray(8, 20));
}

/**
 * The Binding success answer with one XOR-MAPPED-ADDRESS (pure). 32 bytes for IPv4, 44 for IPv6.
 * IPv4-mapped IPv6 addresses (::ffff:1.2.3.4, from a dual-stack socket) are answered as IPv4.
 * @param {Buffer} txId 12 bytes
 * @param {string} address
 * @param {number} port
 * @returns {Buffer}
 */
export function bindingSuccess(txId, address, port) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped ? mapped[1] : address;
  const v4 = net.isIPv4(ip);
  if (!v4 && !net.isIPv6(ip)) throw new Error(`not an IP address: ${address}`);
  const addrBytes = v4 ? ipv4Bytes(ip) : ipv6Bytes(ip);
  const valueLen = 4 + addrBytes.length;
  const out = Buffer.alloc(HEADER_BYTES + 4 + valueLen);
  out.writeUInt16BE(BINDING_SUCCESS, 0);
  out.writeUInt16BE(4 + valueLen, 2);
  out.writeUInt32BE(MAGIC_COOKIE, 4);
  txId.copy(out, 8, 0, 12);
  out.writeUInt16BE(XOR_MAPPED_ADDRESS, 20);
  out.writeUInt16BE(valueLen, 22);
  out.writeUInt8(0, 24);
  out.writeUInt8(v4 ? 0x01 : 0x02, 25);
  out.writeUInt16BE((port ^ (MAGIC_COOKIE >>> 16)) & 0xffff, 26);
  // The address is XORed with the cookie, then (IPv6) with the transaction id
  const key = Buffer.concat([out.subarray(4, 8), txId.subarray(0, 12)]);
  for (let i = 0; i < addrBytes.length; i++) out[28 + i] = addrBytes[i] ^ key[i];
  return out;
}

/**
 * Reads an XOR-MAPPED-ADDRESS back from an answer (pure; for tests and checks).
 * @param {Buffer} buf
 * @returns {{ address: string, port: number, family: 4 | 6 } | null}
 */
export function readMappedAddress(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_BYTES || buf.readUInt16BE(0) !== BINDING_SUCCESS) return null;
  const key = buf.subarray(4, 20);
  let at = HEADER_BYTES;
  while (at + 4 <= buf.length) {
    const type = buf.readUInt16BE(at);
    const len = buf.readUInt16BE(at + 2);
    if (at + 4 + len > buf.length) return null;
    if (type === XOR_MAPPED_ADDRESS && len >= 8) {
      const family = buf.readUInt8(at + 5) === 0x01 ? 4 : 6;
      const port = buf.readUInt16BE(at + 6) ^ (MAGIC_COOKIE >>> 16);
      const n = family === 4 ? 4 : 16;
      const bytes = Buffer.alloc(n);
      for (let i = 0; i < n; i++) bytes[i] = buf[at + 8 + i] ^ key[i];
      const address = family === 4 ? [...bytes].join('.') : formatIpv6(bytes);
      return { address, port, family };
    }
    at += 4 + len + ((4 - (len % 4)) % 4);
  }
  return null;
}

/** @param {string} ip */
function ipv4Bytes(ip) {
  return Buffer.from(ip.split('.').map(Number));
}

/** @param {string} ip */
function ipv6Bytes(ip) {
  const zone = ip.indexOf('%');
  const bare = zone >= 0 ? ip.slice(0, zone) : ip;
  let [head, tail] = bare.split('::');
  /** @param {string | undefined} part */
  const groups = (part) => {
    if (!part) return [];
    const out = [];
    for (const g of part.split(':')) {
      if (g.includes('.')) {
        const b = ipv4Bytes(g);
        out.push((b[0] << 8) | b[1], (b[2] << 8) | b[3]);
      } else out.push(parseInt(g, 16));
    }
    return out;
  };
  const h = groups(head);
  const t = tail === undefined ? [] : groups(tail);
  const all = tail === undefined ? h : [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
  const buf = Buffer.alloc(16);
  all.forEach((g, i) => buf.writeUInt16BE(g & 0xffff, i * 2));
  return buf;
}

/** @param {Buffer} b */
function formatIpv6(b) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
  return groups.join(':');
}

/**
 * Per-address and global request budgets over one-second windows (pure state, clock passed in).
 * Memory: one entry per address seen in the current second, cleared every second.
 */
export function createStunLimiter(limits = STUN_LIMITS) {
  let windowStart = 0;
  let total = 0;
  /** @type {Map<string, number>} */
  let perAddress = new Map();
  return {
    /** @param {string} address @param {number} nowMs */
    allow(address, nowMs) {
      if (nowMs - windowStart >= 1000) {
        windowStart = nowMs;
        total = 0;
        perAddress = new Map();
      }
      if (total >= limits.globalPerSecond) return false;
      const n = perAddress.get(address) || 0;
      if (n >= limits.perAddressPerSecond) return false;
      perAddress.set(address, n + 1);
      total++;
      return true;
    }
  };
}

/**
 * Starts the responder on UDP `port`, IPv4 and IPv6 (each optional: a VM without IPv6 still
 * answers on IPv4). Resolves to the families that are listening, empty if none.
 * @param {number} port
 * @returns {Promise<{ families: string[], close: () => void }>}
 */
export function startStun(port) {
  const limiter = createStunLimiter();
  /** @type {dgram.Socket[]} */
  const sockets = [];
  /** @param {'udp4' | 'udp6'} type @param {string} host */
  const open = (type, host) =>
    new Promise((resolve) => {
      const sock = dgram.createSocket(type === 'udp6' ? { type, ipv6Only: true } : { type });
      sock.on('message', (msg, rinfo) => {
        const txId = parseBindingRequest(msg);
        if (!txId || !limiter.allow(rinfo.address, Date.now())) return;
        try {
          sock.send(bindingSuccess(txId, rinfo.address, rinfo.port), rinfo.port, rinfo.address);
        } catch {
          // an address the answer can't carry: no answer
        }
      });
      sock.once('error', (err) => {
        log('WARN', `STUN ${type} on port ${port} not started: ${err.message}`);
        sock.close();
        resolve(null);
      });
      sock.bind(port, host, () => {
        sock.removeAllListeners('error');
        sock.on('error', (err) => log('WARN', `STUN ${type}: ${err.message}`));
        sockets.push(sock);
        resolve(type);
      });
    });
  return Promise.all([open('udp4', '0.0.0.0'), open('udp6', '::')]).then((r) => {
    const families = r.filter((f) => f !== null);
    if (families.length) log('STUN', `Answering STUN on UDP ${port} (${families.join(', ')})`);
    return { families, close: () => sockets.forEach((s) => s.close()) };
  });
}
