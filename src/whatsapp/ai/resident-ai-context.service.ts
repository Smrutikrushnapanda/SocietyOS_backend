import { Injectable } from '@nestjs/common';
import { DataSource, In, LessThanOrEqual, MoreThan } from 'typeorm';
import { AuthorizationService } from '../../authorization/authorization.service';
import { User } from '../../database/entities/user.entity';
import { UserRole } from '../../database/entities/user-role.entity';
import { Resident } from '../../database/entities/resident.entity';
import { MaintenanceDue } from '../../database/entities/maintenance-due.entity';
import { Complaint } from '../../database/entities/complaint.entity';
import { Notice } from '../../database/entities/notice.entity';
import {
  parseResidentAiArguments,
  type ResidentAiTool,
  type ResidentAiArguments,
} from './resident-ai-tools';
import { readResidentAmenity } from './resident-amenity-reader';
export { RESIDENT_AI_TOOLS, type ResidentAiTool } from './resident-ai-tools';
export interface ResidentAiScope {
  userId: string;
  organizationId: string;
  roleId: string;
  residentId: string;
  societyName: string;
}
export type ResidentAiResolution =
  { scope: ResidentAiScope; question: string } | { reply: string };

@Injectable()
export class ResidentAiContextService {
  constructor(
    private readonly source: DataSource,
    private readonly authorization: AuthorizationService,
  ) {}

  async resolve(phone: string, text: string): Promise<ResidentAiResolution> {
    const phones = [phone, `+${phone}`];
    if (phone.length === 12 && phone.startsWith('91'))
      phones.push(phone.slice(2));
    const users = await this.source.getRepository(User).find({
      where: { mobileNumber: In(phones) },
      select: { id: true },
      take: 2,
    });
    if (users.length !== 1)
      return {
        reply:
          'Please message from your registered resident WhatsApp number, or contact your society office to register it.',
      };
    const memberships = await this.source.getRepository(UserRole).find({
      where: {
        userId: users[0].id,
        role: { name: 'RESIDENT', isActive: true },
        organization: { isActive: true },
      },
      relations: { role: true, organization: true },
      order: { organization_id: 'ASC' },
      take: 21,
    });
    const eligible: Array<{ membership: UserRole; resident: Resident }> = [];
    for (const membership of memberships) {
      const resident = await this.source.getRepository(Resident).findOne({
        where: {
          user_id: users[0].id,
          organization_id: membership.organization_id,
          isActive: true,
        },
        select: { id: true },
      });
      if (resident) eligible.push({ membership, resident });
    }
    if (!eligible.length)
      return {
        reply:
          'An active resident membership is required. Please contact your society office.',
      };
    const selection = /^\s*\[society:([^\]\r\n]{1,100})\]\s*/i.exec(text);
    const selected = selection
      ? eligible.filter(({ membership }) =>
          [membership.organization_id, membership.organization.identifier].some(
            (value) =>
              value?.toLowerCase() === selection[1].trim().toLowerCase(),
          ),
        )
      : eligible.length === 1
        ? eligible
        : [];
    if (selected.length !== 1 || memberships.length > 20) {
      return {
        reply: `Choose one of your societies by including its prefix with each question:\n${eligible
          .slice(0, 20)
          .map(
            ({ membership }) =>
              `${membership.organization.name}: [society:${membership.organization_id}]`,
          )
          .join('\n')}\nExample: [society:YOUR-SOCIETY-ID] What are my dues?`,
      };
    }
    const { membership, resident } = selected[0];
    return {
      scope: {
        userId: users[0].id,
        organizationId: membership.organization_id,
        roleId: membership.roleId,
        residentId: resident.id,
        societyName: membership.organization.name,
      },
      question: (selection ? text.slice(selection[0].length) : text).trim(),
    };
  }

  async currentResident(scope: ResidentAiScope): Promise<Resident | null> {
    const membership = await this.source.getRepository(UserRole).findOne({
      where: {
        userId: scope.userId,
        organization_id: scope.organizationId,
        roleId: scope.roleId,
        role: { name: 'RESIDENT', isActive: true },
        organization: { isActive: true },
      },
    });
    if (!membership) return null;
    return this.source.getRepository(Resident).findOne({
      where: {
        id: scope.residentId,
        user_id: scope.userId,
        organization_id: scope.organizationId,
        isActive: true,
      },
      select: { id: true, flat_id: true },
    });
  }

  async read(
    scope: ResidentAiScope,
    tool: ResidentAiTool,
    input: unknown = {},
  ): Promise<unknown> {
    let args: ResidentAiArguments;
    try {
      args = parseResidentAiArguments(tool, input);
    } catch {
      return {
        error:
          'Please specify a valid amenity name, date (YYYY-MM-DD) and optional time range for this request.',
      };
    }
    const resident = await this.currentResident(scope);
    if (!resident) return { error: 'Resident access is no longer available.' };
    const permission = {
      get_my_dues: 'due:my',
      get_my_complaints: 'complaint:my',
      get_society_notices: 'notice:read',
      get_society_amenities: 'amenity:read',
      check_amenity_availability: 'amenity:read',
      get_my_amenity_bookings: 'amenity:read',
    }[tool];
    if (
      !permission ||
      !(await this.authorization.getRolePermissions(scope.roleId)).includes(
        permission,
      )
    ) {
      return { error: 'You do not have permission to read these records.' };
    }
    const asOf = new Date().toISOString();
    if (
      tool === 'get_society_amenities' ||
      tool === 'check_amenity_availability' ||
      tool === 'get_my_amenity_bookings'
    ) {
      return readResidentAmenity(this.source, scope, tool, args);
    }
    if (tool === 'get_my_dues') {
      if (!resident.flat_id)
        return { asOf, state: 'No flat is assigned to your resident profile.' };
      const [rows, total] = await this.source
        .getRepository(MaintenanceDue)
        .findAndCount({
          where: {
            organization_id: scope.organizationId,
            flat_id: resident.flat_id,
            status: In(['PENDING', 'OVERDUE']),
          },
          select: {
            calculated_amount: true,
            late_charge: true,
            late_charge_waived: true,
            due_date: true,
            billing_period_start: true,
            billing_period_end: true,
            status: true,
            updatedAt: true,
          },
          order: { due_date: 'ASC', id: 'ASC' },
          take: 20,
        });
      return {
        asOf,
        currency: 'INR',
        totalUnpaidRecords: total,
        truncated: total > rows.length,
        basis:
          'Recorded amounts; do not claim this is a live payment gateway balance. No payment or waiver can be made in chat.',
        dues: rows.map((row) => ({
          billingPeriodStart: row.billing_period_start,
          billingPeriodEnd: row.billing_period_end,
          dueDate: row.due_date,
          status: row.status,
          baseAmount: String(row.calculated_amount),
          lateCharge: String(row.late_charge),
          waived: String(row.late_charge_waived),
          amount: (
            Math.max(
              0,
              Math.round(Number(row.calculated_amount) * 100) +
                Math.round(Number(row.late_charge) * 100) -
                Math.round(Number(row.late_charge_waived) * 100),
            ) / 100
          ).toFixed(2),
          recordedAt: row.updatedAt,
        })),
      };
    }
    if (tool === 'get_my_complaints') {
      const [rows, total] = await this.source
        .getRepository(Complaint)
        .findAndCount({
          where: {
            organization_id: scope.organizationId,
            resident_id: resident.id,
          },
          select: {
            id: true,
            subject: true,
            category: true,
            status: true,
            priority: true,
            updated_at: true,
            resolved_at: true,
          },
          order: { created_at: 'DESC', id: 'DESC' },
          take: 20,
        });
      return {
        asOf,
        totalRecords: total,
        truncated: total > rows.length,
        complaints: rows.map((row) => ({
          reference: row.id,
          subject: row.subject.slice(0, 255),
          category: row.category,
          status: row.status,
          priority: row.priority,
          updatedAt: row.updated_at,
          resolvedAt: row.resolved_at,
        })),
      };
    }
    const now = new Date();
    const [rows, total] = await this.source.getRepository(Notice).findAndCount({
      where: {
        organization_id: scope.organizationId,
        status: 'PUBLISHED',
        published_at: LessThanOrEqual(now),
        expires_at: MoreThan(now),
      },
      select: {
        title: true,
        content: true,
        published_at: true,
        expires_at: true,
        priority: true,
      },
      order: { published_at: 'DESC', id: 'DESC' },
      take: 5,
    });
    return {
      asOf,
      order: 'Newest published first; up to five current notices.',
      totalRecords: total,
      truncated: total > rows.length,
      notices: rows.map((row) => ({
        title: row.title,
        content: row.content.slice(0, 2000),
        contentTruncated: row.content.length > 2000,
        publishedAt: row.published_at,
        expiresAt: row.expires_at,
        priority: row.priority,
      })),
    };
  }
}
