import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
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
  const source = {
    getRepository: (entity: unknown) => {
      if (entity === Resident) return { findOneBy: async (where: { user_id: string; organization_id: string }) => where.user_id === 'resident-user' && where.organization_id === 'society-a' ? { id: 'resident-a', isActive: true } : null };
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
  return { source, service, passService, visits, passes, visitors };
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
