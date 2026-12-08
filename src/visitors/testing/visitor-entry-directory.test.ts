import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { DataSource } from 'typeorm';
import { VisitorService } from '../visitor.service';
import { VisitorController } from '../visitor.controller';
import { Building } from '../../database/entities/building.entity';
import { Flat } from '../../database/entities/flat.entity';
import { Resident } from '../../database/entities/resident.entity';
import { REQUIRED_PERMISSION_KEY } from '../../authorization/require-permission.decorator';
import { PermissionGuard } from '../../authorization/permission.guard';
import { AuthGuard } from '../../auth/guards/auth.guard';
import { OrganizationGuard } from '../../organization/organization.guard';

const organizationId = 'org-a';
const buildings = [{ id: 'b1', name: 'Tower A', code: 'A' }];
const flats = [
  { id: 'f1', building_id: 'b1', flat_identifier: '101', flat_type: '2 BHK' },
  { id: 'f2', building_id: 'b1', flat_identifier: '102' },
  { id: 'f3', building_id: 'b1', flat_identifier: '103' },
  { id: 'f4', building_id: 'inactive-building', flat_identifier: '104' },
];
const residents = [
  { id: 'r1', flat_id: 'f1', is_primary: false },
  { id: 'r2', flat_id: 'f1', is_primary: true },
  { id: 'r3', flat_id: 'f2', is_primary: false },
  { id: 'r4', flat_id: 'f2', is_primary: false },
  { id: 'r5', flat_id: 'f3', is_primary: false },
];
function fixture() {
  const calls: Array<{ entity: unknown; options: any }> = [];
  const db = { getRepository: (entity: unknown) => ({
    find: async (options: any) => {
      calls.push({ entity, options });
      if (entity === Building) return buildings;
      if (entity === Flat) return flats;
      if (entity === Resident) return residents;
      throw new Error('Unexpected repository');
    },
  }) };
  const service = new VisitorService(db as unknown as DataSource, {} as any, {} as any);
  return { service, calls };
}

test('visitor-entry directory uses the authoritative organization, active records and narrow fields', async () => {
  const { service, calls } = fixture();
  const result = await service.getEntryDirectory({ organization_id: organizationId });
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.options.where, { organization_id: organizationId, isActive: true });
  }
  assert.deepEqual(calls.find(call => call.entity === Resident)?.options.select, { id: true, flat_id: true, is_primary: true });
  assert.deepEqual(result.buildings, buildings);
  assert.deepEqual(result.flats.map(flat => [flat.id, flat.host_resident_id]), [
    ['f1', 'r2'], ['f2', null], ['f3', 'r5'],
  ]);
  assert.deepEqual(result.flats[0], { ...flats[0], host_resident_id: 'r2' });
});
test('visitor-entry directory fails closed without an explicit authorized society', async () => {
  const { service, calls } = fixture();
  await assert.rejects(service.getEntryDirectory({}), ForbiddenException);
  await assert.rejects(service.getEntryDirectory({ isSuperAdmin: true, organization_id: organizationId }), ForbiddenException);
  assert.equal(calls.length, 0);
});
test('visitor-entry directory uses the explicit super-admin target', async () => {
  const { service, calls } = fixture();
  await service.getEntryDirectory({ isSuperAdmin: true, organization_id: 'ignored', targetOrganizationId: organizationId });
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.options.where, { organization_id: organizationId, isActive: true });
  }
});
test('visitor-entry directory retains authentication, organization and permission guards', () => {
  assert.deepEqual(Reflect.getMetadata(GUARDS_METADATA, VisitorController), [AuthGuard, OrganizationGuard, PermissionGuard]);
  assert.equal(Reflect.getMetadata(REQUIRED_PERMISSION_KEY, VisitorController.prototype.getEntryDirectory), 'visitor:manage');
});
