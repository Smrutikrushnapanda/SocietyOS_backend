import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ParticipantInfo, ParticipantInfo_State, ParticipantPermission, TrackSource } from 'livekit-server-sdk';
import { RadioFloor, type FloorMedia } from '../radio-floor';

const room = 'fixture-room';
function fixture() {
  const people = ['a', 'b'].map(identity => new ParticipantInfo({
    identity, state: ParticipantInfo_State.ACTIVE,
    permission: new ParticipantPermission({ canSubscribe: true, canPublish: false }),
  }));
  const events: string[] = [];
  let fail = false;
  const media: FloorMedia = {
    listParticipants: async () => people.map(p => p.clone()),
    updateParticipant: async (_room, id, options: any) => {
      const person = people.find(p => p.identity === id)!;
      if (fail) throw Error('media unavailable');
      person.permission = new ParticipantPermission(options.permission);
      events.push(id + ':' + person.permission.canPublish);
      return person.clone();
    },
  };
  return { people, events, media, floor: new RadioFloor(), fail: (value: boolean) => { fail = value; } };
}

test('one speaker, microphone only, release before transfer, stale release ignored', async () => {
  const { floor, media, people, events } = fixture();
  const first = await floor.acquire(media, room, 'a');
  assert.equal(people[0].permission?.canPublish, true);
  assert.deepEqual(people[0].permission?.canPublishSources, [TrackSource.MICROPHONE]);
  assert.equal(people[0].permission?.canPublishData, false);
  await assert.rejects(() => floor.acquire(media, room, 'b'), /Channel busy/);
  await floor.release(media, room, 'b', first.leaseId);
  assert.equal(people[0].permission?.canPublish, true);
  await floor.release(media, room, 'a', first.leaseId);
  const second = await floor.acquire(media, room, 'b');
  await floor.release(media, room, 'b', first.leaseId);
  assert.equal(people[1].permission?.canPublish, true);
  await floor.release(media, room, 'b', second.leaseId);
  assert.deepEqual(events, ['a:true', 'a:false', 'b:true', 'b:false']);
});

test('priority revokes the previous speaker before granting and cannot itself be preempted', async () => {
  const { floor, media, people, events } = fixture();
  const journalEvents: string[] = [];
  const journal = {
    reserve: async () => { journalEvents.push('reserved'); },
    granted: async () => { journalEvents.push('granted'); },
    finish: async (_lease: unknown, reason: string) => { journalEvents.push(reason); },
  };
  const ordinary = await floor.acquire(media, room, 'a', false, journal);
  const priority = await floor.acquire(media, room, 'b', true, journal);
  assert.deepEqual(events, ['a:true', 'a:false', 'b:true']);
  assert.deepEqual(journalEvents, ['reserved', 'granted', 'reserved', 'priority', 'granted']);
  await assert.rejects(() => floor.acquire(media, room, 'a', true), /Channel busy/);
  await assert.rejects(() => floor.acquire(media, room, 'a'), /Channel busy/);
  await floor.release(media, room, 'a', ordinary.leaseId);
  assert.equal(people[1].permission?.canPublish, true);
  await floor.release(media, room, 'b', priority.leaseId);
  assert.equal(people[1].permission?.canPublish, false);
});

test('priority reservation failure leaves the existing speaker intact', async () => {
  const { floor, media, people } = fixture();
  await floor.acquire(media, room, 'a');
  await assert.rejects(() => floor.acquire(media, room, 'b', true, {
    reserve: async () => { throw Error('History unavailable'); },
    granted: async () => {},
    finish: async () => {},
  }), /History unavailable/);
  assert.equal(people[0].permission?.canPublish, true);
  assert.equal(people[1].permission?.canPublish, false);
});

test('expired lease is revoked; disconnected speaker and unknown publisher do not block a new floor', async () => {
  const { floor, media, people } = fixture();
  const lease = await floor.acquire(media, room, 'a');
  await floor.reconcile(media, room, await media.listParticipants(room), lease.expiresAt + 1);
  assert.equal(people[0].permission?.canPublish, false);
  await floor.acquire(media, room, 'a');
  people.shift();
  await floor.acquire(media, room, 'b');
  assert.equal(people[0].permission?.canPublish, true);
  const restarted = new RadioFloor();
  await restarted.reconcile(media, room, await media.listParticipants(room));
  assert.equal(people[0].permission?.canPublish, false);
});

test('failed revocation blocks new floor until server confirms old publisher revoked', async () => {
  const { floor, media, people, fail } = fixture();
  const lease = await floor.acquire(media, room, 'a');
  fail(true);
  await assert.rejects(() => floor.release(media, room, 'a', lease.leaseId));
  await assert.rejects(() => floor.acquire(media, room, 'b'));
  assert.equal(people[1].permission?.canPublish, false);
  fail(false);
  await floor.acquire(media, room, 'b');
  assert.equal(people[0].permission?.canPublish, false);
  assert.equal(people[1].permission?.canPublish, true);
});