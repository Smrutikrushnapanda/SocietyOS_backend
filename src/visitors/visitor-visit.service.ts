import { ResidentPageDto, residentPage } from '../common/resident-page';
import { BadRequestException as FeedBadRequestException } from '@nestjs/common';
import {
  VisitorLiveEvents,
  visitorStatusEvent,
} from './live/visitor-live.events';
import { BusinessNotificationEvents } from '../notifications/delivery/business-notification-events';
import { NotificationCategory } from '../notifications/notification-preferences.policy';
import {
  ConflictException,
  Injectable,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { isUUID } from 'class-validator';
import QRCode from 'qrcode';
import { VisitorVisit } from '../database/entities/visitor-visit.entity';
import { Visitor } from '../database/entities/visitor.entity';
import { Organization } from '../database/entities/organization.entity';
import { assertNewVisitorCategory } from '../society-settings/visitor-rules';
import { Resident } from '../database/entities/resident.entity';
import { Flat } from '../database/entities/flat.entity';
import { OrganizationContextService } from '../organization/organization-context.service';
import { PreApproveVisitorVisitDto } from './dto/pre-approve-visitor-visit.dto';
import { LogWalkInDto } from './dto/log-walk-in.dto';
import { Request } from 'express';
import { AuditService } from '../audit/audit.service';
import { AuditAction, AuditEntityType } from '../audit/audit.enums';
import {
  AuditCallContext,
  AuditOrganizationContextLike,
  extractRequestMeta,
  recordAudit,
  resolveAuditContext,
  toSnapshot,
} from '../audit/audit-context';

import { Optional } from '@nestjs/common';
import { VisitorPassService } from './visitor-pass.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { VisitorPass } from '../database/entities/visitor-pass.entity';
import { VisitorApproval } from '../database/entities/visitor-approval.entity';
import { ResidentVisitorDecision } from './dto/decide-my-visitor-visit.dto';
import { WhatsAppEventsService } from '../whatsapp/whatsapp-events.service';

@Injectable()
export class VisitorVisitService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly organizationContextService: OrganizationContextService,
    private readonly auditService: AuditService,
    @Optional() private readonly visitorPassService?: VisitorPassService,
    @Optional() private readonly whatsAppService?: WhatsAppService,
    @Optional()
    private readonly notificationEvents?: BusinessNotificationEvents,
    @Optional() private readonly live?: VisitorLiveEvents,
    @Optional() private readonly whatsappEvents?: WhatsAppEventsService,
  ) {}

  private async validateNewCategory(organizationId: string, purpose: string | undefined) {
    const organization = await this.dataSource.getRepository(Organization).findOne({ where: { id: organizationId }, select: { id: true, master_settings: true } });
    assertNewVisitorCategory(organization?.master_settings?.visitorRules, purpose);
  }

  async logWalkIn(dto: LogWalkInDto, orgContext: any) {
    const org = orgContext.isSuperAdmin ? orgContext.targetOrganizationId : orgContext.organizationId ?? orgContext.organization_id;
    if (!org) throw new ForbiddenException('Organization context is required');
    const name = dto.name.trim(), purpose = dto.visit_purpose.trim(), mobile = dto.mobile?.trim() || '';
    if (!name || !purpose) throw new FeedBadRequestException('Visitor name and purpose are required');
    const plate = this.normalizeVehiclePlate(dto.vehicle_plate);
    await this.validateNewCategory(org, purpose);
    const saved = await this.dataSource.transaction(async manager => {
      const host = await manager.getRepository(Resident).findOneBy({ id: dto.host_resident_id, organization_id: org, isActive: true });
      if (!host) throw new ForbiddenException('Host resident not found or access denied');
      const visitorRepo = manager.getRepository(Visitor);
      // Reuse known identities only when the supplied phone is real, and never
      // associate unknown-phone guests with one shared placeholder identity.
      let visitor: Visitor | null = null;
      if (mobile) {
        await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`guest:${org}:${mobile}`]);
        visitor = await visitorRepo.findOneBy({ organization_id: org, mobile });
        if (visitor && !visitor.active) throw new ConflictException('Visitor is no longer active');
        if (visitor && visitor.name.trim().toLowerCase() !== name.toLowerCase()) throw new ConflictException('This mobile number belongs to a different visitor name. Verify the identity.');
      }
      if (!visitor) visitor = await visitorRepo.save(visitorRepo.create({ id: randomUUID(), organization_id: org, name, mobile, active: true }));
      const repo = manager.getRepository(VisitorVisit);
      const now = new Date();
      return repo.save(repo.create({ id: randomUUID(), organization_id: org, visitor_id: visitor.id, host_resident_id: host.id, visit_status: 'PENDING', visit_purpose: purpose, expected_entry_time: now, vehicle_plate: plate, createdAt: now, updatedAt: now }));
    });
    this.live?.publish(saved, 'visit.created');
    await recordAudit(this.auditService, { ...resolveAuditContext({ orgContext, entityOrganizationId: org }), action: AuditAction.CREATE, entity_type: AuditEntityType.VISITOR_VISIT, entity_id: saved.id, old_values: null, new_values: toSnapshot(saved), ...extractRequestMeta(undefined) } as never);
    return saved;
  }

  private buildAuditOptions(
    passed?: AuditCallContext,
    entityOrganizationId?: string | null,
    actorUserId?: string | null,
  ): AuditCallContext {
    return {
      orgContext: passed?.orgContext ?? null,
      actorUserId: passed?.actorUserId ?? actorUserId ?? null,
      entityOrganizationId:
        passed?.entityOrganizationId ?? entityOrganizationId ?? null,
      request: passed?.request,
    };
  }

  private emitAudit(
    action: AuditAction,
    entityType: AuditEntityType,
    entityId: string | null,
    oldValues: Record<string, unknown> | null,
    newValues: Record<string, unknown> | null,
    options?: AuditCallContext,
  ): void {
    const opts = this.buildAuditOptions(
      options,
      (newValues as any)?.organization_id ??
        (oldValues as any)?.organization_id ??
        options?.entityOrganizationId ??
        null,
      options?.actorUserId ?? null,
    );
    const ctx = resolveAuditContext({
      orgContext: opts.orgContext,
      actorUserId: opts.actorUserId ?? undefined,
      entityOrganizationId: opts.entityOrganizationId ?? undefined,
    });
    const meta = extractRequestMeta(opts.request);
    void recordAudit(this.auditService, {
      ...ctx,
      action,
      entity_type: entityType,
      entity_id: entityId,
      old_values: oldValues,
      new_values: newValues,
      ...meta,
    } as never);
  }

  async findMyPage(userId: string, context: any, query: ResidentPageDto) {
    if (!['all', 'active', 'gate-approvals', 'requested', 'approved', 'checked-in', 'checked-out', 'denied'].includes(query.tab ?? 'all')) throw new FeedBadRequestException('Invalid visitor tab');
    const now = new Date();
    const dayStart = query.dayStart ? new Date(query.dayStart) : new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dayEnd = query.dayEnd ? new Date(query.dayEnd) : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (query.tab === 'gate-approvals' && !(dayStart <= now && now < dayEnd && dayEnd.getTime() - dayStart.getTime() <= 25 * 3600000)) {
      throw new FeedBadRequestException('Gate approvals require the current local day');
    }
    return residentPage(this.dataSource, VisitorVisit, userId, context, query, 'host_resident_id', 'createdAt', qb => {
      qb.leftJoinAndSelect('record.visitor', 'visitor');
      if (query.tab === 'gate-approvals') {
        qb.leftJoinAndMapOne('record.pass', VisitorPass, 'pass', 'pass.visitor_visit_id = record.id AND pass.organization_id = record.organization_id')
          .andWhere('record.visit_status IN (:...statuses) AND record.actual_entry_time IS NULL', { statuses: ['PENDING', 'CONFIRMED'] })
          .andWhere(`((pass.id IS NOT NULL AND pass.pass_status = :passStatus AND pass.validity_start < :dayEnd AND pass.validity_end > :now)
            OR (pass.id IS NULL AND COALESCE(record.expected_entry_time, record.createdAt) >= :dayStart AND COALESCE(record.expected_entry_time, record.createdAt) < :dayEnd))`,
          { passStatus: 'ACTIVE', dayStart, dayEnd, now });
      }
      if (query.tab === 'active') qb.andWhere('record.visit_status IN (:...statuses)', { statuses: ['PENDING', 'CONFIRMED'] });
      if (query.tab === 'requested' || query.tab === 'approved') qb.andWhere('record.visit_status = :status AND record.actual_entry_time IS NULL', { status: query.tab === 'requested' ? 'PENDING' : 'CONFIRMED' });
      if (query.tab === 'checked-in') qb.andWhere("record.actual_entry_time IS NOT NULL AND record.visit_status = 'CONFIRMED'");
      if (query.tab === 'checked-out') qb.andWhere("record.visit_status = 'COMPLETED'");
      if (query.tab === 'denied') qb.andWhere('record.visit_status IN (:...statuses)', { statuses: ['CANCELLED', 'EXPIRED'] });
    });
  }

  async createVisitorVisit(
    createVisitorVisitDto: {
      organization_id: string;
      visitor_id: string;
      visit_status: string;
      visit_purpose?: string;
      expected_entry_time?: Date;
      host_resident_id?: string;
      vehicle_plate?: string | null;
    },
    passedOrgContext?: any,
  ) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    // Phase 11 Step 2: the authoritative organization always comes from the
    // guard-resolved context. A client-supplied organization_id never grants
    // authorization and must match the context when present.
    const targetOrganizationId = orgContext.isSuperAdmin
      ? orgContext.targetOrganizationId
      : orgContext.organization_id;
    if (!targetOrganizationId) {
      throw new ForbiddenException('Organization context is required');
    }
    if (
      createVisitorVisitDto.organization_id &&
      createVisitorVisitDto.organization_id !== targetOrganizationId
    ) {
      throw new ForbiddenException(
        'You can only create visitor visits in your organization',
      );
    }

    // Validate visitor belongs to the target organization
    const visitorRepository = this.dataSource.getRepository(Visitor);
    const visitor = await visitorRepository.findOneBy({
      id: createVisitorVisitDto.visitor_id,
      organization_id: targetOrganizationId,
    });

    if (!visitor) {
      throw new ForbiddenException('Visitor not found or access denied');
    }

    // Validate host resident belongs to the target organization if provided
    if (!createVisitorVisitDto.host_resident_id) throw new FeedBadRequestException('A destination host resident is required');
    if (createVisitorVisitDto.host_resident_id) {
      const resident = await this.dataSource.getRepository(Resident).findOneBy({
        id: createVisitorVisitDto.host_resident_id,
        organization_id: targetOrganizationId,
        isActive: true,
      });
      if (!resident) {
        throw new ForbiddenException(
          'Host resident not found or access denied',
        );
      }
    }

    // Validate visit status
    const validStatuses = ['PENDING'];
    if (!validStatuses.includes(createVisitorVisitDto.visit_status)) {
      throw new ForbiddenException('Invalid visit status');
    }

    const expectedEntryTime = createVisitorVisitDto.expected_entry_time
      ? new Date(createVisitorVisitDto.expected_entry_time)
      : undefined;
    await this.validateNewCategory(targetOrganizationId, createVisitorVisitDto.visit_purpose);

    const visitorVisit = this.dataSource.getRepository(VisitorVisit).create({
      id: randomUUID(),
      organization_id: targetOrganizationId,
      visitor_id: createVisitorVisitDto.visitor_id,
      host_resident_id: createVisitorVisitDto.host_resident_id,
      visit_status: createVisitorVisitDto.visit_status as
        'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED',
      visit_purpose: createVisitorVisitDto.visit_purpose,
      vehicle_plate: this.normalizeVehiclePlate(createVisitorVisitDto.vehicle_plate),
      expected_entry_time: expectedEntryTime,
    } as Partial<VisitorVisit>);

    await this.dataSource.getRepository(VisitorVisit).save(visitorVisit);
    this.live?.publish(visitorVisit, 'visit.created');
    await recordAudit(this.auditService, {
      ...resolveAuditContext({
        orgContext,
        entityOrganizationId: (visitorVisit as any).organization_id,
      }),
      action: AuditAction.CREATE,
      entity_type: AuditEntityType.VISITOR_VISIT,
      entity_id: (visitorVisit as any).id ?? null,
      old_values: null,
      new_values: toSnapshot(visitorVisit),
      ...extractRequestMeta(undefined),
    } as never);
    return visitorVisit;
  }

  async findAll(passedOrgContext?: any) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    const query = this.dataSource
      .getRepository(VisitorVisit)
      .createQueryBuilder('visitor_visit');

    const organizationId = orgContext.isSuperAdmin
      ? orgContext.targetOrganizationId
      : orgContext.organization_id;
    if (!organizationId)
      throw new ForbiddenException('Organization context is required');
    query.where('visitor_visit.organization_id = :orgId', {
      orgId: organizationId,
    });

    // Include just the destination needed by the guard, not the resident's
    // private contact/profile information. Join within the active society.
    query.leftJoin('visitor_visit.host_resident', 'host', 'host.organization_id = :orgId')
      .leftJoin('host.flat', 'host_flat', 'host_flat.organization_id = :orgId')
      .leftJoin('host_flat.building', 'host_building', 'host_building.organization_id = :orgId')
      .addSelect(['host.id', 'host_flat.id', 'host_flat.flat_identifier', 'host_building.id', 'host_building.name']);

    return query.getMany();
  }

  async findOne(id: string, passedOrgContext?: any) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    const visitorVisit = await this.dataSource
      .getRepository(VisitorVisit)
      .findOneBy({
        id,
        organization_id:
          orgContext.isSuperAdmin && orgContext.targetOrganizationId
            ? orgContext.targetOrganizationId
            : orgContext.organization_id,
      });

    if (!visitorVisit) {
      throw new ForbiddenException('Visitor visit not found or access denied');
    }
    return visitorVisit;
  }

  private passIdFromToken(token: string): string {
    const id = token.trim().replace(/^SOC-PASS-/i, '');
    if (!isUUID(id, '4')) throw new FeedBadRequestException('Invalid guest pass QR token');
    return id.toLowerCase();
  }

  private assertPassActive(pass: VisitorPass, visit: VisitorVisit): void {
    if (pass.organization_id !== visit.organization_id || pass.visitor_id !== visit.visitor_id || pass.visitor_visit_id !== visit.id) {
      throw new ForbiddenException('Guest pass does not match this visit');
    }
    if (pass.pass_status !== 'ACTIVE') throw new ConflictException(`Guest pass is ${pass.pass_status.toLowerCase()}`);
    const now = Date.now();
    const start = new Date(pass.validity_start).getTime();
    const end = new Date(pass.validity_end).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new ConflictException('Guest pass validity is invalid');
    if (now < start) throw new ConflictException('Guest pass is not active yet');
    if (now >= end) throw new ConflictException('Guest pass has expired');
    if (visit.actual_entry_time) throw new ConflictException('Guest pass has already been used');
    if (visit.visit_status !== 'CONFIRMED') throw new ConflictException('Guest visit is not approved or has been cancelled');
  }

  private assertApprovalsApproved(approvals: VisitorApproval[]): void {
    if (approvals.some(approval => approval.approval_status !== 'APPROVED')) {
      throw new ConflictException('Guest approval is pending or has been withdrawn');
    }
  }

  private normalizeVehiclePlate(value?: string | null): string | null {
    const plate = (value ?? '').replace(/[\s-]/g, '').toUpperCase();
    if (!plate) return null;
    if (!/^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/.test(plate) &&
        !/^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$/.test(plate)) {
      throw new FeedBadRequestException('Invalid vehicle registration number. Example: OD02AB1234.');
    }
    return plate;
  }

  async validatePass(token: string, orgContext: any) {
    const organizationId = orgContext.isSuperAdmin ? orgContext.targetOrganizationId : (orgContext.organizationId ?? orgContext.organization_id);
    if (!organizationId) throw new ForbiddenException('Organization context is required');
    const pass = await this.dataSource.getRepository(VisitorPass).findOneBy({ id: this.passIdFromToken(token), organization_id: organizationId });
    if (!pass || !pass.visitor_visit_id) throw new NotFoundException('Guest pass not found');
    const visit = await this.dataSource.getRepository(VisitorVisit).findOneBy({ id: pass.visitor_visit_id, organization_id: organizationId });
    if (!visit) throw new NotFoundException('Guest pass not found');
    this.assertPassActive(pass, visit);
    this.assertApprovalsApproved(await this.dataSource.getRepository(VisitorApproval).find({ where: { visitor_visit_id: visit.id, organization_id: organizationId } }));
    const visitor = await this.dataSource.getRepository(Visitor).findOneBy({ id: visit.visitor_id, organization_id: organizationId, active: true });
    const host = await this.dataSource.getRepository(Resident).findOne({
      where: { id: visit.host_resident_id, organization_id: organizationId, isActive: true },
      relations: { flat: { building: true } },
    });
    if (!visitor || !host) throw new ConflictException('Guest or host is no longer active');
    const flat = host.flat?.organization_id === organizationId ? host.flat : undefined;
    const building = flat?.building && flat.building.organization_id === organizationId ? flat.building.name : null;
    return {
      passId: pass.id, passCode: pass.id.toUpperCase(), qrToken: `SOC-PASS-${pass.id}`, visitId: visit.id,
      visitorName: visitor.name, visitorPhone: visitor.mobile, residentName: host.name || 'Resident',
      flat: flat?.flat_identifier || 'Registered Unit',
      building,
      vehiclePlate: visit.vehicle_plate ?? null,
      purpose: visit.visit_purpose || 'Guest Visit',
      passStatus: pass.pass_status, status: visit.visit_status, validityStart: pass.validity_start, validityEnd: pass.validity_end,
    };
  }

  async update(
    id: string,
    updateVisitorVisitDto: {
      visit_status?: string;
      visit_purpose?: string;
      expected_entry_time?: Date;
      check_in?: boolean;
      manual_verified?: boolean;
      pass_token?: string;
      vehicle_plate?: string | null;
      organization_id?: string;
    },
    passedOrgContext?: any,
  ) {
    const orgContext: AuditOrganizationContextLike =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));
    const organizationId = orgContext.isSuperAdmin
      ? orgContext.targetOrganizationId
      : (orgContext.organization_id ?? orgContext.organizationId);
    if (!organizationId) {
      throw new ForbiddenException('Organization context is required');
    }

    const { saved, oldValues } = await this.dataSource.transaction(
      async (manager) => {
        const repository = manager.getRepository(VisitorVisit);
        const visitorVisit = await repository.findOne({
          where: { id, organization_id: organizationId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!visitorVisit || visitorVisit.organization_id !== organizationId) {
          throw new ForbiddenException(
            'Visitor visit not found or access denied',
          );
        }

        const oldValues = toSnapshot(visitorVisit);
        if (visitorVisit.visit_status === 'PENDING' && updateVisitorVisitDto.visit_status === 'CONFIRMED' && !updateVisitorVisitDto.manual_verified) throw new ConflictException('Resident approval or verified manual approval is required');
        if (visitorVisit.visit_status === 'COMPLETED') {
          if (updateVisitorVisitDto.visit_status === 'COMPLETED' && !updateVisitorVisitDto.check_in && !updateVisitorVisitDto.visit_purpose && !updateVisitorVisitDto.expected_entry_time && updateVisitorVisitDto.vehicle_plate === undefined && !updateVisitorVisitDto.manual_verified) return { saved: visitorVisit, oldValues };
          throw new ConflictException('Completed visits cannot be modified');
        }
        if (updateVisitorVisitDto.visit_status === 'COMPLETED' && (visitorVisit.visit_status !== 'CONFIRMED' || !visitorVisit.actual_entry_time || updateVisitorVisitDto.check_in)) {
          throw new ConflictException('Only visitors currently inside can check out');
        }
        if (visitorVisit.actual_entry_time && updateVisitorVisitDto.visit_status && !['CONFIRMED', 'COMPLETED'].includes(updateVisitorVisitDto.visit_status)) {
          throw new ConflictException('Record checkout for a visitor already inside');
        }
        if (updateVisitorVisitDto.manual_verified) {
          const now = new Date();
          const dateKey = (date: Date) => new Intl.DateTimeFormat('en-IN', {
            timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
          }).format(date);
          const requestedAt = new Date(visitorVisit.createdAt);
          const visitDate = new Date(visitorVisit.expected_entry_time ?? visitorVisit.createdAt);
          if (updateVisitorVisitDto.visit_status !== 'CONFIRMED' || updateVisitorVisitDto.check_in ||
              visitorVisit.visit_status !== 'PENDING' || visitorVisit.actual_entry_time ||
              !Number.isFinite(requestedAt.getTime()) || !Number.isFinite(visitDate.getTime()) ||
              dateKey(visitDate) !== dateKey(now) || now.getTime() - requestedAt.getTime() < 600000) {
            throw new ConflictException('Only a current pending visit after the ten-minute wait can be manually verified');
          }
          const approvalRepository = manager.getRepository(VisitorApproval);
          const approvals = await approvalRepository.find({
            where: { visitor_visit_id: visitorVisit.id, organization_id: organizationId },
            lock: { mode: 'pessimistic_write' },
          });
          if (approvals.some(approval => approval.approval_status === 'REJECTED')) {
            throw new ConflictException('The resident has rejected this visit');
          }
          // Preserve the actual actor; never attribute a manual decision to a resident.
          for (const approval of approvals.filter(approval => approval.approval_status === 'PENDING')) {
            approval.approval_status = 'APPROVED';
            approval.approver_id = (passedOrgContext?.userId ?? null);
            approval.approved_at = now;
            approval.rejected_at = null;
            await approvalRepository.save(approval);
          }
        }
        if (updateVisitorVisitDto.vehicle_plate !== undefined && !updateVisitorVisitDto.check_in) {
          throw new FeedBadRequestException('Vehicle registration can only be updated during check-in');
        }
        if (updateVisitorVisitDto.check_in) {
          if (visitorVisit.actual_entry_time) throw new ConflictException('Visitor has already checked in');
          if (visitorVisit.visit_status !== 'CONFIRMED') throw new ConflictException('Only approved visits can check in');
          if (updateVisitorVisitDto.visit_status && updateVisitorVisitDto.visit_status !== 'CONFIRMED') {
            throw new ForbiddenException('Invalid check-in status');
          }
          const passes = await manager.getRepository(VisitorPass).find({
            where: { visitor_visit_id: visitorVisit.id, organization_id: organizationId },
            lock: { mode: 'pessimistic_write' },
          });
          const pass = updateVisitorVisitDto.pass_token
            ? passes.find(candidate => candidate.id === this.passIdFromToken(updateVisitorVisitDto.pass_token!))
            : passes[0];
          if (updateVisitorVisitDto.pass_token && !pass) throw new NotFoundException('Guest pass not found for this visit');
          if (passes.length > 1 && !updateVisitorVisitDto.pass_token) throw new ConflictException('Scan the guest pass to select its visit');
          if (pass) this.assertPassActive(pass, visitorVisit);
          else {
            const dateKey = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
            const scheduled = new Date(visitorVisit.expected_entry_time ?? visitorVisit.createdAt);
            if (!Number.isFinite(scheduled.getTime()) || dateKey(scheduled) !== dateKey(new Date())) throw new ConflictException('This visit is not scheduled for today (IST)');
          }
          this.assertApprovalsApproved(await manager.getRepository(VisitorApproval).find({
            where: { visitor_visit_id: visitorVisit.id, organization_id: organizationId },
            lock: { mode: 'pessimistic_write' },
          }));
          const visitor = await manager.getRepository(Visitor).findOneBy({ id: visitorVisit.visitor_id, organization_id: organizationId, active: true });
          const host = await manager.getRepository(Resident).findOneBy({ id: visitorVisit.host_resident_id, organization_id: organizationId, isActive: true });
          if (!visitor || !host) throw new ConflictException('Guest or host is no longer active');
          if (updateVisitorVisitDto.vehicle_plate !== undefined) {
            visitorVisit.vehicle_plate = this.normalizeVehiclePlate(updateVisitorVisitDto.vehicle_plate);
          }
          visitorVisit.actual_entry_time = new Date();
          visitorVisit.visit_status = 'CONFIRMED';
        }
        if (updateVisitorVisitDto.visit_status) {
          const validStatuses = [
            'PENDING',
            'CONFIRMED',
            'COMPLETED',
            'CANCELLED',
            'EXPIRED',
          ];
          if (!validStatuses.includes(updateVisitorVisitDto.visit_status)) {
            throw new ForbiddenException('Invalid visit status');
          }
          visitorVisit.visit_status = updateVisitorVisitDto.visit_status as
            'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';
        }
        if (updateVisitorVisitDto.visit_purpose) {
          visitorVisit.visit_purpose = updateVisitorVisitDto.visit_purpose;
        }
        if (updateVisitorVisitDto.expected_entry_time) {
          visitorVisit.expected_entry_time =
            updateVisitorVisitDto.expected_entry_time
              ? new Date(updateVisitorVisitDto.expected_entry_time)
              : null;
        }

        visitorVisit.updatedAt = new Date();
        const saved = await repository.save(visitorVisit);
        if (updateVisitorVisitDto.check_in) {
          await this.notificationEvents?.resident(
            manager,
            saved.organization_id,
            saved.host_resident_id,
            NotificationCategory.VISITOR_ARRIVAL,
            saved.id,
            `visit:${saved.id}:arrival`,
          );
        }
        return { saved, oldValues };
      },
    );

    if (updateVisitorVisitDto.check_in && !oldValues?.actual_entry_time) {
      this.live?.publish(saved, 'visit.arrived');
      void this.whatsappEvents?.resident(saved.organization_id, saved.host_resident_id, 'VISITOR_ARRIVAL',
        '*Visitor arrival*\n\nYour visitor has checked in at the security gate. Open SocietyOS Visitors for details.', { key: 'visitorArrival', visitorId: saved.visitor_id, variables: { visitor_name: 'Your visitor', gate_name: 'Security gate' } });
    } else if (oldValues?.visit_status !== saved.visit_status) {
      this.live?.publish(saved, visitorStatusEvent(saved.visit_status));
    } else if (
      updateVisitorVisitDto.visit_purpose !== undefined ||
      updateVisitorVisitDto.expected_entry_time !== undefined
    ) {
      this.live?.publish(saved, 'visit.status_changed');
    }
    await recordAudit(this.auditService, {
      ...resolveAuditContext({
        orgContext,
        entityOrganizationId: saved.organization_id,
      }),
      action: AuditAction.UPDATE,
      entity_type: AuditEntityType.VISITOR_VISIT,
      entity_id: saved.id,
      old_values: oldValues,
      new_values: toSnapshot(saved),
      ...extractRequestMeta(undefined),
    } as never);
    return saved;
  }

  async remove(id: string, passedOrgContext?: any) {
    const orgContext = passedOrgContext ?? await this.organizationContextService.getCurrentOrganization({} as any);
    const organizationId = orgContext.isSuperAdmin ? orgContext.targetOrganizationId : (orgContext.organizationId ?? orgContext.organization_id);
    if (!organizationId) throw new ForbiddenException('Organization context is required');
    const { visitorVisit, oldValues } = await this.dataSource.transaction(async manager => {
      const repository = manager.getRepository(VisitorVisit);
      const visitorVisit = await repository.findOne({ where: { id, organization_id: organizationId }, lock: { mode: 'pessimistic_write' } });
      if (!visitorVisit) throw new ForbiddenException('Visitor visit not found or access denied');
      if (visitorVisit.actual_entry_time || visitorVisit.visit_status === 'COMPLETED') throw new ConflictException('An entered or completed visit cannot be cancelled');
      const oldValues = toSnapshot(visitorVisit);
      visitorVisit.visit_status = 'CANCELLED';
      await repository.save(visitorVisit);
      return { visitorVisit, oldValues };
    });
    this.live?.publish(visitorVisit, 'visit.rejected');
    await recordAudit(this.auditService, {
      ...resolveAuditContext({ orgContext, entityOrganizationId: visitorVisit.organization_id }),
      action: AuditAction.CANCEL,
      entity_type: AuditEntityType.VISITOR_VISIT,
      entity_id: visitorVisit.id,
      old_values: oldValues,
      new_values: null,
      ...extractRequestMeta(undefined),
    } as never);
    return visitorVisit;
  }

  async findMyVisits(userId: string, passedOrgContext?: any) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    const organizationId =
      orgContext.targetOrganizationId ??
      orgContext.organizationId ??
      orgContext.organization_id;

    if (!organizationId) {
      throw new ForbiddenException('Organization context is required');
    }

    const resident = await this.dataSource.getRepository(Resident).findOneBy({
      user_id: userId,
      organization_id: organizationId,
    });

    if (!resident) {
      throw new NotFoundException('Resident record not found');
    }

    const repo = this.dataSource.getRepository(VisitorVisit);
    if (typeof repo.createQueryBuilder === 'function') {
      const qb = repo.createQueryBuilder('visit');
      if (typeof qb.leftJoinAndSelect === 'function') {
        qb.leftJoinAndSelect('visit.visitor', 'visitor');
      }
      return qb
        .where('visit.organization_id = :orgId', { orgId: organizationId })
        .andWhere('visit.host_resident_id = :residentId', {
          residentId: resident.id,
        })
        .orderBy('visit.createdAt', 'DESC')
        .getMany();
    }

    return repo.findBy({
      organization_id: organizationId,
      host_resident_id: resident.id,
    });
  }

  async decideMyVisit(
    id: string,
    decision: ResidentVisitorDecision,
    userId: string,
    passedOrgContext?: any,
  ) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));
    const organizationId =
      orgContext.targetOrganizationId ??
      orgContext.organizationId ??
      orgContext.organization_id;
    if (!organizationId) {
      throw new ForbiddenException('Organization context is required');
    }

    const resident = await this.dataSource.getRepository(Resident).findOneBy({
      user_id: userId,
      organization_id: organizationId,
    });
    if (!resident) {
      throw new NotFoundException('Visitor visit not found');
    }

    const result = await this.dataSource.transaction(async (manager) => {
      const visitRepository = manager.getRepository(VisitorVisit);
      const visit = await visitRepository.findOne({
        where: {
          id,
          organization_id: organizationId,
          host_resident_id: resident.id,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!visit) {
        throw new NotFoundException('Visitor visit not found');
      }
      if (visit.visit_status !== 'PENDING') {
        throw new ConflictException('Visitor visit is no longer pending');
      }

      const approvalRepository = manager.getRepository(VisitorApproval);
      let approval = await approvalRepository.findOne({
        where: {
          organization_id: organizationId,
          visitor_visit_id: visit.id,
        },
      });
      if (approval && approval.approval_status !== 'PENDING') {
        throw new ConflictException('Visitor visit already has a decision');
      }

      const now = new Date();
      const oldApproval = toSnapshot(approval);
      visit.visit_status =
        decision === ResidentVisitorDecision.APPROVED
          ? 'CONFIRMED'
          : 'CANCELLED';
      visit.updatedAt = now;
      const savedVisit = await visitRepository.save(visit);

      approval ??= approvalRepository.create({
        id: randomUUID(),
        organization_id: organizationId,
        visitor_visit_id: visit.id,
      });
      approval.approver_id = userId;
      approval.approval_status = decision;
      approval.approved_at =
        decision === ResidentVisitorDecision.APPROVED ? now : null;
      approval.rejected_at =
        decision === ResidentVisitorDecision.REJECTED ? now : null;
      approval.updatedAt = now;
      const savedApproval = await approvalRepository.save(approval);
      await this.notificationEvents?.resident(
        manager,
        visit.organization_id,
        visit.host_resident_id,
        NotificationCategory.VISITOR_APPROVAL,
        visit.id,
        `visit:${visit.id}:decision`,
      );

      return {
        savedVisit,
        savedApproval,
        oldApproval,
      };
    });
    this.live?.publish(
      result.savedVisit,
      visitorStatusEvent(result.savedVisit.visit_status),
    );
    await recordAudit(this.auditService, {
      ...resolveAuditContext({ orgContext, actorUserId: userId }),
      action:
        decision === ResidentVisitorDecision.REJECTED
          ? AuditAction.REJECT
          : AuditAction.UPDATE,
      entity_type: AuditEntityType.VISITOR_APPROVAL,
      entity_id: result.savedApproval.id,
      old_values: result.oldApproval,
      new_values: toSnapshot(result.savedApproval),
      ...extractRequestMeta(undefined),
    } as never);
    return result.savedVisit;
  }

  async preApproveVisit(
    dto: PreApproveVisitorVisitDto,
    userId: string,
    passedOrgContext?: any,
  ) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    const organizationId =
      orgContext.targetOrganizationId ??
      orgContext.organizationId ??
      orgContext.organization_id;

    if (!organizationId) {
      throw new ForbiddenException('Organization context is required');
    }

    const resident = await this.dataSource.getRepository(Resident).findOneBy({
      user_id: userId,
      organization_id: organizationId,
      isActive: true,
    });

    if (!resident) {
      throw new NotFoundException('Resident record not found');
    }

    const expectedEntryTime = dto.expected_entry_time
      ? new Date(dto.expected_entry_time)
      : undefined;

    if (expectedEntryTime && !Number.isFinite(expectedEntryTime.getTime())) throw new FeedBadRequestException('Pass start is invalid');

    const validityEnd = dto.validity_end ? new Date(dto.validity_end) : undefined;
    if (validityEnd && (!Number.isFinite(validityEnd.getTime()) || validityEnd <= (expectedEntryTime ?? new Date()) || validityEnd <= new Date())) {
      throw new FeedBadRequestException('Pass end must be after its start and in the future');
    }

    const vehiclePlate = this.normalizeVehiclePlate(dto.vehicle_plate);
    await this.validateNewCategory(organizationId, dto.visit_purpose);
    const passEffects: Array<() => Promise<void>> = [];
    const visitorVisit = await this.dataSource.transaction(async manager => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`guest:${organizationId}:${dto.mobile}`]);
      let visitor: Visitor | null = null;
      if (dto.visitor_id) {
        visitor = await manager.getRepository(Visitor).findOneBy({
          id: dto.visitor_id,
          organization_id: organizationId,
        });
        if (!visitor) {
          throw new NotFoundException('Visitor not found in this organization');
        }
      } else {
        visitor = await manager.getRepository(Visitor).findOneBy({
          organization_id: organizationId,
          mobile: dto.mobile,
        });
        if (!visitor) {
          visitor = manager.getRepository(Visitor).create({
            id: randomUUID(),
            organization_id: organizationId,
            name: dto.name,
            mobile: dto.mobile,
            active: true,
          });
          await manager.getRepository(Visitor).save(visitor);
        }
      }

      if (!visitor.active) throw new ConflictException('Guest is no longer active');

      const visitorVisit = manager.getRepository(VisitorVisit).create({
        id: randomUUID(),
        organization_id: organizationId,
        visitor_id: visitor.id,
        host_resident_id: resident.id,
        visit_status: 'CONFIRMED',
        visit_purpose: dto.visit_purpose || 'Guest Visit',
        vehicle_plate: vehiclePlate,
        expected_entry_time: expectedEntryTime,
      } as Partial<VisitorVisit>);

      await manager.getRepository(VisitorVisit).save(visitorVisit);
      const approvalRepository = manager.getRepository(VisitorApproval);
      await approvalRepository.save(approvalRepository.create({
        id: randomUUID(), organization_id: organizationId, visitor_visit_id: visitorVisit.id,
        approver_id: userId, approval_status: 'APPROVED', approved_at: new Date(),
      }));
      if (!this.visitorPassService) throw new ConflictException('Guest pass service is unavailable');
      await this.visitorPassService.ensureVisitorPassForVisit(visitorVisit.id, orgContext, resident.name || 'Resident', validityEnd, manager, passEffects);
      return visitorVisit;
    });
    for (const effect of passEffects) await effect();
    this.live?.publish(visitorVisit, 'visit.created');
    await recordAudit(this.auditService, {
      ...resolveAuditContext({
        orgContext,
        actorUserId: userId,
        entityOrganizationId: (visitorVisit as any).organization_id,
      }),
      action: AuditAction.CREATE,
      entity_type: AuditEntityType.VISITOR_VISIT,
      entity_id: (visitorVisit as any).id ?? null,
      old_values: null,
      new_values: toSnapshot(visitorVisit),
      ...extractRequestMeta(undefined),
    } as never);

    if (dto.send_whatsapp) {
      try { await this.sendVisitPassWhatsApp(visitorVisit.id, userId, orgContext); } catch { /* Pass remains available for manual sharing. */ }
    }

    return visitorVisit;
  }

  private assertPassActiveForSharing(pass: VisitorPass, visit: VisitorVisit): void {
    if (pass.pass_status !== 'ACTIVE' || new Date(pass.validity_end).getTime() <= Date.now() || visit.actual_entry_time || visit.visit_status !== 'CONFIRMED') {
      throw new ConflictException('Guest pass is expired, revoked, cancelled or already used');
    }
  }

  async getVisitPass(visitId: string, userId: string, passedOrgContext?: any) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    const organizationId =
      orgContext.targetOrganizationId ??
      orgContext.organizationId ??
      orgContext.organization_id;

    if (!organizationId) {
      throw new ForbiddenException('Organization context is required');
    }

    const resRepo = this.dataSource.getRepository(Resident);
    let resident: Resident | null = null;
    if (typeof resRepo.findOne === 'function') {
      try {
        resident = await resRepo.findOne({
          where: { user_id: userId, organization_id: organizationId },
          relations: { flat: true },
        });
      } catch {
        resident = await resRepo.findOneBy({
          user_id: userId,
          organization_id: organizationId,
        });
      }
    } else {
      resident = await resRepo.findOneBy({
        user_id: userId,
        organization_id: organizationId,
      });
    }

    if (!resident) {
      throw new NotFoundException('Resident record not found');
    }

    // If flat relation wasn't loaded, try fetching from Flat repository if flat_id exists
    if (!resident.flat && resident.flat_id) {
      try {
        const flatRepo = this.dataSource.getRepository(Flat);
        if (flatRepo) {
          const flatObj =
            typeof flatRepo.findOneBy === 'function'
              ? await flatRepo.findOneBy({
                  id: resident.flat_id,
                  organization_id: organizationId,
                })
              : null;
          if (flatObj) {
            (resident as any).flat = flatObj;
          }
        }
      } catch {}
    }

    const visit = await this.dataSource.getRepository(VisitorVisit).findOne({
      where: {
        id: visitId,
        organization_id: organizationId,
      },
      relations: { visitor: true, host_resident: true },
    });

    if (!visit) {
      throw new NotFoundException('Visitor visit not found');
    }

    if (visit.host_resident_id !== resident.id) {
      throw new ForbiddenException(
        'You can only view passes for your own visitor visits',
      );
    }

    if (
      visit.visit_status !== 'CONFIRMED' || visit.actual_entry_time
    ) {
      throw new ForbiddenException(
        `Digital pass is not available for visit with status ${visit.visit_status}`,
      );
    }

    this.assertApprovalsApproved(await this.dataSource.getRepository(VisitorApproval).find({ where: { visitor_visit_id: visit.id, organization_id: organizationId } }));

    let pass: VisitorPass | null = null;
    if (this.visitorPassService) {
      pass = await this.visitorPassService.ensureVisitorPassForVisit(
        visit.id,
        orgContext,
        resident.name || 'Resident',
      );
    } else {
      const passRepo = this.dataSource.getRepository(VisitorPass);
      pass = await passRepo.findOne({
        where: {
          visitor_visit_id: visit.id,
          organization_id: organizationId,
        },
      });
      if (!pass) {
        const start = visit.expected_entry_time
          ? new Date(visit.expected_entry_time)
          : new Date();
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        pass = passRepo.create({
          id: randomUUID(),
          organization_id: organizationId,
          visitor_id: visit.visitor_id,
          visitor_visit_id: visit.id,
          issuer: resident.name || 'Resident',
          pass_status: 'ACTIVE',
          validity_start: start,
          validity_end: end,
        } as Partial<VisitorPass>);
        await passRepo.save(pass);
      }
    }

    this.assertPassActiveForSharing(pass, visit);
    const passCode = pass.id.toUpperCase();
    const qrToken = `SOC-PASS-${pass.id}`;
    const qrImageData = await QRCode.toDataURL(qrToken, { width: 500, margin: 4, errorCorrectionLevel: 'M' });
    const flatIdentifier =
      resident.flat?.flat_identifier ||
      (resident.flat_id ? `Flat #${resident.flat_id}` : 'your registered flat');

    return {
      passId: pass.id,
      passCode,
      qrToken,
      qrImageData,
      passStatus: pass.pass_status,
      validityStart: pass.validity_start,
      validityEnd: pass.validity_end,
      visitId: visit.id,
      visitorName: visit.visitor?.name || 'Visitor',
      visitorPhone: visit.visitor?.mobile || '',
      vehiclePlate: visit.vehicle_plate ?? null,
      purpose: visit.visit_purpose || 'Visit',
      status: visit.visit_status,
      flat: flatIdentifier,
    };
  }

  async sendVisitPassWhatsApp(
    visitId: string,
    userId: string,
    passedOrgContext?: any,
  ) {
    const orgContext =
      passedOrgContext ??
      (await this.organizationContextService.getCurrentOrganization({} as any));

    const organizationId =
      orgContext.targetOrganizationId ??
      orgContext.organizationId ??
      orgContext.organization_id;

    if (!organizationId) {
      throw new ForbiddenException('Organization context is required');
    }

    const resRepo = this.dataSource.getRepository(Resident);
    let resident: Resident | null = null;
    if (typeof resRepo.findOne === 'function') {
      try {
        resident = await resRepo.findOne({
          where: { user_id: userId, organization_id: organizationId },
          relations: { flat: true },
        });
      } catch {
        resident = await resRepo.findOneBy({
          user_id: userId,
          organization_id: organizationId,
        });
      }
    } else {
      resident = await resRepo.findOneBy({
        user_id: userId,
        organization_id: organizationId,
      });
    }

    if (!resident) {
      throw new NotFoundException('Resident record not found');
    }

    if (!resident.flat && resident.flat_id) {
      try {
        const flatRepo = this.dataSource.getRepository(Flat);
        if (flatRepo) {
          const flatObj =
            typeof flatRepo.findOneBy === 'function'
              ? await flatRepo.findOneBy({
                  id: resident.flat_id,
                  organization_id: organizationId,
                })
              : null;
          if (flatObj) {
            (resident as any).flat = flatObj;
          }
        }
      } catch {}
    }

    const visit = await this.dataSource.getRepository(VisitorVisit).findOne({
      where: {
        id: visitId,
        organization_id: organizationId,
      },
      relations: { visitor: true, host_resident: true },
    });

    if (!visit) {
      throw new NotFoundException('Visitor visit not found');
    }

    if (visit.host_resident_id !== resident.id) {
      throw new ForbiddenException(
        'You can only send passes for your own visitor visits',
      );
    }

    if (
      visit.visit_status !== 'CONFIRMED' || visit.actual_entry_time
    ) {
      throw new ForbiddenException(
        `Cannot dispatch WhatsApp pass for visit with status ${visit.visit_status}`,
      );
    }

    const recipientMobile = visit.visitor?.mobile;
    if (!recipientMobile) {
      throw new ForbiddenException(
        'Visitor phone number is not available for WhatsApp sharing',
      );
    }

    // Ensure digital pass exists
    const passInfo = await this.getVisitPass(visitId, userId, orgContext);
    const passCode = passInfo.passCode;
    const guestName = visit.visitor?.name || 'Guest';
    const hostName = resident.name || 'Resident';
    const flatNo = resident.flat?.flat_identifier
      ? `Flat ${resident.flat.flat_identifier}`
      : resident.flat_id
        ? `Flat #${resident.flat_id}`
        : 'your registered flat';
    const societyName = orgContext.organizationName || 'SocietyOS Community';

    const qrImageUrl = passInfo.qrImageData;

    const caption =
      `✨ *WELCOME TO ${societyName.toUpperCase()}!* ✨\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🎫 *DIGITAL VISITOR FASTPASS TICKET*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `👋 Dear *${guestName}*,\n` +
      `You have been pre-approved for entry at *${societyName}* by *${hostName}* (${flatNo}).\n\n` +
      `🔑 *FastPass Code:* \`${passCode}\`\n` +
      `📅 *Validity:* ${new Date(passInfo.validityStart).toISOString()} to ${new Date(passInfo.validityEnd).toISOString()}\n` +
      `🚪 *Authorized Gate:* Main Gate / All Society Gates\n\n` +
      `📌 *Instructions:* Show the attached QR code image or Pass Code to security at the gate scanner for instant entry.\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `_Powered by SocietyOS Gate Security_`;

    let sendResult: { success: boolean; messageId?: string; error?: string } = {
      success: false,
    };
    if (this.whatsAppService) {
      const settings = await this.whatsAppService.getOrgSettings(organizationId);
      if (!settings.isEnabled || !settings.notifyVisitor) return { success: false, error: 'Society WhatsApp visitor sharing is disabled', passCode, recipient: recipientMobile };
      const provider = this.whatsAppService.getProvider();
      if (typeof provider.sendImage === 'function') {
        sendResult = await provider.sendImage(
          recipientMobile,
          qrImageUrl,
          caption,
        );
        if (!sendResult.success) {
          // Fallback to text message if sendImage failed
          sendResult = await provider.sendMessage(
            recipientMobile,
            `${caption}\n\n*QR token:* ${passInfo.qrToken}`,
          );
        }
      } else {
        sendResult = await provider.sendMessage(
          recipientMobile,
          `${caption}\n\n*QR token:* ${passInfo.qrToken}`,
        );
      }
    } else {
      sendResult = {
        success: false,
        error: 'WhatsApp integration is not available',
      };
    }

    // Record audit log via auditService directly
    if (
      this.auditService &&
      typeof (this.auditService as any).log === 'function'
    ) {
      const meta = extractRequestMeta(undefined);
      const auditCtx = resolveAuditContext({
        orgContext,
        actorUserId: userId,
        entityOrganizationId: organizationId,
      });
      void (this.auditService as any).log({
        ...auditCtx,
        action: 'NOTIFY',
        entity_type: 'VISITOR_PASS',
        entity_id: passInfo.passId,
        old_values: null,
        new_values: {
          action: 'VISITOR_PASS_WHATSAPP_DISPATCHED',
          visit_id: visit.id,
          recipient_masked: recipientMobile.replace(
            /(\d{2})\d+(\d{4})/,
            '$1****$2',
          ),
          success: sendResult.success,
          message_id: sendResult.messageId,
        },
        ...meta,
      });
    }

    return {
      success: sendResult.success,
      messageId: sendResult.messageId,
      error: sendResult.error,
      passCode,
      recipient: recipientMobile,
    };
  }
}
