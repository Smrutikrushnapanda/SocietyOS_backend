import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validate } from 'class-validator';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuditService } from '../../audit/audit.service';
import { CreateComplaintDto, ComplaintCategory } from '../dto';
import { ComplaintService } from '../complaint.service';
import { Resident } from '../../database/entities/resident.entity';
import { Complaint } from '../../database/entities/complaint.entity';
import { ComplaintPriorityConfig } from '../../database/entities/complaint-priority-config.entity';
import { Notification } from '../../database/entities/notification.entity';
import { ComplaintStatusHistory } from '../../database/entities/complaint-status-history.entity';
import { StaffMember } from '../../database/entities/staff-member.entity';
import { UserRole } from '../../database/entities/user-role.entity';
import { Flat } from '../../database/entities/flat.entity';
import type { BusinessNotificationEvents } from '../../notifications/delivery/business-notification-events';

const input = (): CreateComplaintDto => Object.assign(new CreateComplaintDto(), {
  category: ComplaintCategory.FACILITY, subject: 'Broken clubhouse light', description: 'Entrance light needs repair.', priority: 'MEDIUM',
});

test('admin creates a ticket for a real resident, assignment advances status, resolution records history and scoped inbox', async () => {
  const f = fixture();
  const context = { organizationId: 'society-a', actorUserId: 'admin-a' };
  const ticket = await f.service.createForResident({ ...input(), resident_id: 'resident-a', flat_id: 'flat-a', priority: 'URGENT' }, context);
  assert.equal(ticket.status, 'OPEN');
  await assert.rejects(f.service.createForResident({ ...input(), resident_id: 'resident-a', flat_id: 'flat-b' }, context), ForbiddenException);
  const assigned = await f.service.assign(ticket.id, 'staff-a', context);
  assert.equal(assigned?.status, 'IN_PROGRESS');
  assert.equal(assigned?.assigned_to, 'staff-a');
  await f.service.assign(ticket.id, 'staff-a', context);
  assert.equal(f.inbox.length, 2);
  const resolved = await f.service.resolve(ticket.id, 'Fixed and checked', context);
  assert.equal(resolved?.status, 'RESOLVED');
  assert.equal(f.history.length, 2);
  assert.equal(f.inbox.length, 3);
  assert.equal(f.deliveries.length, 3);
  assert.ok(f.inbox.every(row => row.recipient_user_id === 'user-a' && row.organization_id === 'society-a'));
  await assert.rejects(f.service.assign(ticket.id, 'staff-a', context), BadRequestException);
});

test('resident form payload validates without a client-supplied flat or resident ID', async () => {
  assert.deepEqual(await validate(input()), []);
});

test('unsupported priority and missing descriptions still fail validation', async () => {
  const dto = Object.assign(input(), { priority: 'invalid priority', description: '' });
  const errors = await validate(dto);
  assert.ok(errors.some(error => error.property === 'priority'));
  assert.ok(errors.some(error => error.property === 'description'));
});

function fixture(hasFlat = true) {
  const saved: Complaint[] = [];
  const inbox: any[] = [], history: any[] = [], deliveries: any[] = [];
  const resident = { id: 'resident-a', user_id: 'user-a', organization_id: 'society-a', flat_id: hasFlat ? 'flat-a' : null, isActive: true };
  const source = { transaction: async (work: any) => work(source), getRepository: (entity: unknown) => {
    if (entity === Resident) return { findOne: async ({ where }: { where: { user_id?: string; organization_id: string }[] }) => where.some(row => row.user_id === 'user-a' && row.organization_id === 'society-a') ? resident : null, findOneBy: async (where: any) => Object.entries(where).every(([k,v]) => resident[k as keyof typeof resident] === v) ? resident : null };
    if (entity === Flat) return { findOneBy: async (where: any) => where.id === 'flat-a' && where.organization_id === 'society-a' ? { id: 'flat-a' } : null };
    if (entity === ComplaintPriorityConfig) return { findOneBy: async () => null, countBy: async () => 0 };
    if (entity === Complaint) return { findOne: async ({where}: any) => saved.find(r => r.id === where.id && r.organization_id === where.organization_id) ?? null, create: (row: Complaint) => row, save: async (row: Complaint) => { if (!saved.some(r => r.id === row.id)) saved.push(row); return row; } };
    if (entity === Notification) return { save: async (row: any) => { inbox.push(row); return row; } };
    if (entity === ComplaintStatusHistory) return { save: async (row: any) => { history.push(row); return row; } };
    if (entity === UserRole) return { findOne: async ({where}: any) => where.organization_id === 'society-a' && ['user-a','staff-a'].includes(where.userId) ? { role: { isActive: true, name: where.userId === 'user-a' ? 'RESIDENT' : 'GUARD' } } : null };
    if (entity === StaffMember) return { findOneBy: async () => null };
    throw new Error('Unexpected repository');
  } } as unknown as DataSource;
  return { saved, inbox, history, deliveries, service: new ComplaintService(source, { record: async () => undefined } as unknown as AuditService, { resident: async (...args: any[]) => { deliveries.push(args.slice(1)); } } as unknown as BusinessNotificationEvents) };
}

test('server derives canonical resident and flat identity from authenticated membership', async () => {
  const f = fixture();
  const ticket = await f.service.create(input(), 'user-a', { organizationId: 'society-a' });
  assert.equal(ticket.resident_id, 'resident-a');
  assert.equal(ticket.flat_id, 'flat-a');
  assert.equal(ticket.status, 'OPEN');
  assert.equal(f.saved.length, 1);
  assert.equal(f.inbox[0].recipient_user_id, 'user-a');
  assert.equal(f.inbox[0].data.complaintId, ticket.id);
  assert.equal(f.deliveries.length, 1);
});

test('supplied foreign resident or flat cannot change ticket ownership', async () => {
  for (const forged of [{ resident_id: 'resident-b' }, { flat_id: 'flat-b' }]) {
    const f = fixture();
    await assert.rejects(f.service.create({ ...input(), ...forged }, 'user-a', { organizationId: 'society-a' }), ForbiddenException);
    assert.equal(f.saved.length, 0);
  }
});

test('unassigned residents receive a clear error before a database insert', async () => {
  const f = fixture(false);
  await assert.rejects(f.service.create(input(), 'user-a', { organizationId: 'society-a' }), BadRequestException);
  assert.equal(f.saved.length, 0);
});
