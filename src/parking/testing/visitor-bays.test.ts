import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { OrganizationContext } from '../../organization/organization-context.service';
import { ParkingService } from '../parking.service';

const context = { organizationId: 'society-1', isSuperAdmin: false } as OrganizationContext;

test('visitor parking lists only unassigned bays within the active society', async () => {
  let query: any;
  const service = new ParkingService({ getRepository: () => ({
    find: async (options: unknown) => { query = options; return []; },
  }) } as unknown as DataSource);
  await service.findVisitorBays(context);
  assert.equal(query.where.organization_id, 'society-1');
  for (const key of ['flat_id', 'resident_id', 'vehicle_id']) assert.equal(query.where[key].type, 'isNull');
  assert.equal(query.select.visitor_vehicle_plate, true);
  assert.equal(query.relations, undefined);
});

test('visitor occupancy is an atomic scoped update and normalizes the plate', async () => {
  let criteria: any, values: any;
  const service = new ParkingService({ getRepository: () => ({
    update: async (where: unknown, update: unknown) => { criteria = where; values = update; return { affected: 1 }; },
  }) } as unknown as DataSource);
  assert.deepEqual(await service.occupyVisitorBay('bay-1', 'od 02 ab 1234', context), {
    id: 'bay-1', status: 'OCCUPIED', visitor_vehicle_plate: 'OD02AB1234',
  });
  assert.equal(criteria.id, 'bay-1');
  assert.equal(criteria.organization_id, 'society-1');
  assert.equal(criteria.status, 'AVAILABLE');
  assert.equal(criteria.visitor_vehicle_plate.type, 'isNull');
  assert.equal(values.visitor_vehicle_plate, 'OD02AB1234');
  assert.deepEqual(await service.releaseVisitorBay('bay-1', 'OD02AB1234', context), {
    id: 'bay-1', status: 'AVAILABLE', visitor_vehicle_plate: null,
  });
  assert.equal(criteria.status, 'OCCUPIED');
  assert.equal(criteria.visitor_vehicle_plate, 'OD02AB1234');
});

test('stale bays, duplicate plates and invalid registrations cannot claim occupancy', async () => {
  let updates = 0;
  const service = new ParkingService({ getRepository: () => ({
    update: async () => { updates++; return { affected: 0 }; },
  }) } as unknown as DataSource);
  await assert.rejects(service.occupyVisitorBay('bay-1', 'not a plate', context), BadRequestException);
  assert.equal(updates, 0);
  await assert.rejects(service.occupyVisitorBay('bay-1', 'OD02AB1234', context), ConflictException);
  await assert.rejects(service.releaseVisitorBay('bay-1', 'OD02AB1234', context), ConflictException);
  const duplicate = new ParkingService({ getRepository: () => ({
    update: async () => { throw { code: '23505' }; },
  }) } as unknown as DataSource);
  await assert.rejects(duplicate.occupyVisitorBay('bay-2', 'OD02AB1234', context), ConflictException);
});