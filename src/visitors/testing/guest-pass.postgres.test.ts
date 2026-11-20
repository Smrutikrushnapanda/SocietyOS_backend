import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { DataSource } from 'typeorm';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ENTITY_LIST } from '../../database/data-source';
import { VisitorVisitService } from '../visitor-visit.service';
import { VisitorPassService } from '../visitor-pass.service';
import { VisitorApprovalService } from '../visitor-approval.service';
import { VisitorVisitController } from '../visitor-visit.controller';
import { OrganizationContextService } from '../../organization/organization-context.service';
import { AuthorizationService } from '../../authorization/authorization.service';
import { AuthService } from '../../auth/auth.service';
import { AuditService } from '../../audit/audit.service';
import { Visitor } from '../../database/entities/visitor.entity';
import { VisitorVisit } from '../../database/entities/visitor-visit.entity';
import { VisitorPass } from '../../database/entities/visitor-pass.entity';
import { VisitorApproval } from '../../database/entities/visitor-approval.entity';
import { Organization } from '../../database/entities/organization.entity';
import { Resident } from '../../database/entities/resident.entity';
import { Flat } from '../../database/entities/flat.entity';
import { User } from '../../database/entities/user.entity';
import { Role } from '../../database/entities/role.entity';
import { UserRole } from '../../database/entities/user-role.entity';
import { Permission } from '../../database/entities/permission.entity';
import { RolePermission } from '../../database/entities/role-permission.entity';
import { BusinessNotificationEvents } from '../../notifications/delivery/business-notification-events';
import { WhatsAppService } from '../../whatsapp/whatsapp.service';
import { WahaWhatsAppProvider } from '../../whatsapp/providers/waha-whatsapp.provider';

const socket = process.env.SOCIETYOS_QR_TEST_SOCKET;
test('guest pass HTTP workflow against disposable PostgreSQL', { skip: !socket }, async suite => {
  assert.ok(socket === '/private/tmp' || socket?.startsWith('/private/tmp/'), 'Only an explicitly supplied disposable /private/tmp socket is accepted');
  const source = new DataSource({ type: 'postgres', host: socket, port: 55439, username: process.env.USER, database: 'postgres', entities: ENTITY_LIST, synchronize: false, logging: false });
  await source.initialize();
  const schema = `qr_test_${randomUUID().replaceAll('-', '')}`;
  // Dedicated database is disposable; search_path applies across every pooled connection.
  await source.query(`CREATE SCHEMA "${schema}"`);
  await source.destroy();
  source.setOptions({ schema, extra: { options: `-c search_path=${schema}`, application_name: 'societyos-qr-tests' } });
  await source.initialize();
  const jwt = new JwtService();
  const oldSecret = process.env.JWT_ACCESS_TOKEN_SECRET;
  process.env.JWT_ACCESS_TOKEN_SECRET = randomUUID();
  const orgA = randomUUID(), orgB = randomUUID(), residentUser = randomUUID(), guardUser = randomUUID(), otherGuard = randomUUID(), noPermUser = randomUUID(), superUser = randomUUID();
  const sessions = new Map<string, string>();
  const audit = { record: async () => undefined } as unknown as AuditService;
  const organization = new OrganizationContextService(source);
  const authorization = new AuthorizationService(source);
  const passes = new VisitorPassService(source, organization, audit);
  let arrivalCalls = 0, liveCalls = 0, whatsappCalls = 0;
  const notificationEvents = { resident: async () => { arrivalCalls++; } } as unknown as BusinessNotificationEvents;
  let settings = { isEnabled: true, notifyVisitor: true };
  let sentImage = '', caption = '';
  const whatsapp = {
    getOrgSettings: async () => settings,
    getProvider: () => ({ sendImage: async (_phone: string, image: string, text: string) => { sentImage = image; caption = text; return { success: true, messageId: 'accepted' }; } }),
  } as unknown as WhatsAppService;
  const visits = new VisitorVisitService(source, organization, audit, passes, whatsapp, notificationEvents,
    { publish: (_visit: unknown, event: string) => { if (event === 'visit.arrived') liveCalls++; } } as never,
    { resident: async () => { whatsappCalls++; } } as never);
  const auth = { validateAccessSession: async (sid: string, user: string) => { if (sessions.get(sid) !== user) throw new Error('Session not active'); } };
  @Module({ controllers: [VisitorVisitController], providers: [
    { provide: VisitorVisitService, useValue: visits }, { provide: OrganizationContextService, useValue: organization },
    { provide: AuthorizationService, useValue: authorization }, { provide: JwtService, useValue: jwt }, { provide: AuthService, useValue: auth },
  ] })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  let base = '';
  function bearer(user: string) {
    const sid = randomUUID(); sessions.set(sid, user);
    return jwt.sign({ sub: user, sid }, { secret: process.env.JWT_ACCESS_TOKEN_SECRET, expiresIn: '5m' });
  }
  async function request(path: string, body?: unknown, user: string | null = guardUser, org: string | null = orgA, method = 'POST') {
    const response = await fetch(`${base}/api/v1${path}`, { method, headers: {
      'content-type': 'application/json', ...(user ? { authorization: `Bearer ${bearer(user)}` } : {}), ...(org ? { 'x-organization-id': org } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() as Record<string, any> };
  }
  let number = 0;
  async function issue(extra: Record<string, unknown> = {}) {
    const result = await request('/visitor-visits/pre-approve', { name: 'QR Guest', mobile: `90000${String(++number).padStart(5, '0')}`, expected_entry_time: new Date(Date.now() - 60000).toISOString(), validity_end: new Date(Date.now() + 3600000).toISOString(), ...extra }, residentUser);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    const info = await request(`/visitor-visits/${result.data.id}/pass`, undefined, residentUser, orgA, 'GET');
    assert.equal(info.status, 200, JSON.stringify(info.data));
    return info.data;
  }
  const checkIn = (pass: Record<string, any>, user: string | null = guardUser, org = orgA) => request(`/visitor-visits/${pass.visitId}/`, { check_in: true, pass_token: pass.qrToken }, user, org, 'PATCH');
  try {
    // Create only existing tables needed by this suite; no migrations, synchronization or finance tables.
    const entities = [Organization, User, Role, UserRole, Permission, RolePermission, Flat, Resident, Visitor, VisitorVisit, VisitorPass, VisitorApproval];
    for (const entity of entities) {
      const metadata = source.getMetadata(entity);
      const definitions = metadata.columns.map(column => {
        const type = column.type === 'enum' ? 'varchar' : source.driver.normalizeType(column);
        const defaultValue = source.driver.normalizeDefault(column);
        return `"${column.databaseName}" ${type}${column.isNullable ? '' : ' NOT NULL'}${defaultValue === undefined ? '' : ` DEFAULT ${defaultValue}`}`;
      });
      definitions.push(`PRIMARY KEY (${metadata.primaryColumns.map(column => `"${column.databaseName}"`).join(', ')})`);
      await source.query(`CREATE TABLE "${schema}"."${metadata.tableName}" (${definitions.join(', ')})`);
    }
    for (const [id, name] of [[orgA, 'Society A'], [orgB, 'Society B']]) await source.getRepository(Organization).save({ id, name });
    const roleIds: Record<string, string> = {};
    for (const name of ['RESIDENT', 'GUARD', 'SUPER_ADMIN']) { const id = randomUUID(); roleIds[name] = id; await source.getRepository(Role).save({ id, name }); }
    for (const name of ['visitor:read', 'visitor:manage', 'visitor:my', 'visitor:preapprove']) {
      const id = randomUUID(); await source.getRepository(Permission).save({ id, name });
      for (const role of (name.endsWith(':my') || name.endsWith(':preapprove') ? ['RESIDENT', 'SUPER_ADMIN'] : ['GUARD', 'SUPER_ADMIN'])) await source.getRepository(RolePermission).save({ roleId: roleIds[role], permissionId: id } as never);
    }
    for (const [id, role, org] of [[residentUser, 'RESIDENT', orgA], [guardUser, 'GUARD', orgA], [otherGuard, 'GUARD', orgB], [noPermUser, 'RESIDENT', orgA], [superUser, 'SUPER_ADMIN', null]] as const) {
      await source.getRepository(User).save({ id, mobileNumber: `9${String(++number).padStart(9, '0')}` } as never);
      await source.getRepository(UserRole).save({ userId: id, roleId: roleIds[role], organization_id: org } as never);
    }
    const flatId = randomUUID();
    await source.getRepository(Flat).save({ id: flatId, organization_id: orgA, building_id: randomUUID(), floor_id: randomUUID(), flat_identifier: 'A-101' });
    await source.getRepository(Resident).save({ id: randomUUID(), user_id: residentUser, organization_id: orgA, flat_id: flatId, name: 'Host Resident', isActive: true, app_access_status: true });
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    await suite.test('valid QR resolves correct host, enters existing visit once, and emits arrival once', async () => {
      const pass = await issue();
      assert.equal(pass.qrToken, `SOC-PASS-${pass.passId}`);
      assert.ok(pass.qrImageData.startsWith('data:image/png;base64,'));
      if (process.env.SOCIETYOS_QR_TEST_ARTIFACT === '/private/tmp/societyos-qr-test-pass.json') {
        await writeFile(process.env.SOCIETYOS_QR_TEST_ARTIFACT, JSON.stringify(pass));
        await writeFile('/private/tmp/societyos-qr-test-pass.png', Buffer.from(pass.qrImageData.split(',')[1], 'base64'));
      }
      const before = await source.getRepository(Visitor).count();
      const validation = await request('/visitor-visits/validate-pass', { token: pass.qrToken });
      assert.equal(validation.status, 200, JSON.stringify(validation.data));
      assert.equal(validation.data.flat, 'A-101'); assert.equal(validation.data.residentName, 'Host Resident'); assert.equal(validation.data.visitorName, 'QR Guest');
      const counts = [arrivalCalls, liveCalls, whatsappCalls];
      assert.equal((await checkIn(pass)).status, 200);
      const visit = await source.getRepository(VisitorVisit).findOneByOrFail({ id: pass.visitId });
      assert.ok(visit.actual_entry_time); assert.equal(visit.visit_status, 'CONFIRMED');
      assert.deepEqual([arrivalCalls, liveCalls, whatsappCalls], counts.map(count => count + 1));
      assert.equal((await checkIn(pass)).status, 409);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken })).status, 409);
      assert.equal(await source.getRepository(Visitor).count(), before);
      assert.deepEqual([arrivalCalls, liveCalls, whatsappCalls], counts.map(count => count + 1));
    });
    for (const scenario of ['expired', 'future', 'revoked', 'cancelled', 'pending', 'completed', 'inactive visitor', 'inactive host', 'withdrawn approval']) {
      await suite.test(`${scenario} is rejected by validation and entry`, async () => {
        const pass = await issue();
        if (scenario === 'withdrawn approval') {
          const approval = await source.getRepository(VisitorApproval).findOneByOrFail({ visitor_visit_id: pass.visitId });
          await new VisitorApprovalService(source, organization, audit).remove(approval.id, { organization_id: orgA });
        }
        if (scenario === 'expired') await source.getRepository(VisitorPass).update(pass.passId, { validity_end: new Date(Date.now() - 1000) });
        if (scenario === 'future') await source.getRepository(VisitorPass).update(pass.passId, { validity_start: new Date(Date.now() + 60000) });
        if (scenario === 'revoked') await passes.remove(pass.passId, { organization_id: orgA });
        if (scenario === 'cancelled') await visits.remove(pass.visitId, { organization_id: orgA });
        if (scenario === 'pending' || scenario === 'completed') await source.getRepository(VisitorVisit).update(pass.visitId, { visit_status: scenario === 'pending' ? 'PENDING' : 'COMPLETED' });
        const visit = await source.getRepository(VisitorVisit).findOneByOrFail({ id: pass.visitId });
        if (scenario === 'inactive visitor') await source.getRepository(Visitor).update(visit.visitor_id, { active: false });
        if (scenario === 'inactive host') await source.getRepository(Resident).update(visit.host_resident_id, { isActive: false });
        assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken })).status, 409);
        assert.equal((await checkIn(pass)).status, 409);
        // Existing queue endpoint also cannot bypass revoked/expired/closed passes.
        assert.equal((await request(`/visitor-visits/${pass.visitId}`, { check_in: true, visit_status: 'CONFIRMED' }, guardUser, orgA, 'PATCH')).status, 409);
        assert.equal((await source.getRepository(VisitorVisit).findOneByOrFail({ id: pass.visitId })).actual_entry_time, null);
        if (scenario === 'inactive host') await source.getRepository(Resident).update(visit.host_resident_id, { isActive: true });
      });
    }
    await suite.test('invalid, short, nonexistent, mismatched and cross-society tokens fail closed', async () => {
      const pass = await issue(), other = await issue();
      for (const token of ['invalid', pass.passCode.slice(0, 8), `SOC-PASS-${pass.passCode.slice(0, 8)}`]) assert.equal((await request('/visitor-visits/validate-pass', { token })).status, 400);
      assert.equal((await request('/visitor-visits/validate-pass', { token: `SOC-PASS-${randomUUID()}` })).status, 404);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken }, otherGuard, orgB)).status, 404);
      assert.equal((await checkIn(pass, otherGuard, orgB)).status, 403);
      assert.equal((await request(`/visitor-visits/${other.visitId}`, { check_in: true, pass_token: pass.qrToken }, guardUser, orgA, 'PATCH')).status, 404);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.passCode })).status, 200);
    });
    await suite.test('auth, current membership, permission and explicit SUPER_ADMIN target enforced', async () => {
      const pass = await issue();
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken }, null)).status, 401);
      assert.equal((await checkIn(pass, null)).status, 401);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken }, noPermUser)).status, 403);
      assert.equal((await checkIn(pass, noPermUser)).status, 403);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken }, guardUser, orgB)).status, 403);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken }, superUser, null)).status, 403);
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken }, superUser, orgA)).status, 200);
      const target = await source.getRepository(UserRole).findOneByOrFail({ userId: guardUser });
      await source.getRepository(UserRole).delete({ userId: guardUser });
      assert.equal((await checkIn(pass)).status, 403);
      await source.getRepository(UserRole).save(target);
    });
    await suite.test('simultaneous scans admit exactly one entry', async () => {
      const pass = await issue();
      const before = arrivalCalls;
      const results = await Promise.all(Array.from({ length: 8 }, () => checkIn(pass)));
      assert.deepEqual(results.map(result => result.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
      assert.equal(arrivalCalls, before + 1);
    });
    await suite.test('legacy approval create/update participates in entry validation', async () => {
      const pass = await issue();
      const service = new VisitorApprovalService(source, organization, audit);
      const approval = await service.createVisitorApproval({ organization_id: orgA, visitor_visit_id: pass.visitId, approval_status: 'PENDING' }, { organization_id: orgA });
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken })).status, 409);
      await service.update(approval.id, { approval_status: 'APPROVED', approved_at: new Date().toISOString() }, { organization_id: orgA });
      assert.equal((await request('/visitor-visits/validate-pass', { token: pass.qrToken })).status, 200);
      await service.update(approval.id, { approval_status: 'REJECTED', rejected_at: new Date().toISOString() }, { organization_id: orgA });
      assert.equal((await checkIn(pass)).status, 409);
    });
    await suite.test('concurrent approval withdrawal locks parent and prevents entry', async () => {
      const pass = await issue();
      const approval = await source.getRepository(VisitorApproval).findOneByOrFail({ visitor_visit_id: pass.visitId });
      const runner = source.createQueryRunner();
      await runner.connect(); await runner.startTransaction();
      try {
        await runner.manager.getRepository(VisitorVisit).findOne({ where: { id: pass.visitId }, lock: { mode: 'pessimistic_write' } });
        await runner.manager.getRepository(VisitorApproval).update(approval.id, { approval_status: 'REJECTED' });
        const pending = checkIn(pass);
        let blocked = false;
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const [row] = await source.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'societyos-qr-tests' AND wait_event_type = 'Lock' AND state = 'active'");
          if (row.count > 0) { blocked = true; break; }
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.ok(blocked, 'Entry must wait for uncommitted approval withdrawal');
        await runner.commitTransaction();
        assert.equal((await pending).status, 409);
        assert.equal((await source.getRepository(VisitorVisit).findOneByOrFail({ id: pass.visitId })).actual_entry_time, null);
      } finally { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); }
    });
    await suite.test('existing identity reused; parallel creation and pass issuance do not duplicate', async () => {
      const mobile = '9888888888';
      const before = await source.getRepository(Visitor).count();
      const results = await Promise.all([issue({ mobile }), issue({ mobile })]);
      assert.equal(await source.getRepository(Visitor).count(), before + 1);
      const visit = await source.getRepository(VisitorVisit).findOneByOrFail({ id: results[0].visitId });
      const approvals = await source.getRepository(VisitorApproval).findBy({ visitor_visit_id: visit.id });
      assert.equal(approvals.length, 1); assert.equal(approvals[0].approval_status, 'APPROVED');
      const issued = await Promise.all(Array.from({ length: 5 }, () => passes.ensureVisitorPassForVisit(visit.id, { organization_id: orgA })));
      assert.equal(new Set(issued.map(pass => pass.id)).size, 1);
      await source.getRepository(VisitorPass).delete({ visitor_visit_id: visit.id });
      const newIssued = await Promise.all(Array.from({ length: 5 }, () => passes.ensureVisitorPassForVisit(visit.id, { organization_id: orgA })));
      assert.equal(new Set(newIssued.map(pass => pass.id)).size, 1);
    });
    await suite.test('failed pass issuance rolls back visitor, visit and approval', async () => {
      const before = await Promise.all([Visitor, VisitorVisit, VisitorApproval, VisitorPass].map(entity => source.getRepository(entity).count()));
      const original = passes.ensureVisitorPassForVisit;
      passes.ensureVisitorPassForVisit = async () => { throw new Error('Injected pass failure'); };
      try {
        const result = await request('/visitor-visits/pre-approve', { name: 'Rollback Guest', mobile: '9777777777' }, residentUser);
        assert.equal(result.status, 500);
        assert.deepEqual(await Promise.all([Visitor, VisitorVisit, VisitorApproval, VisitorPass].map(entity => source.getRepository(entity).count())), before);
      } finally { passes.ensureVisitorPassForVisit = original; }
    });
    await suite.test('manual walk-in approval remains usable without issuing a pass', async () => {
      const visitor = await source.getRepository(Visitor).save({ id: randomUUID(), organization_id: orgA, name: 'Walk-in', mobile: '9666666666', active: true });
      const host = await source.getRepository(Resident).findOneByOrFail({ user_id: residentUser });
      const visit = await visits.createVisitorVisit({ organization_id: orgA, visitor_id: visitor.id, host_resident_id: host.id, visit_status: 'PENDING' }, { organization_id: orgA });
      await request(`/visitor-visits/my/${visit.id}/decision`, { decision: 'APPROVED' }, residentUser, orgA, 'PATCH');
      assert.equal((await request(`/visitor-visits/${visit.id}`, { check_in: true }, guardUser, orgA, 'PATCH')).status, 200);
    });
    await suite.test('WhatsApp opt-in, organization settings, exact validity and local QR respected', async () => {
      sentImage = '';
      await issue(); assert.equal(sentImage, '');
      const pass = await issue({ send_whatsapp: true });
      assert.ok(sentImage.startsWith('data:image/png;base64,'));
      assert.ok(caption.includes(new Date(pass.validityEnd).toISOString()));
      assert.ok(!caption.includes('Active for 24 Hours')); assert.ok(!caption.includes('qrserver'));
      settings = { isEnabled: false, notifyVisitor: true };
      assert.equal((await visits.sendVisitPassWhatsApp(pass.visitId, residentUser, { organization_id: orgA })).success, false);
      settings = { isEnabled: true, notifyVisitor: false };
      assert.equal((await visits.sendVisitPassWhatsApp(pass.visitId, residentUser, { organization_id: orgA })).success, false);
      settings = { isEnabled: true, notifyVisitor: true };
    });
    await suite.test('WAHA image request uses base64 file, without external QR URL', async () => {
      const originalFetch = globalThis.fetch;
      let payload: Record<string, any> = {};
      const provider = new WahaWhatsAppProvider();
      provider.checkHealth = async () => ({ status: 'WORKING', provider: 'waha', session: 'test', lastChecked: new Date() });
      globalThis.fetch = (async (_url, init) => { payload = JSON.parse(String(init?.body)); return new Response(JSON.stringify({ id: 'accepted' }), { status: 200 }); }) as typeof fetch;
      try {
        const result = await provider.sendImage('9000000000', sentImage, 'Guest pass');
        assert.equal(result.success, true); assert.equal(payload.file.mimetype, 'image/png');
        assert.equal(payload.file.data, sentImage.split(',')[1]); assert.equal(payload.file.url, undefined);
      } finally { globalThis.fetch = originalFetch; }
    });
  } finally {
    await app.close();
    await source.query(`DROP SCHEMA "${schema}" CASCADE`);
    await source.destroy();
    if (oldSecret === undefined) delete process.env.JWT_ACCESS_TOKEN_SECRET; else process.env.JWT_ACCESS_TOKEN_SECRET = oldSecret;
  }
});
