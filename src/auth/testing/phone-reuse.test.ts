import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataSource } from 'typeorm';
import type { Redis } from 'ioredis';
import type { JwtService } from '@nestjs/jwt';
import type { AuthorizationService } from '../../authorization/authorization.service';
import { AuthService } from '../auth.service';
import type { OrganizationContextService } from '../../organization/organization-context.service';
import { ResidentService } from '../../resident/resident.service';
import { StaffService } from '../../staff/staff.service';
import { canonicalPhone } from '../phone-identity';
import { AdminUserService } from '../../role-admin-menu/admin-user.service';
import type { OrganizationContext } from '../../organization/organization-context.service';

const org = {
  organizationId: 'society-a',
  organization_id: 'society-a',
  isSuperAdmin: false,
};
type Row = Record<string, any>;
const clone = <T>(value: T): T => structuredClone(value);

function fixture(kind: 'resident' | 'guard') {
  let rows: Record<string, Row[]> = {
    User: [{ id: 'original-user', mobileNumber: '9000000001' }],
    UserRole: [
      {
        userId: 'original-user',
        organization_id: 'society-a',
        roleId: `${kind}-role`,
      },
    ],
    Role: [
      { id: 'resident-role', name: 'RESIDENT' },
      { id: 'guard-role', name: 'GUARD' },
    ],
    Resident:
      kind === 'resident'
        ? [
            {
              id: 'resident-a',
              user_id: 'original-user',
              organization_id: 'society-a',
              name: 'Existing resident',
              isActive: true,
            },
          ]
        : [],
    StaffMember:
      kind === 'guard'
        ? [
            {
              id: 'staff-a',
              user_id: 'original-user',
              organization_id: 'society-a',
              name: 'Existing guard',
              phone: '9000000001',
              role: 'Security Guard',
            },
          ]
        : [],
    Flat: [],
    FileMetadata: [],
    AuditLog: [],
    AdminUser: [],
    Organization: [
      { id: 'society-a', isActive: true },
      { id: 'society-b', isActive: true },
    ],
  };
  let failSave: string | undefined;
  let failDelete: string | undefined;
  let failRevocation = false;
  let racedUser = false;
  const sessionValues = new Map([
    [
      'auth:session:session-a',
      JSON.stringify({
        id: 'session-a',
        userId: 'original-user',
        tokenHash: 'token-hash',
        expiresAt: Date.now() + 60000,
      }),
    ],
    ['refresh:token-hash', 'session-a'],
  ]);
  const sessionMembers = new Map([
    ['user:sessions:original-user', ['session-a']],
  ]);
  const redis = {
    get: async (key: string) => sessionValues.get(key) ?? null,
    smembers: async (key: string) => {
      if (failRevocation) throw new Error('Fixture Redis unavailable');
      return sessionMembers.get(key) ?? [];
    },
    del: async (...keys: string[]) => {
      for (const key of keys) {
        sessionValues.delete(key);
        sessionMembers.delete(key);
      }
      return keys.length;
    },
    eval: async (_script: string, _keys: number, key: string) =>
      sessionValues.get(key) ?? null,
  } as unknown as Redis;
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const source = {
    getRepository(entity: string | { name: string }) {
      const name = typeof entity === 'string' ? entity : entity.name;
      const table = () => rows[name] ?? (rows[name] = []);
      const find = async (options: Row) =>
        clone(table().find((row) => matches(row, options.where)) ?? null);
      return {
        findOne: find,
        findOneBy: (where: Row) => find({ where }),
        findBy: async (where: Row) =>
          clone(table().filter((row) => matches(row, where))),
        existsBy: async (where: Row) =>
          table().some((row) => matches(row, where)),
        remove: async (row: Row) => {
          if (name === failDelete) throw new Error('Fixture delete failure');
          rows[name] = table().filter((value) => value.id !== row.id);
          return clone(row);
        },
        delete: async (where: Row) => {
          if (name === failDelete) throw new Error('Fixture delete failure');
          const previous = table().length;
          rows[name] = table().filter((row) => !matches(row, where));
          return { affected: previous - rows[name].length };
        },
        create: (row: Row) => clone(row),
        save: async (row: Row) => {
          if (name === failSave)
            throw new Error('Fixture profile write failure');
          if (name === 'User' && racedUser)
            throw Object.assign(new Error('Fixture uniqueness race'), {
              code: '23505',
            });
          const index = table().findIndex((value) =>
            name === 'UserRole'
              ? value.userId === row.userId &&
                value.organization_id === row.organization_id
              : value.id === row.id,
          );
          if (index < 0) table().push(clone(row));
          else table()[index] = clone(row);
          return clone(row);
        },
        update: async (where: Row, patch: Row) => {
          for (const row of table())
            if (matches(row, where)) Object.assign(row, clone(patch));
          return {};
        },
        createQueryBuilder: () => {
          let digits: string[] = [];
          const builder = {
            where: (_sql: string, params: { digits: string[] }) => {
              digits = params.digits;
              return builder;
            },
            take: () => builder,
            getMany: async () =>
              clone(
                table()
                  .filter((row) =>
                    digits.includes(
                      String(row.mobileNumber).replace(/\D/g, ''),
                    ),
                  )
                  .slice(0, 2),
              ),
          };
          return builder;
        },
      };
    },
    async query(sql: string, params: string[] = []) {
      if (sql.includes('information_schema.columns'))
        return [
          {
            table_schema: 'public',
            table_name: 'user_roles',
            column_name: 'user_id',
          },
          {
            table_schema: 'public',
            table_name: 'staff_members',
            column_name: 'user_id',
          },
          {
            table_schema: 'public',
            table_name: 'residents',
            column_name: 'user_id',
          },
          {
            table_schema: 'public',
            table_name: 'audit_logs',
            column_name: 'actor_user_id',
          },
        ];
      assert.match(sql, /^SELECT EXISTS/);
      const [userId] = params;
      return [
        {
          referenced:
            rows.UserRole.some((row) => row.userId === userId) ||
            rows.StaffMember.some((row) => row.user_id === userId) ||
            rows.Resident.some((row) => row.user_id === userId) ||
            rows.AuditLog.some((row) => row.actor_user_id === userId),
        },
      ];
    },
    async transaction<T>(work: (manager: any) => Promise<T>): Promise<T> {
      const before = clone(rows);
      try {
        return await work(source);
      } catch (error) {
        rows = before;
        throw error;
      }
    },
  } as unknown as DataSource;
  const authorization = {
    getUserMemberships: async (userId: string) =>
      rows.UserRole.filter((row) => row.userId === userId).map((row) => ({
        organizationId: row.organization_id,
        role: rows.Role.find((role) => role.id === row.roleId)?.name,
        permissions: [],
      })),
  } as unknown as AuthorizationService;
  return {
    resident: new ResidentService(source, {} as OrganizationContextService),
    admin: new AdminUserService(source),
    staff: new StaffService(source, redis),
    auth: new AuthService(redis, source, {} as JwtService, authorization),
    sessionValues,
    sessionMembers,
    table: (name: string) => rows[name],
    fail: (name: string) => {
      failSave = name;
    },
    race: () => {
      racedUser = true;
    },
    failDeletion: (name: string) => {
      failDelete = name;
    },
    failRevocation: () => {
      failRevocation = true;
    },
  };
}

test('resident phone replacement releases old login number and preserves membership and ownership', async () => {
  const f = fixture('resident');
  await f.resident.update('resident-a', { phone: '9000000002' }, org);
  assert.equal(f.table('User')[0].mobileNumber, '9000000002');
  assert.equal(f.table('Resident')[0].user_id, 'original-user');
  assert.equal(f.table('UserRole')[0].userId, 'original-user');
  const added = await f.resident.onboardResident(
    { name: 'New resident', phone: '9000000001' },
    org,
  );
  assert.notEqual(added.user_id, 'original-user');
  assert.equal(
    f.table('User').find((row) => row.id === added.user_id)!.mobileNumber,
    '9000000001',
  );
  assert.equal(f.table('Resident').length, 2);
  assert.equal(
    f.table('UserRole').filter((row) => row.roleId === 'resident-role').length,
    2,
  );
});

test('guard phone replacement preserves original login and role; old number can onboard a new guard', async () => {
  const f = fixture('guard');
  await f.staff.updateStaff('staff-a', { phone: '9000000002' }, org);
  assert.equal(f.table('StaffMember')[0].phone, '9000000002');
  assert.equal(f.table('StaffMember')[0].user_id, 'original-user');
  assert.equal(f.table('User')[0].mobileNumber, '9000000002');
  assert.equal(f.table('UserRole')[0].roleId, 'guard-role');
  const added = await f.staff.onboardGuard(
    { name: 'New guard', phone: '9000000001' },
    org,
  );
  assert.notEqual(added.user_id, 'original-user');
  assert.equal(f.table('StaffMember').length, 2);
  assert.equal(
    f.table('UserRole').filter((row) => row.roleId === 'guard-role').length,
    2,
  );
});

test('a released guard number can be registered as a resident with its own RESIDENT identity', async () => {
  const f = fixture('guard');
  await f.staff.updateStaff('staff-a', { phone: '9000000002' }, org);
  const resident = await f.resident.onboardResident(
    { name: 'New resident', phone: '+919000000001' },
    org,
  );
  assert.notEqual(resident.user_id, 'original-user');
  assert.equal(
    f.table('UserRole').find((row) => row.userId === resident.user_id)!.roleId,
    'resident-role',
  );
  assert.equal(
    f.table('UserRole').find((row) => row.userId === 'original-user')!.roleId,
    'guard-role',
  );
});

test('existing phone variants cannot be used to take over a different account', async () => {
  for (const kind of ['resident', 'guard'] as const) {
    const f = fixture(kind);
    f.table('User').push({ id: 'other-user', mobileNumber: '+91 90000 00002' });
    const update = () =>
      kind === 'resident'
        ? f.resident.update('resident-a', { phone: '9000000002' }, org)
        : f.staff.updateStaff('staff-a', { phone: '9000000002' }, org);
    await assert.rejects(update(), /already registered/);
    assert.equal(f.table('User')[0].mobileNumber, '9000000001');
    assert.equal(f.table('User')[1].mobileNumber, '+91 90000 00002');
    assert.equal(f.table('UserRole')[0].userId, 'original-user');
    if (kind === 'guard')
      assert.equal(f.table('StaffMember')[0].phone, '9000000001');
  }
});

test('same number in country-code format does not create or rebind accounts', async () => {
  for (const kind of ['resident', 'guard'] as const) {
    const f = fixture(kind);
    if (kind === 'resident')
      await f.resident.update('resident-a', { phone: '+919000000001' }, org);
    else
      await f.staff.updateStaff('staff-a', { phone: '+91 90000 00001' }, org);
    assert.equal(f.table('User').length, 1);
    assert.equal(f.table('User')[0].mobileNumber, '9000000001');
    assert.equal(f.table('UserRole').length, 1);
  }
});

test('profile write failure rolls back phone replacement', async () => {
  for (const kind of ['resident', 'guard'] as const) {
    const f = fixture(kind);
    f.fail(kind === 'resident' ? 'Resident' : 'StaffMember');
    await assert.rejects(
      kind === 'resident'
        ? f.resident.update(
            'resident-a',
            { phone: '9000000002', name: 'Changed' },
            org,
          )
        : f.staff.updateStaff(
            'staff-a',
            { phone: '9000000002', name: 'Changed' },
            org,
          ),
      /profile write failure/,
    );
    assert.equal(f.table('User')[0].mobileNumber, '9000000001');
    assert.notEqual(
      f.table(kind === 'resident' ? 'Resident' : 'StaffMember')[0].name,
      'Changed',
    );
  }
});

test('database uniqueness races return conflict without partial changes', async () => {
  for (const kind of ['resident', 'guard'] as const) {
    const f = fixture(kind);
    f.race();
    await assert.rejects(
      kind === 'resident'
        ? f.resident.update('resident-a', { phone: '9000000002' }, org)
        : f.staff.updateStaff('staff-a', { phone: '9000000002' }, org),
      (error: any) => error.getStatus() === 409,
    );
    assert.equal(f.table('User')[0].mobileNumber, '9000000001');
  }
});

test('resident and guard edits remain society-scoped', async () => {
  const f = fixture('resident');
  await assert.rejects(
    f.resident.update(
      'resident-a',
      { phone: '9000000002' },
      { organizationId: 'society-b' },
    ),
    /access denied/,
  );
  const guard = fixture('guard');
  await assert.rejects(
    guard.staff.updateStaff(
      'staff-a',
      { phone: '9000000002' },
      { organizationId: 'society-b' },
    ),
    /access denied/,
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
  assert.equal(guard.table('User')[0].mobileNumber, '9000000001');
});

test('staff contact edits cannot rebind identities or silently grant app access', async () => {
  const f = fixture('guard');
  await assert.rejects(
    f.staff.updateStaff(
      'staff-a',
      { phone: '9000000002', user_id: 'other-user' },
      org,
    ),
    /Assign App Role/,
  );
  f.table('StaffMember')[0].user_id = null;
  await f.staff.updateStaff('staff-a', { phone: '9000000002' }, org);
  assert.equal(f.table('StaffMember')[0].user_id, null);
  assert.equal(f.table('User').length, 1);
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
});

test('resident phone changes synchronize an existing staff contact only within the active society', async () => {
  const f = fixture('resident');
  f.table('StaffMember').push(
    {
      id: 'staff-a',
      user_id: 'original-user',
      organization_id: 'society-a',
      phone: '9000000001',
    },
    {
      id: 'staff-b',
      user_id: 'unrelated',
      organization_id: 'society-b',
      phone: '9000000001',
    },
  );
  await f.resident.update('resident-a', { phone: '9000000002' }, org);
  assert.equal(f.table('StaffMember')[0].phone, '9000000002');
  assert.equal(f.table('StaffMember')[1].phone, '9000000001');
});

test('normalization rejects invalid values and does not truncate international numbers', () => {
  assert.equal(canonicalPhone('+91 90000 00001'), '9000000001');
  assert.equal(canonicalPhone('+441234567890'), '441234567890');
  for (const value of [
    '',
    'letters',
    '123',
    '9000000001x',
    '+1234567890123456',
  ])
    assert.throws(() => canonicalPhone(value));
});

test('a historical mismatched staff login cannot overwrite another account number', async () => {
  const f = fixture('guard');
  f.table('User')[0].mobileNumber = '9000000003';
  await assert.rejects(
    f.staff.updateStaff('staff-a', { phone: '9000000002' }, org),
    /contact and login no longer match/,
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000003');
  assert.equal(f.table('StaffMember')[0].phone, '9000000001');
});

test('guard provisioning reuses a legacy formatted phone identity instead of creating a duplicate', async () => {
  const f = fixture('guard');
  f.table('User')[0].mobileNumber = '+91 90000 00001';
  const staff = await f.staff.onboardGuard(
    { name: 'Existing guard', phone: '9000000001' },
    org,
  );
  assert.equal(staff.user_id, 'original-user');
  assert.equal(f.table('User').length, 1);
});

test('deleting the last guard removes membership, sessions and unused login; same number gets a fresh resident identity', async () => {
  const f = fixture('guard');
  await f.auth.validateAccessSession('session-a', 'original-user', 'society-a');
  assert.deepEqual(await f.staff.deleteStaff('staff-a', org), {
    deleted: true,
  });
  assert.equal(f.table('StaffMember').length, 0);
  assert.equal(f.table('UserRole').length, 0);
  assert.equal(f.table('User').length, 0);
  assert.equal(f.sessionValues.size, 0);
  assert.equal(f.sessionMembers.size, 0);
  await assert.rejects(
    f.auth.validateAccessSession('session-a', 'original-user', 'society-a'),
  );
  const resident = await f.resident.onboardResident(
    { name: 'New resident', phone: '9000000001' },
    org,
  );
  assert.notEqual(resident.user_id, 'original-user');
  assert.equal(f.table('UserRole')[0].roleId, 'resident-role');
  await assert.rejects(
    f.auth.validateAccessSession('session-a', 'original-user', 'society-a'),
  );
});

test('deleting a guard revokes only the target society and keeps another society login working', async () => {
  const f = fixture('guard');
  f.table('UserRole').push({
    userId: 'original-user',
    organization_id: 'society-b',
    roleId: 'guard-role',
  });
  f.table('StaffMember').push({
    id: 'staff-b',
    user_id: 'original-user',
    organization_id: 'society-b',
    phone: '9000000001',
    status: 'Active',
  });
  await f.staff.deleteStaff('staff-a', org);
  assert.equal(f.table('UserRole').length, 1);
  assert.equal(f.table('UserRole')[0].organization_id, 'society-b');
  assert.equal(f.table('User').length, 1);
  await f.auth.validateAccessSession('session-a', 'original-user', 'society-b');
  await assert.rejects(
    f.auth.validateAccessSession('session-a', 'original-user', 'society-a'),
  );
});

test('deleting one duplicate staff profile keeps guard membership until the last profile is removed', async () => {
  const f = fixture('guard');
  f.table('StaffMember').push({
    ...f.table('StaffMember')[0],
    id: 'staff-duplicate',
  });
  await f.staff.deleteStaff('staff-a', org);
  assert.equal(f.table('UserRole').length, 1);
  await f.auth.validateAccessSession('session-a', 'original-user', 'society-a');
  await f.staff.deleteStaff('staff-duplicate', org);
  assert.equal(f.table('UserRole').length, 0);
  assert.equal(f.table('User').length, 0);
});

test('resident, society-admin and platform memberships are not revoked by deleting a staff contact', async () => {
  for (const name of ['RESIDENT', 'SOCIETY_ADMIN', 'SUPER_ADMIN']) {
    const f = fixture('guard');
    f.table('Role').find((row) => row.id === 'guard-role')!.name = name;
    if (name === 'SUPER_ADMIN') f.table('UserRole')[0].organization_id = null;
    await f.staff.deleteStaff('staff-a', org);
    assert.equal(f.table('UserRole').length, 1, name);
    assert.equal(f.table('User').length, 1, name);
    assert.ok(f.sessionValues.has('auth:session:session-a'), name);
  }
});

test('legacy unlinked guard contact resolves canonical phone for scoped revocation', async () => {
  const f = fixture('guard');
  f.table('StaffMember')[0].user_id = null;
  f.table('StaffMember')[0].phone = '+91 90000 00001';
  await f.staff.deleteStaff('staff-a', org);
  assert.equal(f.table('StaffMember').length, 0);
  assert.equal(f.table('UserRole').length, 0);
  assert.equal(f.table('User').length, 0);
});

test('historical user references survive guard deletion while credentials and access are revoked', async () => {
  const f = fixture('guard');
  f.table('User')[0].passwordHash = 'previous-password-hash';
  f.table('User')[0].isAuthenticated = true;
  f.table('AuditLog').push({ id: 'history-a', actor_user_id: 'original-user' });
  await f.staff.deleteStaff('staff-a', org);
  assert.equal(f.table('UserRole').length, 0);
  assert.equal(f.table('User').length, 1);
  assert.equal(f.table('User')[0].passwordHash, null);
  assert.equal(f.table('User')[0].isAuthenticated, false);
  assert.equal(f.table('AuditLog').length, 1);
  assert.equal(f.table('AuditLog')[0].actor_user_id, 'original-user');
  assert.equal(f.sessionValues.size, 0);
});

test('membership or login deletion failure rolls back roster and membership deletion', async () => {
  for (const entity of ['StaffMember', 'UserRole', 'User']) {
    const f = fixture('guard');
    f.failDeletion(entity);
    await assert.rejects(f.staff.deleteStaff('staff-a', org), /delete failure/);
    assert.equal(f.table('StaffMember').length, 1, entity);
    assert.equal(f.table('UserRole').length, 1, entity);
    assert.equal(f.table('User').length, 1, entity);
  }
});

test('session revocation failure rolls back deletion rather than leaving stale credentials reusable', async () => {
  const f = fixture('guard');
  f.failRevocation();
  await assert.rejects(f.staff.deleteStaff('staff-a', org));
  assert.equal(f.table('StaffMember').length, 1);
  assert.equal(f.table('UserRole').length, 1);
  assert.equal(f.table('User').length, 1);
});

test('wrong society, missing profile and missing society never delete memberships', async () => {
  const f = fixture('guard');
  await assert.rejects(
    f.staff.deleteStaff('staff-a', { organizationId: 'society-b' }),
    /access denied/,
  );
  await assert.rejects(f.staff.deleteStaff('missing', org), /access denied/);
  await assert.rejects(
    f.staff.deleteStaff('staff-a', {}),
    /Organization context is required/,
  );
  assert.equal(f.table('UserRole').length, 1);
  assert.equal(f.table('StaffMember').length, 1);
});

test('contact-only staff without a login can still be deleted', async () => {
  for (const phone of ['9000000002', 'not supplied']) {
    const f = fixture('guard');
    f.table('StaffMember')[0].user_id = null;
    f.table('StaffMember')[0].phone = phone;
    await f.staff.deleteStaff('staff-a', org);
    assert.equal(f.table('StaffMember').length, 0);
    assert.equal(f.table('UserRole').length, 1);
    assert.equal(f.table('User').length, 1);
  }
});

test('legacy GUARD membership without a staff profile cannot authenticate even with a valid session', async () => {
  const f = fixture('guard');
  f.table('StaffMember').splice(0);
  await assert.rejects(
    f.auth.validateAccessSession('session-a', 'original-user', 'society-a'),
    /membership revoked/,
  );
});

function adminFixture() {
  const f = fixture('resident');
  f.table('Resident').splice(0);
  f.table('Role').push(
    { id: 'admin-role', name: 'SOCIETY_ADMIN', isActive: true },
    { id: 'platform-role', name: 'SUPER_ADMIN', isActive: true },
  );
  f.table('UserRole')[0].roleId = 'admin-role';
  f.table('User').push({ id: 'platform-user', mobileNumber: '9000000099' });
  f.table('UserRole').push({
    userId: 'platform-user',
    organization_id: null,
    roleId: 'platform-role',
  });
  f.table('AdminUser').push({
    id: 'admin-a',
    whatsappNumber: '+919000000001',
    roleId: 'admin-role',
    email: 'admin@example.invalid',
    fullName: 'Existing admin',
  });
  const context = (
    userId = 'original-user',
    organizationId = 'society-a',
  ): OrganizationContext => ({
    userId,
    organizationId,
    organization_id: organizationId,
    targetOrganizationId: organizationId,
    isSuperAdmin: userId === 'platform-user',
    isCrossOrganization: false,
  });
  return { ...f, context };
}

test('admin phone change moves the existing login and releases the old number for a fresh resident', async () => {
  const f = adminFixture();
  await f.admin.update(
    'admin-a',
    { whatsappNumber: '9000000002' },
    f.context(),
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000002');
  assert.equal(f.table('AdminUser')[0].whatsappNumber, '+919000000002');
  assert.equal(
    f.table('UserRole').find((row) => row.userId === 'original-user')!.roleId,
    'admin-role',
  );
  const resident = await f.resident.onboardResident(
    { name: 'New resident', phone: '9000000001' },
    org,
  );
  assert.notEqual(resident.user_id, 'original-user');
  assert.equal(
    f.table('UserRole').find((row) => row.userId === resident.user_id)!.roleId,
    'resident-role',
  );
  assert.equal(
    f.table('UserRole').filter((row) => row.userId === resident.user_id).length,
    1,
  );
  assert.equal(f.table('AdminUser')[0].whatsappNumber, '+919000000002');
});

test('admin profile write failure rolls back the login phone change', async () => {
  const f = adminFixture();
  f.fail('AdminUser');
  await assert.rejects(
    f.admin.update('admin-a', { whatsappNumber: '9000000002' }, f.context()),
    /profile write failure/,
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
  assert.equal(f.table('AdminUser')[0].whatsappNumber, '+919000000001');
});

test('admin phone change rejects occupied normalized login numbers without changing either account', async () => {
  const f = adminFixture();
  f.table('User').push({ id: 'other-user', mobileNumber: '+91 90000 00002' });
  await assert.rejects(
    f.admin.update('admin-a', { whatsappNumber: '9000000002' }, f.context()),
    /already registered/,
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
  assert.equal(f.table('User')[2].mobileNumber, '+91 90000 00002');
  assert.equal(f.table('AdminUser')[0].whatsappNumber, '+919000000001');
});

test('admin metadata phone or email collision rolls back a pending login update', async () => {
  for (const field of ['whatsappNumber', 'email']) {
    const f = adminFixture();
    f.table('AdminUser').push({
      id: 'other-admin',
      whatsappNumber: '+919000000002',
      email: 'other@example.invalid',
      roleId: 'admin-role',
    });
    const dto =
      field === 'email'
        ? { whatsappNumber: '9000000003', email: 'other@example.invalid' }
        : { whatsappNumber: '9000000002' };
    await assert.rejects(
      f.admin.update('admin-a', dto, f.context()),
      /already exists/,
    );
    assert.equal(f.table('User')[0].mobileNumber, '9000000001');
    assert.equal(f.table('AdminUser')[0].whatsappNumber, '+919000000001');
  }
});

test('platform admin may edit only an administrator in the explicitly selected active society', async () => {
  const f = adminFixture();
  await assert.rejects(
    f.admin.update(
      'admin-a',
      { whatsappNumber: '9000000002' },
      f.context('platform-user', 'society-b'),
    ),
    /selected society/,
  );
  await assert.rejects(
    f.admin.update(
      'admin-a',
      { whatsappNumber: '9000000002' },
      {
        ...f.context('platform-user'),
        organizationId: null,
        targetOrganizationId: null,
      },
    ),
    /target society/,
  );
  await f.admin.update(
    'admin-a',
    { whatsappNumber: '9000000002' },
    f.context('platform-user'),
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000002');
  assert.equal(f.table('UserRole')[0].roleId, 'admin-role');
});

test('a society admin cannot change another administrator or use a supplied super-admin flag', async () => {
  const f = adminFixture();
  f.table('User').push({ id: 'other-admin-user', mobileNumber: '9000000003' });
  f.table('UserRole').push({
    userId: 'other-admin-user',
    organization_id: 'society-a',
    roleId: 'admin-role',
  });
  await assert.rejects(
    f.admin.update(
      'admin-a',
      { whatsappNumber: '9000000002' },
      { ...f.context('other-admin-user'), isSuperAdmin: true },
    ),
    /Only SUPER_ADMIN/,
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
});

test('stale admin metadata cannot change a resident identity or grant admin access', async () => {
  const f = adminFixture();
  f.table('UserRole')[0].roleId = 'resident-role';
  await assert.rejects(
    f.admin.update(
      'admin-a',
      { whatsappNumber: '9000000002' },
      f.context('platform-user'),
    ),
    /selected society/,
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
  assert.equal(f.table('UserRole')[0].roleId, 'resident-role');
});

test('unlinked admin metadata can be edited by platform admin without creating a login or membership', async () => {
  const f = adminFixture();
  f.table('User').splice(0, 1);
  f.table('UserRole').splice(0, 1);
  await f.admin.update(
    'admin-a',
    { whatsappNumber: '9000000002' },
    f.context('platform-user'),
  );
  assert.equal(f.table('User').length, 1);
  assert.equal(f.table('UserRole').length, 1);
  assert.equal(f.table('UserRole')[0].organization_id, null);
});

test('admin formatting-only update preserves the existing identity and memberships', async () => {
  const f = adminFixture();
  await f.admin.update(
    'admin-a',
    { whatsappNumber: '919000000001', fullName: ' Updated Admin ' },
    f.context(),
  );
  assert.equal(f.table('User')[0].mobileNumber, '9000000001');
  assert.equal(f.table('AdminUser')[0].whatsappNumber, '+919000000001');
  assert.equal(f.table('AdminUser')[0].fullName, 'Updated Admin');
  assert.equal(f.table('UserRole').length, 2);
});

test('same resident phone creates a separate membership in another society without replacing the original', async () => {
  const f = fixture('resident');
  const second = await f.resident.onboardResident({name:'Second society resident',phone:'9000000001'}, {organizationId:'society-b'});
  assert.equal(second.user_id,'original-user');
  assert.equal(f.table('User').length,1);
  assert.deepEqual(f.table('UserRole').filter(row=>row.userId==='original-user').map(row=>row.organization_id).sort(), ['society-a','society-b']);
  await assert.rejects(() => f.resident.onboardResident({name:'Duplicate',phone:'9000000001'}, org), /already registered/);
  await assert.rejects(() => f.resident.update('resident-a',{phone:'9000000002'},org), /shared by multiple societies/);
  assert.equal(f.table('User')[0].mobileNumber,'9000000001');
});
