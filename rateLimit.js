/**
 * In-memory rate limiting and brute-force protection for 3RTC signaling server.
 * Protects room creation against pool exhaustion (H-02) and room joining against
 * 5-digit PIN enumeration / brute-force scanning (H-01).
 */

export function createRateLimiter({
  maxCreatesPerWindow = Number(process.env.RATE_LIMIT_CREATE_ROOMS) || 100,
  createWindowMs = 10 * 60 * 1000,    // 10 minutes
  maxJoinsPerSec = Number(process.env.RATE_LIMIT_JOINS_PER_SEC) || 100,
  joinWindowMs = 1000,                // 1 second
  maxInvalidJoins = Number(process.env.RATE_LIMIT_INVALID_JOINS) || 30,
  invalidJoinWindowMs = 60 * 1000,    // 1 minute
  banDurationMs = 5 * 60 * 1000,      // 5 minutes
  // Looking for rooms that don't exist (SEC-S2): different codes, so trying one again isn't a sweep.
  // 40 per 10 minutes, then a ban: at that rate all 90,000 codes take over two weeks.
  maxMissedCodes = Number(process.env.RATE_LIMIT_MISSED_CODES) || 40,
  missedCodesWindowMs = 10 * 60 * 1000,
  // New saved circles (SEC-S3): each keeps a code for months
  maxCirclesPerWindow = Number(process.env.RATE_LIMIT_CIRCLES) || 20,
  circlesWindowMs = 24 * 60 * 60 * 1000
} = {}) {
  // Map<ip, number[]>: timestamps of room creations
  const creates = new Map();
  // Map<ip, number[]>: timestamps of join attempts
  const joins = new Map();
  // Map<ip, number[]>: timestamps of invalid room joins
  const invalidJoins = new Map();
  // Map<ip, number>: timestamp until which join attempts are banned
  const bans = new Map();
  // Map<ip, Map<code, number>>: when each code that isn't a room was last asked for
  const missedCodes = new Map();
  // Map<ip, number[]>: timestamps of new circles
  const circles = new Map();

  function pruneTimestamps(list, windowMs, now) {
    const cutoff = now - windowMs;
    return list.filter((t) => t > cutoff);
  }

  return {
    /**
     * Check if a room creation from IP is permitted.
     * Returns true if allowed, false if rate limited.
     */
    checkCreateRoom(ip, now = Date.now()) {
      if (!ip) return true;
      const history = pruneTimestamps(creates.get(ip) || [], createWindowMs, now);
      if (history.length >= maxCreatesPerWindow) {
        creates.set(ip, history);
        return false;
      }
      history.push(now);
      creates.set(ip, history);
      return true;
    },

    /**
     * Check if joining from IP is currently banned due to excessive invalid attempts.
     */
    isJoinBanned(ip, now = Date.now()) {
      if (!ip) return { banned: false };
      const bannedUntil = bans.get(ip);
      if (bannedUntil && bannedUntil > now) {
        return { banned: true, retryAfterMs: bannedUntil - now };
      }
      if (bannedUntil) {
        bans.delete(ip);
      }
      return { banned: false };
    },

    /**
     * Check if instantaneous join request rate is within limits.
     */
    checkJoinRate(ip, now = Date.now()) {
      if (!ip) return true;
      const history = pruneTimestamps(joins.get(ip) || [], joinWindowMs, now);
      if (history.length >= maxJoinsPerSec) {
        joins.set(ip, history);
        return false;
      }
      history.push(now);
      joins.set(ip, history);
      return true;
    },

    /**
     * Record a failed room join attempt (e.g. non-existent room).
     * If threshold exceeded, bans IP from joining for banDurationMs.
     */
    recordInvalidJoin(ip, now = Date.now()) {
      if (!ip) return;
      const history = pruneTimestamps(invalidJoins.get(ip) || [], invalidJoinWindowMs, now);
      history.push(now);
      invalidJoins.set(ip, history);

      if (history.length >= maxInvalidJoins) {
        bans.set(ip, now + banDurationMs);
        invalidJoins.delete(ip);
      }
    },

    /**
     * Someone asked for a room that isn't here. Too many different codes bans the address. Entering a
     * room doesn't clear the count: someone sweeping can have a room of their own.
     */
    recordMissedCode(ip, code, now = Date.now()) {
      if (!ip) return;
      const codes = missedCodes.get(ip) || new Map();
      for (const [c, at] of codes) if (now - at > missedCodesWindowMs) codes.delete(c);
      codes.set(code, now);
      missedCodes.set(ip, codes);
      if (codes.size >= maxMissedCodes) {
        bans.set(ip, Math.max(bans.get(ip) || 0, now + banDurationMs));
        missedCodes.delete(ip);
      }
    },

    /** May this address make one more saved circle? Counts it if so. */
    checkNewCircle(ip, now = Date.now()) {
      if (!ip) return true;
      const history = pruneTimestamps(circles.get(ip) || [], circlesWindowMs, now);
      const ok = history.length < maxCirclesPerWindow;
      if (ok) history.push(now);
      circles.set(ip, history);
      return ok;
    },

    /**
     * Clear invalid join tracking when a peer successfully joins a room.
     */
    recordSuccessfulJoin(ip) {
      if (!ip) return;
      invalidJoins.delete(ip);
    },

    /**
     * Reset all rate limiting state (useful for test suites).
     */
    reset() {
      creates.clear();
      joins.clear();
      invalidJoins.clear();
      bans.clear();
      missedCodes.clear();
      circles.clear();
    },

    /**
     * Clean up expired entries across all maps to avoid memory growth.
     */
    cleanUp(now = Date.now()) {
      for (const [ip, ts] of creates.entries()) {
        const remaining = pruneTimestamps(ts, createWindowMs, now);
        if (remaining.length === 0) creates.delete(ip);
        else creates.set(ip, remaining);
      }
      for (const [ip, ts] of joins.entries()) {
        const remaining = pruneTimestamps(ts, joinWindowMs, now);
        if (remaining.length === 0) joins.delete(ip);
        else joins.set(ip, remaining);
      }
      for (const [ip, ts] of invalidJoins.entries()) {
        const remaining = pruneTimestamps(ts, invalidJoinWindowMs, now);
        if (remaining.length === 0) invalidJoins.delete(ip);
        else invalidJoins.set(ip, remaining);
      }
      for (const [ip, ts] of circles.entries()) {
        const remaining = pruneTimestamps(ts, circlesWindowMs, now);
        if (remaining.length === 0) circles.delete(ip);
        else circles.set(ip, remaining);
      }
      for (const [ip, codes] of missedCodes.entries()) {
        for (const [c, at] of codes) if (now - at > missedCodesWindowMs) codes.delete(c);
        if (codes.size === 0) missedCodes.delete(ip);
      }
      for (const [ip, until] of bans.entries()) {
        if (until <= now) bans.delete(ip);
      }
    }
  };
}

/**
 * What the limits count as one address: an IPv6 customer has a whole /64 to pick addresses from.
 * @param {string} ip
 */
export function rateKey(ip) {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!ip.includes(':')) return ip;
  const [left, right] = ip.toLowerCase().split('%')[0].split('::');
  const groups = left ? left.split(':') : [];
  if (right !== undefined) {
    const after = right ? right.split(':') : [];
    while (groups.length + after.length < 8) groups.push('0');
    groups.push(...after);
  }
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
