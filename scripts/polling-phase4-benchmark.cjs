/* Isolated local benchmark. Never reads .env, starts the application module,
 * uses configured URLs, or sends provider messages. Requirements: Node 22,
 * project dependencies, initdb, pg_ctl, redis-server and a writable /tmp. */
'use strict';
const assert = require('node:assert/strict');
const { fork, spawn, execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { userInfo, cpus, totalmem, platform, arch } = require('node:os');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const { once } = require('node:events');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const compiled = resolve(__dirname, '../node_modules/.cache/societyos-phase4');
const moduleAt = path => require(join(compiled, path + '.js'));
const mb = n => Math.round(n / 1048576 * 10) / 10;
const round = n => Math.round(n * 100) / 100;
const stats = values => {
  const s = [...values].sort((a, b) => a - b);
  const q = p => s.length ? round(s[Math.max(0, Math.ceil(s.length * p) - 1)]) : null;
  return { count: s.length, p50_ms: q(.5), p95_ms: q(.95), p99_ms: q(.99), max_ms: q(1) };
};
const pgPort = 55444;
const profileCount = 500;
const socketsCount = 24; // preserve the gateway's 30 handshakes/IP/minute limit
const root = realpathSync('/tmp');

async function server(base) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.ok(base.startsWith(join(root, 'societyos-perf-')) && existsSync(join(base, 'redis.sock')));
  require('reflect-metadata');
  const { DataSource } = require('typeorm');
  const { Module, ValidationPipe } = require('@nestjs/common');
  const { NestFactory } = require('@nestjs/core');
  const { JwtService } = require('@nestjs/jwt');
  const Redis = require('ioredis');
  const { ENTITY_LIST } = moduleAt('database/data-source');
  const entity = name => { const e = ENTITY_LIST.find(e => e.name === name); assert.ok(e, name); return e; };
  const { AuthController } = moduleAt('auth/controllers/auth.controller');
  const { AuthGuard } = moduleAt('auth/guards/auth.guard');
  const { AuthService } = moduleAt('auth/auth.service');
  const { AuthSessions } = moduleAt('auth/auth-sessions');
  const { AuthorizationService } = moduleAt('authorization/authorization.service');
  const { OrganizationContextService } = moduleAt('organization/organization-context.service');
  const { OrganizationGuard } = moduleAt('organization/organization.guard');
  const { PermissionGuard } = moduleAt('authorization/permission.guard');
  const { NotificationController } = moduleAt('notifications/notification.controller');
  const { NotificationService } = moduleAt('notifications/notification.service');
  const { PushTokenService } = moduleAt('notifications/push-token.service');
  const { VisitorLiveGateway } = moduleAt('visitors/live/visitor-live.gateway');
  const { VisitorLiveAuthorization } = moduleAt('visitors/live/visitor-live.authorization');
  const { VisitorLiveEvents } = moduleAt('visitors/live/visitor-live.events');
  const { TransformInterceptor } = moduleAt('common/interceptors/transform.interceptor');
  const { PostgresDeliveryStore } = moduleAt('notifications/delivery/delivery.store');
  const { NotificationCategory } = moduleAt('notifications/notification-preferences.policy');
  const { MaintenanceAccrualService } = moduleAt('maintenance/maintenance-accrual.service');
  const redis = new Redis({ path: join(base, 'redis.sock'), maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: true });
  const source = new DataSource({ type: 'postgres', host: base, port: pgPort, username: userInfo().username, database: 'postgres', entities: ENTITY_LIST, synchronize: false, logging: false, extra: { max: 10 } });
  let app;
  let measurement;
  let statements = 0;
  const jwt = new JwtService();
  try {
    await redis.connect(); await redis.ping(); await source.initialize();
    // Minimal synthetic table layout from TypeORM metadata. Real indexes used
    // by these paths are represented; this is not a migration/schema audit.
    for (const name of ['User', 'Role', 'Permission', 'RolePermission', 'UserRole', 'Organization', 'Resident', 'VisitorVisit', 'Notification', 'NotificationDelivery']) {
      const m = source.getMetadata(entity(name));
      const columns = m.columns.map(c => {
        const type = c.type === 'enum' ? 'varchar' : source.driver.normalizeType(c);
        const fallback = c.type === 'enum' ? (c.default === undefined ? undefined : `'${c.default}'`) : source.driver.normalizeDefault(c);
        return `"${c.databaseName}" ${type}${c.isArray ? '[]' : ''}${c.isNullable ? '' : ' NOT NULL'}${fallback === undefined ? '' : ` DEFAULT ${fallback}`}`;
      });
      columns.push(`PRIMARY KEY (${m.primaryColumns.map(c => `"${c.databaseName}"`).join(', ')})`);
      await source.query(`CREATE TABLE "${m.tableName}" (${columns.join(', ')})`);
    }
    await source.query('CREATE INDEX ON residents (user_id, organization_id)');
    await source.query('CREATE INDEX ON notifications (organization_id, recipient_user_id)');
    await source.query('CREATE INDEX ON notification_deliveries (channel, state, next_attempt_at)');
    await source.query("CREATE INDEX ON notification_deliveries (lease_until) WHERE state='PROCESSING'");
    await source.query(`CREATE TABLE maintenance_dues (id uuid PRIMARY KEY, organization_id uuid NOT NULL, flat_id uuid NOT NULL,
      status varchar NOT NULL, due_date date NOT NULL, calculated_amount numeric NOT NULL, late_charge numeric NOT NULL,
      late_charge_waived numeric NOT NULL DEFAULT 0, late_charge_policy jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const orgs = Array.from({length: 6}, (_, i) => ({ id: randomUUID(), name: `Synthetic society ${i}`, featurePlan: i === 5 ? 'COMMUNITY' : 'COMPLETE' }));
    const roleId = randomUUID();
    await source.getRepository(entity('Organization')).insert(orgs);
    await source.getRepository(entity('Role')).insert({ id: roleId, name: 'RESIDENT' });
    for (const name of ['visitor:my', 'notification:read']) {
      const id = randomUUID(); await source.getRepository(entity('Permission')).insert({ id, name });
      await source.getRepository(entity('RolePermission')).insert({ roleId, permissionId: id });
    }
    const fixtures = Array.from({length: profileCount}, (_, i) => ({
      id: randomUUID(), resident: randomUUID(), visit: randomUUID(), organizationId: orgs[i % orgs.length].id,
      featurePlan: orgs[i % orgs.length].featurePlan, mobileNumber: `fixture-${i}`,
    }));
    const now = new Date();
    const insert = async (name, rows) => {
      for (let i = 0; i < rows.length; i += 200) await source.getRepository(entity(name)).insert(rows.slice(i, i + 200));
    };
    await insert('User', fixtures.map(f => ({ id: f.id, mobileNumber: f.mobileNumber })));
    await insert('UserRole', fixtures.map(f => ({ userId: f.id, roleId, organization_id: f.organizationId })));
    await insert('Resident', fixtures.map(f => ({ id: f.resident, user_id: f.id, organization_id: f.organizationId, app_access_status: true, name: 'Synthetic resident' })));
    await insert('VisitorVisit', fixtures.map(f => ({ id: f.visit, organization_id: f.organizationId, visitor_id: randomUUID(), host_resident_id: f.resident })));
    await insert('Notification', fixtures.flatMap(f => Array.from({length: 40}, (_, i) => ({
      id: randomUUID(), organization_id: f.organizationId, recipient_user_id: f.id, type: 'GENERAL',
      title: 'Synthetic notification', body: 'Performance fixture only', created_at: new Date(now.getTime() - i * 60000),
    }))));
    for (const org of orgs) await source.query(`INSERT INTO maintenance_dues (id, organization_id, flat_id, status, due_date, calculated_amount, late_charge, late_charge_policy)
      VALUES ($1, $2, $3, 'PENDING', CURRENT_DATE + 30, 1000, 0, $4)`, [randomUUID(), org.id, randomUUID(), JSON.stringify({ type: 'FIXED', value: 10, graceDays: 0, frequency: 'DAILY', start: 'FIRST_DAY', autoAccrue: true })]);
    await source.query('ANALYZE');
    const sessions = new AuthSessions(redis);
    for (const f of fixtures) {
      const { session } = await sessions.create(f.id, 3600);
      f.token = jwt.sign({ sub: f.id, sid: session.id }, { secret: process.env.JWT_ACCESS_TOKEN_SECRET, expiresIn: '30m', algorithm: 'HS256' });
    }
    // No real provider or application DatabaseModule is imported/initialized.
    const notification = new NotificationService(source, new PushTokenService(source), { sendToTokens: async () => { throw Error('Provider disabled in benchmark'); } });
    class BenchmarkModule {}
    Module({ controllers: [AuthController, NotificationController], providers: [
      { provide: DataSource, useValue: source }, { provide: 'REDIS_CLIENT', useValue: redis }, JwtService,
      AuthorizationService, AuthService, AuthGuard, OrganizationContextService, OrganizationGuard, PermissionGuard,
      { provide: NotificationService, useValue: notification }, VisitorLiveEvents, VisitorLiveAuthorization, VisitorLiveGateway,
    ] })(BenchmarkModule);
    app = await NestFactory.create(BenchmarkModule, { logger: false, abortOnError: false });
    app.setGlobalPrefix('api/v1'); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.listen(0, '127.0.0.1');
    source.logger.logQuery = () => { statements++; };
    const events = app.get(VisitorLiveEvents);
    const memory = () => process.memoryUsage();
    const redisStats = async () => {
      const [command, mem] = await Promise.all([redis.info('commandstats'), redis.info('memory')]);
      return { evals: Number(command.match(/cmdstat_eval:calls=(\d+)/)?.[1] || 0), memory_mib: mb(Number(mem.match(/\bused_memory:(\d+)/)?.[1] || 0)) };
    };
    const pool = source.driver.master;
    const begin = async () => {
      assert.ok(!measurement); const redisBefore = await redisStats();
      const lag = monitorEventLoopDelay({ resolution: 10 }); lag.enable();
      const m = { start: performance.now(), cpu: process.cpuUsage(), statements, redisBefore, lag, peakRss: memory().rss, peakHeap: memory().heapUsed, peakWaiting: 0 };
      m.sample = () => { const p = memory(); m.peakRss = Math.max(m.peakRss, p.rss); m.peakHeap = Math.max(m.peakHeap, p.heapUsed); m.peakWaiting = Math.max(m.peakWaiting, pool.waitingCount || 0); };
      m.timer = setInterval(m.sample, 100); m.timer.unref(); measurement = m;
    };
    const end = async () => {
      const m = measurement; assert.ok(m); measurement = undefined;
      clearInterval(m.timer); m.sample(); m.lag.disable();
      const ms = performance.now() - m.start; const cpu = process.cpuUsage(m.cpu); const after = await redisStats();
      return { elapsed_ms: round(ms), node_cpu_percent_one_core: round((cpu.user + cpu.system) / 1000 / ms * 100),
        node_peak_rss_mib: mb(m.peakRss), node_peak_heap_mib: mb(m.peakHeap), node_end_heap_mib: mb(memory().heapUsed),
        event_loop_p95_ms: round(m.lag.percentile(95) / 1e6), sql_statements: statements - m.statements,
        redis_session_evals: after.evals - m.redisBefore.evals, redis_used_mib: after.memory_mib,
        pg_pool_connections: pool.totalCount, pg_peak_pool_waiters_sampled: m.peakWaiting };
    };
    process.send({ ready: true, port: app.getHttpServer().address().port, fixtures });
    await new Promise((done, reject) => {
      process.on('message', async message => {
        const { id, op } = message;
        try {
          let result;
          if (op === 'begin') result = await begin();
          else if (op === 'end') result = await end();
          else if (op === 'publish') { const f = fixtures[message.index]; assert.ok(f); events.publish({ id: f.visit, organization_id: f.organizationId, updatedAt: new Date(message.at) }, 'visit.status_changed'); }
          else if (op === 'revoke') await sessions.revokeAll(fixtures[message.index].id);
          else if (op === 'idleJobs') {
            const store = new PostgresDeliveryStore(source, undefined, 'PUSH', [NotificationCategory.COMPLAINT]);
            const accrual = new MaintenanceAccrualService(source);
            for (let i = 0; i < 60; i++) assert.equal(await store.claim(), null);
            for (let i = 0; i < 10; i++) await accrual.refreshAll();
          } else if (op === 'shutdown') { process.send({ id, result: true }); done(); return; }
          else throw Error('Unknown benchmark operation');
          process.send({ id, result });
        } catch (error) { process.send({ id, error: error.message }); }
      });
      process.on('disconnect', done);
    });
  } finally {
    if (measurement) { clearInterval(measurement.timer); measurement.lag.disable(); }
    if (app) await app.close();
    if (source.isInitialized) await source.destroy();
    redis.disconnect();
  }
}

async function parent() {
  const { io } = require(resolve(__dirname, '../../../frontend/node_modules/socket.io-client'));
  assert.ok(existsSync(join(compiled, 'auth/auth.service.js')), 'Compile the isolated benchmark first via npm run perf:phase4');
  const stageSeconds = Number(process.argv.find(a => a.startsWith('--stage-seconds='))?.split('=')[1] ?? 8);
  assert.ok(Number.isInteger(stageSeconds) && stageSeconds >= 5 && stageSeconds <= 120, 'Use --stage-seconds=5..120');
  const base = mkdtempSync(join(root, 'societyos-perf-'));
  const data = join(base, 'pg');
  const env = { PATH: process.env.PATH, HOME: userInfo().homedir, USER: userInfo().username, LC_ALL: 'C', LANG: 'C', NODE_ENV: 'test', JWT_ACCESS_TOKEN_SECRET: randomBytes(32).toString('hex') };
  let pgStarted = false, redisProcess, child, pgPid;
  const clients = [], pending = new Map();
  let next = 0;
  const cmd = (file, args) => execFileSync(file, args, { env, stdio: 'pipe', timeout: 30000, encoding: 'utf8' });
  const send = (op, extra = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { pending.delete(id); reject(Error(`Benchmark IPC timeout: ${op}`)); }, 30000);
    pending.set(id, { resolve, reject, timer }); child.send({ id, op, ...extra });
  });
  const waitUntil = async (predicate, ms = 5000) => { const until = performance.now() + ms; while (!predicate()) { if (performance.now() >= until) throw Error('Benchmark condition timed out'); await sleep(20); } };
  const stages = [];
  try {
    cmd('initdb', ['-D', data, '--auth=trust', '--no-locale']);
    try { cmd('pg_ctl', ['-D', data, '-l', join(base, 'pg.log'), '-o', `-h '' -k ${base} -p ${pgPort} -c max_connections=30`, '-w', 'start']); }
    catch (error) { if (existsSync(join(base, 'pg.log'))) console.error(readFileSync(join(base, 'pg.log'), 'utf8').slice(-3000)); throw error; }
    pgStarted = true; pgPid = Number(readFileSync(join(data, 'postmaster.pid'), 'utf8').split('\n')[0]);
    redisProcess = spawn('redis-server', ['--port', '0', '--unixsocket', join(base, 'redis.sock'), '--unixsocketperm', '700', '--save', '', '--appendonly', 'no', '--dir', base], { env, stdio: 'ignore' });
    redisProcess.on('error', () => {});
    await waitUntil(() => existsSync(join(base, 'redis.sock')));
    child = fork(__filename, ['--server', base], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const boot = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Benchmark server startup timeout')), 60000);
      child.on('message', message => {
        if (message.ready) { clearTimeout(timer); resolve(message); }
        else if (message.id) { const p = pending.get(message.id); if (!p) return; pending.delete(message.id); clearTimeout(p.timer); message.error ? p.reject(Error(message.error)) : p.resolve(message.result); }
      });
      child.on('exit', code => { clearTimeout(timer); reject(Error(`Benchmark server exited: ${code}`)); for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('Benchmark server exited')); } pending.clear(); });
      child.on('error', reject);
    });
    const { fixtures, port } = boot;
    const origin = `http://127.0.0.1:${port}`;
    const headers = f => ({ authorization: `Bearer ${f.token}`, 'x-organization-id': f.organizationId });
    const request = async (f, route, organizationId = f.organizationId) => {
      const response = await fetch(`${origin}/api/v1/${route}`, { headers: { ...headers(f), 'x-organization-id': organizationId }, signal: AbortSignal.timeout(8000) });
      const body = await response.json(); return { status: response.status, data: body.data ?? body };
    };
    const open = (f, organizationId = f.organizationId, denied = false) => new Promise((resolve, reject) => {
      const socket = io(origin + '/visitors-live', { transports: ['websocket'], reconnection: false, timeout: 8000,
        extraHeaders: { Origin: 'http://127.0.0.1:3000' }, auth: { accessToken: f.token, organizationId } });
      clients.push(socket); const timer = setTimeout(() => { socket.disconnect(); reject(Error('Socket handshake timeout')); }, 10000);
      socket.once('connect', () => { clearTimeout(timer); if (denied) { socket.disconnect(); reject(Error('Unauthorized socket accepted')); } else resolve(socket); });
      socket.once('connect_error', error => { clearTimeout(timer); socket.disconnect(); denied ? resolve(null) : reject(error); });
    });
    const live = fixtures.map((f, index) => ({ f, index })).filter(x => x.f.featurePlan === 'COMPLETE').slice(0, socketsCount);
    const receipt = new Map(), issued = new Map(), eventErrors = [];
    await Promise.all(live.map(async entry => {
      entry.socket = await open(entry.f);
      entry.socket.on('visitor.live.v1', event => {
        const key = event.visitId + ':' + event.occurredAt;
        if (event.organizationId !== entry.f.organizationId || event.visitId !== entry.f.visit || !issued.has(key) || receipt.has(key)) eventErrors.push('unexpected or duplicate visitor delivery');
        else receipt.set(key, performance.now() - issued.get(key));
      });
    }));
    const foreign = fixtures.find(f => f.organizationId !== live[0].f.organizationId);
    const community = fixtures.find(f => f.featurePlan === 'COMMUNITY');
    await open(live[0].f, foreign.organizationId, true); await open(community, community.organizationId, true);
    assert.ok([401,403].includes((await request(live[0].f, 'notifications/page', foreign.organizationId)).status));
    const emit = async entry => {
      const at = new Date().toISOString(), key = entry.f.visit + ':' + at;
      assert.ok(!issued.has(key)); issued.set(key, performance.now()); await send('publish', { index: entry.index, at }); return key;
    };
    const checkDelivery = async key => { await waitUntil(() => receipt.has(key), 8000); assert.equal(eventErrors.length, 0); };
    await checkDelivery(await emit(live[0]));
    // Sample process RSS and cumulative CPU separately. Postgres summed RSS
    // can double-count shared pages; cumulative CPU deltas assume stable workers.
    const seconds = value => {
      const parts = value.split('-');
      return (parts.length === 2 ? Number(parts[0]) * 86400 : 0) + parts.at(-1).split(':').reduce((a, v) => a * 60 + Number(v), 0);
    };
    const ps = () => {
      const rows = cmd('ps', ['-axo', 'pid=,ppid=,rss=,time=']).trim().split('\n').map(line => { const [pid, ppid, rss, time] = line.trim().split(/\s+/); return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss), cpu: seconds(time) }; });
      const pg = rows.filter(r => r.pid === pgPid || r.ppid === pgPid);
      const redis = rows.find(r => r.pid === redisProcess.pid);
      return { pg: mb(pg.reduce((a,r) => a + r.rss * 1024, 0)), redis: mb((redis?.rss || 0) * 1024),
        pgCpu: pg.reduce((a,r) => a + r.cpu, 0), redisCpu: redis?.cpu ?? 0, pgPids: pg.map(r => r.pid).sort((a,b) => a-b).join(',') };
    };
    const measure = async (name, work) => {
      await send('begin'); const baseline = ps(); const peak = { ...baseline };
      let stablePg = true;
      const sample = setInterval(() => { const p = ps(); peak.pg = Math.max(peak.pg, p.pg); peak.redis = Math.max(peak.redis, p.redis); stablePg &&= p.pgPids === baseline.pgPids; }, 1000);
      let result;
      try { result = await work(); } finally { clearInterval(sample); }
      const serverMetrics = await send('end'); const p = ps();
      const cpuPercent = (after, before) => round(Math.max(0, after - before) / (serverMetrics.elapsed_ms / 1000) * 100);
      const stage = { name, ...result, ...serverMetrics, pg_peak_sum_rss_mib_not_unique: Math.max(peak.pg, p.pg), redis_peak_rss_mib: Math.max(peak.redis, p.redis),
        pg_cpu_percent_one_core_sampled: stablePg && p.pgPids === baseline.pgPids ? cpuPercent(p.pgCpu, baseline.pgCpu) : null,
        redis_cpu_percent_one_core_sampled: cpuPercent(p.redisCpu, baseline.redisCpu) };
      stages.push(stage); console.log(JSON.stringify(stage)); return stage;
    };
    // A full actual 20-second revalidation sweep, not an accelerated mock.
    await measure('idle_24_sockets', async () => { await sleep(22000); assert.ok(live.every(x => x.socket.connected)); return { socket_clients: socketsCount }; });
    assert.ok(stages[0].sql_statements >= socketsCount * 6, 'idle sweep did not execute');
    await measure('idle_jobs_60_claims_10_accrual_scans', async () => { await send('idleJobs'); return { empty_claims: 60, accrual_scans: 10 }; });
    assert.equal(stages[1].sql_statements, 70, 'idle jobs should issue one statement per call');
    let seq = 0;
    // Each worker holds at most one request in flight. This is saturation-style
    // concurrency, not a claim about logged-in user capacity or a production SLA.
    for (const concurrency of [5, 20, 50, 100]) {
      await measure(`mixed_http_${concurrency}_in_flight`, async () => {
        const latency = [], auth = [], inbox = [], errors = [], keys = [];
        const start = performance.now(), until = start + stageSeconds * 1000;
        const worker = async () => {
          while (performance.now() < until) {
            const i = seq++; const f = fixtures[i % fixtures.length];
            const route = i % 3 === 0 ? 'auth/me' : 'notifications/page?page=1';
            const before = performance.now();
            try {
              const { status, data } = await request(f, route);
              if (status !== 200) throw Error(`HTTP ${status}`);
              if (route === 'auth/me') assert.equal(data.user.id, f.id);
              else { assert.equal(data.items.length, 20); assert.ok(data.items.every(item => item.recipient_user_id === f.id && item.organization_id === f.organizationId)); }
              const elapsed = performance.now() - before; latency.push(elapsed); (route === 'auth/me' ? auth : inbox).push(elapsed);
            } catch (error) { errors.push(String(error.message).slice(0, 100)); }
          }
        };
        const producer = async () => { for (let j = 0; j < stageSeconds; j++) { if (j) await sleep(1000); keys.push(await emit(live[(concurrency + j) % live.length])); } };
        await Promise.all([producer(), ...Array.from({length: concurrency}, worker)]);
        const elapsed = (performance.now() - start) / 1000;
        await Promise.all(keys.map(checkDelivery));
        return { concurrency, socket_clients: socketsCount, requests: latency.length + errors.length, successes: latency.length, errors: errors.length,
          error_examples: [...new Set(errors)].slice(0, 3), requests_per_second: round((latency.length + errors.length) / elapsed),
          http: stats(latency), auth_me: stats(auth), notification_page: stats(inbox), visitor_delivery: stats(keys.map(key => receipt.get(key))) };
      });
      assert.equal(stages.at(-1).errors, 0, 'HTTP failures at this offered load');
      assert.ok(live.every(x => x.socket.connected));
    }
    const revoked = live[0]; await send('revoke', { index: revoked.index });
    const revokedAt = new Date().toISOString(); await send('publish', { index: revoked.index, at: revokedAt });
    await waitUntil(() => !revoked.socket.connected, 8000);
    assert.ok([401,403].includes((await request(revoked.f, 'auth/me')).status));
    assert.equal(eventErrors.length, 0);
    const report = { generated_at: new Date().toISOString(), host: { platform: platform(), arch: arch(), logical_cpus: cpus().length, ram_mib: mb(totalmem()) },
      fixtures: { societies: 6, residents: profileCount, notification_rows: profileCount * 40, socket_clients: socketsCount, pg_pool_max: 10, seconds_per_http_stage: stageSeconds },
      validation: { cross_society_http_denied: true, cross_society_socket_denied: true, community_socket_denied: true, revoked_session_denied_and_disconnected: true, cross_recipient_or_duplicate_events: eventErrors.length }, stages,
      limitations: ['Selected actual Nest controllers, guards, services and gateway in an isolated process, not full main.ts or production topology.', 'Loopback HTTP/WebSocket, synthetic tables/indexes, private local PostgreSQL/Redis; no WAN/TLS, WAHA, Firebase, LiveKit media, native device, frontend rendering or production data.', 'CPU is percent of one core; PostgreSQL/Redis CPU is sampled from process CPU deltas (PostgreSQL is null if its process set changes); PostgreSQL sum RSS includes shared pages and is not unique memory. Client load generator runs on the same host. Short closed-loop benchmark is not a sustained capacity certification.'] };
    const output = process.argv.find(a => a.startsWith('--output='))?.slice('--output='.length);
    if (output) writeFileSync(resolve(output), JSON.stringify(report, null, 2) + '\n');
    console.log('PHASE4_BENCHMARK_PASSED ' + JSON.stringify(report));
  } finally {
    for (const client of clients) client.disconnect();
    if (child && child.exitCode === null && child.signalCode === null) {
      try { await send('shutdown'); } catch { /* stop child below */ }
      child.disconnect();
      const stopped = once(child, 'exit');
      await Promise.race([stopped, sleep(3000)]);
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await stopped; }
    }
    if (redisProcess && redisProcess.exitCode === null && redisProcess.signalCode === null) { const stopped = once(redisProcess, 'exit'); redisProcess.kill('SIGTERM'); await stopped; }
    if (pgStarted) { cmd('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); pgStarted = false; }
    // Only this script's freshly-created private directory is removed.
    if (!pgStarted) rmSync(base, { recursive: true, force: true });
  }
}

(process.argv[2] === '--server' ? server(process.argv[3]) : parent()).catch(error => { console.error(error.stack || error.message); process.exitCode = 1; if (process.connected) process.disconnect(); });