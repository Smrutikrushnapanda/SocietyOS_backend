import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Complaint } from '../database/entities/complaint.entity';
import { ComplaintPriorityConfig } from '../database/entities/complaint-priority-config.entity';
import { Organization } from '../database/entities/organization.entity';
import { Notification } from '../database/entities/notification.entity';
import { Resident } from '../database/entities/resident.entity';
import { UserRole } from '../database/entities/user-role.entity';
import { AuthorizationService } from '../authorization/authorization.service';
import { BusinessNotificationEvents, notificationEventKey } from '../notifications/delivery/business-notification-events';
import { NotificationCategory } from '../notifications/notification-preferences.policy';

@Injectable()
export class ComplaintSlaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ComplaintSlaService.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  constructor(private readonly source: DataSource, private readonly events: BusinessNotificationEvents) {}
  onModuleInit() {
    if (process.env.COMPLAINT_SLA_ENABLED !== 'true') return;
    this.timer = setInterval(() => { void this.tick().catch(() => this.logger.warn('Complaint SLA scan deferred')); }, 60000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }
  async tick(now = new Date()): Promise<number> {
    if (process.env.COMPLAINT_SLA_ENABLED !== 'true' || this.busy) return 0;
    this.busy = true;
    let count = 0;
    try {
      const qb = this.source.getRepository(Complaint).createQueryBuilder('c');
      const marker = qb.subQuery().select('1').from(Notification,'n').where('n.organization_id = c.organization_id').andWhere("n.data ->> 'complaintId' = c.id::text AND n.data ->> 'event' = 'SLA_ESCALATION'").getQuery();
      const due = await qb.innerJoin(ComplaintPriorityConfig,'p',"p.organization_id = c.organization_id AND p.priority = c.priority AND p.status = 'Active'")
        .innerJoin(Organization,'o','o.id = c.organization_id AND o.isActive = true')
        .where("c.status IN ('OPEN','IN_PROGRESS')")
        .andWhere("c.created_at + p.escalation_window_minutes * interval '1 minute' <= :now", { now })
        .andWhere(`NOT EXISTS ${marker}`).orderBy('c.created_at','ASC').take(40).getMany();
      for (const candidate of due) {
        try { if (await this.escalate(candidate.id, candidate.organization_id, now)) count++; }
        catch { this.logger.warn('Complaint SLA escalation deferred'); }
      }
      return count;
    } finally { this.busy = false; }
  }
  private async escalate(id: string, org: string, now: Date): Promise<boolean> {
    return this.source.transaction(async manager => {
      const ticket = await manager.getRepository(Complaint).findOne({ where: { id, organization_id: org }, lock: { mode: 'pessimistic_write' } });
      if (!ticket || !['OPEN','IN_PROGRESS'].includes(ticket.status)) return false;
      const cfg = await manager.getRepository(ComplaintPriorityConfig).findOneBy({ organization_id: org, priority: ticket.priority, status: 'Active' });
      if (!cfg || now.getTime() - new Date(ticket.created_at).getTime() < cfg.escalation_window_minutes * 60000) return false;
      const notifications = manager.getRepository(Notification);
      if (await notifications.createQueryBuilder('n').where('n.organization_id = :org', { org }).andWhere("n.data ->> 'complaintId' = :id AND n.data ->> 'event' = 'SLA_ESCALATION'", { id }).getExists()) return false;
      const organization = await manager.getRepository(Organization).findOneBy({ id: org, isActive: true });
      if (!organization) return false;
      const members = await manager.getRepository(UserRole).find({ where: { organization_id: org }, relations: { role: true } });
      const authorization = new AuthorizationService(this.source);
      const managers: string[] = [];
      for (const member of members) if (member.role?.isActive && member.role.name === 'SOCIETY_ADMIN' && (await authorization.getRolePermissions(member.roleId)).includes('complaint:manage')) managers.push(member.userId);
      if (!managers.length) return false;
      const data = { complaintId: id, status: ticket.status, event: 'SLA_ESCALATION' };
      for (const user of new Set(managers)) await notifications.save({ id: notificationEventKey(`sla:${id}:${user}`), organization_id: org, recipient_user_id: user, type: 'COMPLAINT', title: 'Helpdesk escalation', body: `Request ${ticket.subject} has reached its escalation deadline. Review the Helpdesk board.`, data, is_read: false, read_at: null, created_at: now, updated_at: now });
      const resident = await manager.getRepository(Resident).findOneBy({ id: ticket.resident_id, organization_id: org, isActive: true });
      if (resident && members.some(m => m.userId === resident.user_id && m.role?.name === 'RESIDENT' && m.role.isActive)) {
        const notificationId = notificationEventKey(`sla:${id}:resident`);
        await notifications.save({ id: notificationId, organization_id: org, recipient_user_id: resident.user_id, type: 'COMPLAINT', title: 'Helpdesk escalation', body: 'Your request has reached its escalation deadline and has been flagged for society management.', data, is_read: false, read_at: null, created_at: now, updated_at: now });
        await this.events.resident(manager, org, resident.id, NotificationCategory.COMPLAINT, id, `complaint:${id}:${notificationId}`);
      }
      return true;
    });
  }
}