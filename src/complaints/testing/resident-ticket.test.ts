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

const input = (): CreateComplaintDto => Object.assign(new CreateComplaintDto(), {
  category: ComplaintCategory.FACILITY, subject: 'Broken clubhouse light', description: 'Entrance light needs repair.', priority: 'MEDIUM',
});

test('resident form payload validates without a client-supplied flat or resident ID', async () => {
  assert.deepEqual(await validate(input()), []);
});

test('unsupported priority and missing descriptions still fail validation', async () => {
  const dto = Object.assign(input(), { priority: 'URGENT', description: '' });
  const errors = await validate(dto);
  assert.ok(errors.some(error => error.property === 'priority'));
  assert.ok(errors.some(error => error.property === 'description'));
});

function fixture(hasFlat = true) {
  const saved: Complaint[] = [];
  const source = { getRepository: (entity: unknown) => {
    if (entity === Resident) return { findOne: async ({ where }: { where: { user_id?: string; organization_id: string }[] }) => where.some(row => row.user_id === 'user-a' && row.organization_id === 'society-a')
      ? { id: 'resident-a', user_id: 'user-a', organization_id: 'society-a', flat_id: hasFlat ? 'flat-a' : null } : null };
    if (entity === Complaint) return { create: (row: Complaint) => row, save: async (row: Complaint) => { saved.push(row); return row; } };
    throw new Error('Unexpected repository');
  } } as unknown as DataSource;
  return { saved, service: new ComplaintService(source, { record: async () => undefined } as unknown as AuditService) };
}

test('server derives canonical resident and flat identity from authenticated membership', async () => {
  const f = fixture();
  const ticket = await f.service.create(input(), 'user-a', { organizationId: 'society-a' });
  assert.equal(ticket.resident_id, 'resident-a');
  assert.equal(ticket.flat_id, 'flat-a');
  assert.equal(ticket.status, 'OPEN');
  assert.equal(f.saved.length, 1);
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
