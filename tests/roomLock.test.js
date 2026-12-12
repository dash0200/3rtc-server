// SEC-D9: the host can lock the room and remove someone; the room is told who did it.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { client, startServer } from './helpers.js';

describe('SEC-D9: lock and remove', () => {
    let server;
    before(async () => { server = await startServer(); });
    after(() => server?.proc.kill());
    const open = async () => {
        const c = client(server.url);
        await c.open();
        return c;
    };
    /** A room with its host and one guest. */
    const room = async (tag) => {
        const host = await open();
        host.send({ type: 'create-room', peerId: `h-${tag}` });
        const created = await host.next('room-created');
        const guest = await open();
        guest.send({ type: 'join', roomId: created.roomId, peerId: `g-${tag}` });
        const joined = await guest.next('joined');
        await host.next('peer-joined');
        return { host, guest, roomId: created.roomId, created, joined };
    };

    it('a locked room turns new people away, but a seat coming back gets in', async () => {
        const { host, guest, roomId, joined } = await room('lock');
        guest.send({ type: 'set-room-lock', locked: true });
        assert.equal((await guest.next('error')).code, 'not-host');

        host.send({ type: 'set-room-lock', locked: true });
        for (const c of [host, guest]) assert.deepEqual(await c.next('room-lock'), { type: 'room-lock', locked: true, from: 'h-lock' });

        const stranger = await open();
        stranger.send({ type: 'join', roomId, peerId: 'x-lock' });
        const refused = await stranger.next('error');
        assert.equal(refused.code, 'room-locked');
        assert.equal(refused.roomId, roomId);

        // the guest's connection drops; it comes back to its own seat with its seat token
        guest.close();
        await host.next('peer-left');
        const back = await open();
        back.send({ type: 'join', roomId, peerId: 'g-lock', seatToken: joined.seatToken, rejoin: true });
        const again = await back.next('joined');
        assert.equal(again.locked, true, 'it is told the room is locked');
        // a seat token is for its own seat only: another id with it is still a stranger
        const borrowed = await open();
        borrowed.send({ type: 'join', roomId, peerId: 'y-lock', seatToken: joined.seatToken });
        assert.equal((await borrowed.next('error')).code, 'room-locked');

        host.send({ type: 'set-room-lock', locked: false });
        assert.equal((await back.next('room-lock')).locked, false);
        stranger.send({ type: 'join', roomId, peerId: 'x-lock' });
        assert.equal((await stranger.next('joined')).locked, undefined);
        for (const c of [host, back, stranger, borrowed]) c.close();
    });

    it('a removed person is dropped, told by whom, and its seat token no longer works', async () => {
        const { host, guest, roomId, joined } = await room('rm');
        const third = await open();
        third.send({ type: 'join', roomId, peerId: 't-rm' });
        await third.next('joined');
        await guest.next('peer-joined');

        guest.send({ type: 'remove-peer', targetPeerId: 't-rm' });
        assert.equal((await guest.next('error')).code, 'not-host');
        host.send({ type: 'remove-peer', targetPeerId: 'h-rm' });
        assert.equal((await host.next('error')).code, 'target-not-found', 'not yourself');
        host.send({ type: 'remove-peer', targetPeerId: 'nobody' });
        assert.equal((await host.next('error')).code, 'target-not-found');

        host.send({ type: 'remove-peer', targetPeerId: 'g-rm' });
        assert.deepEqual(await guest.next('removed'), { type: 'removed', roomId, by: 'h-rm' });
        for (const c of [host, third]) assert.deepEqual(await c.next('peer-left'), { type: 'peer-left', peerId: 'g-rm', removedBy: 'h-rm' });

        // its offers reach nobody now; coming back, even with its seat token, is refused
        guest.send({ type: 'offer', targetId: 'h-rm', offer: { type: 'offer', sdp: 'x' } });
        assert.notEqual((await guest.next('error')).code, 'removed', 'not in a room any more');
        guest.send({ type: 'join', roomId, peerId: 'g-rm', seatToken: joined.seatToken, rejoin: true });
        assert.equal((await guest.next('error')).code, 'removed');
        await assert.rejects(host.next('offer', 300));
        for (const c of [host, guest, third]) c.close();
    });

    it('someone whose connection dropped can be removed too, and a stand-in cannot remove the owner', async () => {
        const { host, guest, roomId, created } = await room('drop');
        const third = await open();
        third.send({ type: 'join', roomId, peerId: 't-drop' });
        const thirdJoined = await third.next('joined');
        await host.next('peer-joined');
        third.close();
        await host.next('peer-left');
        host.send({ type: 'remove-peer', targetPeerId: 't-drop' });
        assert.deepEqual(await guest.next('peer-left'), { type: 'peer-left', peerId: 't-drop' });
        assert.deepEqual(await guest.next('peer-left'), { type: 'peer-left', peerId: 't-drop', removedBy: 'h-drop' });
        const thirdBack = await open();
        thirdBack.send({ type: 'join', roomId, peerId: 't-drop', seatToken: thirdJoined.seatToken, rejoin: true });
        assert.equal((await thirdBack.next('error')).code, 'removed');

        // the owner drops: the guest stands in, and can't remove the owner
        host.close();
        await guest.next('host');
        guest.send({ type: 'remove-peer', targetPeerId: 'h-drop' });
        assert.equal((await guest.next('error')).code, 'not-allowed');
        // the owner's host token still gets it back
        const owner = await open();
        owner.send({ type: 'create-room', roomId, peerId: 'h-drop', hostToken: created.hostToken });
        assert.equal((await owner.next('room-resumed')).hostPeerId, 'h-drop');
        for (const c of [guest, thirdBack, owner]) c.close();
    });

    it('a locked room is unlocked once it closes', async () => {
        const { host, guest, roomId } = await room('close');
        host.send({ type: 'set-room-lock', locked: true });
        await guest.next('room-lock');
        host.send({ type: 'leave' });
        guest.send({ type: 'leave' });
        await host.next('left');
        await guest.next('left');
        const late = await open();
        late.send({ type: 'join', roomId, peerId: 'l-close' });
        assert.equal((await late.next('error')).code, 'not-found');
        for (const c of [host, guest, late]) c.close();
    });
});
