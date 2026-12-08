/**
 * Connection reports (ADR 0023 Step 0): how each peer-to-peer connection came up or why it didn't,
 * so we can measure which networks fail before building anything for them. Anonymous by design:
 * only categories (NAT kind, candidate types, IPv6 yes/no), never an address, peer id or room.
 * The server keeps counts in memory and writes them to its log; nothing is stored or sent on.
 */
import { log } from './log.js';

const APPS = new Set(['web', 'desktop']);
const OUTCOMES = new Set(['connected', 'failed']);
const NATS = new Set(['blocked', 'normal', 'strict', 'unknown']);
const TYPES = new Set(['host', 'srflx', 'prflx', 'relay']);
const PROTOCOLS = new Set(['udp', 'tcp']);
const FAMILIES = new Set(['v4', 'v6']);
const CAUSES = new Set([
  'no-local-candidates',
  'no-remote-candidates',
  'both-udp-blocked',
  'local-udp-blocked',
  'remote-udp-blocked',
  'both-strict-nat',
  'local-strict-nat',
  'remote-strict-nat',
  'path-ok-setup-failed',
  'filtered'
]);

/** Reports one connection to the server may send: a room of 4 has 3 connections; rebuilds and rejoins add some. */
export const MAX_REPORTS_PER_SOCKET = 32;

/**
 * The report with only known values, or null when a required one is missing or unknown (pure).
 * Optional fields with an unknown value are dropped, not refused (a newer app may know more kinds).
 * @param {any} data
 */
export function validateIceReport(data) {
  if (!data || typeof data !== 'object') return null;
  const pick = (/** @type {Set<string>} */ set, /** @type {unknown} */ v) =>
    typeof v === 'string' && set.has(v) ? v : undefined;
  const app = pick(APPS, data.app);
  const outcome = pick(OUTCOMES, data.outcome);
  const localNat = pick(NATS, data.localNat);
  const remoteNat = pick(NATS, data.remoteNat);
  if (!app || !outcome || !localNat || !remoteNat) return null;
  return {
    app,
    outcome,
    localNat,
    remoteNat,
    localV6: data.localV6 === true,
    remoteV6: data.remoteV6 === true,
    localType: pick(TYPES, data.localType),
    remoteType: pick(TYPES, data.remoteType),
    protocol: pick(PROTOCOLS, data.protocol),
    family: pick(FAMILIES, data.family),
    cause: outcome === 'failed' ? pick(CAUSES, data.cause) : undefined
  };
}

/**
 * One line per kind of connection, the key the counts are kept under (pure).
 * e.g. "web connected nat normal/strict v6 yes/no path srflx>prflx udp v4"
 * @param {NonNullable<ReturnType<typeof validateIceReport>>} r
 */
export function reportKey(r) {
  const yn = (/** @type {boolean} */ b) => (b ? 'yes' : 'no');
  const path =
    r.outcome === 'connected'
      ? ` path ${r.localType ?? '?'}>${r.remoteType ?? '?'} ${r.protocol ?? '?'} ${r.family ?? '?'}`
      : ` cause ${r.cause ?? '?'}`;
  return `${r.app} ${r.outcome} nat ${r.localNat}/${r.remoteNat} v6 ${yn(r.localV6)}/${yn(r.remoteV6)}${path}`;
}

/**
 * Counts by kind since the server started. Memory: one entry per distinct key; the key space is
 * finite (2 apps × 2 outcomes × 4² NATs × 2² v6 × (4² types × 2 × 2 + 10 causes)), under 20 000.
 */
export function createIceStats() {
  /** @type {Map<string, number>} */
  const counts = new Map();
  let changed = false;
  return {
    /** @param {NonNullable<ReturnType<typeof validateIceReport>>} r */
    add(r) {
      const key = reportKey(r);
      counts.set(key, (counts.get(key) || 0) + 1);
      changed = true;
      log('ICE', key);
    },
    /** Most common first. */
    summary() {
      return [...counts.entries()].sort((a, b) => b[1] - a[1]);
    },
    /** Writes the totals to the log when something was added since the last time. */
    logSummary() {
      if (!changed) return;
      changed = false;
      const all = [...counts.values()].reduce((a, b) => a + b, 0);
      log('ICE-STATS', `${all} connection reports since start:`);
      for (const [key, n] of this.summary()) log('ICE-STATS', `${String(n).padStart(6)}  ${key}`);
    }
  };
}
