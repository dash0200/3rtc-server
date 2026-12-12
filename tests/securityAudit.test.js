// Security regression tests: findings of the 2026-12-11 audit (docs/security/audit/), on the real server modules.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { parsePreview, previewableUrl, isPublicAddress } from '../linkPreview.js';
import { rateKey } from '../rateLimit.js';
import { client, startServer } from './helpers.js';

describe('SEC-S1: link-preview parser (ReDoS)', () => {
    // A page of many "<meta " with no ">" forces quadratic backtracking in
    // /<meta\b[^>]*>/gi and blocks the single event loop (it took 4.8 s at 256 KB).
    const pathological = (kib) => '<meta '.repeat(Math.floor((kib * 1024) / 6));

    for (const [name, page] of [
        ['<meta', pathological(512)],
        ['<title', '<title '.repeat(75_000)],
        ['<title>', '<title>'.repeat(75_000)],
        ['one long tag', `<meta ${'name="a" '.repeat(58_000)}>`]
    ]) {
        it(`reads 512 KB of ${name} at once`, () => {
            const t0 = performance.now();
            parsePreview(page, new URL('https://example.com/'));
            const ms = performance.now() - t0;
            assert.ok(ms < 200, `${ms.toFixed(0)} ms`); // was 19,000
        });
    }

    it('still reads an ordinary page', () => {
        const p = parsePreview('<head><META property="og:title" content="A &amp; B"><title>no</title></head>', new URL('https://example.com/'));
        assert.equal(p.title, 'A & B');
        assert.equal(parsePreview('<title lang="en">Hi</title>', new URL('https://example.com/')).title, 'Hi');
    });

    it('SSRF guard still blocks internal targets', () => {
        assert.equal(isPublicAddress('127.0.0.1'), false);
        assert.equal(isPublicAddress('10.0.0.1'), false);
        assert.equal(isPublicAddress('169.254.169.254'), false);
        assert.ok(isPublicAddress('93.184.216.34'));
        assert.equal(previewableUrl('file:///etc/passwd'), null);
        assert.equal(previewableUrl('http://localhost/'), null);
    });
});

describe('limits on one address', () => {
    let server;
    before(async () => { server = await startServer({ RATE_LIMIT_MISSED_CODES: '20', RATE_LIMIT_CIRCLES: '3' }); });
    after(() => server?.proc.kill());
    const open = async () => {
        const c = client(server.url);
        await c.open();
        return c;
    };

    it('a new circle counts, one that exists does not (SEC-S3)', async () => {
        const c = await open();
        for (let i = 0; i < 3; i++) {
            c.send({ type: 'create-room', isCircle: true, roomId: `5500${i}`, peerId: 'p', pin: '1234' });
            await c.next('room-created');
        }
        for (const roomId of ['55009', undefined]) {
            c.send({ type: 'create-room', isCircle: true, roomId, peerId: 'p' });
            assert.equal((await c.next('error')).code, 'rate-limited');
        }
        c.send({ type: 'create-room', isCircle: true, roomId: '55000', peerId: 'p', pin: '1234' });
        await c.next('room-created');
        c.send({ type: 'create-room', peerId: 'p' });
        await c.next('room-created');
        c.close();
    });

    it('a size is a size (SEC-S6)', async () => {
        const host = await open();
        host.send({ type: 'create-room', peerId: 'host', maxUsers: 1e308 });
        assert.equal((await host.next('room-created')).maxUsers, 100);
        for (const [asked, got] of [[1e308, 100], ['1e400', 100], [100, 100], [2, 2], [1, 4], [-5, 4], [{}, 4], [null, 4]]) {
            host.send({ type: 'set-room-size', maxUsers: asked });
            assert.equal((await host.next('room-size-changed')).maxUsers, got, String(asked));
        }
        host.close();
    });

    it('a message of any shape gets an answer, and the connection lives on (SEC-S5)', async () => {
        const c = await open();
        for (const raw of ['null', '5', '[]', '"x"', '{}', '{"type":{"toString":1}}', '{"type":"join","roomId":{"toString":1}}',
            '{"type":"find-room","room":{"toString":1}}', '{"type":"create-room","roomId":[]}']) {
            c.ws.send(raw);
            await c.next('error');
        }
        c.send({ type: 'ping' });
        await c.next('pong');
        c.close();
    });

    it('a seat is kept for who dropped out of it, and free after Leave (SEC-S4)', async () => {
        const host = await open();
        host.send({ type: 'create-room', peerId: 'host' });
        const { roomId } = await host.next('room-created');
        const enter = async (peerId, seatToken) => {
            const c = await open();
            c.send({ type: 'join', roomId, peerId, seatToken });
            return c;
        };
        const alice = await enter('alice');
        const { seatToken } = await alice.next('joined');
        alice.close();
        await host.next('peer-left');
        const evil = await enter('alice');
        assert.equal((await evil.next('error')).code, 'seat-taken');
        const back = await enter('alice', seatToken);
        await back.next('joined');
        back.send({ type: 'leave' });
        await host.next('peer-left');
        evil.send({ type: 'join', roomId, peerId: 'alice' });
        await evil.next('joined');
        for (const c of [host, evil, back]) c.close();
    });

    // last: it bans this address
    it('looking for rooms by trying codes stops working, on any connection (SEC-S2)', async () => {
        const host = await open();
        host.send({ type: 'create-room', peerId: 'host' });
        const { roomId } = await host.next('room-created');
        const guest = await open();
        guest.send({ type: 'join', roomId, peerId: 'guest' });
        const { seatToken } = await guest.next('joined');
        const misses = async (code) => {
            const c = await open();
            c.send({ type: 'find-room', roomId: code });
            assert.equal((await c.next('room-found')).exists, false);
            c.close();
        };
        for (let i = 0; i < 30; i++) await misses('90000'); // the same one again isn't a sweep
        for (let i = 1; i < 20; i++) await misses(String(90000 + i));
        const c = await open();
        for (const type of ['find-room', 'join']) {
            c.send({ type, roomId, peerId: 'someone' });
            assert.equal((await c.next('error')).code, 'rate-limited');
        }
        // someone already in a room comes back to it
        guest.close();
        c.send({ type: 'join', roomId, peerId: 'guest', seatToken, rejoin: true });
        await c.next('joined');
        for (const x of [host, c]) x.close();
    });
});

describe('what counts as one address', () => {
    it('an IPv6 /64, or an IPv4 address', () => {
        assert.equal(rateKey('203.0.113.9'), '203.0.113.9');
        assert.equal(rateKey('::ffff:203.0.113.9'), '203.0.113.9');
        assert.equal(rateKey('2001:db8:1:2::1'), rateKey('2001:0db8:1:2:ffff:1:2:3'));
        assert.notEqual(rateKey('2001:db8:1:2::1'), rateKey('2001:db8:1:3::1'));
        assert.equal(rateKey('2001:db8::1'), rateKey('2001:db8:0:0:9::'));
        assert.equal(rateKey('::1'), '0:0:0:0::/64');
        assert.equal(rateKey('unknown'), 'unknown');
    });
});
