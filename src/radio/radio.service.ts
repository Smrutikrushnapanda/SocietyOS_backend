import { ConflictException, ForbiddenException, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { isUUID } from 'class-validator';
import { AccessToken, DataPacket_Kind, ParticipantInfo_State, RoomServiceClient, type ParticipantInfo } from 'livekit-server-sdk';
import { DataSource, In } from 'typeorm';
import { hasSecurityFeatures } from '../organization/feature-plan';
import { Organization } from '../database/entities/organization.entity';
import { StaffMember } from '../database/entities/staff-member.entity';
import { UserRole } from '../database/entities/user-role.entity';
import { OrganizationContext } from '../organization/organization-context.service';
import { indiaToday } from '../organization/service-validity';
import { radioConfig } from './radio.config';
import { AuthService } from '../auth/auth.service';
import { RadioFloor, type Lease } from './radio-floor';
import { RadioHistory, type HistoryDetails } from './radio-history';

export const radioRoom = (organizationId: string) => `society-radio:${organizationId}:main`;
const JOIN_TTL_SECONDS = 120;
const DIRECT_SETUP_MS = 25_000;
const DIRECT_MAX_MS = 5 * 60_000;
const CONTROL_TIMEOUT_MS = 35_000;
const RECONCILE_ACTIVE_MS = 2_000;
const RECONCILE_IDLE_MS = 30_000;
type Ticket = { url: string; room: string; connectionId: string; token: string; expiresIn: number };
type Admission = {
  id: string; context: OrganizationContext; sessionId: string; room: string;
  expiresAt: number; connected: boolean; closing: boolean; checkedAt: number;
  directId?: string;
  heartbeatAt: number;
};
type NativeSession = {
  context: OrganizationContext; sessionId: string; mainId: string;
  expiresAt: number; touchedAt: number; queue: Promise<unknown>; closed: boolean;
};
export type NativeRadioCommand = {
  action: 'pulse' | 'rejoin' | 'start' | 'stop' | 'openDirect' | 'closeDirect' | 'leave';
  connectionId?: string; leaseId?: string; targetUserId?: string; directId?: string;
  priority?: boolean;
};
type DirectSession = {
  id: string; room: string; parents: [string, string]; tickets: [Ticket, Ticket];
  names: [string, string]; users: [string, string]; setupUntil: number;
  expiresAt: number; ready: boolean; closing: boolean;
};

@Injectable()
export class RadioService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RadioService.name);
  private readonly floor = new RadioFloor();
  private readonly history: RadioHistory;
  private readonly admissions = new Map<string, Admission>();
  private readonly directs = new Map<string, DirectSession>();
  private readonly nativeSessions = new Map<string, NativeSession>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private fastReconcileUntil = 0;
  private idleScanAfter = 0;
  private reconciliationWarningAt = 0;
  private warnedHistoryMigration = false;

  constructor(private readonly db: DataSource, private readonly auth: AuthService) {
    this.history = new RadioHistory(db);
  }

  // Memory-only radio credentials. No general API or session refresh access.
  // The original session and active GUARD membership remain authoritative.
  async joinNative(context: OrganizationContext, sessionId: string) {
    const guard = await this.guard(context);
    await this.auth.validateAccessSession(sessionId, guard.userId, guard.organizationId);
    return this.serial(async () => {
      if (this.nativeSessions.size >= 200) throw new ServiceUnavailableException('Native radio connection limit reached');
      for (const [key, old] of this.nativeSessions) {
        if (old.context.userId === context.userId && old.context.organizationId === context.organizationId && old.sessionId === sessionId) {
          old.closed = true;
          this.nativeSessions.delete(key);
          const entry = this.admissions.get(old.mainId);
          if (entry) { entry.closing = true; entry.heartbeatAt = 0; }
        }
      }
      const ticket = await this.issue(context, sessionId, radioRoom(guard.organizationId), guard.staff);
      const credential = randomBytes(32).toString('base64url');
      this.nativeSessions.set(createHash('sha256').update(credential).digest('hex'), {
        context: { ...context }, sessionId, mainId: ticket.connectionId,
        expiresAt: Date.now() + 8 * 60 * 60_000, touchedAt: Date.now(), queue: Promise.resolve(), closed: false,
      });
      return { ticket, credential };
    });
  }

  async nativeControl(credential: string | undefined, command: NativeRadioCommand) {
    if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new ForbiddenException('Native radio authorization required');
    const key = createHash('sha256').update(credential).digest('hex');
    const native = this.nativeSessions.get(key);
    if (!native) throw new ForbiddenException('Native radio authorization expired');
    const run = async () => {
      if (native.closed || native.expiresAt <= Date.now() || Date.now() - native.touchedAt > 120_000) {
        throw new ForbiddenException('Native radio authorization expired');
      }
      const { context, sessionId } = native;
      try {
        await this.auth.validateAccessSession(sessionId, context.userId!, context.organizationId!);
        await this.guard(context);
      } catch {
        native.closed = true;
        this.nativeSessions.delete(key);
        const entry = this.admissions.get(native.mainId);
        if (entry) entry.closing = true;
        throw new ForbiddenException('Native radio session ended');
      }
      radioConfig();
      if (command.action === 'leave') {
        native.closed = true;
        this.nativeSessions.delete(key);
        if (this.admissions.has(native.mainId)) await this.leave(context, sessionId, native.mainId);
        return { disconnected: true };
      }
      native.touchedAt = Date.now();
      if (command.action === 'rejoin') {
        if (this.admissions.has(native.mainId)) {
          await this.leave(context, sessionId, native.mainId).catch(() => {
            const entry = this.admissions.get(native.mainId);
            if (entry) entry.closing = true;
          });
        }
        if (native.closed) throw new ForbiddenException('Native radio authorization expired');
        const ticket = await this.join(context, sessionId);
        if (native.closed) {
          const entry = this.admissions.get(ticket.connectionId);
          if (entry) entry.closing = true;
          throw new ForbiddenException('Native radio authorization expired');
        }
        native.mainId = ticket.connectionId;
        return { ticket };
      }
      const main = this.admissions.get(native.mainId);
      if (!main || !this.controlAlive(main)) throw new ConflictException('Native media connection needs a fresh admission');
      const parent = this.mainAdmission(context, sessionId, native.mainId);
      if (command.action === 'pulse') {
        const direct = await this.directState(context, sessionId, parent.id);
        return { direct, guards: await this.roster(context) };
      }
      if (command.action === 'openDirect' && command.targetUserId) return this.openDirect(context, sessionId, parent.id, command.targetUserId);
      if (command.action === 'closeDirect' && command.directId) return this.closeDirect(context, sessionId, parent.id, command.directId);
      const direct = this.directFor(parent);
      const ownDirect = direct && this.directView(direct, parent.id);
      const connectionId = command.connectionId;
      if (connectionId !== parent.id && connectionId !== ownDirect?.ticket.connectionId) {
        throw new ForbiddenException('Native radio connection mismatch');
      }
      if (command.action === 'start' && connectionId) return this.start(context, sessionId, connectionId, command.priority === true);
      if (command.action === 'stop' && connectionId && command.leaseId) return this.stop(context, sessionId, connectionId, command.leaseId);
      throw new ForbiddenException('Invalid native radio command');
    };
    const result = native.queue.then(run, run);
    native.queue = result.catch(() => undefined);
    return result;
  }

  async listHistory(context: OrganizationContext) {
    const guard = await this.guard(context);
    radioConfig();
    return this.history.list(guard.organizationId, guard.userId);
  }

  private journal(media: RoomServiceClient, room: string, details: HistoryDetails) {
    let recorded = false;
    return {
      reserve: async (lease: Lease) => {
        try {
          await this.history.reserve(lease.leaseId, details, lease.expiresAt);
          recorded = true;
        } catch (error) {
          // Preserve previously working ordinary radio during an additive
          // migration rollout. Emergency requires an operational journal.
          if (lease.priority || !RadioHistory.missingTable(error)) throw error;
          if (!this.warnedHistoryMigration) {
            this.warnedHistoryMigration = true;
            this.logger.warn('Radio history migration required; ordinary radio remains available without history');
          }
        }
      },
      granted: async (lease: Lease) => {
        if (recorded) await this.history.granted(lease.leaseId);
        if (lease.priority) await media.updateRoomMetadata(room, JSON.stringify({
          emergency: { id: lease.leaseId, speaker: details.actorName, connectionId: lease.identity, expiresAt: lease.expiresAt },
        }));
      },
      finish: async (lease: Lease, reason: string) => {
        if (lease.priority) {
          try {
            if ((await media.listRooms([room])).length) await media.updateRoomMetadata(room, '{}');
          } catch { this.logger.warn('Radio priority status clear unavailable; client deadline applies'); }
        }
        try { if (recorded) await this.history.finish(lease.leaseId, reason); }
        catch { this.logger.warn('Radio history release not persisted; outcome remains unconfirmed'); }
      },
    };
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private media() {
    const config = radioConfig();
    return new RoomServiceClient(config.apiUrl, config.key, config.secret, { requestTimeout: 2 });
  }

  onModuleInit() {
    if (process.env.NODE_ENV !== 'development' || process.env.LIVEKIT_ENABLED !== 'true') return;
    // On restart, previous listen-only admission JWTs can still be valid.
    // Reconcile at the original cadence during their entire validity window.
    this.fastReconcileUntil = Date.now() + JOIN_TTL_SECONDS * 1000;
    this.timer = setInterval(() => {
      void this.reconcileTick();
    }, RECONCILE_ACTIVE_MS);
    this.timer.unref();
  }

  private hasLocalRadioWork(now = Date.now()): boolean {
    return now < this.fastReconcileUntil || this.admissions.size > 0 || this.directs.size > 0 ||
      this.nativeSessions.size > 0 || this.floor.rooms().length > 0;
  }

  private async reconcileTick(): Promise<void> {
    if (this.sweeping || (!this.hasLocalRadioWork() && Date.now() < this.idleScanAfter)) return;
    this.sweeping = true;
    // A failed/ambiguous scan must not establish or extend a quiet window.
    this.idleScanAfter = 0;
    try {
      const hasMediaRooms = await this.serial(() => this.sweep());
      if (!hasMediaRooms && !this.hasLocalRadioWork()) this.idleScanAfter = Date.now() + RECONCILE_IDLE_MS;
      this.reconciliationWarningAt = 0;
    } catch {
      if (!this.reconciliationWarningAt || Date.now() >= this.reconciliationWarningAt) {
        this.logger.warn('Radio reconciliation unavailable; no new floor is granted without media confirmation');
        this.reconciliationWarningAt = Date.now() + RECONCILE_IDLE_MS;
      }
    } finally { this.sweeping = false; }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    // The next local backend instance reconciles orphaned participants.
  }

  private async guard(context: OrganizationContext) {
    const { organizationId, userId } = context;
    if (context.isSuperAdmin || context.serviceExpired || !isUUID(organizationId ?? '') || !isUUID(userId ?? '')) {
      throw new ForbiddenException('Active society guard access required');
    }
    const [org, membership, staff] = await Promise.all([
      this.db.getRepository(Organization).findOneBy({ id: organizationId!, isActive: true }),
      this.db.getRepository(UserRole).findOne({
        where: { userId: userId!, organization_id: organizationId!, role: { name: 'GUARD', isActive: true } },
        relations: { role: true },
      }),
      this.db.getRepository(StaffMember).findOne({
        where: { user_id: userId!, organization_id: organizationId! },
        select: { id: true, name: true, gate: true, status: true, user_id: true },
      }),
    ]);
    if (!org || !hasSecurityFeatures(org.featurePlan) || (org.serviceEndDate && org.serviceEndDate < indiaToday()) || !membership
      || !staff || !staff.status || staff.status.trim().toLowerCase() === 'inactive') {
      throw new ForbiddenException('Active society guard access required');
    }
    return { organizationId: organizationId!, userId: userId!, staff };
  }

  async join(context: OrganizationContext, sessionId: string) {
    const guard = await this.guard(context);
    if (!sessionId) throw new ForbiddenException('Radio requires an authenticated session');
    return this.serial(async () => {
      return this.issue(context, sessionId, radioRoom(guard.organizationId), guard.staff);
    });
  }

  private async issue(context: OrganizationContext, sessionId: string, room: string,
    staff: Pick<StaffMember, 'name' | 'gate'>, directId?: string): Promise<Ticket> {
    const config = radioConfig();
    if (this.admissions.size >= 200) throw new ServiceUnavailableException('Radio connection limit reached');
    const id = randomUUID();
    const access = new AccessToken(config.key, config.secret, {
      identity: id, name: staff.name, ttl: JOIN_TTL_SECONDS,
      metadata: JSON.stringify({ gate: staff.gate }),
    });
    access.addGrant({ room, roomJoin: true, canSubscribe: true, canPublish: false,
      canPublishData: false, canUpdateOwnMetadata: false });
    const token = await access.toJwt();
    // Returning a new ticket immediately restores the fast scan cadence,
    // even if the last confirmed scan was empty. Keep it through JWT expiry
    // even if the client leaves or never connects.
    this.fastReconcileUntil = Math.max(this.fastReconcileUntil, Date.now() + JOIN_TTL_SECONDS * 1000);
    this.admissions.set(id, { id, context: { ...context }, sessionId, room, directId,
      expiresAt: Date.now() + JOIN_TTL_SECONDS * 1000, connected: false, closing: false, checkedAt: 0, heartbeatAt: Date.now() });
    return { url: config.url, room, connectionId: id, token, expiresIn: JOIN_TTL_SECONDS };
  }

  private admission(context: OrganizationContext, sessionId: string, id: string) {
    const entry = this.admissions.get(id);
    if (!entry || entry.closing || entry.sessionId !== sessionId || entry.context.userId !== context.userId
      || entry.context.organizationId !== context.organizationId || (!entry.connected && entry.expiresAt <= Date.now())) {
      throw new ForbiddenException('Radio connection expired. Reconnect radio.');
    }
    return entry;
  }

  private controlAlive(entry: Admission) {
    return !entry.closing && (!!entry.directId || Date.now() - entry.heartbeatAt < CONTROL_TIMEOUT_MS);
  }

  // A targeted data packet is only an invalidation hint; it contains no
  // credential, caller identity or room name. HTTP remains authoritative.
  private async hintDirect(media: RoomServiceClient, d: DirectSession) {
    const parent = this.admissions.get(d.parents[0]) ?? this.admissions.get(d.parents[1]);
    if (!parent) return;
    try {
      await media.sendData(parent.room, new Uint8Array([1]), DataPacket_Kind.RELIABLE,
        { destinationIdentities: d.parents, topic: 'societyos.radio.direct' });
    } catch { /* fallback heartbeat fetch recovers missed hints */ }
  }

  private mainAdmission(context: OrganizationContext, sessionId: string, id: string) {
    const entry = this.admission(context, sessionId, id);
    if (entry.directId) throw new ForbiddenException('Main radio connection required');
    return entry;
  }

  private directFor(entry: Admission) {
    return [...this.directs.values()].find(d => d.room.startsWith(
      `society-radio:${entry.context.organizationId}:direct:`) && d.users.includes(entry.context.userId!));
  }

  private directView(d: DirectSession, parentId: string) {
    const index = d.parents.indexOf(parentId);
    if (index < 0 || d.closing || d.expiresAt <= Date.now() || (!d.ready && d.setupUntil <= Date.now())) return null;
    return { id: d.id, peerUserId: d.users[1 - index], peerName: d.names[1 - index],
      expiresAt: d.expiresAt, ticket: d.tickets[index] };
  }

  private async validateEntry(entry: Admission) {
    if (!this.controlAlive(entry)) throw new ForbiddenException('Radio connection closed');
    await this.auth.validateAccessSession(entry.sessionId, entry.context.userId!, entry.context.organizationId!);
    const guard = await this.guard(entry.context);
    entry.checkedAt = Date.now();
    return guard;
  }

  private active(participants: ParticipantInfo[], id: string) {
    return participants.some(p => p.identity === id && p.state === ParticipantInfo_State.ACTIVE);
  }

  async openDirect(context: OrganizationContext, sessionId: string, id: string, targetUserId: string) {
    await this.guard(context);
    if (targetUserId === context.userId || !isUUID(targetUserId)) throw new ForbiddenException('Invalid private radio recipient');
    return this.serial(async () => {
      const sender = this.mainAdmission(context, sessionId, id);
      if (this.floor.current(sender.room)?.priority) throw new ConflictException('Emergency radio has priority');
      const existing = this.directFor(sender);
      if (existing) {
        const view = this.directView(existing, id);
        if (view && view.peerUserId === targetUserId) return view;
        throw new ConflictException('End the current private radio first');
      }
      const media = this.media();
      const participants = await media.listParticipants(sender.room);
      if (!this.active(participants, id)) throw new ConflictException('Radio is not connected');
      const recipient = [...this.admissions.values()].find(entry => !entry.directId && !entry.closing
        && entry.room === sender.room && entry.context.userId === targetUserId
        && this.active(participants, entry.id));
      if (!recipient) throw new ConflictException('Recipient radio is not available');
      if (this.directFor(recipient)) throw new ConflictException('Recipient is busy in private radio');
      const [a, b] = await Promise.all([this.validateEntry(sender), this.validateEntry(recipient)]);
      // Prevent the same guard from speaking in group and private rooms, even
      // if that guard has another browser connection.
      if (participants.some(p => p.permission?.canPublish &&
        [sender.context.userId, recipient.context.userId].includes(this.admissions.get(p.identity)?.context.userId ?? null))) {
        throw new ConflictException('A guard is currently transmitting. Try again after release.');
      }
      if (this.admissions.size > 198) throw new ServiceUnavailableException('Radio connection limit reached');
      const directId = randomUUID();
      const room = `society-radio:${context.organizationId}:direct:${directId}`;
      let first: Ticket | undefined;
      try {
        first = await this.issue(sender.context, sender.sessionId, room, a.staff, directId);
        const second = await this.issue(recipient.context, recipient.sessionId, room, b.staff, directId);
        const now = Date.now();
        const direct: DirectSession = { id: directId, room, parents: [id, recipient.id],
          tickets: [first, second], names: [a.staff.name, b.staff.name],
          users: [a.userId, b.userId], setupUntil: now + DIRECT_SETUP_MS,
          expiresAt: now + DIRECT_MAX_MS, ready: false, closing: false };
        this.directs.set(directId, direct);
        await this.hintDirect(media, direct);
        return this.directView(direct, id)!;
      } catch (error) {
        if (first) this.admissions.delete(first.connectionId);
        throw error;
      }
    });
  }

  // This is a scoped invitation inbox, not a room lookup. No caller can
  // request another guard's ticket by supplying a user or room identifier.
  async directState(context: OrganizationContext, sessionId: string, id: string) {
    radioConfig();
    const entry = this.mainAdmission(context, sessionId, id);
    if (!this.controlAlive(entry)) throw new ForbiddenException('Radio control connection expired. Reconnect radio.');
    entry.heartbeatAt = Date.now();
    const d = this.directFor(entry);
    if (!d || !d.parents.includes(id)) return null;
    // Recheck authorization before handing out a media credential, even if
    // the main connection has not yet been swept after a role change.
    await this.guard(context);
    return this.directView(d, id);
  }

  async closeDirect(context: OrganizationContext, sessionId: string, id: string, directId: string) {
    return this.serial(async () => {
      const entry = this.mainAdmission(context, sessionId, id);
      const d = this.directFor(entry);
      if (!d || d.id !== directId || !d.parents.includes(id)) return { closed: false };
      await this.endDirect(this.media(), d);
      return { closed: true };
    });
  }

  private async endDirect(media: RoomServiceClient, d: DirectSession, priority = false) {
    d.closing = true;
    for (const ticket of d.tickets) {
      const entry = this.admissions.get(ticket.connectionId);
      if (entry) entry.closing = true;
    }
    const rooms = await media.listRooms([d.room]);
    if (rooms.length) {
      const participants = await media.listParticipants(d.room);
      const lease = this.floor.current(d.room);
      if (lease) await this.floor.release(media, d.room, lease.identity, lease.leaseId, priority ? 'priority' : 'disconnected');
      for (const p of participants) await this.floor.revoke(media, d.room, p.identity, participants);
      await media.deleteRoom(d.room);
    }
    await this.floor.reconcile(media, d.room, []);
    for (const ticket of d.tickets) this.admissions.delete(ticket.connectionId);
    this.directs.delete(d.id);
    await this.hintDirect(media, d);
  }

  private async verifyDirect(media: RoomServiceClient, d: DirectSession) {
    if (d.closing || d.expiresAt <= Date.now() || (!d.ready && d.setupUntil <= Date.now())) {
      throw new ConflictException('Private radio expired');
    }
    const parents = d.parents.map(id => this.admissions.get(id));
    if (parents.some(p => !p || p.closing)) throw new ConflictException('Private radio peer disconnected');
    const main = await media.listParticipants(parents[0]!.room);
    if (!d.parents.every(id => this.active(main, id))) throw new ConflictException('Private radio peer disconnected');
    await Promise.all(parents.map(p => this.validateEntry(p!)));
    const participants = await media.listParticipants(d.room);
    if (!d.tickets.every(t => this.active(participants, t.connectionId))) {
      throw new ConflictException('Waiting for recipient radio to connect');
    }
    d.ready = true;
  }

  async start(context: OrganizationContext, sessionId: string, id: string, priority = false) {
    const guard = await this.guard(context);
    return this.serial(async () => {
      const entry = this.admission(context, sessionId, id);
      if (!this.controlAlive(entry)) throw new ForbiddenException('Radio control connection expired. Reconnect radio.');
      await this.auth.validateAccessSession(sessionId, context.userId!, context.organizationId!);
      entry.checkedAt = Date.now();
      const media = this.media();
      const mainRoom = radioRoom(guard.organizationId);
      if (this.floor.current(mainRoom)?.priority) {
        await this.floor.reconcile(media, mainRoom, await media.listParticipants(mainRoom));
        if (this.floor.current(mainRoom)?.priority) throw new ConflictException('Emergency radio has priority');
      }
      const details: HistoryDetails = { organizationId: guard.organizationId, actorId: guard.userId,
        actorName: guard.staff.name, category: priority ? 'emergency' : entry.directId ? 'direct' : 'group' };
      if (priority) {
        if (entry.directId) throw new ForbiddenException('Emergency requires the main radio connection');
        const participants = await media.listParticipants(mainRoom);
        if (!this.active(participants, id)) throw new ConflictException('Radio is not connected');
        await this.history.requireSchema();
        // End private rooms before granting priority; no private audio is
        // rerouted to the group. The previous normal floor is revoked by acquire.
        for (const d of [...this.directs.values()]) {
          if (d.room.startsWith(`society-radio:${guard.organizationId}:direct:`)) await this.endDirect(media, d, true);
        }
      }
      if (entry.directId) {
        const d = this.directs.get(entry.directId);
        if (!d || !d.tickets.some(t => t.connectionId === id)) throw new ForbiddenException('Private radio expired');
        await this.verifyDirect(media, d);
        const other = d.users.findIndex(user => user !== guard.userId);
        details.peerId = d.users[other];
        details.peerName = d.names[other];
      } else if (!priority && this.directFor(entry)) {
        throw new ConflictException('End private radio before transmitting to the group');
      }
      const result = await this.floor.acquire(media, entry.room, id, priority, this.journal(media, entry.room, details));
      entry.connected = true;
      return result;
    });
  }

  async stop(context: OrganizationContext, sessionId: string, id: string, leaseId: string) {
    await this.guard(context);
    return this.serial(async () => {
      const entry = this.admission(context, sessionId, id);
      await this.floor.release(this.media(), entry.room, id, leaseId);
      return { released: true };
    });
  }

  async leave(context: OrganizationContext, sessionId: string, id: string) {
    await this.guard(context);
    return this.serial(async () => {
      const entry = this.admission(context, sessionId, id);
      entry.closing = true;
      const media = this.media();
      const d = entry.directId ? this.directs.get(entry.directId) : this.directFor(entry);
      if (d && (entry.directId || d.parents.includes(id))) await this.endDirect(media, d);
      if (entry.directId) return { disconnected: true };
      const rooms = await media.listRooms([entry.room]);
      if (rooms.length) {
        const participants = await media.listParticipants(entry.room);
        await this.floor.release(media, entry.room, id, undefined, 'disconnected');
        if (participants.some(p => p.identity === id)) await media.removeParticipant(entry.room, id);
      }
      this.admissions.delete(id);
      return { disconnected: true };
    });
  }

  private async sweep() {
    for (const [key, native] of this.nativeSessions) {
      if (native.closed || native.expiresAt <= Date.now() || Date.now() - native.touchedAt > 120_000) {
        native.closed = true;
        this.nativeSessions.delete(key);
        const entry = this.admissions.get(native.mainId);
        if (entry) entry.closing = true;
      }
    }
    const media = this.media();
    const rooms = (await media.listRooms()).filter(room => /^society-radio:[0-9a-f-]{36}:(main|direct:[0-9a-f-]{36})$/i.test(room.name))
      .sort((a, b) => Number(a.name.includes(':direct:')) - Number(b.name.includes(':direct:')));
    const present = new Set<string>();
    for (const room of this.floor.rooms()) {
      if (!rooms.some(r => r.name === room)) await this.floor.reconcile(media, room, []);
    }
    for (const room of rooms) {
      if (room.name.includes(':direct:')) {
        const d = [...this.directs.values()].find(value => value.room === room.name);
        if (d && (d.closing || d.expiresAt <= Date.now() || (!d.ready && d.setupUntil <= Date.now())
          || !d.parents.every(id => present.has(id)))) {
          await this.endDirect(media, d);
          continue;
        }
      }
      const participants = await media.listParticipants(room.name);
      await this.floor.reconcile(media, room.name, participants);
      for (const participant of participants) {
        const entry = this.admissions.get(participant.identity);
        let allowed = !!entry && this.controlAlive(entry) && entry.room === room.name
          && (entry.connected || entry.expiresAt > Date.now());
        if (entry && allowed && Date.now() - entry.checkedAt >= 10_000) {
          try {
            await this.auth.validateAccessSession(entry.sessionId, entry.context.userId!, entry.context.organizationId!);
            await this.guard(entry.context);
            entry.checkedAt = Date.now();
          } catch { allowed = false; }
        }
        if (!entry || !allowed) {
          if (entry) entry.closing = true;
          await this.floor.release(media, room.name, participant.identity, undefined, 'disconnected');
          await this.floor.revoke(media, room.name, participant.identity, participants);
          await media.removeParticipant(room.name, participant.identity);
          if (entry) this.admissions.delete(entry.id);
        } else {
          entry.connected = true;
          present.add(entry.id);
        }
      }
    }
    for (const d of [...this.directs.values()]) {
      const both = d.tickets.every(t => present.has(t.connectionId));
      if (d.closing || d.expiresAt <= Date.now() || !d.parents.every(id => present.has(id))
        || (d.ready && !both) || (!both && d.setupUntil <= Date.now())) {
        await this.endDirect(media, d);
      } else if (both) d.ready = true;
    }
    for (const [id, entry] of this.admissions) {
      if (!present.has(id) && (entry.connected || entry.closing || entry.expiresAt <= Date.now() || !this.controlAlive(entry))) {
        this.admissions.delete(id);
      }
    }
    return rooms.length > 0;
  }

  async roster(context: OrganizationContext) {
    const guard = await this.guard(context);
    const config = radioConfig();
    const members = await this.db.getRepository(UserRole).find({
      where: { organization_id: guard.organizationId, role: { name: 'GUARD', isActive: true } },
      relations: { role: true },
      select: { userId: true, roleId: true },
    });
    const ids = members.map(member => member.userId).filter(id => id !== guard.userId);
    if (!ids.length) return [];
    const staff = await this.db.getRepository(StaffMember).find({
      where: { organization_id: guard.organizationId, user_id: In(ids) },
      select: { id: true, user_id: true, name: true, gate: true, status: true },
      order: { name: 'ASC' },
    });
    const room = radioRoom(guard.organizationId);
    const client = new RoomServiceClient(config.apiUrl, config.key, config.secret, { requestTimeout: 2 });
    let connected: Set<string>;
    try {
      const rooms = await client.listRooms([room]);
      const participants = rooms.length ? await client.listParticipants(room) : [];
      connected = new Set(participants.flatMap(p => {
        const entry = this.admissions.get(p.identity);
        return entry && !entry.closing && entry.room === room && p.state === ParticipantInfo_State.ACTIVE ? [entry.context.userId!] : [];
      }));
    } catch {
      throw new ServiceUnavailableException('Radio presence unavailable');
    }
    const privateUsers = new Set([...this.directs.values()].filter(d =>
      d.room.startsWith(`society-radio:${guard.organizationId}:direct:`)).flatMap(d => d.users));
    return staff.filter(row => row.status && row.status.trim().toLowerCase() !== 'inactive').map(row => ({
      id: row.user_id,
      name: row.name,
      badgeCode: `Guard ${row.id.slice(0, 6).toUpperCase()}`,
      gateLocation: row.gate,
      workStatus: privateUsers.has(row.user_id!) ? 'Busy' : row.status.trim().toLowerCase() === 'off duty' ? 'Off Duty' : 'On Duty',
      radioStatus: connected.has(row.user_id!) ? 'ON' : 'OFFLINE',
      isListening: connected.has(row.user_id!) && !privateUsers.has(row.user_id!),
      lastSeen: connected.has(row.user_id!) ? (privateUsers.has(row.user_id!) ? 'Private radio' : 'Connected') : 'Not connected',
    }));
  }
}