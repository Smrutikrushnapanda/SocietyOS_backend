import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ParticipantInfo_State, TrackSource, type ParticipantInfo, type RoomServiceClient } from 'livekit-server-sdk';

export const MAX_TALK_MS = 30_000;
export const LISTEN_PERMISSION = {
  canSubscribe: true, canPublish: false, canPublishData: false, canUpdateMetadata: false,
};
const SPEAK_PERMISSION = {
  ...LISTEN_PERMISSION, canPublish: true, canPublishSources: [TrackSource.MICROPHONE],
};
export type FloorMedia = Pick<RoomServiceClient, 'listParticipants' | 'updateParticipant'>;
export type Lease = { identity: string; leaseId: string; expiresAt: number; priority: boolean };
type EndReason = 'released' | 'expired' | 'disconnected' | 'priority' | 'failed';
type Journal = {
  reserve: (lease: Lease) => Promise<void>;
  granted: (lease: Lease) => Promise<void>;
  finish: (lease: Lease, reason: EndReason) => Promise<void>;
};

/** All operations are serialized by RadioService in this single-node dev phase. */
export class RadioFloor {
  private readonly leases = new Map<string, Lease>();
  private readonly journals = new Map<string, Journal>();

  current(room: string) { return this.leases.get(room); }
  rooms() { return [...this.leases.keys()]; }

  private async finish(room: string, lease: Lease, reason: EndReason) {
    this.leases.delete(room);
    const journal = this.journals.get(lease.leaseId);
    this.journals.delete(lease.leaseId);
    // History must not prevent an already confirmed media release.
    await journal?.finish(lease, reason).catch(() => undefined);
  }

  async revoke(media: FloorMedia, room: string, identity: string, participants?: ParticipantInfo[]) {
    const current = participants ?? await media.listParticipants(room);
    const participant = current.find(p => p.identity === identity);
    if (!participant) return;
    if (!participant.permission) throw new ServiceUnavailableException('Radio permission state is unavailable');
    if (!participant.permission.canPublish) return;
    const updated = await media.updateParticipant(room, identity, { permission: LISTEN_PERMISSION });
    if (!updated.permission || updated.permission.canPublish) {
      throw new ServiceUnavailableException('Radio could not confirm release');
    }
  }

  async reconcile(media: FloorMedia, room: string, participants: ParticipantInfo[], now = Date.now()) {
    const lease = this.leases.get(room);
    const valid = lease && lease.expiresAt > now && participants.some(p => p.identity === lease.identity);
    // A failed/ambiguous permission update leaves the floor unavailable until
    // reconciliation confirms that all previous publishers are revoked.
    for (const participant of participants) {
      if (!participant.permission) throw new ServiceUnavailableException('Radio permission state is unavailable');
      if (participant.permission?.canPublish && (!valid || participant.identity !== lease.identity)) {
        await this.revoke(media, room, participant.identity, participants);
      }
    }
    if (lease && !valid) await this.finish(room, lease,
      participants.some(p => p.identity === lease.identity) ? 'expired' : 'disconnected');
  }

  async acquire(media: FloorMedia, room: string, identity: string, priority = false, journal?: Journal) {
    const participants = await media.listParticipants(room);
    await this.reconcile(media, room, participants);
    if (!participants.some(p => p.identity === identity && p.state === ParticipantInfo_State.ACTIVE)) {
      throw new ConflictException('Radio is not connected');
    }
    const previous = this.leases.get(room);
    if (previous && (!priority || previous.priority)) throw new ConflictException('Channel busy. Release and try again.');
    const lease = { identity, leaseId: randomUUID(), expiresAt: Date.now() + MAX_TALK_MS, priority };
    await journal?.reserve(lease);
    if (previous) {
      try {
        previous.expiresAt = 0;
        await this.revoke(media, room, previous.identity, participants);
        await this.finish(room, previous, 'priority');
      } catch (error) {
        await journal?.finish(lease, 'failed').catch(() => undefined);
        throw error;
      }
    }
    if (journal) this.journals.set(lease.leaseId, journal);
    // Reserve before making a remote call, and never clear on ambiguous failure.
    this.leases.set(room, lease);
    try {
      const updated = await media.updateParticipant(room, identity, { permission: SPEAK_PERMISSION });
      if (!updated.permission?.canPublish) throw new Error('Publish not granted');
      await journal?.granted(lease);
    } catch {
      lease.expiresAt = 0;
      try {
        await this.revoke(media, room, identity);
        await this.finish(room, lease, 'failed');
      } catch { /* retain expired lease for reconciliation */ }
      throw new ServiceUnavailableException('Radio could not grant speaking permission');
    }
    return { leaseId: lease.leaseId, expiresAt: lease.expiresAt };
  }

  async release(media: FloorMedia, room: string, identity: string, leaseId?: string, reason: EndReason = 'released') {
    const lease = this.leases.get(room);
    if (!lease || lease.identity !== identity || (leaseId !== undefined && lease.leaseId !== leaseId)) return;
    lease.expiresAt = 0;
    await this.revoke(media, room, identity);
    await this.finish(room, lease, reason);
  }
}