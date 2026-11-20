import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import type { Redis } from 'ioredis';
import { DataSource, FindOperator } from 'typeorm';
import type { AuthorizationService } from '../../authorization/authorization.service';
import { User } from '../../database/entities/user.entity';
import { UserRole } from '../../database/entities/user-role.entity';
import { Resident } from '../../database/entities/resident.entity';
import { MaintenanceDue } from '../../database/entities/maintenance-due.entity';
import { Complaint } from '../../database/entities/complaint.entity';
import { Notice } from '../../database/entities/notice.entity';
import { Amenity } from '../../database/entities/amenity.entity';
import { AmenityBooking } from '../../database/entities/amenity-booking.entity';
import { parseResidentAiArguments } from '../ai/resident-ai-tools';
import {
  amenitySlotRange,
  validateAmenityTiming,
} from '../../amenities/amenity-booking.policy';
import { GroqAnswerService } from '../ai/groq-answer.service';
import {
  ResidentAiContextService,
  type ResidentAiScope,
} from '../ai/resident-ai-context.service';
import { WhatsAppAiService } from '../ai/whatsapp-ai.service';
import { WhatsAppWebhookController } from '../whatsapp.controller';
import { WahaWhatsAppProvider } from '../providers/waha-whatsapp.provider';
import type { WhatsAppService } from '../whatsapp.service';
import { validate } from '../../config/config.validation';

const scope: ResidentAiScope = {
  userId: 'user-a',
  organizationId: 'society-a',
  roleId: 'resident-role',
  residentId: 'resident-a',
  societyName: 'Society A',
};
const membership = (id: string) => ({
  userId: 'user-a',
  roleId: 'resident-role',
  organization_id: id,
  role: { name: 'RESIDENT', isActive: true },
  organization: { id, name: id, identifier: id, isActive: true },
});

function matches(row: any, where: any): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value instanceof FindOperator) {
      if (value.type === 'in') return value.value.includes(row[key]);
      if (value.type === 'lessThanOrEqual')
        return row[key] != null && new Date(row[key]) <= value.value;
      if (value.type === 'moreThan') return new Date(row[key]) > value.value;
      if (value.type === 'isNull') return row[key] === null;
      throw new Error('Unsupported fixture operator');
    }
    return value && typeof value === 'object'
      ? row[key] && matches(row[key], value)
      : row[key] === value;
  });
}

function contextFixture() {
  const tables = new Map<any, any[]>([
    [User, [{ id: 'user-a', mobileNumber: '9000000000' }]],
    [UserRole, [membership('society-a')]],
    [
      Resident,
      [
        {
          id: 'resident-a',
          user_id: 'user-a',
          organization_id: 'society-a',
          flat_id: 'flat-a',
          isActive: true,
        },
      ],
    ],
    [MaintenanceDue, []],
    [Complaint, []],
    [Notice, []],
    [Amenity, []],
    [AmenityBooking, []],
  ]);
  const accessed: any[] = [];
  const source = {
    getRepository: (entity: any) => {
      accessed.push(entity);
      const find = async (options: any) => {
        const rows = (tables.get(entity) || []).filter((row) =>
          matches(row, options.where),
        );
        if (options.order)
          rows.sort((a, b) => {
            for (const [key, direction] of Object.entries(options.order)) {
              const comparison = a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0;
              if (comparison)
                return direction === 'DESC' ? -comparison : comparison;
            }
            return 0;
          });
        const selected = rows.slice(0, options.take ?? Infinity);
        return options.select
          ? selected.map((row) =>
              Object.fromEntries(
                Object.keys(options.select).map((key) => [key, row[key]]),
              ),
            )
          : selected;
      };
      return {
        find,
        findOne: async (options: any) => (await find(options))[0] ?? null,
        existsBy: async (where: any) =>
          (tables.get(entity) || []).some((row) => matches(row, where)),
        findAndCount: async (options: any) => [
          await find(options),
          (tables.get(entity) || []).filter((row) =>
            matches(row, options.where),
          ).length,
        ],
      };
    },
  } as unknown as DataSource;
  let permissions = ['due:my', 'complaint:my', 'notice:read', 'amenity:read'];
  const authorization = {
    getRolePermissions: async (id: string) => {
      assert.equal(id, 'resident-role');
      return permissions;
    },
  } as unknown as AuthorizationService;
  return {
    service: new ResidentAiContextService(source, authorization),
    tables,
    accessed,
    deny: () => {
      permissions = [];
    },
  };
}

function botFixture() {
  const saved = new Map<string, string>();
  const redis = {
    get: async (key: string) => saved.get(key) ?? null,
    set: async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && saved.has(key)) return null;
      saved.set(key, value);
      return 'OK';
    },
    incr: async (key: string) => {
      const next = Number(saved.get(key) || '0') + 1;
      saved.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    eval: async (
      _script: string,
      _count: number,
      key: string,
      token: string,
    ) => {
      if (saved.get(key) === token) {
        saved.delete(key);
        return 1;
      }
      return 0;
    },
    disconnect: () => {},
  } as unknown as Redis;
  const sent: Array<{ to: string; text: string }> = [];
  const provider = {
    getSessionName: () => 'session-a',
    getProviderName: () => 'waha',
    resolvePhoneNumber: async (from: string) => from.split('@')[0],
    sendMessage: async (to: string, text: string) => {
      sent.push({ to, text });
      return { success: true };
    },
  };
  let enabled = true;
  const whatsapp = {
    getProvider: () => provider,
    getOrgSettings: async () => ({ isEnabled: enabled }),
  } as unknown as WhatsAppService;
  const context = {
    resolve: async () => ({ scope, question: 'What are my dues?' }),
    currentResident: async () => ({ id: 'resident-a' }),
    read: async () => ({ amount: '1500.00' }),
  } as unknown as ResidentAiContextService;
  const groq = {
    answer: async (
      _q: string,
      _s: string,
      read: (tool: 'get_my_dues') => Promise<unknown>,
    ) => {
      await read('get_my_dues');
      return 'Your recorded dues are INR 1500.00.';
    },
  } as unknown as GroqAnswerService;
  const bot = new WhatsAppAiService(redis, whatsapp, context, groq);
  const message = (id = 'message-a') => ({
    event: 'message',
    session: 'session-a',
    payload: {
      id,
      from: '919000000000@c.us',
      fromMe: false,
      body: 'A private resident question',
      timestamp: Math.floor(Date.now() / 1000),
      hasMedia: false,
    },
  });
  return {
    bot,
    redis,
    saved,
    sent,
    context,
    groq,
    provider,
    message,
    disable: () => {
      enabled = false;
    },
  };
}

test('resident AI authorization, ownership and read-only data', async (suite) => {
  await suite.test(
    'resolves registered Indian phone variants and derives identity from membership',
    async () => {
      const f = contextFixture();
      const result = await f.service.resolve(
        '919000000000',
        'What are my dues?',
      );
      assert.ok('scope' in result);
      assert.equal(result.scope.residentId, 'resident-a');
      assert.equal(result.scope.organizationId, 'society-a');
      assert.equal(
        'reply' in (await f.service.resolve('449000000000', 'my dues')),
        true,
      );
    },
  );
  await suite.test(
    'unknown, ambiguous, inactive and nonresident senders cannot access records',
    async () => {
      for (const change of [
        'unknown',
        'ambiguous',
        'inactive-role',
        'inactive-org',
        'inactive-resident',
        'guard',
      ]) {
        const f = contextFixture();
        if (change === 'unknown') f.tables.set(User, []);
        if (change === 'ambiguous')
          f.tables
            .get(User)!
            .push({ id: 'user-b', mobileNumber: '+919000000000' });
        if (change === 'inactive-role')
          f.tables.get(UserRole)![0].role.isActive = false;
        if (change === 'inactive-org')
          f.tables.get(UserRole)![0].organization.isActive = false;
        if (change === 'inactive-resident')
          f.tables.get(Resident)![0].isActive = false;
        if (change === 'guard') f.tables.get(UserRole)![0].role.name = 'GUARD';
        assert.ok(
          'reply' in (await f.service.resolve('919000000000', 'my dues')),
          change,
        );
        assert.equal(f.accessed.includes(MaintenanceDue), false);
      }
    },
  );
  await suite.test(
    'multiple societies require an explicit verified prefix on every question',
    async () => {
      const f = contextFixture();
      f.tables.get(UserRole)!.push(membership('society-b'));
      f.tables.get(Resident)!.push({
        id: 'resident-b',
        user_id: 'user-a',
        organization_id: 'society-b',
        isActive: true,
      });
      assert.ok(
        'reply' in (await f.service.resolve('919000000000', 'my dues')),
      );
      assert.ok(
        'reply' in
          (await f.service.resolve(
            '919000000000',
            '[society:outsider] my dues',
          )),
      );
      const result = await f.service.resolve(
        '919000000000',
        '[society:society-b] my dues',
      );
      assert.ok('scope' in result);
      assert.equal(result.scope.residentId, 'resident-b');
      assert.equal(result.question, 'my dues');
      assert.ok(
        'reply' in (await f.service.resolve('919000000000', 'my dues')),
      );
    },
  );
  await suite.test(
    'dues exclude other flats, societies and paid rows; money is calculated outside AI',
    async () => {
      const f = contextFixture();
      const row = {
        id: 'due-a',
        organization_id: 'society-a',
        flat_id: 'flat-a',
        status: 'PENDING',
        calculated_amount: '1200.10',
        late_charge: '100.20',
        late_charge_waived: '30.10',
      };
      f.tables.set(MaintenanceDue, [
        row,
        { ...row, flat_id: 'flat-b', calculated_amount: 'secret-flat' },
        {
          ...row,
          organization_id: 'society-b',
          calculated_amount: 'secret-society',
        },
        { ...row, status: 'PAID' },
      ]);
      const result = (await f.service.read(scope, 'get_my_dues')) as any;
      assert.equal(result.dues.length, 1);
      assert.equal(result.dues[0].amount, '1270.20');
      assert.equal(result.totalUnpaidRecords, 1);
      assert.equal(JSON.stringify(result).includes('secret'), false);
    },
  );
  await suite.test(
    'complaints belong to authenticated resident and scope, not a shared flat',
    async () => {
      const f = contextFixture();
      const row = {
        id: 'complaint-a',
        organization_id: 'society-a',
        resident_id: 'resident-a',
        subject: 'My leak',
        status: 'OPEN',
      };
      f.tables.set(Complaint, [
        row,
        { ...row, resident_id: 'neighbor', subject: 'secret-neighbor' },
        { ...row, organization_id: 'society-b', subject: 'secret-society' },
      ]);
      const result = (await f.service.read(scope, 'get_my_complaints')) as any;
      assert.deepEqual(
        result.complaints.map((r: any) => r.subject),
        ['My leak'],
      );
    },
  );
  await suite.test(
    'notices exclude drafts, scheduled, expired, future and other societies',
    async () => {
      const f = contextFixture();
      const row = {
        organization_id: 'society-a',
        status: 'PUBLISHED',
        title: 'Allowed',
        content: 'Water timings',
        published_at: new Date(Date.now() - 1000),
        expires_at: new Date(Date.now() + 86400000),
      };
      f.tables.set(Notice, [
        row,
        { ...row, status: 'DRAFT' },
        { ...row, status: 'SCHEDULED' },
        { ...row, published_at: new Date(Date.now() + 86400000) },
        { ...row, expires_at: new Date(0) },
        { ...row, organization_id: 'society-b' },
      ]);
      const result = (await f.service.read(
        scope,
        'get_society_notices',
      )) as any;
      assert.equal(result.notices.length, 1);
    },
  );
  await suite.test(
    'permissions and membership revocation are checked before every tool query',
    async () => {
      const f = contextFixture();
      f.deny();
      assert.ok(
        'error' in ((await f.service.read(scope, 'get_my_dues')) as any),
      );
      assert.equal(f.accessed.includes(MaintenanceDue), false);
      f.tables.set(UserRole, []);
      assert.ok(
        'error' in ((await f.service.read(scope, 'get_my_complaints')) as any),
      );
      assert.equal(f.accessed.includes(Complaint), false);
    },
  );
  await suite.test(
    'unassigned flats and capped results remain explicit',
    async () => {
      const f = contextFixture();
      f.tables.get(Resident)![0].flat_id = null;
      const result = (await f.service.read(scope, 'get_my_dues')) as any;
      assert.match(result.state, /No flat/);
      assert.equal(f.accessed.includes(MaintenanceDue), false);
      f.tables.set(
        Complaint,
        Array.from({ length: 21 }, (_, i) => ({
          id: `c-${i}`,
          subject: 'Own',
          organization_id: 'society-a',
          resident_id: 'resident-a',
        })),
      );
      const complaints = (await f.service.read(
        scope,
        'get_my_complaints',
      )) as any;
      assert.equal(complaints.complaints.length, 20);
      assert.equal(complaints.totalRecords, 21);
      assert.equal(complaints.truncated, true);
    },
  );
});

test('Groq uses bounded read-only tool calls and redacts upstream failures', async (suite) => {
  const original = globalThis.fetch;
  const old = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'fixture-key';
  const toolCall = (name = 'get_my_dues', args = '{}') => ({
    id: 'call-a',
    type: 'function',
    function: { name, arguments: args },
  });
  try {
    await suite.test('general question has no account reads', async () => {
      globalThis.fetch = async (url, options) => {
        assert.equal(
          String(url),
          'https://api.groq.com/openai/v1/chat/completions',
        );
        assert.equal(
          (options!.headers as any).Authorization,
          'Bearer fixture-key',
        );
        const body = JSON.parse(String(options!.body));
        assert.equal(body.messages.length, 2);
        assert.equal(body.tools.length, 6);
        return Response.json({
          choices: [
            {
              message: { role: 'assistant', content: 'General answer' },
              finish_reason: 'stop',
            },
          ],
        });
      };
      assert.equal(
        await new GroqAnswerService().answer(
          'What is photosynthesis?',
          'Society',
          async () => {
            throw new Error('Unexpected read');
          },
        ),
        'General answer',
      );
    });
    await suite.test(
      'dues tool receives no user-provided identity or society overrides',
      async () => {
        let calls = 0;
        globalThis.fetch = async (_url, options) => {
          const body = JSON.parse(String(options!.body));
          if (!calls++)
            return Response.json({
              choices: [{ message: { tool_calls: [toolCall()] } }],
            });
          assert.equal(body.messages[3].role, 'tool');
          assert.deepEqual(JSON.parse(body.messages[3].content), {
            amount: '1500.00',
          });
          return Response.json({
            choices: [
              { message: { content: 'INR 1500.00' }, finish_reason: 'stop' },
            ],
          });
        };
        const read: string[] = [];
        assert.equal(
          await new GroqAnswerService().answer(
            'my dues',
            'Society',
            async (tool) => {
              read.push(tool);
              return { amount: '1500.00' };
            },
          ),
          'INR 1500.00',
        );
        assert.deepEqual(read, ['get_my_dues']);
      },
    );
    await suite.test(
      'combined questions can read all three tools before a final answer',
      async () => {
        const names = [
          'get_my_dues',
          'get_my_complaints',
          'get_society_notices',
        ];
        let calls = 0;
        const reads: string[] = [];
        globalThis.fetch = async (_url, options) => {
          const body = JSON.parse(String(options!.body));
          if (calls < names.length)
            return Response.json({
              choices: [
                { message: { tool_calls: [toolCall(names[calls++])] } },
              ],
            });
          assert.equal(body.tool_choice, 'none');
          return Response.json({
            choices: [
              {
                message: { content: 'Combined answer' },
                finish_reason: 'stop',
              },
            ],
          });
        };
        assert.equal(
          await new GroqAnswerService().answer(
            'My dues, complaints and notices?',
            'Society',
            async (tool) => {
              reads.push(tool);
              return {};
            },
          ),
          'Combined answer',
        );
        assert.deepEqual(reads, names);
      },
    );
    await suite.test('repeated tool requests are bounded', async () => {
      let reads = 0;
      globalThis.fetch = async () =>
        Response.json({ choices: [{ message: { tool_calls: [toolCall()] } }] });
      await assert.rejects(
        new GroqAnswerService().answer('question', 'Society', async () => {
          reads++;
          return {};
        }),
        /tool limit exceeded/,
      );
      assert.equal(reads, 3);
    });
    await suite.test(
      'unknown tools and injected tool arguments never execute',
      async () => {
        for (const call of [
          toolCall('delete_resident'),
          toolCall('get_my_dues', '{"residentId":"neighbor"}'),
          toolCall('get_my_dues', '[]'),
        ]) {
          globalThis.fetch = async () =>
            Response.json({ choices: [{ message: { tool_calls: [call] } }] });
          await assert.rejects(
            new GroqAnswerService().answer('my dues', 'Society', async () => {
              assert.fail('Unauthorized tool execution');
            }),
          );
        }
      },
    );
    await suite.test(
      'availability forwards only validated amenity/date/slot arguments',
      async () => {
        let calls = 0;
        const args = {
          amenity: 'Clubhouse',
          date: '2099-11-20',
          slot: '10:00 - 11:00',
        };
        globalThis.fetch = async (_url, options) => {
          const body = JSON.parse(String(options!.body));
          const schema = body.tools.find(
            (tool: any) => tool.function.name === 'check_amenity_availability',
          ).function.parameters;
          assert.deepEqual(schema.required, ['amenity', 'date']);
          assert.equal(schema.additionalProperties, false);
          if (!calls++)
            return Response.json({
              choices: [
                {
                  message: {
                    tool_calls: [
                      toolCall(
                        'check_amenity_availability',
                        JSON.stringify(args),
                      ),
                    ],
                  },
                },
              ],
            });
          return Response.json({
            choices: [
              {
                message: {
                  content:
                    'The slot is available. Confirm your request in SocietyOS.',
                },
                finish_reason: 'stop',
              },
            ],
          });
        };
        await new GroqAnswerService().answer(
          'Is the clubhouse free?',
          'Society',
          async (tool, actual) => {
            assert.equal(tool, 'check_amenity_availability');
            assert.deepEqual(actual, args);
            return { status: 'available', bookingCreated: false };
          },
        );
      },
    );
    await suite.test(
      'amenity tools cannot receive injected society, resident or arbitrary arguments',
      async () => {
        for (const args of [
          {
            amenity: 'Clubhouse',
            date: '2099-11-20',
            organizationId: 'outsider',
          },
          { amenity: 'Clubhouse', date: '2099-02-30' },
          { amenity: 'Clubhouse' },
        ]) {
          globalThis.fetch = async () =>
            Response.json({
              choices: [
                {
                  message: {
                    tool_calls: [
                      toolCall(
                        'check_amenity_availability',
                        JSON.stringify(args),
                      ),
                    ],
                  },
                },
              ],
            });
          await assert.rejects(
            new GroqAnswerService().answer(
              'Check availability',
              'Society',
              async () => {
                assert.fail('Invalid arguments reached a reader');
              },
            ),
          );
        }
      },
    );
    await suite.test(
      'provider errors never echo upstream content or credentials',
      async () => {
        globalThis.fetch = async () =>
          Response.json(
            { error: 'private-upstream-data fixture-key' },
            { status: 429 },
          );
        await assert.rejects(
          new GroqAnswerService().answer(
            'question',
            'Society',
            async () => ({}),
          ),
          (error) => {
            assert.equal(
              (error as Error).message,
              'AI provider request failed',
            );
            return true;
          },
        );
      },
    );
    await suite.test(
      'empty or truncated completions fail cleanly',
      async () => {
        for (const result of [
          { choices: [] },
          {
            choices: [
              { message: { content: 'partial' }, finish_reason: 'length' },
            ],
          },
        ]) {
          globalThis.fetch = async () => Response.json(result);
          await assert.rejects(
            new GroqAnswerService().answer(
              'question',
              'Society',
              async () => ({}),
            ),
          );
        }
      },
    );
  } finally {
    globalThis.fetch = original;
    if (old === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = old;
  }
});

test('WhatsApp assistant privacy, webhook admission and delivery lifecycle', async (suite) => {
  const keys = ['WHATSAPP_AI_ENABLED', 'WAHA_WEBHOOK_SECRET'];
  const old = keys.map((key) => process.env[key]);
  process.env.WHATSAPP_AI_ENABLED = 'true';
  process.env.WAHA_WEBHOOK_SECRET = 'fixture-secret';
  try {
    await suite.test(
      'signed webhook accepts asynchronously, replies once and stores only metadata',
      async () => {
        const f = botFixture();
        const controller = new WhatsAppWebhookController(f.redis, f.bot);
        const body = f.message();
        const rawBody = Buffer.from(JSON.stringify(body));
        const sig = createHmac('sha512', 'fixture-secret')
          .update(rawBody)
          .digest('hex');
        await assert.rejects(
          controller.handleWebhook(
            body,
            undefined,
            undefined,
            { rawBody },
            'invalid',
            'sha512',
          ),
          /Invalid webhook signature/,
        );
        assert.equal(f.saved.size, 0);
        assert.deepEqual(
          await controller.handleWebhook(
            body,
            undefined,
            undefined,
            { rawBody },
            sig,
            'sha512',
          ),
          { success: true, accepted: true },
        );
        assert.equal(f.sent.length, 0);
        assert.deepEqual(
          await f.bot.accept({ ...body, id: 'new-event-id-same-message' }),
          { success: true, deduplicated: true },
        );
        await f.bot.onModuleDestroy();
        assert.deepEqual(f.sent, [
          {
            to: '919000000000@c.us',
            text: 'Your recorded dues are INR 1500.00.',
          },
        ]);
        const metadata = JSON.stringify([...f.saved]);
        for (const sensitive of [
          body.payload.body,
          f.sent[0].text,
          '919000000000',
          'resident-a',
        ])
          assert.equal(metadata.includes(sensitive), false);
        assert.ok(
          [...f.saved.keys()].every(
            (key) =>
              key.startsWith('wa:ai:message:') || key.startsWith('wa:ai:rate:'),
          ),
        );
      },
    );
    await suite.test(
      'own messages, wrong sessions, groups, media, old messages and malformed payloads are ignored',
      async () => {
        const f = botFixture();
        const valid = f.message();
        for (const body of [
          null,
          {},
          { ...valid, session: 'other-session' },
          { ...valid, event: 'message.any' },
          ...[
            { fromMe: true },
            { from: '123@g.us' },
            { from: 'status@broadcast' },
            { hasMedia: true },
            { body: '' },
            { timestamp: 1 },
            { timestamp: Date.now() / 1000 + 3600 },
            { id: undefined },
            { type: 'reaction' },
          ].map((patch) => ({
            ...valid,
            payload: { ...valid.payload, ...patch },
          })),
        ]) {
          assert.deepEqual(await f.bot.accept(body), { success: true });
        }
        assert.equal(f.saved.size, 0);
        assert.equal(f.sent.length, 0);
      },
    );
    await suite.test(
      'unsigned callbacks are refused even in development when AI is enabled',
      async () => {
        delete process.env.WAHA_WEBHOOK_SECRET;
        await assert.rejects(
          new WhatsAppWebhookController(botFixture().redis).handleWebhook({}),
          /Webhook verification is not configured/,
        );
        process.env.WAHA_WEBHOOK_SECRET = 'fixture-secret';
      },
    );
    await suite.test(
      'chat concurrency requests retry without consuming next message',
      async () => {
        const f = botFixture();
        await f.bot.accept(f.message('first'));
        await assert.rejects(
          f.bot.accept(f.message('second')),
          /busy or unavailable/,
        );
        assert.equal(
          [...f.saved.keys()].filter((key) => key.startsWith('wa:ai:message:'))
            .length,
          1,
        );
        await f.bot.onModuleDestroy();
      },
    );
    await suite.test(
      'simultaneous requests cannot exceed process admission capacity',
      async () => {
        const f = botFixture();
        const results = await Promise.allSettled(
          Array.from({ length: 9 }, (_, index) => {
            const message = f.message(`message-${index}`);
            message.payload.from = `91900000000${index}@c.us`;
            return f.bot.accept(message);
          }),
        );
        assert.equal(
          results.filter((result) => result.status === 'fulfilled').length,
          8,
        );
        assert.equal(
          results.filter((result) => result.status === 'rejected').length,
          1,
        );
        await f.bot.onModuleDestroy();
      },
    );
    await suite.test(
      'resident lookup failure returns a fixed reply without leaking database errors',
      async () => {
        const f = botFixture();
        Reflect.get(f.bot, 'logger').warn = () => {};
        f.context.resolve = async () => {
          throw new Error('private-database-details');
        };
        await f.bot.accept(f.message());
        await f.bot.onModuleDestroy();
        assert.equal(f.sent.length, 1);
        assert.match(f.sent[0].text, /Resident information is unavailable/);
        assert.equal(
          f.sent[0].text.includes('private-database-details'),
          false,
        );
      },
    );
    await suite.test(
      'Redis outage rejects admission before AI or replies',
      async () => {
        const f = botFixture();
        f.redis.get = async () => {
          throw new Error('fixture-outage');
        };
        await assert.rejects(f.bot.accept(f.message()), /busy or unavailable/);
        assert.equal(f.sent.length, 0);
      },
    );
    await suite.test(
      'master switch and membership revocation block protected replies',
      async () => {
        for (const disabled of [true, false]) {
          const f = botFixture();
          if (disabled) f.disable();
          else f.context.currentResident = async () => null;
          await f.bot.accept(f.message());
          await f.bot.onModuleDestroy();
          assert.equal(f.sent.length, 0);
        }
      },
    );
    await suite.test(
      'provider timeout sends a fixed fallback without error content',
      async () => {
        const f = botFixture();
        const logs: string[] = [];
        Reflect.get(f.bot, 'logger').warn = (message: string) =>
          logs.push(message);
        f.groq.answer = async () => {
          throw new Error('private-question and fixture-secret');
        };
        await f.bot.accept(f.message());
        await f.bot.onModuleDestroy();
        assert.equal(f.sent.length, 1);
        assert.match(f.sent[0].text, /could not answer/);
        assert.equal(
          JSON.stringify([...f.sent, ...logs]).includes('private-question'),
          false,
        );
      },
    );
    await suite.test(
      'unknown residents receive registration guidance without invoking Groq',
      async () => {
        const f = botFixture();
        f.context.resolve = async () => ({
          reply: 'Please register with your society office.',
        });
        f.groq.answer = async () => {
          assert.fail('Unknown resident reached Groq');
        };
        await f.bot.accept(f.message());
        await f.bot.onModuleDestroy();
        assert.equal(
          f.sent[0].text,
          'Please register with your society office.',
        );
      },
    );
    await suite.test(
      'rate limits prevent excess model calls and replies',
      async () => {
        const f = botFixture();
        let calls = 0;
        f.redis.incr = async () => 101;
        f.groq.answer = async () => {
          calls++;
          return 'unexpected';
        };
        await f.bot.accept(f.message());
        await f.bot.onModuleDestroy();
        assert.equal(calls, 0);
        assert.equal(f.sent.length, 0);
      },
    );
    await suite.test(
      'feature switch disables all assistant storage and processing',
      async () => {
        process.env.WHATSAPP_AI_ENABLED = 'false';
        const f = botFixture();
        assert.deepEqual(await f.bot.accept(f.message()), { success: true });
        assert.equal(f.saved.size, 0);
        process.env.WHATSAPP_AI_ENABLED = 'true';
      },
    );
    await suite.test(
      'help advertises amenities and notices without chat-history boilerplate',
      async () => {
        const f = botFixture();
        f.context.resolve = async () => ({ scope, question: 'help' });
        f.groq.answer = async () => {
          assert.fail('Help must not call AI');
        };
        await f.bot.accept(f.message());
        await f.bot.onModuleDestroy();
        assert.equal(f.sent.length, 1);
        assert.match(f.sent[0].text, /clubhouse/i);
        assert.match(f.sent[0].text, /fitness center/i);
        assert.match(f.sent[0].text, /latest five notices/i);
        assert.doesNotMatch(f.sent[0].text, /history|independently|storage/i);
      },
    );
  } finally {
    keys.forEach((key, index) => {
      if (old[index] === undefined) delete process.env[key];
      else process.env[key] = old[index];
    });
  }
});

const futureBookingDay = '2099-11-20';
function amenityFixture() {
  const f = contextFixture();
  const clubhouse = {
    id: 'club-a',
    organization_id: 'society-a',
    name: 'Clubhouse Banquet & Party Hall',
    code: 'HALL-01',
    description: 'Event hall with seating',
    category: 'Events',
    location: 'Block A',
    capacity: 100,
    open_time: '09:00',
    close_time: '17:00',
    slot_duration: '60 mins',
    price: '500.00',
    guest_fee: '20.00',
    status: 'Active',
    status_text: 'Open',
  };
  const gym = {
    ...clubhouse,
    id: 'gym-a',
    name: 'Fitness Center & Gym',
    code: 'GYM-01',
    category: 'Fitness',
    slot_duration: 'Open Access',
    price: '0.00',
  };
  f.tables.set(Amenity, [
    clubhouse,
    gym,
    {
      ...clubhouse,
      id: 'foreign-club',
      organization_id: 'society-b',
      name: 'Foreign secret facility',
    },
  ]);
  const booking = (
    slot: string,
    status = 'Approved',
    patch: Record<string, unknown> = {},
  ) => ({
    id: `booking-${slot}-${status}`,
    organization_id: 'society-a',
    amenity_id: 'club-a',
    amenity: clubhouse.name,
    resident_id: 'neighbor',
    resident: 'Private neighbor name',
    flat: 'Private flat',
    date: futureBookingDay,
    slot,
    status,
    ...patch,
  });
  return { ...f, clubhouse, gym, booking };
}

test('amenity details, booking availability and latest notices remain scoped and accurate', async (suite) => {
  await suite.test(
    'catalog returns configured facility details and excludes other societies and resource IDs',
    async () => {
      const f = amenityFixture();
      const result = (await f.service.read(
        scope,
        'get_society_amenities',
      )) as any;
      assert.equal(result.amenities.length, 2);
      assert.equal(result.amenities[0].name, f.clubhouse.name);
      assert.equal(result.amenities[0].capacity, 100);
      assert.equal(result.amenities[0].bookingFee, '500.00');
      assert.equal(result.amenities[0].location, 'Block A');
      assert.equal(result.amenities[0].opensAt, '09:00');
      assert.equal(JSON.stringify(result).includes('Foreign secret'), false);
      assert.equal(JSON.stringify(result).includes('club-a'), false);
      const gym = (await f.service.read(scope, 'get_society_amenities', {
        amenity: 'fitness centre',
      })) as any;
      assert.equal(gym.amenities[0].name, f.gym.name);
    },
  );
  await suite.test(
    'an empty booking day is available, with no reservation created',
    async () => {
      const f = amenityFixture();
      const result = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'clubhouse', date: futureBookingDay },
      )) as any;
      assert.equal(result.status, 'available');
      assert.deepEqual(result.freeWindows, ['09:00 - 17:00']);
      assert.equal(result.bookingCreated, false);
      assert.equal(f.tables.get(AmenityBooking)!.length, 0);
    },
  );
  await suite.test(
    'pending and approved slots block overlapping periods without exposing booking owners',
    async () => {
      const f = amenityFixture();
      f.tables.set(AmenityBooking, [
        f.booking('10:00 AM - 11:00 AM', 'Pending'),
        f.booking('13:00 - 15:00'),
        f.booking('09:00 - 17:00', 'Cancelled'),
        f.booking('09:00 - 17:00', 'Rejected'),
        f.booking('09:00 - 17:00', 'Revoked'),
        f.booking('09:00 - 17:00', 'Approved', {
          organization_id: 'society-b',
        }),
        f.booking('09:00 - 17:00', 'Approved', { amenity_id: 'gym-a' }),
        f.booking('09:00 - 17:00', 'Approved', { date: '2099-11-21' }),
      ]);
      const result = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'clubhouse', date: futureBookingDay },
      )) as any;
      assert.equal(result.status, 'partially_booked');
      assert.deepEqual(result.freeWindows, [
        '09:00 - 10:00',
        '11:00 - 13:00',
        '15:00 - 17:00',
      ]);
      assert.equal(result.occupiedSlots.length, 2);
      const text = JSON.stringify(result);
      for (const privateValue of [
        'Private neighbor',
        'Private flat',
        'neighbor',
        'resident_id',
        'booking-',
      ])
        assert.equal(text.includes(privateValue), false);
      const overlap = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'clubhouse', date: futureBookingDay, slot: '10:30 - 11:30' },
      )) as any;
      assert.equal(overlap.status, 'booked');
      const adjacent = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'clubhouse', date: futureBookingDay, slot: '11:00 - 12:00' },
      )) as any;
      assert.equal(adjacent.status, 'available');
    },
  );
  await suite.test(
    'overlapping bookings merge correctly and full days do not advertise free slots',
    async () => {
      const f = amenityFixture();
      f.tables.set(AmenityBooking, [
        f.booking('09:00 - 13:00'),
        f.booking('12:00 - 17:00'),
      ]);
      const result = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'community hall', date: futureBookingDay },
      )) as any;
      assert.equal(result.status, 'fully_booked');
      assert.deepEqual(result.freeWindows, []);
    },
  );
  await suite.test(
    'clubhouse full-day/evening and gym open-access labels retain valid availability',
    async () => {
      const f = amenityFixture();
      f.clubhouse.slot_duration = 'Full Day / Evening';
      const club = (await f.service.read(scope, 'check_amenity_availability', {
        amenity: 'clubhouse',
        date: futureBookingDay,
      })) as any;
      assert.equal(club.status, 'available');
      assert.equal(club.requiredSlotMinutes, null);
      assert.deepEqual(club.freeWindows, ['09:00 - 17:00']);
      const gym = (await f.service.read(scope, 'check_amenity_availability', {
        amenity: 'gym',
        date: futureBookingDay,
      })) as any;
      assert.equal(gym.status, 'available');
    },
  );
  await suite.test(
    'closed amenities, past dates and invalid slots cannot be declared available',
    async () => {
      const f = amenityFixture();
      for (const slot of [
        '08:00 - 09:00',
        '16:30 - 17:30',
        '10:00 - 12:00',
        'evening',
      ]) {
        const result = (await f.service.read(
          scope,
          'check_amenity_availability',
          { amenity: 'clubhouse', date: futureBookingDay, slot },
        )) as any;
        assert.equal(result.status, 'invalid_slot');
      }
      const past = (await f.service.read(scope, 'check_amenity_availability', {
        amenity: 'clubhouse',
        date: '2000-01-01',
      })) as any;
      assert.equal(past.status, 'past_date');
      f.clubhouse.status = 'Closed (Maintenance)';
      const closed = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'clubhouse', date: futureBookingDay },
      )) as any;
      assert.equal(closed.status, 'closed');
    },
  );
  await suite.test(
    'malformed and unlinked legacy bookings return unknown availability',
    async () => {
      for (const patch of [{ slot: 'Legacy full day' }, { amenity_id: null }]) {
        const f = amenityFixture();
        f.tables.set(AmenityBooking, [
          f.booking('10:00 - 11:00', 'Approved', patch),
        ]);
        const result = (await f.service.read(
          scope,
          'check_amenity_availability',
          { amenity: 'clubhouse', date: futureBookingDay },
        )) as any;
        assert.equal(result.status, 'unknown');
      }
    },
  );
  await suite.test(
    'ambiguous or unknown facilities require clarification instead of choosing another amenity',
    async () => {
      const f = amenityFixture();
      f.tables
        .get(Amenity)!
        .push({ ...f.gym, id: 'gym-b', name: 'Outdoor Gym', code: 'GYM-02' });
      const ambiguous = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'gym', date: futureBookingDay },
      )) as any;
      assert.match(ambiguous.error, /Several amenities/);
      const missing = (await f.service.read(
        scope,
        'check_amenity_availability',
        { amenity: 'Secret unknown', date: futureBookingDay },
      )) as any;
      assert.match(missing.error, /No matching amenity/);
      assert.equal(f.accessed.includes(AmenityBooking), false);
    },
  );
  await suite.test(
    'own booking statuses exclude neighbors, unowned legacy records and other societies',
    async () => {
      const f = amenityFixture();
      f.tables.set(AmenityBooking, [
        f.booking('10:00 - 11:00', 'Pending', {
          resident_id: 'resident-a',
          resident: 'Own name',
        }),
        f.booking('11:00 - 12:00'),
        f.booking('12:00 - 13:00', 'Approved', { resident_id: null }),
        f.booking('13:00 - 14:00', 'Approved', {
          resident_id: 'resident-a',
          organization_id: 'society-b',
        }),
      ]);
      const result = (await f.service.read(scope, 'get_my_amenity_bookings', {
        amenity: 'Clubhouse',
        date: futureBookingDay,
      })) as any;
      assert.equal(result.bookings.length, 1);
      assert.equal(result.bookings[0].status, 'Pending');
      assert.equal(JSON.stringify(result).includes('Private neighbor'), false);
    },
  );
  await suite.test(
    'permission denial, membership revocation and invalid arguments prevent amenity queries',
    async () => {
      const f = amenityFixture();
      for (const args of [
        { amenity: 'Clubhouse', date: '2099-02-30' },
        { amenity: 'Clubhouse' },
        {
          amenity: 'Clubhouse',
          date: futureBookingDay,
          organizationId: 'society-b',
        },
      ]) {
        const result = (await f.service.read(
          scope,
          'check_amenity_availability',
          args,
        )) as any;
        assert.ok(result.error);
      }
      f.deny();
      assert.ok(
        (
          (await f.service.read(scope, 'check_amenity_availability', {
            amenity: 'Clubhouse',
            date: futureBookingDay,
          })) as any
        ).error,
      );
      f.tables.set(UserRole, []);
      assert.ok(
        ((await f.service.read(scope, 'get_my_amenity_bookings')) as any).error,
      );
      assert.equal(f.accessed.includes(Amenity), false);
      assert.equal(f.accessed.includes(AmenityBooking), false);
    },
  );
  await suite.test(
    'latest notices are the newest five published, unexpired records only',
    async () => {
      const f = amenityFixture();
      const now = Date.now();
      const rows = Array.from({ length: 7 }, (_, i) => ({
        id: `notice-${i}`,
        organization_id: 'society-a',
        title: `Notice ${i}`,
        content: 'A published announcement',
        priority: 'NORMAL',
        status: 'PUBLISHED',
        published_at: new Date(now - (i + 1) * 60000),
        expires_at: new Date(now + 86400000),
      }));
      f.tables.set(Notice, [
        rows[6],
        rows[3],
        rows[1],
        rows[0],
        rows[2],
        rows[5],
        rows[4],
        { ...rows[0], title: 'Draft secret', status: 'DRAFT' },
        { ...rows[0], title: 'Scheduled secret', status: 'SCHEDULED' },
        {
          ...rows[0],
          title: 'Future publication',
          published_at: new Date(now + 86400000),
        },
        { ...rows[0], title: 'Expired', expires_at: new Date(now - 60000) },
        { ...rows[0], title: 'Foreign secret', organization_id: 'society-b' },
      ]);
      const result = (await f.service.read(
        scope,
        'get_society_notices',
      )) as any;
      assert.deepEqual(
        result.notices.map((row: any) => row.title),
        ['Notice 0', 'Notice 1', 'Notice 2', 'Notice 3', 'Notice 4'],
      );
      assert.equal(result.totalRecords, 7);
      assert.equal(result.truncated, true);
    },
  );
});

test('shared booking time rules and tool arguments reject invalid ranges and identities', () => {
  assert.deepEqual(amenitySlotRange('12:00 AM - 01:00 AM'), [0, 60]);
  assert.deepEqual(amenitySlotRange('12:00 PM - 01:00 PM'), [720, 780]);
  for (const slot of [
    '24:00 - 25:00',
    '10:60 - 11:00',
    '10:00 - 09:00',
    '13:00 PM - 14:00 PM',
  ])
    assert.throws(() => amenitySlotRange(slot));
  const amenity = {
    open_time: '09:00',
    close_time: '17:00',
    slot_duration: '1 Hour',
  };
  assert.doesNotThrow(() => validateAmenityTiming(amenity, '10:00 - 11:00'));
  assert.throws(() => validateAmenityTiming(amenity, '10:00 - 12:00'));
  assert.throws(() =>
    parseResidentAiArguments('get_society_notices', { date: futureBookingDay }),
  );
  assert.throws(() =>
    parseResidentAiArguments('get_my_amenity_bookings', {
      residentId: 'neighbor',
    }),
  );
});

test('WAHA hidden identity resolution and reply addressing', async () => {
  const original = globalThis.fetch;
  const keys = ['NODE_ENV', 'WAHA_BASE_URL', 'WAHA_SESSION_NAME'];
  const old = keys.map((key) => process.env[key]);
  process.env.NODE_ENV = 'test';
  process.env.WAHA_BASE_URL = 'http://fixture.invalid';
  process.env.WAHA_SESSION_NAME = 'session-a';
  try {
    const provider = new WahaWhatsAppProvider();
    assert.equal(
      await provider.resolvePhoneNumber('919000000000@c.us'),
      '919000000000',
    );
    globalThis.fetch = async (url) => {
      assert.equal(
        String(url),
        'http://fixture.invalid/api/session-a/lids/1234567890%40lid',
      );
      return Response.json({ lid: '1234567890@lid', pn: '919000000000@c.us' });
    };
    assert.equal(
      await provider.resolvePhoneNumber('1234567890@lid'),
      '919000000000',
    );
    globalThis.fetch = async () =>
      Response.json({ lid: 'different@lid', pn: '919000000000@c.us' });
    assert.equal(await provider.resolvePhoneNumber('1234567890@lid'), null);
    globalThis.fetch = async () =>
      Response.json({ lid: '1234567890@lid', pn: null });
    assert.equal(await provider.resolvePhoneNumber('1234567890@lid'), null);
    let sent = false;
    globalThis.fetch = async (_url, init) => {
      if (init?.method === 'GET') return Response.json({ status: 'WORKING' });
      assert.equal(JSON.parse(String(init?.body)).chatId, '1234567890@lid');
      sent = true;
      return Response.json({ id: 'message-id' });
    };
    assert.equal(
      (await provider.sendMessage('1234567890@lid', 'fixture reply')).success,
      true,
    );
    assert.equal(sent, true);
  } finally {
    globalThis.fetch = original;
    keys.forEach((key, i) => {
      if (old[i] === undefined) delete process.env[key];
      else process.env[key] = old[i];
    });
  }
});

test('AI configuration requires a key, signed webhooks and real transport; lowercase existing key works', () => {
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://fixture',
    JWT_ACCESS_TOKEN_SECRET: 'fixture-access',
    JWT_REFRESH_TOKEN_SECRET: 'fixture-refresh',
    WHATSAPP_AI_ENABLED: 'true',
    groq_api_key: 'fixture-key',
    WAHA_WEBHOOK_SECRET: 'fixture-webhook',
    WHATSAPP_PROVIDER: 'waha',
  };
  assert.doesNotThrow(() => validate(env));
  assert.throws(
    () => validate({ ...env, groq_api_key: '' }),
    /Missing GROQ_API_KEY/,
  );
  assert.throws(
    () => validate({ ...env, WAHA_WEBHOOK_SECRET: '' }),
    /Missing WAHA_WEBHOOK_SECRET/,
  );
  assert.throws(
    () => validate({ ...env, WHATSAPP_PROVIDER: 'mock' }),
    /requires the WAHA provider/,
  );
});
