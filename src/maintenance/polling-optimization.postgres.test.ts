import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { DataSource } from 'typeorm';
import { ENTITY_LIST } from '../database/data-source';
import { NotificationDelivery } from '../database/entities/notification-delivery.entity';
import { PostgresDeliveryStore } from '../notifications/delivery/delivery.store';
import { DeliveryError, DeliveryState, DELIVERY_MAX_ATTEMPTS } from '../notifications/delivery/delivery.policy';
import { NotificationCategory } from '../notifications/notification-preferences.policy';
import { MaintenanceAccrualService } from './maintenance-accrual.service';
import type { WhatsAppEventsService } from '../whatsapp/whatsapp-events.service';

const socket = process.env.SOCIETYOS_POLLING_TEST_SOCKET;
test('Phase 3 empty queue and calendar-based accrual in disposable PostgreSQL', { skip: !socket }, async suite => {
  assert.ok(socket?.startsWith('/private/tmp/societyos-phase3-') || socket?.startsWith('/tmp/societyos-phase3-'));
  const source = new DataSource({ type: 'postgres', host: socket, port: 55443, username: userInfo().username, database: 'postgres', entities: ENTITY_LIST, synchronize: false, logging: false });
  await source.initialize();
  suite.after(async () => { if (source.isInitialized) await source.destroy(); });
  const schema = `phase3_${randomUUID().replaceAll('-', '')}`;
  await source.query(`CREATE SCHEMA "${schema}"`);
  await source.destroy();
  source.setOptions({ schema, extra: { options: `-c search_path=${schema}` } });
  await source.initialize();
  const metadata = source.getMetadata(NotificationDelivery);
  const definitions = metadata.columns.map(column => {
    const type = source.driver.normalizeType(column);
    const fallback = source.driver.normalizeDefault(column);
    return `"${column.databaseName}" ${type}${column.isArray ? '[]' : ''}${column.isNullable ? '' : ' NOT NULL'}${fallback === undefined ? '' : ` DEFAULT ${fallback}`}`;
  });
  await source.query(`CREATE TABLE notification_deliveries (${definitions.join(', ')}, PRIMARY KEY (id))`);
  await source.query(`CREATE TABLE maintenance_dues (
    id uuid PRIMARY KEY, organization_id uuid NOT NULL, flat_id uuid NOT NULL,
    status varchar NOT NULL, due_date date NOT NULL, calculated_amount numeric NOT NULL,
    late_charge numeric NOT NULL, late_charge_waived numeric NOT NULL DEFAULT 0,
    late_charge_policy jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  const queries: string[] = [];
  suite.mock.method(source.logger, 'logQuery', (query: string) => { queries.push(query); });

  await suite.test('empty/irrelevant queue reads once; due and expired lease work retains correct state and locking', async () => {
    const store = new PostgresDeliveryStore(source, undefined, 'PUSH', [NotificationCategory.COMPLAINT]);
    const repo = source.getRepository(NotificationDelivery);
    const org = randomUUID();
    const add = async (patch: Partial<NotificationDelivery>) => repo.save({
      id: randomUUID(), organization_id: org, recipient_user_id: randomUUID(), reference_id: randomUUID(),
      idempotency_key: randomUUID(), category: NotificationCategory.COMPLAINT, channel: 'PUSH',
      state: DeliveryState.PENDING, next_attempt_at: new Date(Date.now() - 60000), ...patch,
    });
    queries.length = 0;
    assert.equal(await store.claim(), null);
    assert.equal(queries.length, 1, 'an entirely empty table still produces one probe');
    await add({ next_attempt_at: new Date(Date.now() + 600000) });
    await add({ channel: 'WHATSAPP' });
    await add({ category: NotificationCategory.POLL });
    await add({ state: DeliveryState.PROCESSING, lease_id: randomUUID(), lease_until: new Date(Date.now() + 600000) });
    queries.length = 0;
    assert.equal(await store.claim(), null);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /SELECT/i);
    const exhausted = await add({ state: DeliveryState.PROCESSING, attempt_count: DELIVERY_MAX_ATTEMPTS, lease_id: randomUUID(), lease_until: new Date(Date.now() - 60000) });
    const recoverable = await add({ state: DeliveryState.PROCESSING, attempt_count: 1, lease_id: randomUUID(), lease_until: new Date(Date.now() - 60000) });
    assert.equal(await store.claim(), null);
    const dead = await repo.findOneByOrFail({ id: exhausted.id });
    assert.equal(dead.state, DeliveryState.PERMANENT_FAILURE);
    assert.equal(dead.error_code, DeliveryError.LEASE_EXPIRED);
    const retry = await repo.findOneByOrFail({ id: recoverable.id });
    assert.equal(retry.state, DeliveryState.RETRY_WAIT);
    assert.ok(retry.next_attempt_at > new Date());
    const first = await add({}); const second = await add({});
    queries.length = 0;
    const results = await Promise.all([store.claim(), store.claim(), store.claim()]);
    assert.deepEqual(results.flatMap(row => row ? [row.id] : []).sort(), [first.id, second.id].sort());
    assert.ok(results.filter(Boolean).every(row => row?.state === DeliveryState.PROCESSING && row.attempt_count === 1));
    assert.ok(queries.every(sql => !/CASE WHEN "attempt_count"/.test(sql)), 'ready-only claims skip the expired-lease recovery UPDATE');
  });

  await suite.test('unchanged, future and exempt dues avoid update calls; newly due and daily accrual still work', async () => {
    const dailyOrg = randomUUID(), onceOrg = randomUUID(), pendingOrg = randomUUID(), unrelatedOrg = randomUUID();
    const now = new Date('2026-12-16T10:00:00+05:30');
    const policy = { type: 'FIXED', value: 10, graceDays: 0, frequency: 'ONCE', start: 'FIRST_DAY', autoAccrue: true };
    const add = async (org: string, status: string, due: string, charge: number, overrides = {}) => {
      const id = randomUUID();
      await source.query('INSERT INTO maintenance_dues (id, organization_id, flat_id, status, due_date, calculated_amount, late_charge, late_charge_policy) VALUES ($1,$2,$3,$4,$5,1000,$6,$7)',
        [id, org, randomUUID(), status, due, charge, JSON.stringify({ ...policy, ...overrides })]);
      return id;
    };
    const daily = await add(dailyOrg, 'OVERDUE', '2026-12-14', 10, { frequency: 'DAILY' });
    const once = await add(onceOrg, 'OVERDUE', '2026-12-14', 10);
    const pending = await add(pendingOrg, 'PENDING', '2026-12-15', 0);
    const future = await add(unrelatedOrg, 'PENDING', '2027-01-01', 0);
    const exempt = await add(unrelatedOrg, 'PENDING', '2026-12-01', 0, { exempt: true });
    const manual = await add(unrelatedOrg, 'PENDING', '2026-12-01', 0, { autoAccrue: false });
    const sent: string[] = [];
    const service = new MaintenanceAccrualService(source, { flat: async (organization: string) => { sent.push(organization); } } as unknown as WhatsAppEventsService);
    const run = (date: Date) => (service as unknown as { refreshAll(now: Date): Promise<void> }).refreshAll(date);
    const updates = () => queries.filter(sql => /UPDATE maintenance_dues d SET/.test(sql)).length;
    queries.length = 0;
    await run(now);
    assert.equal(updates(), 2, 'only societies with eligible changes execute scoped updates');
    assert.deepEqual(sent, [pendingOrg]);
    const rows: { id: string; status: string; late_charge: string }[] = await source.query('SELECT id, status, late_charge FROM maintenance_dues');
    const row = (id: string) => rows.find(r => r.id === id)!;
    assert.equal(Number(row(daily).late_charge), 20);
    assert.equal(Number(row(once).late_charge), 10);
    assert.equal(row(pending).status, 'OVERDUE');
    for (const id of [future, exempt, manual]) assert.equal(row(id).status, 'PENDING');
    queries.length = 0;
    await run(now);
    assert.equal(updates(), 0);
    assert.equal(queries.length, 1, 'steady-state scheduled discovery performs one read');
    queries.length = 0;
    await run(new Date('2026-12-17T00:00:00+05:30'));
    assert.equal(updates(), 1, 'a new Asia/Kolkata day accrues daily charges');
    assert.equal(Number((await source.query('SELECT late_charge FROM maintenance_dues WHERE id = $1', [daily]))[0].late_charge), 30);
    assert.deepEqual(sent, [pendingOrg]);
    // An old invalid policy must not block another society's next-day charge.
    const invalidOrg = randomUUID();
    await add(invalidOrg, 'OVERDUE', '2026-12-15', 0, { value: 'invalid', frequency: 'DAILY' });
    await run(new Date('2026-12-18T00:00:00+05:30'));
    assert.equal(Number((await source.query('SELECT late_charge FROM maintenance_dues WHERE id = $1', [daily]))[0].late_charge), 40);
  });
});