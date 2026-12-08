// ADR 0024 step R0: relay keys and members. The server keeps each join's public key on its connection,
// hands it to the others (`joined.peerKeys`, `peer-joined.relayKey`, `member-joined.relayKey`) and tells
// hub guests about each other (`joined.members`, `member-joined`). Run: npm test (in server/)
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { relayKeyOf } from '../signaling.js';
import { startServer, client } from './helpers.js';

/** A fresh P-256 public key as the apps send it: 0x04 || x || y, unpadded base64url. */
function newKey() {
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return publicKey.export({ format: 'der', type: 'spki' }).subarray(-65).toString('base64url');
}

async function open(url) {
    const c = client(url);
    await c.open();
    return c;
}

describe('relayKeyOf', () => {
    it('takes real keys (200 random ones), each spelled 87 characters', () => {
        for (let i = 0; i < 200; i++) {
            const key = newKey();
            assert.equal(key.length, 87);
            assert.equal(relayKeyOf(key), key);
        }
    });

    it('refuses anything else', () => {
        const key = newKey();
        const notCanonical = key.slice(0, 86) + 'B'; // 'B' sets one of the two padding bits
        for (const bad of [undefined, null, 42, {}, '', key.slice(1), key + 'A', key + '=', 'A' + key.slice(1),
            key.slice(0, 40) + '+' + key.slice(41), key.slice(0, 40) + '/' + key.slice(41), notCanonical,
            Buffer.from(key)]) {
            assert.equal(relayKeyOf(bad), undefined, String(bad));
        }
    });
});

describe('relay keys and members (ADR 0024 R0)', () => {
    let server;
    before(async () => { server = await startServer(); });
    after(() => server.proc.kill());

    it('mesh: joined carries the others\' keys, peer-joined the newcomer\'s, and no members', async () => {
        const [hk, gk] = [newKey(), newKey()];
        const host = await open(server.url);
        host.send({ type: 'create-room', peerId: 'rk-h', relayKey: hk });
        const { roomId } = await host.next('room-created');

        const guest = await open(server.url);
        guest.send({ type: 'join', roomId, peerId: 'rk-g', relayKey: gk });
        const joined = await guest.next('joined');
        assert.deepEqual(joined.peers, ['rk-h']);
        assert.deepEqual(joined.peerKeys, { 'rk-h': hk });
        assert.equal(joined.members, undefined);
        const pj = await host.next('peer-joined');
        assert.equal(pj.peerId, 'rk-g');
        assert.equal(pj.relayKey, gk);

        // An app without a key (old, or a bad one): no relayKey for it, the others' keys still come
        const old = await open(server.url);
        old.send({ type: 'join', roomId, peerId: 'rk-o', relayKey: 'not-a-key' });
        const oldJoined = await old.next('joined');
        assert.deepEqual(oldJoined.peerKeys, { 'rk-h': hk, 'rk-g': gk });
        const pjOld = await host.next('peer-joined');
        assert.equal(pjOld.peerId, 'rk-o');
        assert.ok(!('relayKey' in pjOld));
        assert.ok(!('relayKey' in await guest.next('peer-joined')));
        for (const c of [host, guest, old]) c.close();
    });

    it('a room of old apps gets the same messages as before (no peerKeys, members or member-joined)', async () => {
        const host = await open(server.url);
        host.send({ type: 'create-room', peerId: 'ro-h', topology: 'hub' });
        const { roomId } = await host.next('room-created');
        const g1 = await open(server.url);
        g1.send({ type: 'join', roomId, peerId: 'ro-g1' });
        const j1 = await g1.next('joined');
        assert.ok(!('peerKeys' in j1) && !('members' in j1));
        const g2 = await open(server.url);
        g2.send({ type: 'join', roomId, peerId: 'ro-g2' });
        const j2 = await g2.next('joined');
        assert.ok(!('peerKeys' in j2));
        assert.deepEqual(j2.members, ['ro-g1'], 'members is new, but only for hub guests: old apps ignore it');
        await assert.rejects(g1.next('peer-joined', 300));
        for (const c of [host, g1, g2]) c.close();
    });

    it('hub: guests learn about each other with member-joined, and peer-left removes them', async () => {
        const [hk, k1, k2] = [newKey(), newKey(), newKey()];
        const host = await open(server.url);
        host.send({ type: 'create-room', peerId: 'rh-h', topology: 'hub', relayKey: hk });
        const { roomId } = await host.next('room-created');

        const g1 = await open(server.url);
        g1.send({ type: 'join', roomId, peerId: 'rh-g1', relayKey: k1 });
        const j1 = await g1.next('joined');
        assert.deepEqual(j1.peers, ['rh-h']);
        assert.equal(j1.members, undefined);
        assert.deepEqual(j1.peerKeys, { 'rh-h': hk });
        assert.equal((await host.next('peer-joined')).relayKey, k1);

        const g2 = await open(server.url);
        g2.send({ type: 'join', roomId, peerId: 'rh-g2', relayKey: k2 });
        const j2 = await g2.next('joined');
        assert.deepEqual(j2.peers, ['rh-h'], 'still connects only to the host');
        assert.deepEqual(j2.members, ['rh-g1']);
        assert.deepEqual(j2.peerKeys, { 'rh-h': hk, 'rh-g1': k1 });
        assert.deepEqual(await host.next('peer-joined'), { type: 'peer-joined', peerId: 'rh-g2', relayKey: k2 });
        assert.deepEqual(await g1.next('member-joined'), { type: 'member-joined', peerId: 'rh-g2', relayKey: k2 });
        await assert.rejects(g1.next('peer-joined', 300), 'a guest is not asked to connect to another guest');

        g2.close();
        assert.equal((await g1.next('peer-left')).peerId, 'rh-g2');
        assert.equal((await host.next('peer-left')).peerId, 'rh-g2');
        host.close();
        g1.close();
    });

    it('a rejoin hands the room its new key (a key per join)', async () => {
        const host = await open(server.url);
        host.send({ type: 'create-room', peerId: 'rr-h', relayKey: newKey() });
        const created = await host.next('room-created');
        const guest = await open(server.url);
        guest.send({ type: 'join', roomId: created.roomId, peerId: 'rr-g', relayKey: newKey() });
        const { seatToken } = await guest.next('joined');
        await host.next('peer-joined');

        const again = await open(server.url);
        const second = newKey();
        again.send({ type: 'join', roomId: created.roomId, peerId: 'rr-g', seatToken, relayKey: second });
        await again.next('joined');
        assert.equal((await host.next('peer-joined')).relayKey, second);
        for (const c of [host, guest, again]) c.close();
    });

    it('room-resumed carries the keys of those in the room, and they get the owner\'s', async () => {
        const [hk, gk, hk2] = [newKey(), newKey(), newKey()];
        const host = await open(server.url);
        host.send({ type: 'create-room', peerId: 'rs-h', relayKey: hk });
        const created = await host.next('room-created');
        const guest = await open(server.url);
        guest.send({ type: 'join', roomId: created.roomId, peerId: 'rs-g', relayKey: gk });
        assert.deepEqual((await guest.next('joined')).peerKeys, { 'rs-h': hk });
        host.close();
        await guest.next('peer-left');

        const back = await open(server.url);
        back.send({ type: 'create-room', roomId: created.roomId, peerId: 'rs-h', hostToken: created.hostToken, relayKey: hk2 });
        const resumed = await back.next('room-resumed');
        assert.deepEqual(resumed.peerKeys, { 'rs-g': gk });
        assert.equal(resumed.members, undefined);
        assert.equal((await guest.next('peer-joined')).relayKey, hk2);
        back.close();
        guest.close();
    });
});
