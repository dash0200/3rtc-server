// The server log names peers by id and, when the app sent one, by display name (optional `name` on
// create-room / join). Names are untrusted: they must not forge log lines or hide text.
// Run: npm test (in server/)
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client } from './helpers.js';
import { cleanPeerName, peerLabel, MAX_LOG_NAME } from '../log.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Characters by code point (no escape sequences in this file, so none can turn into raw text). */
const ch = (...cps) => String.fromCodePoint(...cps);
const LF = ch(10), CR = ch(13), NUL = ch(0), ESC = ch(0x1b);
const ZWSP = ch(0x200b), ZWJ = ch(0x200d), RLO = ch(0x202e), LS = ch(0x2028), PS = ch(0x2029);
const BAD = [LF, CR, NUL, ESC, ZWSP, ZWJ, RLO, LS, PS];
const EMOJI = ch(0x1f600);

describe('cleanPeerName', () => {
    it('keeps an ordinary name', () => {
        assert.equal(cleanPeerName('Alice'), 'Alice');
        assert.equal(cleanPeerName('  Ravi   Kumar '), 'Ravi Kumar');
        assert.equal(cleanPeerName(`Movie night ${EMOJI}`), `Movie night ${EMOJI}`);
    });

    it('gives "" for anything that is not a usable string', () => {
        for (const raw of [undefined, null, 42, {}, [], true, '', '   ', ZWSP + ZWJ]) {
            assert.equal(cleanPeerName(raw), '', String(raw));
        }
    });

    it('cannot start a new log line or hide text', () => {
        const forged = `Bob${LF}[2026-12-08 10:00:00] [HOST] fake${CR}${LS}${PS}${NUL}${ESC}[31m`;
        const out = cleanPeerName(forged);
        assert.ok(BAD.every((c) => !out.includes(c)), JSON.stringify(out));
        assert.equal(cleanPeerName(`Ad${ZWSP}min${RLO}`), 'Admin', 'zero-width and bidi marks go');
    });

    it(`is at most ${MAX_LOG_NAME} code points, never a broken surrogate pair`, () => {
        const out = cleanPeerName(EMOJI.repeat(500));
        assert.equal([...out].length, MAX_LOG_NAME);
        assert.ok([...out].every((c) => c === EMOJI), 'whole emoji only');
        assert.equal([...cleanPeerName('x'.repeat(10_000))].length, MAX_LOG_NAME);
    });

    it('labels quote the name so spaces and quotes stay readable', () => {
        assert.equal(peerLabel('dk1', 'A "B"'), 'dk1 ' + JSON.stringify('A "B"'));
        assert.equal(peerLabel('dk1', ''), 'dk1');
        assert.equal(peerLabel(null), '(none)');
    });
});

describe('server log names peers', () => {
    let server;
    before(async () => { server = await startServer({}, { captureLog: true }); });
    after(() => server.proc.kill());

    it('shows the cleaned name next to the id on create, join, signal and leave', async () => {
        const host = client(server.url);
        const guest = client(server.url);
        const old = client(server.url);
        await Promise.all([host.open(), guest.open(), old.open()]);
        host.send({ type: 'create-room', peerId: 'pn-host', name: 'Alice' });
        const { roomId } = await host.next('room-created');
        guest.send({ type: 'join', roomId, peerId: 'pn-guest', name: `Bob${LF}[HOST] forged` });
        await guest.next('joined');
        old.send({ type: 'join', roomId, peerId: 'pn-old' }); // an older app: no name
        await old.next('joined');
        guest.send({ type: 'offer', targetId: 'pn-host', offer: { type: 'offer', sdp: 'x' } });
        await host.next('offer');
        guest.close();
        await wait(200);

        const lines = server.log().split(LF);
        const has = (text) => lines.some((l) => l.includes(text));
        assert.ok(has('[CREATE] Peer pn-host "Alice" created room'));
        assert.ok(has('[JOIN] Peer pn-guest "Bob[HOST] forged" joined room'));
        assert.ok(has('[JOIN] Peer pn-old joined room'), 'no name: the id alone, as before');
        assert.ok(has('[SIGNAL] OFFER from pn-guest "Bob[HOST] forged" -> pn-host "Alice"'));
        assert.ok(has('[INFO] Peer pn-guest "Bob[HOST] forged" left room'));
        assert.ok(!lines.some((l) => l.startsWith('[HOST] forged')), 'a name never starts a line of its own');
        host.close();
        old.close();
    });
});
