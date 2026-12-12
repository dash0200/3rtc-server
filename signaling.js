/**
 * Signaling over WebSocket: rooms of up to MAX_ROOM_USERS people, and relaying offers, answers and
 * ICE candidates between them so their browsers can connect directly. Room codes survive the host
 * reconnecting (room-resumed). Message list: docs/PROTOCOL.md.
 */
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, cleanPeerName, peerLabel } from './log.js';
import { createSeats, loadSecret, newEpoch, isValidPeerId, hashCirclePin } from './seats.js';
import { isAllowedOrigin } from './quickPicks.js';
import { createRateLimiter, rateKey } from './rateLimit.js';
import { validateIceReport, createIceStats, MAX_REPORTS_PER_SOCKET } from './iceReport.js';

// People per room. Everyone connects directly to everyone (mesh); 4 keeps voice light on each
// person's upload, and local video files are passed along a relay tree instead of the owner
// uploading to every viewer.
export const MAX_ROOM_USERS = Math.max(2, Number(process.env.MAX_ROOM_USERS) || 4);
/** The most a host may set (both apps stop at 100). */
export const MAX_ROOM_CAPACITY = Math.max(100, MAX_ROOM_USERS);
export const MAX_SIGNAL_PAYLOAD_BYTES = 64 * 1024; // 64 KB max payload to prevent memory exhaustion DoS

export const RATE_LIMIT = {
  maxFailedJoins: 15,        // Max failed room joins before temporary throttle
  failedJoinWindowMs: 30000, // 30-second sliding window
  maxMessagesPerSec: 60      // Max signaling messages per second per socket
};

/**
 * An app's relay key (ADR 0024 §3): its ECDSA P-256 public key for this join, the 65-byte uncompressed
 * point (first byte 0x04, so the first character is "B") in unpadded base64url: 87 characters, the last
 * one carrying 4 bits and 2 zero bits (canonical, so one key has one spelling).
 */
const RELAY_KEY_RE = /^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$/;
/** @param {unknown} value @returns {string | undefined} */
export const relayKeyOf = (value) => (typeof value === 'string' && RELAY_KEY_RE.test(value) ? value : undefined);

const envNumber = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Abuse limits: what one connection, one address and the whole server may send through here.
// Real use is far below them: joining a 4-person room is about 150 KB in all, an offer or answer
// 5–10 KB, a candidate under 1 KB, keep-alives a few bytes every 25 s. They stop someone using
// the server to push data (outbound data costs money on the cloud VM) or to run it out of memory.
export const ABUSE_LIMITS = {
  // Bytes one connection may send: a burst, refilled at a steady rate
  bytesPerSec: envNumber('SIGNAL_BYTES_PER_SEC', 64 * 1024),
  burstBytes: envNumber('SIGNAL_BURST_BYTES', 512 * 1024),
  // Bytes all connections together may send (the same, server-wide)
  globalBytesPerSec: envNumber('SIGNAL_GLOBAL_BYTES_PER_SEC', 2 * 1024 * 1024),
  globalBurstBytes: envNumber('SIGNAL_GLOBAL_BURST_BYTES', 8 * 1024 * 1024),
  // Largest offer, answer or candidate passed on to someone
  maxRelayBytes: envNumber('SIGNAL_MAX_RELAY_BYTES', 32 * 1024),
  // Open connections from one address (high: a mobile network puts many people behind one)
  maxConnectionsPerIp: envNumber('SIGNAL_MAX_CONNECTIONS_PER_IP', 32),
  // Open connections in all
  maxConnections: envNumber('SIGNAL_MAX_CONNECTIONS', 2000)
};


/**
 * A token bucket for bytes: `take(n)` is true (and spends n) while the bucket holds n.
 * @param {number} perSec @param {number} burst
 */
export function createByteBucket(perSec, burst, now = Date.now()) {
  let tokens = burst;
  let last = now;
  return {
    take(n, at = Date.now()) {
      tokens = Math.min(burst, tokens + (Math.max(0, at - last) / 1000) * perSec);
      last = at;
      if (n > tokens) return false;
      tokens -= n;
      return true;
    }
  };
}

/** The client's address: the rightmost X-Forwarded-For entry (appended by the trusted front proxy), else the socket's. */
function clientIpOf(req) {
  const forwardedHeader = req?.headers?.['x-forwarded-for'];
  const forwarded = Array.isArray(forwardedHeader) ? forwardedHeader[0] : forwardedHeader;
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const parts = forwarded.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req?.socket?.remoteAddress || 'unknown';
}

/** A room size someone asked for, or `fallback` when it isn't a size (SEC-S6). */
const roomSize = (value, fallback) => {
  const n = typeof value === 'number' || typeof value === 'string' ? Math.floor(Number(value)) : NaN;
  return n >= 2 ? Math.min(n, MAX_ROOM_CAPACITY) : fallback;
};

/** A message type as echoed back in an error: short, so an error is never bigger than a message. */
const shortType = (type) => String(type).slice(0, 40);

export function isOriginAllowed(origin) {
  return !origin || isAllowedOrigin(origin);
}

/**
 * Accept signaling connections on `server` (an http.Server). Returns the WebSocketServer.
 * `options.stunPort()`: the UDP port of this server's STUN responder (stun.js), or null when it
 * isn't running; told to apps in room-created / room-resumed / joined (ADR 0023).
 * @param {import('node:http').Server} server
 * @param {{ stunPort?: () => number | null }} [options]
 */
export function attachSignaling(server, options = {}) {
  const iceStats = createIceStats();
  /** Optional fields for room-created / room-resumed / joined: what this server offers (ADR 0023). */
  const netInfo = () => {
    const stunPort = options.stunPort?.() ?? null;
    return { iceReport: true, ...(stunPort ? { stunPort } : {}) };
  };
  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_SIGNAL_PAYLOAD_BYTES,
    verifyClient: (info, callback) => {
      const origin = info.origin || info.req?.headers?.origin;
      // Allow non-browser clients (tests, curl, CLI) or verified 3RTC origins
      if (isOriginAllowed(origin)) {
        // Too many open connections (from this address, or in all): turned away before the
        // WebSocket opens; the app's normal reconnect backoff tries again later
        const ip = clientIpOf(info.req);
        const fromIp = connectionsPerIp.get(ip) || 0;
        if (fromIp >= ABUSE_LIMITS.maxConnectionsPerIp || openConnections >= ABUSE_LIMITS.maxConnections) {
          log('WARN', `Refused connection from ${ip}: ${fromIp} open from it, ${openConnections} in all`);
          return callback(false, 503, 'Too many connections');
        }
        return callback(true);
      }
      log('WARN', `Rejected WebSocket upgrade from unauthorized origin: ${origin}`);
      callback(false, 403, 'Forbidden Origin');
    }
  });

  // Map<roomId, Map<peerId, WebSocket>>
  /** @type {Map<string, Map<string, import('./types/protocol.d.ts').SignalingSocket>>} */
  const rooms = new Map();
  // Map<roomId, { epoch, hostPeerId, ownerPeerId, hostGen }>: the room instance (see seats.js), who
  // is its host now, and whose room it is (see `handOver`)
  /** @type {Map<string, import('./types/protocol.d.ts').RoomInfo>} */
  const roomInfo = new Map();
  /** Names of peers that left, per room, so later lines (a host gone) still name them. Bounded. */
  const MAX_GONE_NAMES = 64;
  const KEEP_SEAT_MS = 30 * 60 * 1000;
  /** A socket's peer for the log: id and display name. @param {any} ws */
  const who = (ws) => peerLabel(ws?.peerId, ws?.displayName);
  /** A peer of `roomId` known only by id: its name from its socket, or from when it left. */
  const whoIn = (/** @type {string | null | undefined} */ id, /** @type {string} */ roomId) =>
    peerLabel(id, (id && (rooms.get(roomId)?.get(id)?.displayName || roomInfo.get(roomId)?.goneNames?.get(id))) || undefined);
  const seats = createSeats(loadSecret({ dir: path.dirname(fileURLToPath(import.meta.url)) }));
  const rateLimiter = createRateLimiter();

  // Room code: 5 digits (e.g. 12345) or 3-32 character alphanumeric slug (e.g. movie-night)
  function isValidRoomId(id) {
    return typeof id === 'string' && /^(?:\d{5}|[a-z0-9_-]{3,32})$/i.test(id.trim());
  }

  // Saved Circles: permanent room codes (5 digits or slugs) with optional secret PINs (stateless HMAC tokens).
  // Stored in memory and persisted to .reserved-circles.json next to .signal-secret.
  // (SIGNAL_CIRCLES_FILE: somewhere else, for tests.)
  const circlesFile = process.env.SIGNAL_CIRCLES_FILE ||
    path.join(path.dirname(fileURLToPath(import.meta.url)), '.reserved-circles.json');
  /** @type {Map<string, import('./types/protocol.d.ts').CircleReservation>} */
  const reservedCircles = new Map();
  const STALE_CIRCLE_MS = 180 * 24 * 60 * 60 * 1000; // 180-day eviction for stale/abandoned circles

  // One nobody came back to on a later day goes sooner (SEC-S3). Losing one costs little: whoever has
  // its card brings it back with the grant.
  const UNUSED_CIRCLE_MS = 14 * 24 * 60 * 60 * 1000;
  const MAX_CIRCLES = 30000; // of 90,000 codes

  /** Whether a circle is kept. @param {number} createdAt @param {number} lastUsedAt @param {number} now */
  const isLiveCircle = (createdAt, lastUsedAt, now) =>
    now - lastUsedAt < (lastUsedAt - createdAt < 24 * 60 * 60 * 1000 ? UNUSED_CIRCLE_MS : STALE_CIRCLE_MS);

  function loadReservedCircles() {
    try {
      const raw = fs.readFileSync(circlesFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const now = Date.now();
        for (const [roomId, info] of Object.entries(parsed)) {
          const cleanId = String(roomId).trim().toLowerCase();
          if (isValidRoomId(cleanId) && info && typeof info === 'object') {
            const lastUsed = Number(info.lastUsedAt) || Number(info.createdAt) || now;
            if (isLiveCircle(Number(info.createdAt) || lastUsed, lastUsed, now)) {
              reservedCircles.set(cleanId, {
                pinHash: typeof info.pinHash === 'string' ? info.pinHash : 'public',
                ...(typeof info.pinTag === 'string' ? { pinTag: info.pinTag } : {}),
                name: typeof info.name === 'string' ? info.name : '',
                createdAt: Number(info.createdAt) || now,
                lastUsedAt: lastUsed
              });
            }
          }
        }
        log('INFO', `Loaded ${reservedCircles.size} reserved hangout circles`);
      }
    } catch {
      // not made yet or read-only
    }
  }
  loadReservedCircles();

  let saveCirclesTimer = null;
  function saveReservedCircles() {
    if (saveCirclesTimer) return;
    saveCirclesTimer = setTimeout(() => {
      saveCirclesTimer = null;
      try {
        const obj = {};
        const now = Date.now();
        for (const [id, info] of reservedCircles.entries()) {
          const lastUsed = info.lastUsedAt || info.createdAt || 0;
          if (info.temporary) continue;
          if (isLiveCircle(info.createdAt || lastUsed, lastUsed, now)) {
            obj[id] = info;
          } else {
            reservedCircles.delete(id);
          }
        }
        fs.writeFileSync(circlesFile, JSON.stringify(obj, null, 2), { mode: 0o600 });
      } catch {
        // read-only env
      }
    }, 500);
  }

  // pinHash of a circle we only know from a grant (seats.js): never equal to a real hash. Its PIN is
  // checked by `pinTag` until someone types it.
  const PIN_FROM_GRANT = 'grant';
  /** The keyed tag of this circle's PIN. @param {string} roomId */
  function circleTag(roomId) {
    const r = reservedCircles.get(roomId);
    if (!r) return null;
    return r.pinHash === PIN_FROM_GRANT ? (r.pinTag || '') : seats.pinTag(roomId, r.pinHash);
  }

  /**
   * Learns a circle from a grant another 3RTC server signed (or this one, before losing its file).
   * When two claims to the same code disagree (someone took it on one server while the other was
   * down), the circle made first is the real one.
   * @param {string} roomId @param {any} data the message (circleGrant, circleName)
   * @returns {{ born: number, tag: string } | null} the grant, if valid
   */
  function adoptGrant(roomId, data) {
    const grant = seats.checkGrant(data.circleGrant, roomId);
    if (!grant) return null;
    const r = reservedCircles.get(roomId);
    if (!r || r.temporary || grant.born < r.createdAt) {
      if (r && !r.temporary && circleTag(roomId) === grant.tag) {
        r.createdAt = grant.born;
      } else {
        const isPublic = grant.tag === seats.pinTag(roomId, 'public');
        reservedCircles.set(roomId, {
          pinHash: isPublic ? 'public' : PIN_FROM_GRANT,
          ...(isPublic ? {} : { pinTag: grant.tag }),
          name: typeof data.circleName === 'string' ? data.circleName.slice(0, 50) : (r?.name || ''),
          createdAt: grant.born,
          lastUsedAt: Date.now()
        });
        log('INFO', `Circle "${roomId}" learned from its grant`);
      }
      saveReservedCircles();
    }
    return grant;
  }

  /**
   * May this message enter the reserved circle `roomId`: the PIN, a grant, or a circle token?
   * @param {string} roomId @param {any} data
   */
  function mayEnterCircle(roomId, data) {
    const r = reservedCircles.get(roomId);
    if (!r) return true;
    const grant = adoptGrant(roomId, data);
    const now = reservedCircles.get(roomId) || r;
    const tag = circleTag(roomId);
    if (grant && grant.tag === tag) return true;
    const pinHash = hashCirclePin(roomId, typeof data.pin === 'string' ? data.pin : '');
    const pinOk = now.temporary
      ? Boolean(now.token && seats.checkCircle(now.token, roomId, pinHash))
      : seats.pinTag(roomId, pinHash) === tag;
    if (pinOk) {
      // now we know the hash itself, so plain circle tokens work here too
      if (now.pinHash === PIN_FROM_GRANT) {
        now.pinHash = pinHash;
        delete now.pinTag;
        saveReservedCircles();
      }
      return true;
    }
    return Boolean(data.circleToken && now.pinHash !== PIN_FROM_GRANT &&
      seats.checkCircle(data.circleToken, roomId, now.pinHash));
  }

  /**
   * May `ws` keep one more code as a circle (SEC-S3)? Tells it when not. Plain rooms always have
   * codes left: circles get at most a third of them.
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   */
  function mayReserve(ws) {
    if (reservedCircles.size >= MAX_CIRCLES) {
      safeSend(ws, { type: 'error', code: 'server-busy', message: 'No free circle codes right now. Try again later.' });
      return false;
    }
    if (!rateLimiter.checkNewCircle(ws.clientIp)) {
      log('WARN', `Rate limited a new circle from IP ${ws.clientIp}`);
      safeSend(ws, { type: 'error', code: 'rate-limited', message: 'Too many new circles today. Please try again tomorrow.' });
      return false;
    }
    return true;
  }

  /** Marks a circle used. @param {string} roomId */
  function touchCircle(roomId) {
    const r = reservedCircles.get(roomId);
    if (!r) return;
    r.lastUsedAt = Date.now();
    saveReservedCircles();
  }

  /** What someone let into a circle keeps, to enter it on any 3RTC server. @param {string} roomId */
  function circleProof(roomId) {
    const r = reservedCircles.get(roomId);
    if (!r) return {};
    return {
      isCircle: true,
      ...(r.pinHash !== PIN_FROM_GRANT ? { circleToken: seats.circleToken(roomId, r.pinHash) } : {}),
      ...(r.temporary ? {} : { circleGrant: seats.circleGrant(roomId, r.createdAt, circleTag(roomId)) })
    };
  }

  /** @param {string} roomId */
  const circleDenied = (roomId) => ({
    type: 'error',
    code: 'circle-pin-required',
    roomId,
    message: reservedCircles.get(roomId)?.pinHash === 'public' ? 'Invalid circle token' : 'PIN required to enter this Circle'
  });

  // Open connections per address, and the server-wide byte budget (ABUSE_LIMITS)
  /** @type {Map<string, number>} */
  const connectionsPerIp = new Map();
  let openConnections = 0;
  /**
   * A room always has a host while anyone is in it. When the host is gone (left, dropped, or the
   * room came back after a server restart without its host), the person who has been in the room
   * longest (the steadiest connection) becomes the host at once: a *stand-in*. The room's owner
   * (who made it, or whom the owner handed it to by hand) keeps the host token; a stand-in gets
   * none, so when the owner comes back with it (`create-room` with the token, or `join` on its own
   * seat) the room is theirs again. A hub room becomes a mesh (its hub is gone). No-op while the
   * host is here.
   * @param {string} roomId
   * @param {string} [quiet] a peer not to tell (it's joining: its `joined` names the host)
   * @returns {string | null} the new host, if one was picked
   */
  function handOver(roomId, quiet) {
    const info = roomInfo.get(roomId);
    const room = rooms.get(roomId);
    if (!info || !room) return null;
    const current = info.hostPeerId ? room.get(info.hostPeerId) : undefined;
    if (current && current.readyState === WebSocket.OPEN) return null;
    // Map order is join order: the first open socket has been here longest
    const next = [...room.entries()].find(([, peerWs]) => peerWs.readyState === WebSocket.OPEN);
    if (!next) return null;
    const [nextId] = next;
    const oldHostId = info.hostPeerId;
    info.hostPeerId = nextId;
    log('HOST', `Host ${whoIn(oldHostId, roomId)} gone from room "${roomId}": ${whoIn(nextId, roomId)} stands in until the owner is back`);
    const wasHub = info.topology === 'hub';
    if (wasHub) info.topology = 'mesh';
    for (const [peerId, clientWs] of room.entries()) {
      if (peerId === quiet) continue;
      // No `from`: it wasn't handed on. Apps that don't know `reason` just update the host.
      safeSend(clientWs, { type: 'host', hostPeerId: nextId, reason: 'host-left' });
      if (wasHub) safeSend(clientWs, { type: 'topology-changed', topology: 'mesh', hostPeerId: nextId });
    }
    return nextId;
  }

  /**
   * The owner is back (`peerId`, maybe a new id after a reload): the room is theirs again, and
   * everyone else hears it (`host`, reason `host-returned`). A stand-in host just becomes a guest.
   * @param {string} roomId @param {string} peerId
   */
  function ownerBack(roomId, peerId) {
    const info = roomInfo.get(roomId);
    const room = rooms.get(roomId);
    if (!info || !room) return;
    const was = info.hostPeerId;
    info.hostPeerId = peerId;
    info.ownerPeerId = peerId;
    if (was === peerId) return;
    log('HOST', `Owner ${whoIn(peerId, roomId)} is back in room "${roomId}": host again (stand-in ${whoIn(was, roomId)})`);
    for (const [otherId, clientWs] of room.entries()) {
      if (otherId !== peerId) safeSend(clientWs, { type: 'host', hostPeerId: peerId, reason: 'host-returned' });
    }
  }
  const globalBytes = createByteBucket(ABUSE_LIMITS.globalBytesPerSec, ABUSE_LIMITS.globalBurstBytes);

  /**
   * @param {string} roomId
   * @param {string} epoch
   * @param {string | null} hostPeerId
   * @param {number} [hostGen]
   * @param {'mesh' | 'hub'} [topology]
   * @param {number} [maxUsers]
   */
  function openRoom(roomId, epoch, hostPeerId, hostGen = 0, topology = 'mesh', maxUsers = undefined) {
    /** @type {Map<string, import('./types/protocol.d.ts').SignalingSocket>} */
    const room = new Map();
    rooms.set(roomId, room);
    const limit = roomSize(maxUsers, topology === 'hub' ? 32 : MAX_ROOM_USERS);
    // hostGen: how many times the owner has handed the room on (host tokens name it; older ones
    // stop working). ownerPeerId: whose room it is (null: not known, a room a guest brought back)
    roomInfo.set(roomId, { epoch, hostPeerId, ownerPeerId: hostPeerId, hostGen, topology, maxUsers: limit });
    return room;
  }

  /**
   * May `ws` sit as `peerId` in this room?
   * If claiming the host's seat, cryptographic seatToken verification is strictly required (H-03).
   * A seat held by another live socket also requires a seat token.
   * @param {string} roomId
   * @param {Map<string, import('./types/protocol.d.ts').SignalingSocket>} room
   * @param {string} peerId
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   * @param {string | undefined} [token]
   */
  function maySit(roomId, room, peerId, ws, token) {
    const info = roomInfo.get(roomId);
    if (!info) return false;
    // the host's seat and the owner's (while a stand-in hosts) need their own seat token
    if ((info.hostPeerId && peerId === info.hostPeerId) || (info.ownerPeerId && peerId === info.ownerPeerId)) {
      return seats.checkSeat(token, roomId, peerId) === info.epoch;
    }
    const holder = room.get(peerId);
    if (holder === ws) return true;
    // Someone whose connection dropped keeps the seat for a while: the others still see them in the
    // room, and whoever sat there would be taken for them (SEC-S4)
    const droppedAt = info.dropped?.get(peerId);
    const kept = droppedAt !== undefined && Date.now() - droppedAt < KEEP_SEAT_MS;
    if (!kept && (!holder || holder.readyState !== WebSocket.OPEN)) return true;
    return seats.checkSeat(token, roomId, peerId) === info.epoch;
  }

  /**
   * Why this room turns `peerId` away, or null (SEC-D9): someone the host removed never gets back
   * into this room instance, not even with its seat token; a locked room takes only seats coming
   * back (their own seat token for this instance). The owner's host token (create-room) isn't asked.
   * @param {string} roomId @param {string} peerId @param {string | undefined} token
   * @returns {null | { type: 'error', code: string, roomId: string, message: string }}
   */
  function turnedAway(roomId, peerId, token) {
    const info = roomInfo.get(roomId);
    if (!info) return null;
    if (info.removed?.has(peerId)) {
      return { type: 'error', code: 'removed', roomId, message: 'The host removed you from this room' };
    }
    if (info.locked && seats.checkSeat(token, roomId, peerId) !== info.epoch) {
      return { type: 'error', code: 'room-locked', roomId, message: `Room ${roomId} is locked by the host` };
    }
    return null;
  }

  /** Is `ws` the host the server knows, sitting in its room? Then its room and info. */
  function hostRoom(ws) {
    const roomId = ws.roomId;
    const info = roomId ? roomInfo.get(roomId) : null;
    const room = roomId ? rooms.get(roomId) : null;
    if (!roomId || !info || !room || info.hostPeerId !== ws.peerId || room.get(ws.peerId) !== ws) return null;
    return { roomId, info, room };
  }

  /** Who is the host (the peer that created the room, or got it back with its host token). The
   *  apps trust this, not what a peer says about itself. null: not known (room brought back by a
   *  guest after a restart, until the host returns). */
  const hostOf = (roomId) => roomInfo.get(roomId)?.hostPeerId ?? null;

  /** Seat and host tokens for the client. The host token only goes to the room's owner, once its
   *  identity is verified (a stand-in host gets none: the room goes back to the owner). */
  function tokensFor(roomId, peerId, isHostVerified = false) {
    const info = roomInfo.get(roomId);
    if (!info) return {};
    return {
      seatToken: seats.seatToken(roomId, info.epoch, peerId),
      ...(info.ownerPeerId === peerId && isHostVerified ? { hostToken: seats.hostToken(roomId, info.epoch, info.hostGen || 0) } : {})
    };
  }

  /**
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   * @param {any} data
   */
  function safeSend(ws, data) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  /**
   * @param {string} roomId
   * @param {string} excludePeerId
   * @returns {{ peerId: string, ws: import('./types/protocol.d.ts').SignalingSocket }[]}
   */
  function getOtherPeers(roomId, excludePeerId) {
    const room = rooms.get(roomId);
    if (!room) return [];
    /** @type {{ peerId: string, ws: import('./types/protocol.d.ts').SignalingSocket }[]} */
    const peers = [];
    for (const [peerId, clientWs] of room.entries()) {
      if (peerId !== excludePeerId && clientWs.readyState === WebSocket.OPEN) {
        peers.push({ peerId, ws: clientWs });
      }
    }
    return peers;
  }

  /**
   * ADR 0024 §3, for `joined` / `room-resumed`: the relay keys of everyone else in the room who sent one
   * (`peerKeys`), and who is in the room without a connection to open (`members`: a hub guest's other
   * guests). Each only when it has something, so a room of old apps sees the same messages as before.
   * @param {{ peerId: string, ws: import('./types/protocol.d.ts').SignalingSocket }[]} others
   * @param {string[]} peers who the newcomer connects to
   */
  function memberFields(others, peers) {
    const keyed = others.filter((p) => p.ws.relayKey).map((p) => [p.peerId, p.ws.relayKey]);
    const direct = new Set(peers);
    const members = others.map((p) => p.peerId).filter((id) => !direct.has(id));
    return {
      // (fromEntries: own properties, whatever the ids)
      ...(keyed.length ? { peerKeys: Object.fromEntries(keyed) } : {}),
      ...(members.length ? { members } : {})
    };
  }

  /**
   * Tells `to` about the newcomer `ws`: `peer-joined` when `to` connects to it, else `member-joined`
   * (ADR 0024 §3: a hub guest learns about the room's other guests). Both carry its relay key, if any.
   * @param {import('./types/protocol.d.ts').SignalingSocket} to
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   * @param {boolean} connects
   */
  function announce(to, ws, connects) {
    safeSend(to, {
      type: connects ? 'peer-joined' : 'member-joined',
      peerId: ws.peerId,
      ...(ws.relayKey ? { relayKey: ws.relayKey } : {})
    });
  }

  /**
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   * @param {boolean} [dropped] its connection ended, it didn't say it was leaving
   * @param {string} [removedBy] the host who removed it (the others are told, SEC-D9)
   */
  function leaveRoom(ws, dropped = false, removedBy = undefined) {
    const { roomId, peerId } = ws;
    if (!roomId || !peerId) return;

    const room = rooms.get(roomId);
    // A peer that reconnected replaced this (stale) socket: the old socket closing must not
    // remove the live one or tell the room it left
    if (room && room.get(peerId) !== ws) {
      ws.roomId = null;
      return;
    }
    if (room) {
      room.delete(peerId);
      const info = roomInfo.get(roomId);
      if (info) {
        const kept = (info.dropped ||= new Map());
        kept.delete(peerId);
        if (dropped) kept.set(peerId, Date.now());
        if (kept.size > MAX_GONE_NAMES) kept.delete(kept.keys().next().value);
      }
      if (info && ws.displayName) {
        const gone = (info.goneNames ||= new Map());
        gone.delete(peerId);
        gone.set(peerId, ws.displayName);
        if (gone.size > MAX_GONE_NAMES) gone.delete(gone.keys().next().value);
      }
      log('INFO', `Peer ${who(ws)} left room "${roomId}" (${room.size} remaining)`);

      // Notify other peers in the room
      for (const [, clientWs] of room.entries()) {
        safeSend(clientWs, {
          type: 'peer-left',
          peerId,
          ...(removedBy ? { removedBy } : {})
        });
      }

      if (room.size === 0) {
        rooms.delete(roomId);
        roomInfo.delete(roomId);
        if (reservedCircles.get(roomId)?.temporary) reservedCircles.delete(roomId);
        log('INFO', `Room "${roomId}" closed (empty)`);
      } else if (roomInfo.get(roomId)?.hostPeerId === peerId) {
        handOver(roomId);
      }
    }

    ws.roomId = null;
  }

  /**
   * In a circle the PIN (or grant) is the way in, so its owner coming back without its seat token
   * (after Leave) may have its old id again, as a plain guest: the seat is no longer the owner's.
   * (The owner's host token still gets the room back.)
   * @param {string} roomId @param {string} peerId @param {string | undefined} seatToken
   */
  function freeOwnerSeat(roomId, peerId, seatToken) {
    const info = roomInfo.get(roomId);
    if (!info || info.ownerPeerId !== peerId || info.hostPeerId === peerId) return;
    if (rooms.get(roomId)?.get(peerId)?.readyState === WebSocket.OPEN) return;
    if (seats.checkSeat(seatToken, roomId, peerId) === info.epoch) return;
    info.ownerPeerId = null;
  }

  /**
   * Opens an empty circle, with `peerId` as its host.
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   * @param {string} roomId @param {string} peerId @param {any} data
   */
  function awakenCircle(ws, roomId, peerId, data) {
    if (ws.roomId) leaveRoom(ws);
    ws.peerId = peerId;
    ws.relayKey = relayKeyOf(data.relayKey);
    const topology = data.topology === 'hub' ? 'hub' : 'mesh';
    const customLimit = roomSize(data.maxUsers, undefined);
    openRoom(roomId, newEpoch(), peerId, 0, topology, customLimit).set(peerId, ws);
    ws.roomId = roomId;
    log('CREATE', `Peer ${who(ws)} awakened circle "${roomId}"`);
    safeSend(ws, {
      type: 'room-created',
      roomId,
      peerId,
      peers: [],
      hostPeerId: peerId,
      topology,
      maxUsers: roomInfo.get(roomId)?.maxUsers ?? (topology === 'hub' ? 32 : MAX_ROOM_USERS),
      ...circleProof(roomId),
      ...tokensFor(roomId, peerId, true),
      ...netInfo()
    });
  }

  /**
   * Joins a circle that is open here (from its saved card: `create-room` with isCircle).
   * @param {import('./types/protocol.d.ts').SignalingSocket} ws
   * @param {string} roomId @param {string} peerId @param {any} data
   */
  function sitInCircle(ws, roomId, peerId, data) {
    const room = rooms.get(roomId);
    const info = roomInfo.get(roomId);
    if (!room || !info) return;
    const away = turnedAway(roomId, peerId, data.seatToken);
    if (away) {
      log('WARN', `Turned ${peerLabel(peerId, ws.displayName)} away from circle "${roomId}" (${away.code})`);
      safeSend(ws, away);
      return;
    }
    freeOwnerSeat(roomId, peerId, data.seatToken);
    // The PIN lets you in, not into someone else's seat (the host's, or one in use)
    if (!maySit(roomId, room, peerId, ws, data.seatToken)) {
      log('WARN', `Refused peer id ${peerLabel(peerId, ws.displayName)} in circle "${roomId}": in use, no seat token`);
      safeSend(ws, { type: 'error', code: 'seat-taken', roomId, message: 'That seat is in use' });
      return;
    }
    const limit = info.maxUsers || (info.topology === 'hub' ? 32 : MAX_ROOM_USERS);
    if (room.size >= limit && !room.has(peerId)) {
      safeSend(ws, { type: 'error', code: 'room-full', roomId, message: `Room ${roomId} is full (maximum ${limit} people)` });
      return;
    }
    if (ws.roomId && ws.roomId !== roomId) leaveRoom(ws);
    ws.peerId = peerId;
    ws.relayKey = relayKeyOf(data.relayKey);
    const previous = room.get(peerId);
    if (previous && previous !== ws) previous.roomId = null;
    room.set(peerId, ws);
    ws.roomId = roomId;
    // (its own seat token: it is the owner coming back, maybe while a stand-in hosts)
    const ownSeat = seats.checkSeat(data.seatToken, roomId, peerId) === info.epoch;
    if (ownSeat && info.ownerPeerId === peerId) ownerBack(roomId, peerId);

    const otherPeers = getOtherPeers(roomId, peerId);
    const topology = info.topology || 'mesh';
    const hostPeerId = hostOf(roomId);
    const isHost = hostPeerId === peerId;
    log('JOIN', `Peer ${who(ws)} joined circle "${roomId}" (${room.size} people)`);
    const peers = topology === 'hub' && !isHost ? (hostPeerId ? [hostPeerId] : []) : otherPeers.map((p) => p.peerId);
    safeSend(ws, {
      type: 'joined',
      roomId,
      peerId,
      peers,
      hostPeerId,
      topology,
      maxUsers: limit,
      ...memberFields(otherPeers, peers),
      ...(info.locked ? { locked: true } : {}),
      ...circleProof(roomId),
      ...tokensFor(roomId, peerId, isHost && ownSeat),
      ...netInfo()
    });
    for (const peer of otherPeers) {
      announce(peer.ws, ws, !(topology === 'hub' && !isHost && peer.peerId !== hostPeerId));
    }
  }

  wss.on('connection', (rawWs, req) => {
    /** @type {import('./types/protocol.d.ts').SignalingSocket} */
    const ws = /** @type {any} */ (rawWs);
    ws.peerId = crypto.randomUUID();
    ws.roomId = null;
    ws.isAlive = true;
    ws.failedJoins = [];
    ws.msgTokens = RATE_LIMIT.maxMessagesPerSec;
    ws.lastTokenRefill = Date.now();
    ws.ip = clientIpOf(req);
    ws.clientIp = rateKey(ws.ip);

    // Count it (checked in verifyClient) until it closes
    connectionsPerIp.set(ws.ip, (connectionsPerIp.get(ws.ip) || 0) + 1);
    openConnections += 1;
    let counted = true;
    ws.on('close', () => {
      if (!counted) return;
      counted = false;
      openConnections -= 1;
      const left = (connectionsPerIp.get(ws.ip) || 1) - 1;
      if (left > 0) connectionsPerIp.set(ws.ip, left);
      else connectionsPerIp.delete(ws.ip);
    });
    ws.bytes = createByteBucket(ABUSE_LIMITS.bytesPerSec, ABUSE_LIMITS.burstBytes);

    log('CONN', `New client connected, assigned peerId: ${ws.peerId} from ${ws.ip}`);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (rawData) => {
      try {
        onMessage(rawData);
      } catch (err) {
        // a message nothing here expected: that connection ends, the rest go on (SEC-S5)
        log('ERROR', `Closing ${who(ws)}: its message failed (${err instanceof Error ? err.message : 'error'})`);
        ws.close(1008, 'bad message');
      }
    });

    /** @param {import('ws').RawData} rawData */
    function onMessage(rawData) {
      const rawLen = Array.isArray(rawData)
        ? rawData.reduce((acc, c) => acc + c.length, 0)
        : (rawData ? (/** @type {any} */ (rawData).byteLength ?? /** @type {any} */ (rawData).length ?? 0) : 0);
      if (rawLen > MAX_SIGNAL_PAYLOAD_BYTES) {
        safeSend(ws, { type: 'error', message: 'Payload exceeds maximum allowed size' });
        return;
      }

      const now = Date.now();
      const elapsed = Math.max(0, (now - ws.lastTokenRefill) / 1000);
      ws.msgTokens = Math.min(RATE_LIMIT.maxMessagesPerSec, ws.msgTokens + elapsed * RATE_LIMIT.maxMessagesPerSec);
      ws.lastTokenRefill = now;

      if (ws.msgTokens < 1) {
        safeSend(ws, { type: 'error', code: 'rate-limited', message: 'Message rate limit exceeded. Please slow down.' });
        return;
      }
      ws.msgTokens -= 1;

      // Byte budgets: this connection's, then the server's
      if (!ws.bytes.take(rawLen, now) || !globalBytes.take(rawLen, now)) {
        safeSend(ws, { type: 'error', code: 'rate-limited', message: 'Data rate limit exceeded. Please slow down.' });
        return;
      }

      let data;
      try {
        data = JSON.parse(rawData.toString());
      } catch {
        safeSend(ws, { type: 'error', message: 'Invalid JSON payload' });
        return;
      }

      // an object with a name: `String(x)` throws on an object that has its own `toString`
      const plain = (v) => v === undefined || v === null || typeof v === 'string' || typeof v === 'number';
      if (!data || typeof data !== 'object' || typeof data.type !== 'string' || !plain(data.roomId) || !plain(data.room)) {
        safeSend(ws, { type: 'error', message: 'Invalid message' });
        return;
      }

      const { type } = data;
      // Optional display name (for the log only; peers learn names peer-to-peer). Untrusted: cleaned.
      if (type === 'create-room' || type === 'join') {
        const name = cleanPeerName(data.name);
        if (name) ws.displayName = name;
      }

      switch (type) {
        case 'create-room': {
          const rawResume = data.roomId ?? data.room;
          const resumeRoomId = typeof rawResume === 'string' || typeof rawResume === 'number'
            ? String(rawResume).trim().toLowerCase() : '';

          const resumeHost = isValidRoomId(resumeRoomId) ? seats.checkHostGen(data.hostToken, resumeRoomId) : null;
          const resumeInfo = roomInfo.get(resumeRoomId);
          // A host token from before the room was handed on (lower generation) no longer works
          const mayResume = Boolean(resumeHost && (!resumeInfo ||
            (resumeInfo.epoch === resumeHost.epoch && resumeHost.gen >= (resumeInfo.hostGen || 0))));

          // Saved Circle activation / connection (its host coming back with the host token: below):
          if (isValidRoomId(resumeRoomId) && data.isCircle && !mayResume) {
            if (rateLimiter.isJoinBanned(ws.clientIp).banned) {
              safeSend(ws, { type: 'error', code: 'rate-limited', message: 'Too many invalid room attempts. Temporarily blocked.' });
              return;
            }
            const pinHash = hashCirclePin(resumeRoomId, typeof data.pin === 'string' ? data.pin : '');
            if (!reservedCircles.has(resumeRoomId)) adoptGrant(resumeRoomId, data);
            if (reservedCircles.has(resumeRoomId)) {
              if (!mayEnterCircle(resumeRoomId, data)) {
                log('WARN', `Circle "${resumeRoomId}" access denied: incorrect PIN/token`);
                if (data.pin) rateLimiter.recordInvalidJoin(ws.clientIp); // guessing PINs gets the address banned
                safeSend(ws, circleDenied(resumeRoomId));
                return;
              }
              touchCircle(resumeRoomId);
            } else {
              const tokenMatches = Boolean(data.circleToken && seats.checkCircle(data.circleToken, resumeRoomId, pinHash));
              if (rooms.has(resumeRoomId) && !tokenMatches) {
                safeSend(ws, {
                  type: 'error',
                  code: 'room-in-use',
                  roomId: resumeRoomId,
                  message: `Room ${resumeRoomId} is currently in use.`
                });
                return;
              }
              // A circle made on another server: its token still names the PIN, so a wrong or missing
              // one can't claim the code here (an app from before grants sends no grant)
              if (seats.isLiveCircleToken(data.circleToken) && !tokenMatches) {
                safeSend(ws, circleDenied(resumeRoomId));
                return;
              }
              if (!mayReserve(ws)) return;
              reservedCircles.set(resumeRoomId, {
                pinHash,
                name: typeof data.circleName === 'string' ? data.circleName.slice(0, 50) : '',
                createdAt: Date.now(),
                lastUsedAt: Date.now()
              });
              saveReservedCircles();
            }

            const peerId = isValidPeerId(data.peerId) ? data.peerId : ws.peerId;
            const existingRoom = rooms.get(resumeRoomId);
            if (existingRoom) sitInCircle(ws, resumeRoomId, peerId, data);
            else awakenCircle(ws, resumeRoomId, peerId, data);
            break;
          }

          // The host asks for its room back by code (after a signaling drop, a server restart, or
          // reloading the page). Only with the room's host token: anyone can name a code.
          if (isValidRoomId(resumeRoomId)) {
            const host = resumeHost;
            if (!host || !mayResume) {
              log('WARN', `Refused to resume room "${resumeRoomId}" (no valid host token)`);
              safeSend(ws, { type: 'error', code: 'resume-denied', roomId: resumeRoomId, message: `Couldn't get room ${resumeRoomId} back` });
              return;
            }
            const peerId = isValidPeerId(data.peerId) ? data.peerId : ws.peerId;
            let room = rooms.get(resumeRoomId) || openRoom(resumeRoomId, host.epoch, peerId, host.gen);
            // The host token proves this is the host: enough for the host's own seat or a free one
            // (Rejoin after Leave sends no seat token). A guest who is still here keeps theirs.
            const holder = room.get(peerId);
            const guestSeatInUse = Boolean(holder && holder !== ws && holder.readyState === WebSocket.OPEN &&
              roomInfo.get(resumeRoomId)?.hostPeerId !== peerId);
            if (guestSeatInUse && !maySit(resumeRoomId, room, peerId, ws, data.seatToken)) {
              safeSend(ws, { type: 'error', code: 'seat-taken', message: 'That seat is in use' });
              if (room.size === 0) {
                rooms.delete(resumeRoomId);
                roomInfo.delete(resumeRoomId);
              }
              return;
            }
            const currentInfo = roomInfo.get(resumeRoomId);
            const limit = currentInfo?.maxUsers || (currentInfo?.topology === 'hub' ? 32 : MAX_ROOM_USERS);
            if (room.size >= limit && !room.has(peerId)) {
              safeSend(ws, { type: 'error', code: 'room-full', message: `Room ${resumeRoomId} is full (maximum ${limit} people)` });
              if (room.size === 0) {
                rooms.delete(resumeRoomId);
                roomInfo.delete(resumeRoomId);
              }
              return;
            }
            if (ws.roomId && ws.roomId !== resumeRoomId) leaveRoom(ws);
            if (data.isCircle) {
              // A circle that failed over to this server: its PIN holds here too
              adoptGrant(resumeRoomId, data);
              if (!reservedCircles.has(resumeRoomId) && typeof data.circleToken === 'string' &&
                data.circleToken.length <= 200 && !seats.checkCircle(data.circleToken, resumeRoomId, 'public')) {
                // (an app from before grants: while the room is open, its token checks the PIN)
                reservedCircles.set(resumeRoomId, {
                  pinHash: PIN_FROM_GRANT, token: data.circleToken, temporary: true,
                  name: '', createdAt: Date.now(), lastUsedAt: Date.now()
                });
              }
              touchCircle(resumeRoomId);
            }
            ws.peerId = peerId;
            ws.relayKey = relayKeyOf(data.relayKey);
            const previous = room.get(peerId);
            if (previous && previous !== ws) previous.roomId = null; // its close won't remove us
            room.set(peerId, ws);
            ws.roomId = resumeRoomId;
            const wasHost = currentInfo?.hostPeerId ?? null;
            if (currentInfo) {
              currentInfo.hostPeerId = peerId;
              currentInfo.ownerPeerId = peerId;
              currentInfo.hostGen = Math.max(currentInfo.hostGen || 0, host.gen);
            }

            const otherPeers = getOtherPeers(resumeRoomId, peerId);
            log('RESUME', `Peer ${who(ws)} resumed room "${resumeRoomId}" (Total: ${room.size})`);
            const topology = currentInfo?.topology || 'mesh';
            safeSend(ws, {
              type: 'room-resumed',
              roomId: resumeRoomId,
              peerId,
              peers: otherPeers.map((p) => p.peerId),
              hostPeerId: peerId,
              topology,
              maxUsers: currentInfo?.maxUsers || limit,
              ...memberFields(otherPeers, otherPeers.map((p) => p.peerId)),
              ...(currentInfo?.locked ? { locked: true } : {}),
              ...circleProof(resumeRoomId),
              ...tokensFor(resumeRoomId, peerId, true),
              ...netInfo()
            });
            for (const peer of otherPeers) {
              // `host-returned`: the owner took the room back from a stand-in
              safeSend(peer.ws, wasHost && wasHost !== peerId
                ? { type: 'host', hostPeerId: peerId, reason: 'host-returned' }
                : { type: 'host', hostPeerId: peerId });
              announce(peer.ws, ws, true);
            }
            break;
          }

          // Rate limit room creation per IP to prevent room pool DoS (H-02)
          if (!rateLimiter.checkCreateRoom(ws.clientIp)) {
            log('WARN', `Rate limited create-room attempt from IP ${ws.clientIp}`);
            safeSend(ws, {
              type: 'error',
              code: 'rate-limited',
              message: 'Too many rooms created recently. Please wait a few minutes.'
            });
            return;
          }

          if (data.isCircle && !mayReserve(ws)) return;

          // A new room: an unused random 5-digit code (10000-99999), skipping active rooms and reserved circles
          let generatedRoomId;
          let attempts = 0;
          do {
            generatedRoomId = String(crypto.randomInt(10000, 100000));
            attempts++;
          } while ((rooms.has(generatedRoomId) || reservedCircles.has(generatedRoomId)) && attempts < 100);
          if (rooms.has(generatedRoomId) || reservedCircles.has(generatedRoomId)) {
            // (only with tens of thousands of rooms open) never take over a room in use
            safeSend(ws, { type: 'error', code: 'server-busy', message: 'No free room codes right now. Try again in a minute.' });
            return;
          }

          if (ws.roomId) {
            leaveRoom(ws);
          }
          if (isValidPeerId(data.peerId)) ws.peerId = data.peerId;
          ws.relayKey = relayKeyOf(data.relayKey);

          const topology = data.topology === 'hub' ? 'hub' : 'mesh';
          const customLimit = roomSize(data.maxUsers, undefined);
          openRoom(generatedRoomId, newEpoch(), ws.peerId, 0, topology, customLimit).set(ws.peerId, ws);
          ws.roomId = generatedRoomId;
          const info = roomInfo.get(generatedRoomId);
          const maxUsers = info?.maxUsers ?? (topology === 'hub' ? 32 : MAX_ROOM_USERS);

          if (data.isCircle) {
            const pinHash = hashCirclePin(generatedRoomId, typeof data.pin === 'string' ? data.pin : '');
            reservedCircles.set(generatedRoomId, {
              pinHash,
              name: typeof data.circleName === 'string' ? data.circleName.slice(0, 50) : '',
              createdAt: Date.now(),
              lastUsedAt: Date.now()
            });
            saveReservedCircles();
          }

          log('CREATE', `Peer ${who(ws)} created room "${generatedRoomId}" (topology: ${topology}, limit: ${maxUsers}${data.isCircle ? ', circle' : ''})`);

          safeSend(ws, {
            type: 'room-created',
            roomId: generatedRoomId,
            peerId: ws.peerId,
            peers: [],
            hostPeerId: ws.peerId,
            topology,
            maxUsers,
            ...circleProof(generatedRoomId),
            ...tokensFor(generatedRoomId, ws.peerId, true),
            ...netInfo()
          });
          break;
        }

        case 'join': {
          // Check brute-force PIN sweep ban (H-01). Coming back to its own seat isn't guessing.
          const askedRoom = typeof data.roomId === 'string' || typeof data.roomId === 'number' ? String(data.roomId).trim().toLowerCase() : '';
          const returning = isValidPeerId(data.peerId) && Boolean(seats.checkSeat(data.seatToken, askedRoom, data.peerId));
          if (!returning && rateLimiter.isJoinBanned(ws.clientIp).banned) {
            log('WARN', `Join attempt from temporarily banned IP ${ws.clientIp} rejected`);
            safeSend(ws, {
              type: 'error',
              code: 'rate-limited',
              message: 'Too many invalid room attempts. Temporarily blocked.'
            });
            return;
          }

          // Check instantaneous join rate
          if (!rateLimiter.checkJoinRate(ws.clientIp)) {
            log('WARN', `Rapid join attempts from IP ${ws.clientIp} throttled`);
            safeSend(ws, {
              type: 'error',
              code: 'rate-limited',
              message: 'Too many join attempts. Please slow down.'
            });
            return;
          }

          const rawRoom = data.roomId ?? data.room;
          const roomId = rawRoom !== undefined && rawRoom !== null ? String(rawRoom).trim().toLowerCase() : '';

          // 5-digit number or 3-32 character alphanumeric slug
          if (!isValidRoomId(roomId)) {
            safeSend(ws, {
              type: 'error',
              message: 'Invalid roomId: must be a 5-digit number or 3-32 character name (e.g. 12345 or movie-night)'
            });
            return;
          }

          const peerId = isValidPeerId(data.peerId) ? data.peerId : ws.peerId;

          const nowJoin = Date.now();
          ws.failedJoins = (ws.failedJoins || []).filter((t) => nowJoin - t < RATE_LIMIT.failedJoinWindowMs);
          if (ws.failedJoins.length >= RATE_LIMIT.maxFailedJoins) {
            log('WARN', `Rate limited peer ${who(ws)} (${ws.ip}): exceeded failed join attempts`);
            safeSend(ws, {
              type: 'error',
              code: 'rate-limited',
              message: 'Too many failed join attempts. Please wait 30 seconds before trying again.'
            });
            return;
          }

          // A peer reconnecting after a server restart may arrive before the host does: it may
          // bring the room back, with its seat token for it (a stranger can't make up rooms)
          if (!rooms.has(roomId) && data.rejoin === true) {
            const epoch = seats.checkSeat(data.seatToken, roomId, peerId);
            if (epoch) {
              openRoom(roomId, epoch, null);
              log('INFO', `Room "${roomId}" restored by rejoining peer ${peerLabel(peerId, ws.displayName)}`);
            }
          }

          // If the room is a reserved circle (or a grant says so), verify PIN, grant or token. Someone
          // reconnecting to its own seat here (seat token) was let in before.
          if (!reservedCircles.has(roomId)) adoptGrant(roomId, data);
          if (reservedCircles.has(roomId)) {
            const seatEpoch = rooms.has(roomId) ? seats.checkSeat(data.seatToken, roomId, peerId) : null;
            const ownSeat = Boolean(seatEpoch && seatEpoch === roomInfo.get(roomId)?.epoch);
            if (!mayEnterCircle(roomId, data) && !ownSeat) {
              ws.failedJoins.push(Date.now());
              if (data.pin) rateLimiter.recordInvalidJoin(ws.clientIp);
              safeSend(ws, circleDenied(roomId));
              return;
            }
            touchCircle(roomId);

            // Circle room is offline: awaken it, with whoever came first as its host
            if (!rooms.has(roomId)) {
              ws.failedJoins = [];
              rateLimiter.recordSuccessfulJoin(ws.clientIp);
              awakenCircle(ws, roomId, peerId, data);
              break;
            }
          }

          if (!rooms.has(roomId)) {
            ws.failedJoins.push(Date.now());
            rateLimiter.recordMissedCode(ws.clientIp, roomId);
            safeSend(ws, {
              type: 'error',
              code: 'not-found',
              roomId,
              message: `Room "${roomId}" not found. Please verify the 5-digit code or create a room.`
            });
            log('WARN', `Peer ${peerLabel(peerId, ws.displayName)} tried to join non-existent room "${roomId}"`);
            return;
          }

          ws.failedJoins = [];
          const room = rooms.get(roomId);
          if (!room) return;
          const info = roomInfo.get(roomId);
          // locked, or this id was removed (SEC-D9): a real room, so not a missed code
          const away = turnedAway(roomId, peerId, data.seatToken);
          if (away) {
            log('WARN', `Turned ${peerLabel(peerId, ws.displayName)} away from room "${roomId}" (${away.code})`);
            safeSend(ws, away);
            return;
          }
          const isHostSeat = Boolean(info?.hostPeerId && peerId === info.hostPeerId);
          const hasValidSeatToken = Boolean(
            data.seatToken && seats.checkSeat(data.seatToken, roomId, peerId) === info?.epoch
          );
          // The owner coming back on its own seat (a stand-in is host meanwhile): host again
          const ownerReturning = Boolean(info?.ownerPeerId && peerId === info.ownerPeerId &&
            !isHostSeat && hasValidSeatToken);

          // Prevent unauthenticated claim of the host's seat (H-03)
          if (isHostSeat && !hasValidSeatToken) {
            log('WARN', `Refused unauthenticated attempt to claim host seat ${whoIn(peerId, roomId)} in room "${roomId}"`);
            safeSend(ws, { type: 'error', code: 'seat-taken', message: 'That seat is in use' });
            if (room.size === 0) {
              rooms.delete(roomId);
              roomInfo.delete(roomId);
            }
            return;
          }

          if (reservedCircles.has(roomId)) freeOwnerSeat(roomId, peerId, data.seatToken);
          if (!maySit(roomId, room, peerId, ws, data.seatToken)) {
            log('WARN', `Refused peer id ${peerLabel(peerId, ws.displayName)} in room "${roomId}": in use, no seat token`);
            safeSend(ws, { type: 'error', code: 'seat-taken', message: 'That seat is in use' });
            if (room.size === 0) {
              rooms.delete(roomId);
              roomInfo.delete(roomId);
            }
            return;
          }
          // A peer rejoining after a signaling drop already has its seat
          const roomLimit = info?.maxUsers || (info?.topology === 'hub' ? 32 : MAX_ROOM_USERS);
          if (room.size >= roomLimit && !room.has(peerId)) {
            safeSend(ws, {
              type: 'error',
              code: 'room-full',
              message: `Room ${roomId} is full (maximum ${roomLimit} people)`
            });
            return;
          }

          // Leave any existing room first
          if (ws.roomId && ws.roomId !== roomId) {
            leaveRoom(ws);
          }
          ws.peerId = peerId;
          ws.relayKey = relayKeyOf(data.relayKey);

          const previous = room.get(ws.peerId);
          if (previous && previous !== ws) previous.roomId = null; // stale socket: its close won't remove us
          room.set(ws.peerId, ws);
          ws.roomId = roomId;

          rateLimiter.recordSuccessfulJoin(ws.clientIp);

          if (ownerReturning) ownerBack(roomId, ws.peerId);
          // A room brought back without its host: whoever is here longest stands in at once
          else handOver(roomId, ws.peerId);

          const otherPeers = getOtherPeers(roomId, ws.peerId);
          const currentTopology = info?.topology || 'mesh';
          const isHost = Boolean((isHostSeat && hasValidSeatToken) || ownerReturning || hostOf(roomId) === ws.peerId);
          const hostPeerId = hostOf(roomId);

          // In Hub topology, guests only connect to the host; the host connects to all guests.
          const peerIdsInRoom = currentTopology === 'hub'
            ? (isHost ? otherPeers.map((p) => p.peerId) : (hostPeerId ? [hostPeerId] : []))
            : otherPeers.map((p) => p.peerId);

          log('JOIN', `Peer ${who(ws)} joined room "${roomId}" (Total: ${room.size}, topology: ${currentTopology})`);

          // Acknowledge join to the sender with existing peer IDs
          safeSend(ws, {
            type: 'joined',
            roomId,
            peerId: ws.peerId,
            peers: peerIdsInRoom,
            hostPeerId,
            topology: currentTopology,
            maxUsers: info?.maxUsers || roomLimit,
            ...memberFields(otherPeers, peerIdsInRoom),
            ...(info?.locked ? { locked: true } : {}),
            ...circleProof(roomId),
            ...tokensFor(roomId, ws.peerId, isHost && hasValidSeatToken),
            ...netInfo()
          });

          // Notify other peers about the newcomer. In a hub, non-hosts do not connect directly to
          // other non-hosts: they are told it is in the room (`member-joined`, ADR 0024 §3).
          for (const peer of otherPeers) {
            announce(peer.ws, ws, !(currentTopology === 'hub' && !isHost && peer.peerId !== hostPeerId));
          }
          break;
        }

        case 'transfer-host': {
          // The host hands the room to someone else in it. Only the host the server knows may do it.
          // The owner doing it makes the other person the owner: a host token of the next
          // generation, so the old owner's token can't take the room back (its seat token still
          // works: it stays as a guest). A stand-in doing it only passes the stand-in role on: the
          // owner still gets the room back when it returns.
          const roomId = ws.roomId;
          const info = roomId ? roomInfo.get(roomId) : null;
          const room = roomId ? rooms.get(roomId) : null;
          if (!roomId || !info || !room || info.hostPeerId !== ws.peerId || room.get(ws.peerId) !== ws) {
            safeSend(ws, { type: 'error', code: 'not-host', message: 'Only the host can make someone else the host' });
            return;
          }
          const targetId = typeof data.targetPeerId === 'string' ? data.targetPeerId : '';
          const target = room.get(targetId);
          if (!targetId || targetId === ws.peerId || !target || target.readyState !== WebSocket.OPEN) {
            safeSend(ws, { type: 'error', code: 'target-not-found', message: 'That person is no longer in the room' });
            return;
          }
          info.hostPeerId = targetId;
          if (info.ownerPeerId === ws.peerId || !info.ownerPeerId) {
            info.hostGen = (info.hostGen || 0) + 1;
            info.ownerPeerId = targetId;
            log('HOST', `Peer ${who(ws)} made ${who(target)} the host of room "${roomId}" (generation ${info.hostGen})`);
            safeSend(target, { type: 'host-token', roomId, hostToken: seats.hostToken(roomId, info.epoch, info.hostGen) });
          } else {
            log('HOST', `Stand-in ${who(ws)} passed the host of room "${roomId}" to ${who(target)} (owner ${whoIn(info.ownerPeerId, roomId)})`);
          }
          for (const [, clientWs] of room.entries()) {
            safeSend(clientWs, { type: 'host', hostPeerId: targetId, from: ws.peerId });
          }
          break;
        }

        case 'set-room-size': {
          const roomId = ws.roomId;
          const info = roomId ? roomInfo.get(roomId) : null;
          const room = roomId ? rooms.get(roomId) : null;
          if (!roomId || !info || !room || info.hostPeerId !== ws.peerId || room.get(ws.peerId) !== ws) {
            safeSend(ws, { type: 'error', code: 'not-host', message: 'Only the host can set room capacity' });
            return;
          }
          const nextLimit = roomSize(data.maxUsers, info.topology === 'hub' ? 32 : MAX_ROOM_USERS);
          info.maxUsers = nextLimit;
          log('ROOM-SIZE', `Host ${who(ws)} set room "${roomId}" capacity to ${nextLimit}`);
          for (const [, clientWs] of room.entries()) {
            safeSend(clientWs, {
              type: 'room-size-changed',
              maxUsers: nextLimit,
              from: ws.peerId
            });
          }
          break;
        }

        case 'set-room-lock': {
          // The host locks the room: new people are turned away, seats coming back still get in (SEC-D9)
          const at = hostRoom(ws);
          if (!at) {
            safeSend(ws, { type: 'error', code: 'not-host', message: 'Only the host can lock the room' });
            return;
          }
          const locked = data.locked === true;
          if (Boolean(at.info.locked) === locked) return;
          at.info.locked = locked;
          log('LOCK', `Host ${who(ws)} ${locked ? 'locked' : 'unlocked'} room "${at.roomId}"`);
          for (const [, clientWs] of at.room.entries()) {
            safeSend(clientWs, { type: 'room-lock', locked, from: ws.peerId });
          }
          break;
        }

        case 'remove-peer': {
          // The host removes someone: dropped from the room, and its id (seat token too) refused
          // for this room instance. Everyone is told who did it (SEC-D9). A stand-in can't remove
          // the owner (the owner's host token would bring it back anyway).
          const at = hostRoom(ws);
          if (!at) {
            safeSend(ws, { type: 'error', code: 'not-host', message: 'Only the host can remove someone' });
            return;
          }
          const targetId = typeof data.targetPeerId === 'string' ? data.targetPeerId : '';
          const target = at.room.get(targetId);
          const keptSeat = at.info.dropped?.has(targetId) ?? false;
          if (!targetId || targetId === ws.peerId || (!target && !keptSeat)) {
            safeSend(ws, { type: 'error', code: 'target-not-found', message: 'That person is no longer in the room' });
            return;
          }
          if (targetId === at.info.ownerPeerId) {
            safeSend(ws, { type: 'error', code: 'not-allowed', message: "The room's owner can't be removed" });
            return;
          }
          const removed = (at.info.removed ||= new Set());
          removed.add(targetId);
          // (bounded like the names of who left: a host removing fresh ids for ever keeps the
          // newest 64; the lock is what keeps new ids out)
          const oldest = removed.values().next().value;
          if (removed.size > MAX_GONE_NAMES && oldest !== undefined) removed.delete(oldest);
          log('REMOVE', `Host ${who(ws)} removed ${whoIn(targetId, at.roomId)} from room "${at.roomId}"`);
          if (target) {
            safeSend(target, { type: 'removed', roomId: at.roomId, by: ws.peerId });
            leaveRoom(target, false, ws.peerId);
          } else {
            // its seat was only kept for it (connection dropped): the seat goes, everyone is told
            at.info.dropped?.delete(targetId);
            for (const [, clientWs] of at.room.entries()) {
              safeSend(clientWs, { type: 'peer-left', peerId: targetId, removedBy: ws.peerId });
            }
          }
          break;
        }

        case 'set-topology': {
          const roomId = ws.roomId;
          const info = roomId ? roomInfo.get(roomId) : null;
          const room = roomId ? rooms.get(roomId) : null;
          if (!roomId || !info || !room || info.hostPeerId !== ws.peerId || room.get(ws.peerId) !== ws) {
            safeSend(ws, { type: 'error', code: 'not-host', message: 'Only the host can set room topology' });
            return;
          }
          const nextTopology = data.topology === 'hub' ? 'hub' : 'mesh';
          if (info.topology === nextTopology) return;
          info.topology = nextTopology;
          log('TOPOLOGY', `Host ${who(ws)} set room "${roomId}" topology to ${nextTopology}`);
          for (const [, clientWs] of room.entries()) {
            safeSend(clientWs, {
              type: 'topology-changed',
              topology: nextTopology,
              hostPeerId: ws.peerId
            });
          }
          break;
        }

        case 'find-room': {
          // "Is room X on this server?" The app asks the other 3RTC servers before telling someone
          // a code doesn't exist (rooms live on the server they were made on). Limited exactly
          // like a join, so it's no faster for guessing codes.
          const rawRoom = data.roomId ?? data.room;
          const roomId = rawRoom !== undefined && rawRoom !== null ? String(rawRoom).trim().toLowerCase() : '';
          if (!isValidRoomId(roomId)) {
            safeSend(ws, { type: 'error', message: 'Invalid roomId: must be a 5-digit number or 3-32 character name (e.g. 12345 or movie-night)' });
            return;
          }
          const nowFind = Date.now();
          ws.failedJoins = (ws.failedJoins || []).filter((t) => nowFind - t < RATE_LIMIT.failedJoinWindowMs);
          if (rateLimiter.isJoinBanned(ws.clientIp).banned || !rateLimiter.checkJoinRate(ws.clientIp) ||
            ws.failedJoins.length >= RATE_LIMIT.maxFailedJoins) {
            safeSend(ws, { type: 'error', code: 'rate-limited', message: 'Too many join attempts. Please slow down.' });
            return;
          }
          const exists = rooms.has(roomId);
          const reserved = reservedCircles.has(roomId);
          if (!exists && !reserved) {
            ws.failedJoins.push(nowFind);
            rateLimiter.recordMissedCode(ws.clientIp, roomId);
          }
          // `isCircle` only while people are in it: apps from before `reserved` take it for "the room
          // is here", and went to a server where the circle was empty
          safeSend(ws, {
            type: 'room-found', roomId, exists,
            ...(exists && reserved ? { isCircle: true } : {}),
            ...(reserved ? { reserved: true } : {}),
            // How many people are in a circle: only for someone who may enter it, shown by a grant or
            // token (never a PIN: this would be a way to guess it)
            ...(exists && reserved && mayEnterCircle(roomId, { circleGrant: data.circleGrant, circleToken: data.circleToken })
              ? { people: getOtherPeers(roomId, '').length } : {})
          });
          break;
        }

        case 'offer':
        case 'answer':
        case 'ice-candidate':
        case 'candidate': {
          const currentRoomId = ws.roomId;
          if (!currentRoomId) {
            safeSend(ws, { type: 'error', message: 'You must join a room before swapping signals' });
            return;
          }

          if (rawLen > ABUSE_LIMITS.maxRelayBytes) {
            safeSend(ws, { type: 'error', message: 'Signal too large' });
            return;
          }

          const normalizedType = type === 'candidate' ? 'ice-candidate' : type;
          const targetId = data.targetId || data.target;
          const room = rooms.get(currentRoomId);

          if (!room) {
            safeSend(ws, { type: 'error', message: 'Room not found' });
            return;
          }

          const outgoingPayload = {
            type: normalizedType,
            from: ws.peerId,
            offer: data.offer,
            answer: data.answer,
            candidate: data.candidate,
            fresh: data.fresh === true ? true : undefined,           // brand-new connection
            iceRestart: data.iceRestart === true ? true : undefined  // reconnect of an existing one
          };

          // Targeted message
          if (targetId) {
            const targetWs = room.get(targetId);
            if (targetWs && targetWs.readyState === WebSocket.OPEN) {
              safeSend(targetWs, outgoingPayload);
              log('SIGNAL', `${normalizedType.toUpperCase()} from ${who(ws)} -> ${who(targetWs)}`);
            } else {
              safeSend(ws, { type: 'error', message: `Target peer ${shortType(targetId)} not found in room` });
            }
            return;
          }

          // Automatic 1-to-1 routing if targetId is omitted
          const otherPeers = getOtherPeers(currentRoomId, ws.peerId);
          if (otherPeers.length === 1) {
            safeSend(otherPeers[0].ws, outgoingPayload);
            log('SIGNAL', `${normalizedType.toUpperCase()} from ${who(ws)} -> ${who(otherPeers[0].ws)} (auto-relay)`);
          } else if (otherPeers.length === 0) {
            log('WARN', `Peer ${who(ws)} sent ${normalizedType} but room is empty`);
          } else {
            // In a multi-peer room (3+ participants), P2P signals must be explicitly targeted
            safeSend(ws, { type: 'error', message: 'targetId required in multi-peer rooms' });
            log('WARN', `Rejected ${normalizedType.toUpperCase()} from ${who(ws)}: targetId required in multi-peer rooms`);
          }
          break;
        }

        case 'leave': {
          leaveRoom(ws);
          safeSend(ws, { type: 'left' });
          break;
        }

        case 'ice-report': {
          // How one peer-to-peer connection went, categories only (ADR 0023 Step 0, iceReport.js)
          ws.iceReports = (ws.iceReports || 0) + 1;
          if (ws.iceReports > MAX_REPORTS_PER_SOCKET) return;
          const report = validateIceReport(data);
          if (report) iceStats.add(report);
          break;
        }

        case 'ping': {
          safeSend(ws, { type: 'pong' });
          break;
        }

        default:
          safeSend(ws, { type: 'error', message: `Unknown message type: "${shortType(type)}"` });
          break;
      }
    }

    ws.on('close', () => {
      log('DISCONN', `Client disconnected: ${who(ws)}`);
      leaveRoom(ws, true);
    });

    ws.on('error', (err) => {
      log('ERROR', `Socket error for ${who(ws)}: ${err.message}`);
      leaveRoom(ws, true);
    });
  });

  // Periodic heartbeat to clean up broken sockets and stale rate limit entries
  const heartbeatInterval = setInterval(() => {
    rateLimiter.cleanUp();
    wss.clients.forEach((rawWs) => {
      /** @type {import('./types/protocol.d.ts').SignalingSocket} */
      const ws = /** @type {any} */ (rawWs);
      if (!ws.isAlive) {
        log('WARN', `Terminating inactive peer: ${who(ws)}`);
        leaveRoom(ws, true);
        return ws.terminate();
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  // The connection-report totals, once an hour when there are new ones
  const iceSummaryInterval = setInterval(() => iceStats.logSummary(), 60 * 60 * 1000);
  iceSummaryInterval.unref?.();

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
    clearInterval(iceSummaryInterval);
  });

  return wss;
}
