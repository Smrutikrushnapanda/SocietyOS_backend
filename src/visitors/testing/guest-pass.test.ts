import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuditService } from '../../audit/audit.service';
import type { OrganizationContextService } from '../../organization/organization-context.service';
import { VisitorVisitService } from '../visitor-visit.service';
import { VisitorPassService } from '../visitor-pass.service';
import { Resident } from '../../database/entities/resident.entity';
import { Visitor } from '../../database/entities/visitor.entity';
import { VisitorVisit } from '../../database/entities/visitor-visit.entity';
import { VisitorPass } from '../../database/entities/visitor-pass.entity';
import { VisitorApproval } from '../../database/entities/visitor-approval.entity';

const context = { organization_id: 'society-a', organizationId: 'society-a', isSuperAdmin: false, userId: 'resident-user' };

function fixture() {
  const visits: VisitorVisit[] = [];
  const passes: VisitorPass[] = [];
  const visitors: Visitor[] = [];
  const approvals: VisitorApproval[] = [];
  const audit = { record: async () => undefined } as unknown as AuditService;
  const organization = {} as OrganizationContextService;
  const host = {
    id: 'resident-a', name: 'Host Resident', isActive: true, organization_id: 'society-a',
    flat: { flat_identifier: '101', organization_id: 'society-a', building: { name: 'Tower A', organization_id: 'society-a' } },
  };
  const findHost = async (where: { user_id?: string; id?: string; organization_id: string }) =>
    where.organization_id === 'society-a' && (where.user_id === 'resident-user' || where.id === host.id) ? host : null;
  const source = {
    getRepository: (entity: unknown) => {
      if (entity === Resident) return { findOneBy: findHost, findOne: async ({ where }: { where: Parameters<typeof findHost>[0] }) => findHost(where) };
      const rows = entity === VisitorVisit ? visits : entity === VisitorPass ? passes : entity === VisitorApproval ? approvals : visitors;
      return {
        create: (value: unknown) => value,
        find: async () => rows,
        save: async (value: never) => { (rows as unknown[]).push(value); return value; },
        findOneBy: async () => rows[0] ?? null,
        findOne: async ({ where }: { where: { id?: string; organization_id: string; visitor_visit_id?: string } }) => rows.find(row =>
          row.organization_id === where.organization_id && (!where.id || row.id === where.id) &&
          (!where.visitor_visit_id || ('visitor_visit_id' in row && row.visitor_visit_id === where.visitor_visit_id))) ?? null,
      };
    },
  } as unknown as DataSource;
  Object.assign(source, { transaction: async (work: (manager: unknown) => Promise<unknown>) => work(source), query: async () => [] });
  const passService = new VisitorPassService(source, organization, audit);
  const service = new VisitorVisitService(source, organization, audit, passService);
  Object.assign(service, { sendVisitPassWhatsApp: async () => ({ success: true }) });
  return { source, service, passService, visits, passes, visitors, host, approvals };
}

for (const hours of [4, 24, 48, 168]) {
  test(`pre-approval saves selected ${hours}-hour expiry in the actual pass`, async () => {
    const f = fixture();
    const start = new Date(Date.now() + 60000);
    const end = new Date(start.getTime() + hours * 3600000);
    const visit = await f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000', expected_entry_time: start.toISOString(), validity_end: end.toISOString() }, 'resident-user', context);
    assert.equal(f.passes.length, 1);
    assert.equal(f.passes[0].visitor_visit_id, visit.id);
    assert.equal(f.passes[0].organization_id, context.organization_id);
    assert.equal(f.passes[0].validity_start.getTime(), start.getTime());
    assert.equal(f.passes[0].validity_end.getTime(), end.getTime());
    await f.passService.ensureVisitorPassForVisit(visit.id, context);
    assert.equal(f.passes.length, 1);
    assert.equal(f.passes[0].validity_end.getTime(), end.getTime());
  });
}

test('legacy pre-approval keeps the existing default 24-hour validity', async () => {
  const f = fixture();
  await f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000' }, 'resident-user', context);
  assert.equal(f.passes[0].validity_end.getTime() - f.passes[0].validity_start.getTime(), 24 * 3600000);
});

test('manual guard verification enforces the wait and current IST visit date without checking in', async () => {
  const f = fixture();
  const now = new Date();
  const visit = {
    id: 'walk-in-1', organization_id: context.organization_id, visitor_id: 'visitor-1',
    host_resident_id: f.host.id, visit_status: 'PENDING', createdAt: now, expected_entry_time: now, actual_entry_time: null,
  } as VisitorVisit;
  f.visits.push(visit);
  const manualVerification = { visit_status: 'CONFIRMED', manual_verified: true };
  const guardContext = { ...context, userId: 'guard-user' };
  await assert.rejects(f.service.update(visit.id, manualVerification, guardContext), ConflictException);
  visit.createdAt = new Date(now.getTime() - 660000);
  visit.expected_entry_time = new Date(now.getTime() - 86400000);
  await assert.rejects(f.service.update(visit.id, manualVerification, guardContext), ConflictException);
  visit.expected_entry_time = now;
  const approval = {
    id: 'approval-1', organization_id: context.organization_id, visitor_visit_id: visit.id,
    approval_status: 'REJECTED',
  } as VisitorApproval;
  f.approvals.push(approval);
  await assert.rejects(f.service.update(visit.id, manualVerification, guardContext), ConflictException);
  approval.approval_status = 'PENDING';
  const confirmed = await f.service.update(visit.id, manualVerification, guardContext);
  assert.equal(confirmed.visit_status, 'CONFIRMED');
  assert.equal(confirmed.actual_entry_time, null);
  assert.equal(approval.approval_status, 'APPROVED');
  assert.equal(approval.approver_id, 'guard-user');
  await assert.rejects(f.service.update(visit.id, manualVerification, guardContext), ConflictException);
});

test('checkout records completion once and does not permit a never-entered visitor to exit', async () => {
  const f = fixture();
  const visit = { id: 'exit-1', organization_id: context.organization_id, visitor_id: 'visitor-1', host_resident_id: f.host.id, visit_status: 'PENDING', createdAt: new Date(), actual_entry_time: null } as VisitorVisit;
  f.visits.push(visit);
  await assert.rejects(f.service.update(visit.id, { visit_status: 'COMPLETED' }, context), ConflictException);
  await assert.rejects(f.service.update(visit.id, { visit_status: 'CONFIRMED' }, context), ConflictException);
  visit.visit_status = 'CONFIRMED';
  visit.actual_entry_time = new Date(Date.now() - 60000);
  const exited = await f.service.update(visit.id, { visit_status: 'COMPLETED' }, context);
  assert.equal(exited.visit_status, 'COMPLETED');
  assert.ok(exited.updatedAt > visit.actual_entry_time);
  const time = exited.updatedAt;
  assert.equal((await f.service.update(visit.id, { visit_status: 'COMPLETED' }, context)).updatedAt, time);
  await assert.rejects(f.service.update(visit.id, { visit_status: 'CONFIRMED' }, context), ConflictException);
});

test('expired or reversed range fails before creating visitor, visit or pass', async () => {
  for (const validity_end of [new Date(Date.now() - 60000).toISOString(), new Date(Date.now() + 30000).toISOString(), 'invalid']) {
    const f = fixture();
    await assert.rejects(f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000', expected_entry_time: new Date(Date.now() + 60000).toISOString(), validity_end }, 'resident-user', context), BadRequestException);
    assert.equal(f.visitors.length + f.visits.length + f.passes.length, 0);
  }
});

test('supplied society without resident membership cannot create a pass', async () => {
  const f = fixture();
  await assert.rejects(f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000' }, 'resident-user', { ...context, organizationId: 'society-b', organization_id: 'society-b' }), NotFoundException);
  assert.equal(f.visits.length + f.passes.length, 0);
});

test('resident plate is saved with the visit and scanner returns scoped building and plate', async () => {
  const f = fixture();
  const visit = await f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000', vehicle_plate: 'od-02-ab-1234' }, 'resident-user', context);
  assert.equal(visit.vehicle_plate, 'OD02AB1234');
  const scanned = await f.service.validatePass(f.passes[0].id, context);
  assert.equal(scanned.flat, '101');
  assert.equal(scanned.building, 'Tower A');
  assert.equal(scanned.vehiclePlate, 'OD02AB1234');
  f.host.flat.building.organization_id = 'society-b';
  assert.equal((await f.service.validatePass(f.passes[0].id, context)).building, null);
});

test('guard may override or clear a resident plate only during authorized check-in', async () => {
  for (const plate of ['OD-05-CD-6789', null]) {
    const f = fixture();
    const visit = await f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000', vehicle_plate: 'OD02AB1234' }, 'resident-user', context);
    await assert.rejects(f.service.update(visit.id, { vehicle_plate: 'OD05CD6789' }, context), BadRequestException);
    await assert.rejects(f.service.update(visit.id, { check_in: true, pass_token: f.passes[0].id, vehicle_plate: 'invalid' }, context), BadRequestException);
    assert.equal(visit.vehicle_plate, 'OD02AB1234');
    assert.ok(!visit.actual_entry_time);
    const checkedIn = await f.service.update(visit.id, { check_in: true, pass_token: f.passes[0].id, vehicle_plate: plate }, context);
    assert.equal(checkedIn.vehicle_plate, plate ? 'OD05CD6789' : null);
    assert.ok(checkedIn.actual_entry_time);
  }
});

test('optional missing plate stays null and invalid resident plate creates no records', async () => {
  const f = fixture();
  await assert.rejects(f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000', vehicle_plate: 'invalid' }, 'resident-user', context), BadRequestException);
  assert.equal(f.visits.length + f.visitors.length + f.passes.length, 0);
  const visit = await f.service.preApproveVisit({ name: 'Guest', mobile: '9000000000' }, 'resident-user', context);
  assert.equal(visit.vehicle_plate, null);
  assert.equal((await f.service.validatePass(f.passes[0].id, context)).vehiclePlate, null);
});

test('home preview scopes visit and pass, then filters status/date before pagination', async () => {
  const f = fixture();
  const operations: { name: string; args: unknown[] }[] = [];
  const builder: Record<string, (...args: unknown[]) => unknown> = {};
  for (const name of ['where', 'andWhere', 'leftJoinAndSelect', 'leftJoinAndMapOne', 'orderBy', 'addOrderBy', 'skip', 'take']) {
    builder[name] = (...args) => { operations.push({ name, args }); return builder; };
  }
  builder.getManyAndCount = async () => [[], 0];
  const repository = f.source.getRepository.bind(f.source);
  Object.assign(f.source, { getRepository: (entity: unknown) => entity === VisitorVisit ? { createQueryBuilder: () => builder } : repository(entity as never) });
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
  await f.service.findMyPage('resident-user', context, { tab: 'gate-approvals', dayStart, dayEnd, page: 1, limit: 2 });
  const clauses = operations.filter(operation => ['where', 'andWhere', 'leftJoinAndMapOne'].includes(operation.name));
  assert.ok(clauses.some(operation => String(operation.args[0]).includes('record.organization_id = :organizationId')));
  assert.ok(clauses.some(operation => String(operation.args[0]).includes('record.host_resident_id = :residentId')));
  assert.ok(operations.some(operation => operation.name === 'leftJoinAndMapOne' && String(operation.args[3]).includes('pass.visitor_visit_id = record.id AND pass.organization_id = record.organization_id')));
  assert.ok(clauses.some(operation => String(operation.args[0]).includes('record.actual_entry_time IS NULL')));
  assert.ok(clauses.some(operation => String(operation.args[0]).includes('pass.validity_end > :now')));
  assert.ok(clauses.some(operation => String(operation.args[0]).includes('COALESCE(record.expected_entry_time, record.createdAt) >= :dayStart')));
  assert.ok(operations.findIndex(operation => operation.name === 'take') > operations.findLastIndex(operation => operation.name === 'andWhere'));
});
