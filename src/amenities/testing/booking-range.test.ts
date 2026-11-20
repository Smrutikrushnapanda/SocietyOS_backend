import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { validate } from 'class-validator';
import { AmenitiesService } from '../amenities.service';
import { amenityBookingDates } from '../amenity-booking.policy';
import { CreateAmenityBookingRangeDto } from '../dto/amenity-booking.dto';
import { Amenity } from '../../database/entities/amenity.entity';
import { AmenityBooking } from '../../database/entities/amenity-booking.entity';
import { Resident } from '../../database/entities/resident.entity';
import { Flat } from '../../database/entities/flat.entity';

const start = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const day = (offset: number) => new Date(Date.parse(`${start}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
const context = { organizationId: 'society-a' };
const input = (days: number) => ({ amenity_id: 'amenity-a', amenity: 'Fitness Centre', date_from: start, date_to: day(days - 1), slot: '06:00 - 07:00', guests: 1 });

function fixture() {
  const amenity = { id: 'amenity-a', organization_id: 'society-a', name: 'Fitness Centre', capacity: 20, open_time: '06:00', close_time: '22:00', slot_duration: '60 mins', status: 'Active', price: 100 };
  const resident = { id: 'resident-a', user_id: 'user-a', organization_id: 'society-a', isActive: true, name: 'Real Resident', flat_id: 'flat-a' };
  const flat = { id: 'flat-a', organization_id: 'society-a', flat_identifier: 'A-101' };
  const bookings: Partial<AmenityBooking>[] = [];
  const state = { failAfter: Infinity, lockRequested: false, transactions: 0 };
  const matches = (record: Record<string, unknown>, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => {
    if (typeof value === 'object' && value !== null && 'value' in value) return (value.value as unknown[]).includes(record[key]);
    return record[key] === value;
  });
  const manager = {
    getRepository: (entity: unknown) => {
      if (entity === AmenityBooking) return {
        find: async ({ where }: { where: Record<string, unknown> }) => bookings.filter(booking => matches(booking, where)),
        create: (booking: Partial<AmenityBooking>) => booking,
        save: async (rows: Partial<AmenityBooking>[]) => {
          for (const [index, row] of rows.entries()) {
            bookings.push(row);
            if (index + 1 >= state.failAfter) throw new Error('Injected persistence failure');
          }
          return rows;
        },
      };
      const row = entity === Amenity ? amenity : entity === Resident ? resident : entity === Flat ? flat : null;
      return { findOne: async ({ where, lock }: { where: Record<string, unknown>; lock?: { mode: string } }) => {
        if (entity === Amenity) state.lockRequested = lock?.mode === 'pessimistic_write';
        return row && matches(row, where) ? row : null;
      } };
    },
  };
  const source = { transaction: async (work: (manager: unknown) => Promise<unknown>) => {
    state.transactions++;
    const snapshot = [...bookings];
    try { return await work(manager); }
    catch (error) { bookings.splice(0, bookings.length, ...snapshot); throw error; }
  } } as unknown as DataSource;
  return { service: new AmenitiesService(source), bookings, amenity, state };
}

for (const days of [1, 3, 30, 31, 62]) {
  test(`${days}-day request persists one correctly scoped booking per day`, async () => {
    const f = fixture();
    const result = await f.service.createBookingRange(input(days), context, 'user-a', true);
    assert.equal(result.length, days);
    assert.equal(new Set(result.map(booking => booking.id)).size, days);
    assert.deepEqual(result.map(booking => booking.date), amenityBookingDates(start, day(days - 1)));
    assert.ok(result.every(booking => booking.resident_id === 'resident-a' && booking.organization_id === 'society-a' && booking.flat === 'A-101' && booking.status === 'Pending' && booking.amount === 100));
    assert.equal(f.state.lockRequested, true);
    assert.equal(f.state.transactions, 1);
  });
}

test('one middle-date conflict rejects the entire request before any new save', async () => {
  const f = fixture();
  f.bookings.push({ id: 'existing', organization_id: 'society-a', amenity_id: 'amenity-a', date: day(12), slot: '06:30 - 07:30', status: 'Approved' });
  await assert.rejects(f.service.createBookingRange(input(30), context, 'user-a', true), error => error instanceof ConflictException && error.message.includes(day(12)));
  assert.equal(f.bookings.length, 1);
});

test('a partial database save rolls back all days', async () => {
  const f = fixture();
  f.state.failAfter = 2;
  await assert.rejects(f.service.createBookingRange(input(7), context, 'user-a', true), /Injected persistence failure/);
  assert.deepEqual(f.bookings, []);
});

test('pending bookings conflict; cancelled bookings and adjacent slots do not', async () => {
  const f = fixture();
  f.bookings.push({ id: 'pending', organization_id: 'society-a', amenity_id: 'amenity-a', date: day(1), slot: '06:00 - 07:00', status: 'Pending' });
  await assert.rejects(f.service.createBookingRange(input(3), context, 'user-a', true), ConflictException);
  f.bookings[0].status = 'Cancelled';
  f.bookings.push({ id: 'adjacent', organization_id: 'society-a', amenity_id: 'amenity-a', date: day(1), slot: '07:00 - 08:00', status: 'Approved' });
  assert.equal((await f.service.createBookingRange(input(3), context, 'user-a', true)).length, 3);
});

test('foreign society, foreign resident and foreign amenity are rejected', async () => {
  const f = fixture();
  await assert.rejects(f.service.createBookingRange(input(3), { organizationId: 'society-b' }, 'user-a', true), ForbiddenException);
  await assert.rejects(f.service.createBookingRange({ ...input(3), resident_id: 'resident-b' }, context, 'user-a', true), ForbiddenException);
  await assert.rejects(f.service.createBookingRange({ ...input(3), amenity_id: 'amenity-b' }, context, 'user-a', true), NotFoundException);
  assert.deepEqual(f.bookings, []);
});

test('invalid, reversed, oversized and past ranges create nothing', async () => {
  const f = fixture();
  for (const [date_from, date_to] of [['2026-02-30', '2026-03-02'], [day(1), start], [start, day(62)], ['2020-01-01', '2020-01-31']]) {
    await assert.rejects(f.service.createBookingRange({ ...input(3), date_from, date_to }, context, 'user-a', true), BadRequestException);
  }
  assert.deepEqual(f.bookings, []);
});

test('capacity, maintenance and opening-hour rules apply to the full range', async () => {
  const f = fixture();
  await assert.rejects(f.service.createBookingRange({ ...input(3), guests: 21 }, context, 'user-a', true), BadRequestException);
  await assert.rejects(f.service.createBookingRange({ ...input(3), slot: '05:00 - 06:00' }, context, 'user-a', true), BadRequestException);
  f.amenity.status = 'Closed (Maintenance)';
  await assert.rejects(f.service.createBookingRange(input(3), context, 'user-a', true), BadRequestException);
  assert.deepEqual(f.bookings, []);
});

test('single-day API retains its existing object response', async () => {
  const f = fixture();
  const booking = await f.service.createBooking({ ...input(1), date: start }, context, 'user-a', true);
  assert.equal(booking.date, start);
  assert.equal(Array.isArray(booking), false);
});

test('range DTO inherits all existing booking validation', async () => {
  const dto = Object.assign(new CreateAmenityBookingRangeDto(), { date_from: start, date_to: day(1), guests: 0 });
  const errors = await validate(dto);
  for (const property of ['amenity', 'slot', 'guests']) assert.ok(errors.some(error => error.property === property));
});

test('date expansion crosses leap-day, month and year boundaries without duplicates', () => {
  assert.deepEqual(amenityBookingDates('2028-02-28', '2028-03-01'), ['2028-02-28', '2028-02-29', '2028-03-01']);
  assert.deepEqual(amenityBookingDates('2026-12-31', '2027-01-01'), ['2026-12-31', '2027-01-01']);
});
