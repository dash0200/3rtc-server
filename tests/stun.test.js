// ADR 0023 Steps 0 and 1: the STUN responder (stun.js) and connection reports (iceReport.js).
// Run: npm test (in server/)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {
  parseBindingRequest,
  bindingSuccess,
  readMappedAddress,
  createStunLimiter,
  MAGIC_COOKIE
} from '../stun.js';
import { validateIceReport, reportKey, MAX_REPORTS_PER_SOCKET } from '../iceReport.js';
import { startServer, client } from './helpers.js';

/** A Binding request with this transaction id and `extra` attribute bytes. */
function request(txId = Buffer.alloc(12, 7), extra = Buffer.alloc(0)) {
  const buf = Buffer.alloc(20 + extra.length);
  buf.writeUInt16BE(0x0001, 0);
  buf.writeUInt16BE(extra.length, 2);
  buf.writeUInt32BE(MAGIC_COOKIE, 4);
  txId.copy(buf, 8);
  extra.copy(buf, 20);
  return buf;
}

describe('STUN messages', () => {
  it('reads the transaction id of a Binding request, with or without attributes', () => {
    const tx = Buffer.from('0123456789ab');
    assert.deepEqual(parseBindingRequest(request(tx)), tx);
    assert.deepEqual(parseBindingRequest(request(tx, Buffer.alloc(8))), tx);
  });

  it('ignores everything that is not a well-formed Binding request', () => {
    const ok = request();
    const bad = (/** @type {(b: Buffer) => void} */ change) => {
      const b = Buffer.from(ok);
      change(b);
      return b;
    };
    assert.equal(parseBindingRequest(Buffer.alloc(0)), null);
    assert.equal(parseBindingRequest(ok.subarray(0, 19)), null);
    assert.equal(parseBindingRequest(bad((b) => b.writeUInt16BE(0x0101, 0))), null); // an answer
    assert.equal(parseBindingRequest(bad((b) => b.writeUInt16BE(0x0003, 0))), null); // Allocate (TURN)
    assert.equal(parseBindingRequest(bad((b) => b.writeUInt16BE(0xc001, 0))), null); // not STUN
    assert.equal(parseBindingRequest(bad((b) => b.writeUInt32BE(0, 4))), null); // no cookie
    assert.equal(parseBindingRequest(bad((b) => b.writeUInt16BE(4, 2))), null); // length past the end
    assert.equal(parseBindingRequest(request(undefined, Buffer.alloc(6))), null); // length not 4-aligned
    assert.equal(parseBindingRequest(/** @type {any} */ ('text')), null);
  });

  it('answers with the address and port it saw, IPv4 and IPv6 (round trip)', () => {
    const tx = Buffer.from('abcdefghijkl');
    for (const [address, port, family, expected] of [
      ['203.0.113.7', 54321, 4, '203.0.113.7'],
      ['::ffff:198.51.100.2', 1, 4, '198.51.100.2'],
      ['2001:db8::1', 65535, 6, '2001:db8:0:0:0:0:0:1'],
      ['2409:40f2:1032:abcd:1:2:3:4', 3478, 6, '2409:40f2:1032:abcd:1:2:3:4']
    ]) {
      const answer = bindingSuccess(tx, String(address), Number(port));
      assert.equal(answer.length, family === 4 ? 32 : 44);
      assert.deepEqual(answer.subarray(8, 20), tx);
      assert.deepEqual(readMappedAddress(answer), { address: expected, port, family });
    }
  });

  it('refuses to answer something that is not an IP address', () => {
    assert.throws(() => bindingSuccess(Buffer.alloc(12), 'example.com', 1));
  });
});

describe('STUN rate limit', () => {
  it('allows a burst per address per second, then stops it; a new second starts again', () => {
    const limit = createStunLimiter({ perAddressPerSecond: 3, globalPerSecond: 5 });
    assert.deepEqual([1, 2, 3, 4].map(() => limit.allow('a', 0)), [true, true, true, false]);
    assert.equal(limit.allow('b', 500), true);
    assert.equal(limit.allow('c', 600), true);
    assert.equal(limit.allow('d', 700), false); // global budget spent
    assert.equal(limit.allow('a', 1000), true);
  });
});

describe('connection reports', () => {
  const connected = {
    app: 'web',
    outcome: 'connected',
    localNat: 'normal',
    remoteNat: 'strict',
    localV6: true,
    remoteV6: false,
    localType: 'srflx',
    remoteType: 'prflx',
    protocol: 'udp',
    family: 'v6'
  };

  it('keeps known values and makes one line of them', () => {
    const r = validateIceReport(connected);
    assert.ok(r);
    assert.equal(reportKey(r), 'web connected nat normal/strict v6 yes/no path srflx>prflx udp v6');
  });

  it('refuses a report without its required values, drops unknown optional ones', () => {
    assert.equal(validateIceReport(null), null);
    assert.equal(validateIceReport({ ...connected, app: 'bot' }), null);
    assert.equal(validateIceReport({ ...connected, localNat: undefined }), null);
    const r = validateIceReport({ ...connected, localType: 'quantum', family: 7, roomId: '12345', ip: '1.2.3.4' });
    assert.ok(r);
    assert.equal(r.localType, undefined);
    assert.equal(r.family, undefined);
    assert.equal('roomId' in r || 'ip' in r, false);
  });

  it('a failure carries its cause, a success never does', () => {
    const f = validateIceReport({ app: 'desktop', outcome: 'failed', localNat: 'strict', remoteNat: 'strict', cause: 'both-strict-nat' });
    assert.ok(f);
    assert.equal(reportKey(f), 'desktop failed nat strict/strict v6 no/no cause both-strict-nat');
    assert.equal(validateIceReport({ ...connected, cause: 'filtered' })?.cause, undefined);
  });

  it('caps reports per connection to the server', () => {
    assert.ok(MAX_REPORTS_PER_SOCKET >= 3 && MAX_REPORTS_PER_SOCKET <= 64);
  });
});

describe('server with STUN on', () => {
  it('tells apps the STUN port and that it takes reports, answers STUN, accepts a report', async () => {
    const stunPort = 20000 + Math.floor(Math.random() * 1000);
    const { proc, url } = await startServer({ STUN_PORT: String(stunPort) });
    try {
      // STUN binds just after HTTP: give it a moment before asking
      const sock = dgram.createSocket('udp4');
      const answer = await new Promise((resolve, reject) => {
        const tx = Buffer.from('3rtc-test-tx');
        let tries = 0;
        const send = () => {
          if (tries++ > 20) return reject(new Error('no STUN answer'));
          sock.send(request(tx), stunPort, '127.0.0.1');
        };
        const timer = setInterval(send, 100);
        sock.on('message', (msg) => {
          clearInterval(timer);
          resolve(msg);
        });
        send();
      });
      const local = sock.address();
      sock.close();
      assert.deepEqual(readMappedAddress(/** @type {Buffer} */ (answer)), { address: '127.0.0.1', port: local.port, family: 4 });

      const c = client(url);
      await c.open();
      c.send({ type: 'create-room', peerId: 'stun-host-1' });
      const created = await c.next('room-created');
      assert.equal(created.stunPort, stunPort);
      assert.equal(created.iceReport, true);
      c.send({ type: 'ice-report', app: 'web', outcome: 'connected', localNat: 'normal', remoteNat: 'normal' });
      c.send({ type: 'ping' });
      await c.next('pong'); // still connected, and no error for the report
      assert.equal(c.inbox.some((m) => m.type === 'error'), false);
      c.close();
    } finally {
      proc.kill();
    }
  });

  it('says nothing about STUN when it is off', async () => {
    const { proc, url } = await startServer();
    try {
      const c = client(url);
      await c.open();
      c.send({ type: 'create-room', peerId: 'stun-host-2' });
      const created = await c.next('room-created');
      assert.equal('stunPort' in created, false);
      assert.equal(created.iceReport, true);
      c.close();
    } finally {
      proc.kill();
    }
  });
});
