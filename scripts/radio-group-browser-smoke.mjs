// Local-only integration test. Real LiveKit and real browser media, fixture
// identities/repositories, isolated PostgreSQL and intercepted HTTP. Never touches the real DB.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { RoomServiceClient } from 'livekit-server-sdk';
import { nativeSmoke } from './radio-native-emulator-smoke.mjs';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');
const { AddRadioTransmissionHistory1796801000000 } = require('../dist/database/migrations/1796801000000-AddRadioTransmissionHistory.js');
const { RadioService, radioRoom } = require('../dist/radio/radio.service.js');
const { Organization } = require('../dist/database/entities/organization.entity.js');
const { StaffMember } = require('../dist/database/entities/staff-member.entity.js');
const { UserRole } = require('../dist/database/entities/user-role.entity.js');
const origin = process.env.SOCIETYOS_TEST_FRONTEND_URL || 'http://localhost:3000';
const mediaPort = 17880;
const mediaUrl = 'http://127.0.0.1:' + mediaPort;
const org = randomUUID();
const guards = ['Main Gate Guard', 'Tower Guard', 'Parking Guard'].map((name, i) => ({
  id: randomUUID(), user_id: randomUUID(), name, gate: ['Main Gate', 'Tower A', 'Parking'][i], status: 'Active',
}));
const sessions = guards.map(() => randomUUID());
const context = i => ({
  userId: guards[i].user_id, organizationId: org, organization_id: org,
  isSuperAdmin: false, isCrossOrganization: false, targetOrganizationId: null,
});
const db = {
  query: async (sql, params) => (await pool.query(sql, params)).rows,
  getRepository(entity) {
    if (entity === Organization) return { findOneBy: async where => where.id === org ? { id: org, isActive: true, serviceEndDate: null } : null };
    if (entity === StaffMember) return {
      findOne: async ({ where }) => where.organization_id === org ? guards.find(g => g.user_id === where.user_id) : null,
      find: async ({ where }) => where.organization_id === org ? guards : [],
    };
    if (entity === UserRole) return {
      findOne: async ({ where }) => where.organization_id === org && guards.some(g => g.user_id === where.userId) ? {} : null,
      find: async () => guards.map(g => ({ userId: g.user_id })),
    };
    throw Error('Unexpected repository');
  },
};
const valid = new Set(sessions);
const auth = { validateAccessSession: async sid => { if (!valid.has(sid)) throw Error('Session revoked'); } };
Object.assign(process.env, {
  NODE_ENV: 'development', LIVEKIT_ENABLED: 'true', LIVEKIT_URL: 'ws://127.0.0.1:' + mediaPort,
  LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret',
});
const service = new RadioService(db, auth);
const media = new RoomServiceClient(mediaUrl, 'devkey', 'secret');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn, label, timeout = 25000) {
  const until = Date.now() + timeout;
  let error;
  while (Date.now() < until) {
    try { if (await fn()) return; } catch (e) { error = e; }
    await sleep(150);
  }
  throw Error('Timed out: ' + label + (error ? ' (' + error.message + ')' : ''));
}
async function reload(tab) {
  const previous = await tab.evaluate('performance.timeOrigin');
  await tab.send('Page.reload');
  await wait(() => tab.evaluate(`performance.timeOrigin !== ${previous} && document.readyState === "complete"`), 'new browser document');
}
const profile = await mkdtemp(join(tmpdir(), 'society-radio-smoke-'));
let livekit, chrome, debug;
let pool, pgStarted = false;
const pgDir = join(profile, 'pg-data');
const pgPort = 17883;
const tabs = [];
const tickets = [];
const joinCounts = [0, 0, 0];
const controlFailures = new Set();
const delayedStarts = new Set();
const failures = [];
let mediaLog = '';

async function browser(i) {
  const target = await fetch(debug + '/json/new?about:blank', { method: 'PUT' }).then(r => r.json());
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let next = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  const token = [
    Buffer.from('{"alg":"HS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub: guards[i].user_id, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url'),
    'fixture',
  ].join('.');
  async function intercept(event) {
    const path = new URL(event.request.url).pathname.replace('/api/v1', '');
    const method = event.request.method;
    const payload = event.request.postData ? JSON.parse(event.request.postData) : {};
    let body = [], status = 200;
    try {
      if (method !== 'OPTIONS' && path.startsWith('/radio/') && !valid.has(sessions[i])) {
        throw Object.assign(Error('Session revoked'), { getStatus: () => 401 });
      }
      if (method !== 'OPTIONS' && path.startsWith('/radio/') && controlFailures.has(i)) {
        throw Object.assign(Error('Test control service unavailable'), { getStatus: () => 503 });
      }
      if (method === 'OPTIONS') body = {};
      else if (path === '/auth/refresh-token') body = { accessToken: token };
      else if (path === '/auth/me') body = {
        user: { id: guards[i].user_id, fullName: guards[i].name, mobileNumber: '900000000' + i },
        memberships: [{ role: 'GUARD', organizationId: org, permissions: ['visitor:read', 'visitor:manage'] }],
      };
      else if (path === '/radio/join') { body = await service.join(context(i), sessions[i]); tickets[i] = body; joinCounts[i]++; }
      else if (path === '/radio/roster') body = (await service.roster(context(i))).filter(g => g.id !== guards[i].user_id);
      else if (path === '/radio/direct/open') body = await service.openDirect(context(i), sessions[i], payload.connectionId, payload.targetUserId);
      else if (path === '/radio/direct/state') body = await service.directState(context(i), sessions[i], payload.connectionId);
      else if (path === '/radio/direct/close') body = await service.closeDirect(context(i), sessions[i], payload.connectionId, payload.directId);
      else if (path === '/radio/start') {
        if (delayedStarts.has(i)) await new Promise(resolve => setTimeout(resolve, 1200));
        body = await service.start(context(i), sessions[i], payload.connectionId);
      }
      else if (path === '/radio/emergency/start') body = await service.start(context(i), sessions[i], payload.connectionId, true);
      else if (path === '/radio/history') body = await service.listHistory(context(i));
      else if (path === '/radio/stop') body = await service.stop(context(i), sessions[i], payload.connectionId, payload.leaseId);
      else if (path === '/radio/leave') body = await service.leave(context(i), sessions[i], payload.connectionId);
      else if (path === '/auth/logout') body = {};
    } catch (error) {
      status = error.getStatus?.() || 500;
      body = { message: error.message };
    }
    await send('Fetch.fulfillRequest', {
      requestId: event.requestId, responseCode: status,
      responseHeaders: [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Access-Control-Allow-Origin', value: origin },
        { name: 'Access-Control-Allow-Credentials', value: 'true' },
        { name: 'Access-Control-Allow-Headers', value: 'authorization, content-type, x-portal-role, x-session-mode, x-organization-id' },
        { name: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
      ],
      body: Buffer.from(JSON.stringify(status === 200 ? { success: true, data: body } : { success: false, ...body })).toString('base64'),
    });
  }
  ws.onmessage = event => {
    const m = JSON.parse(event.data);
    if (m.id) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.error) p?.reject(Error(m.error.message)); else p?.resolve(m.result);
    } else if (m.method === 'Fetch.requestPaused') intercept(m.params).catch(e => failures.push(e.message));
  };
  const tab = { ws, send, evaluate, target };
  tabs.push(tab);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/v1/*', requestStage: 'Request' }] });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('societyos:guard:session', JSON.stringify({organizationId:${JSON.stringify(org)},rotationId:'fixture'}));
    localStorage.setItem('societyos:walkie-talkie:settings', JSON.stringify({defaultRadioState:'ON',autoConnectOnLaunch:true}));
    window.testPeerConnections = [];
    const Native = window.RTCPeerConnection;
    if (Native) window.RTCPeerConnection = class extends Native {
      constructor(...args) { super(...args); window.testPeerConnections.push(this); }
    };
  ` });
  await send('Page.navigate', { url: origin + '/walkie-talkie' });
  await wait(() => evaluate('document.querySelector(".wt-status-heading")?.textContent === "Radio ON"'), 'guard ' + i + ' connected');
  return tab;
}

const participants = () => media.listParticipants(radioRoom(org));
const publishing = async () => (await participants()).filter(p => p.permission?.canPublish);
async function mouseHold(tab) {
  await tab.send('Page.bringToFront');
  const point = await tab.evaluate(`(() => {
    const button = document.querySelector('.wt-ptt-button');
    if (!button || button.disabled) throw Error('PTT unavailable');
    button.scrollIntoView({block:'center'});
    const r = button.getBoundingClientRect();
    return {x:r.x+r.width/2,y:r.y+r.height/2};
  })()`);
  await tab.send('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',buttons:1,clickCount:1,...point});
  return point;
}
async function mouseRelease(tab, point) {
  await tab.send('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',buttons:0,clickCount:1,...point});
}
async function hold(tab) {
  await tab.send('Page.bringToFront');
  await tab.evaluate(`document.querySelector('.wt-ptt-button').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,pointerType:'mouse',pointerId:1}))`);
}
async function release(tab) {
  await tab.evaluate(`document.querySelector('.wt-ptt-button').dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,pointerType:'mouse',pointerId:1}))`);
}
async function receivedAudio(tab, from = 0) {
  return tab.evaluate(`(async()=> {
    for(const pc of (window.testPeerConnections || []).slice(${from})) {
      try { for(const stat of (await pc.getStats()).values()) {
        if(stat.type==='inbound-rtp' && (stat.kind==='audio'||stat.mediaType==='audio') && stat.packetsReceived>5) return true;
      }} catch {}
    }
    return false;
  })()`);
}
async function inboundPackets(tab) {
  return tab.evaluate(`(async()=> {
    let count = 0;
    for(const pc of window.testPeerConnections || []) {
      try { for(const stat of (await pc.getStats()).values()) {
        if(stat.type==='inbound-rtp' && (stat.kind==='audio'||stat.mediaType==='audio')) count += stat.packetsReceived || 0;
      }} catch {}
    }
    return count;
  })()`);
}

try {
  // A new empty PostgreSQL cluster in this test's own temporary directory.
  // Unix socket only; never connect to the configured SocietyOS database.
  execFileSync('initdb', ['-D', pgDir, '-A', 'trust', '-U', 'radio_fixture'], { stdio: 'ignore' });
  execFileSync('pg_ctl', ['-D', pgDir, '-l', join(profile, 'pg.log'), '-o', `-h '' -p ${pgPort} -k ${profile}`, '-w', 'start'], { stdio: 'ignore' });
  pgStarted = true;
  pool = new Pool({ host: profile, port: pgPort, user: 'radio_fixture', database: 'postgres' });
  await pool.query('CREATE TABLE organizations (id uuid PRIMARY KEY)');
  await pool.query('INSERT INTO organizations (id) VALUES ($1)', [org]);
  await new AddRadioTransmissionHistory1796801000000().up({ query: async sql => pool.query(sql) });
  console.log('PASS: additive radio history migration on isolated PostgreSQL.');
  // Never use or terminate the owner's existing LiveKit instance.
  let occupied = false;
  try { occupied = (await fetch(mediaUrl + '/', { signal: AbortSignal.timeout(500) })).ok; } catch {}
  if (occupied) throw Error('Test LiveKit port is already occupied');
  livekit = spawn('livekit-server', ['--dev', '--bind', '127.0.0.1', '--node-ip', '127.0.0.1', '--config-body',
    'port: 17880\nrtc:\n  tcp_port: 17881\n  udp_port: 17882\n'], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [livekit.stdout, livekit.stderr]) stream.on('data', chunk => { mediaLog = (mediaLog + chunk).slice(-5000); });
  await wait(async () => (await fetch(mediaUrl + '/')).ok, 'isolated LiveKit');
  service.onModuleInit();
  chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', 'about:blank',
  ], { stdio: 'ignore' });
  await wait(async () => {
    const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
    debug = 'http://127.0.0.1:' + port; return !!port;
  }, 'Chrome');
  const a = await browser(0);
  if (process.argv.includes('--android')) {
    await nativeSmoke({ service, context, sessions, a, hold, release, wait, participants, publishing });
  } else {
  const b = await browser(1);
  await wait(async () => (await participants()).length === 2, 'two live participants');
  assert.equal((await publishing()).length, 0);
  delayedStarts.add(0);
  const firstPress = await mouseHold(a);
  await wait(() => a.evaluate('document.querySelector(".wt-ptt-button")?.classList.contains("is-requesting")'), 'real mouse press shows immediate request state');
  assert.equal(await a.evaluate('document.querySelector(".wt-ptt-button")?.getAttribute("aria-pressed")'), 'false');
  await wait(() => a.evaluate('document.querySelector(".wt-ptt-button")?.getAttribute("aria-pressed")==="true"'), 'first microphone published');
  delayedStarts.delete(0);
  await wait(() => receivedAudio(b), 'second browser receives real audio RTP');
  assert.equal((await publishing())[0].identity, tickets[0].connectionId);
  await assert.rejects(() => service.start(context(1), sessions[1], tickets[1].connectionId), /Channel busy/);
  await assert.rejects(() => service.start(context(1), sessions[1], tickets[0].connectionId), /connection expired/);
  await mouseRelease(a, firstPress);
  await wait(async () => (await publishing()).length === 0, 'first floor revoked');
  delayedStarts.add(0);
  const shortPress = await mouseHold(a);
  await wait(() => a.evaluate('document.querySelector(".wt-ptt-button")?.classList.contains("is-requesting")'), 'short press requesting');
  await mouseRelease(a, shortPress);
  await new Promise(resolve => setTimeout(resolve, 2000));
  assert.equal(await a.evaluate('document.querySelector(".wt-ptt-button")?.getAttribute("aria-pressed")'), 'false');
  await wait(async () => (await publishing()).length === 0, 'late grant released after short press');
  delayedStarts.delete(0);
  console.log('PASS: real browser mouse hold shows pending feedback, release cancels a delayed grant without transmitting.');
  await wait(() => b.evaluate('!document.querySelector(".wt-ptt-button")?.disabled'), 'second PTT ready');
  await hold(b);
  await wait(() => b.evaluate('document.querySelector(".wt-ptt-button")?.getAttribute("aria-pressed")==="true"'), 'second microphone published');
  await wait(() => receivedAudio(a), 'first browser receives real audio RTP');
  await release(b);
  await wait(async () => (await publishing()).length === 0, 'second floor revoked');
  console.log('PASS: two actual Guard page clients exchanged live synthetic-microphone RTP; exclusive floor, scoped connection, release and reverse direction.');
  const c = await browser(2);
  await wait(async () => (await participants()).length === 3, 'third group listener');
  assert.equal(await service.directState(context(2), sessions[2], tickets[2].connectionId), null);
  await assert.rejects(() => service.openDirect(context(0), sessions[0], tickets[0].connectionId, guards[0].user_id), /Invalid private radio recipient/);
  await assert.rejects(() => service.openDirect(context(0), sessions[0], tickets[0].connectionId, randomUUID()), /Recipient radio is not available/);
  const groupPcA = await a.evaluate('window.testPeerConnections.length');
  const groupPcB = await b.evaluate('window.testPeerConnections.length');
  await a.evaluate('document.querySelector("[aria-label=\\"Direct Radio\\"]").click()');
  await wait(() => a.evaluate('Array.from(document.querySelectorAll(".wt-guard-card")).some(card=>card.innerText.includes("Tower Guard")&&card.querySelector("button")?.textContent==="Talk")'), 'recipient in real guard directory');
  await a.evaluate('Array.from(document.querySelectorAll(".wt-guard-card")).find(card=>card.innerText.includes("Tower Guard")).querySelector("button").click()');
  // The explicit connect action also provides a retry if the invitation poll
  // happened to be in flight when the guard was selected.
  await wait(async () => {
    const view = await service.directState(context(0), sessions[0], tickets[0].connectionId);
    if (view) return true;
    await a.evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Connect private radio")?.click()');
    return false;
  }, 'private conversation created');
  const viewA = await service.directState(context(0), sessions[0], tickets[0].connectionId);
  const viewB = await service.directState(context(1), sessions[1], tickets[1].connectionId);
  assert.ok(viewA && viewB);
  assert.equal(viewA.id, viewB.id);
  assert.equal(viewA.ticket.room, viewB.ticket.room);
  assert.notEqual(viewA.ticket.connectionId, viewB.ticket.connectionId);
  assert.notEqual(viewA.ticket.room, radioRoom(org));
  assert.equal(await service.directState(context(2), sessions[2], tickets[2].connectionId), null);
  await assert.rejects(() => service.directState(context(2), sessions[2], tickets[0].connectionId), /connection expired/);
  await assert.rejects(() => service.directState({ ...context(0), organizationId: randomUUID() }, sessions[0], tickets[0].connectionId), /connection expired/);
  await assert.rejects(() => service.start(context(2), sessions[2], viewA.ticket.connectionId), /connection expired/);
  await assert.rejects(() => service.openDirect(context(2), sessions[2], tickets[2].connectionId, guards[0].user_id), /Recipient is busy/);
  assert.deepEqual(await service.closeDirect(context(2), sessions[2], tickets[2].connectionId, viewA.id), { closed: false });
  const privateParticipants = () => media.listParticipants(viewA.ticket.room);
  const privatePublishing = async () => (await privateParticipants()).filter(p => p.permission?.canPublish);
  await wait(async () => (await privateParticipants()).length === 2, 'private pair only');
  assert.deepEqual((await privateParticipants()).map(p=>p.identity).sort(), [viewA.ticket.connectionId, viewB.ticket.connectionId].sort());
  await wait(() => a.evaluate('document.querySelector(".wt-ptt-button") && !document.querySelector(".wt-ptt-button").disabled'), 'private sender ready');
  await wait(() => b.evaluate('document.body.innerText.includes("Private radio · Main Gate Guard") && document.body.innerText.includes("Connected · Group audio paused")'), 'incoming private radio automatically connected');
  await assert.rejects(() => service.start(context(0), sessions[0], tickets[0].connectionId), /End private radio/);
  const outsideBefore = await inboundPackets(c);
  await hold(a);
  await wait(() => a.evaluate('document.querySelector(".wt-ptt-button")?.getAttribute("aria-pressed")==="true"'), 'private mic published');
  await wait(() => receivedAudio(b, groupPcB), 'private receiver got actual new audio RTP');
  assert.equal((await privatePublishing())[0].identity, viewA.ticket.connectionId);
  assert.equal((await publishing()).length, 0, 'private audio not published to group');
  await assert.rejects(() => service.start(context(1), sessions[1], viewB.ticket.connectionId), /Channel busy/);
  await release(a);
  await wait(async () => (await privatePublishing()).length === 0, 'private floor released');
  await b.evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Reply").click()');
  await wait(() => b.evaluate('document.querySelector(".wt-ptt-button") && !document.querySelector(".wt-ptt-button").disabled'), 'private reply ready');
  await hold(b);
  await wait(() => receivedAudio(a, groupPcA), 'private reverse audio RTP');
  assert.equal(await inboundPackets(c), outsideBefore, 'third guard received no private audio packets');
  await release(b);
  await wait(async () => (await privatePublishing()).length === 0, 'private reply floor released');
  await b.evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="End private radio").click()');
  await wait(async () => !(await media.listRooms([viewA.ticket.room])).length, 'private room destroyed');
  await wait(async () => await service.directState(context(0), sessions[0], tickets[0].connectionId) === null, 'sender session closed');
  assert.equal((await participants()).length, 3, 'group connections preserved');
  await a.evaluate('document.querySelector("[aria-label=\\"Group Radio\\"]").click()');
  await wait(() => a.evaluate('document.querySelector(".wt-ptt-button") && !document.querySelector(".wt-ptt-button").disabled'), 'group restored');
  console.log('PASS: two guards exchanged isolated private RTP in both directions; third guard got zero audio packets, no credentials, no speaking or close access. Group restored after ending.');

  // A live ordinary publisher is preempted by a real UI emergency hold.
  await hold(c);
  await wait(async () => (await publishing()).some(p=>p.identity===tickets[2].connectionId), 'ordinary speaker before priority');
  await a.evaluate('document.querySelector("[aria-label=\\"Open emergency radio\\"]").click()');
  await wait(() => a.evaluate('!!document.querySelector(".wt-emergency-arm-btn")'), 'emergency sheet');
  await a.evaluate('document.querySelector(".wt-emergency-arm-btn").click()');
  await wait(() => a.evaluate('!document.querySelector(".wt-emergency-sheet .wt-ptt-button")?.disabled'), 'priority armed');
  await a.evaluate('document.querySelector(".wt-emergency-sheet .wt-ptt-button").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,button:0,pointerType:"mouse",pointerId:1}))');
  await wait(async () => (await publishing()).length === 1 && (await publishing())[0].identity === tickets[0].connectionId, 'priority publisher exclusively granted');
  await wait(() => a.evaluate('document.querySelector(".wt-emergency-sheet .wt-ptt-button")?.getAttribute("aria-pressed")==="true"'), 'emergency UI microphone published');
  const priorityAudioBaseline = await inboundPackets(b);
  await wait(async () => await inboundPackets(b) > priorityAudioBaseline + 5, 'recipient receives fresh emergency RTP');
  await wait(() => b.evaluate('document.body.innerText.includes("Emergency priority · Main Gate Guard")'), 'priority warning received');
  await wait(() => c.evaluate('document.body.innerText.includes("Emergency priority · Main Gate Guard")'), 'interrupted guard sees alert');
  await assert.rejects(() => service.start(context(1), sessions[1], tickets[1].connectionId), /Emergency radio has priority/);
  await assert.rejects(() => service.start(context(1), sessions[1], tickets[1].connectionId, true), /Emergency radio has priority/);
  await assert.rejects(() => service.openDirect(context(1), sessions[1], tickets[1].connectionId, guards[2].user_id), /Emergency radio has priority/);
  await a.evaluate('document.querySelector(".wt-emergency-sheet .wt-ptt-button").dispatchEvent(new PointerEvent("pointerup",{bubbles:true,pointerId:1}))');
  await wait(async () => (await publishing()).length === 0, 'priority released');
  await a.evaluate('document.querySelector("[aria-label=\\"Close Emergency Radio\\"]").click()');
  await wait(() => b.evaluate('!document.body.innerText.includes("Emergency priority · Main Gate Guard")'), 'priority clear');
  await release(c);
  const privateBeforePriority = await service.openDirect(context(0), sessions[0], tickets[0].connectionId, guards[1].user_id);
  await wait(async () => (await media.listParticipants(privateBeforePriority.ticket.room)).length === 2, 'private room before priority');
  const privateLease = await service.start(context(0), sessions[0], privateBeforePriority.ticket.connectionId);
  const priority = await service.start(context(2), sessions[2], tickets[2].connectionId, true);
  assert.equal((await media.listRooms([privateBeforePriority.ticket.room])).length, 0);
  assert.equal((await publishing())[0].identity, tickets[2].connectionId);
  await service.stop(context(2), sessions[2], tickets[2].connectionId, priority.leaseId);
  const historyA = await service.listHistory(context(0));
  const historyB = await service.listHistory(context(1));
  const historyC = await service.listHistory(context(2));
  assert.ok(historyA.some(h => h.id === privateLease.leaseId && h.summary.includes('Emergency interruption')));
  assert.ok(historyB.some(h => h.id === privateLease.leaseId));
  assert.ok(historyA.some(h => h.category === 'emergency'));
  assert.ok(historyC.every(h => h.category !== 'direct'));
  assert.ok(historyC.some(h => h.summary.includes('Emergency interruption')));
  const otherOrg = randomUUID();
  await pool.query('INSERT INTO organizations(id) VALUES ($1)', [otherOrg]);
  await pool.query("INSERT INTO radio_transmissions(id,organization_id,actor_id,actor_name,category,expires_at) VALUES ($1,$2,$3,'Other society fixture','group',now())", [randomUUID(),otherOrg,guards[0].user_id]);
  assert.ok((await service.listHistory(context(0))).every(h=>h.actor!=='Other society fixture'));
  await a.evaluate('document.querySelector("[aria-label=\\"Radio History\\"]").click()');
  await wait(() => a.evaluate('document.querySelectorAll(".wt-history-item").length > 0'), 'persistent history rendered');
  await a.evaluate('document.querySelector("[aria-label=\\"Group Radio\\"]").click()');
  console.log('PASS: emergency priority preempts group and private rooms, rejects competing PTT; PostgreSQL history is private and tenant-scoped, and visible in UI.');

  const sameConnection = tickets[0].connectionId;
  const sameJoinCount = joinCounts[0];
  await a.evaluate('document.querySelector("a[data-tab=queue]").click()');
  await wait(() => a.evaluate('location.pathname.replace(/\\/$/,"")==="/guard" && !!document.querySelector("a[data-tab=walkie-talkie]")'), 'guard queue navigation');
  assert.equal(tickets[0].connectionId, sameConnection);
  assert.equal(joinCounts[0], sameJoinCount, 'no extra admission during navigation');
  assert.ok((await participants()).some(p => p.identity === sameConnection));
  const beforeNavigationAudio = await inboundPackets(a);
  await hold(c);
  await wait(async () => (await publishing()).some(p=>p.identity===tickets[2].connectionId), 'other guard publishes while listener on queue');
  await wait(async () => await inboundPackets(a) > beforeNavigationAudio + 5, 'queue page received fresh audio packets');
  await release(c);
  await wait(async () => (await publishing()).length === 0, 'navigation test floor released');
  await a.evaluate('document.querySelector("a[data-tab=walkie-talkie]").click()');
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Radio ON"'), 'radio page restored');
  assert.equal(joinCounts[0], sameJoinCount, 'return does not create a new room admission');
  console.log('PASS: guard queue navigation preserves the live connection and receives audio; return creates no duplicate join.');

  await a.evaluate('document.querySelector("[aria-label=\\"Snooze radio\\"]").click()');
  await a.evaluate('Array.from(document.querySelectorAll(".wt-snooze-option")).find(b=>b.innerText.includes("Until manually enabled")).click()');
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Snoozed"'), 'manual snooze');
  await wait(async () => !(await participants()).some(p=>p.identity===sameConnection), 'snooze disconnects');
  await reload(a);
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Snoozed" && !!Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Resume")'), 'snooze survives reload');
  assert.equal(joinCounts[0], sameJoinCount, 'snooze reload does not join');
  await a.evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Resume").click()');
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Radio ON"'), 'manual resume reconnects');
  assert.notEqual(tickets[0].connectionId, sameConnection);
  const resumedId = tickets[0].connectionId;
  await a.evaluate('document.querySelector("[aria-label=\\"Snooze radio\\"]").click()');
  await a.evaluate('Array.from(document.querySelectorAll(".wt-snooze-option")).find(b=>b.innerText.includes("5 minutes")).click()');
  await wait(async () => !(await participants()).some(p=>p.identity===resumedId), 'timed snooze disconnects');
  const prefKey = 'societyos:radio:mode:' + org + ':' + guards[0].user_id;
  // Shorten the stored deadline in the disposable fixture only, instead of
  // waiting five real minutes. The normal production UI has no short timer.
  await a.evaluate(`localStorage.setItem(${JSON.stringify(prefKey)},JSON.stringify({mode:'snooze',duration:5,until:Date.now()+2200}))`);
  await reload(a);
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Radio ON"'), 'timed snooze expires and resumes');
  assert.notEqual(tickets[0].connectionId, resumedId);
  console.log('PASS: manual snooze survives reload, resume obtains a fresh admission, and timed snooze automatically reconnects.');

  const beforeOffline = tickets[0].connectionId;
  await hold(a);
  await wait(async () => (await publishing()).some(p=>p.identity===beforeOffline), 'speaker before network loss');
  await a.evaluate('Object.defineProperty(navigator,"onLine",{configurable:true,get:()=>false});window.dispatchEvent(new Event("offline"))');
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Offline"'), 'offline status');
  await wait(async () => !(await participants()).some(p=>p.identity===beforeOffline), 'offline publisher disconnected');
  await a.evaluate('Object.defineProperty(navigator,"onLine",{configurable:true,get:()=>true});window.dispatchEvent(new Event("online"))');
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Radio ON"'), 'online recovery');
  assert.notEqual(tickets[0].connectionId, beforeOffline);
  assert.equal((await publishing()).length, 0, 'no automatic mic replay');
  const beforeFailure = tickets[0].connectionId;
  controlFailures.add(0);
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Reconnecting"'), 'control-plane failure detected');
  await sleep(1800);
  controlFailures.delete(0);
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Radio ON"'), 'control-plane recovery retry');
  assert.notEqual(tickets[0].connectionId, beforeFailure);
  assert.equal((await publishing()).length, 0);
  console.log('PASS: network event and control-plane outage stop publication; reconnect uses fresh admission without restarting the microphone.');

  await c.evaluate('document.querySelector("[aria-label=\\"Turn Radio OFF\\"]")?.click()');
  await wait(async () => (await participants()).length === 2, 'third guard disconnected');
  const nextDirect = await service.openDirect(context(0), sessions[0], tickets[0].connectionId, guards[1].user_id);
  assert.notEqual(nextDirect.id, viewA.id);
  assert.notEqual(nextDirect.ticket.room, viewA.ticket.room);
  assert.deepEqual(await service.closeDirect(context(0), sessions[0], tickets[0].connectionId, viewA.id), { closed: false });
  await wait(async () => (await media.listParticipants(nextDirect.ticket.room)).length === 2, 'new private pair connected');
  valid.delete(sessions[1]);
  await wait(async () => !(await media.listRooms([nextDirect.ticket.room])).length, 'revoked peer private room removed', 18000);
  await wait(async () => (await participants()).length === 1, 'revoked peer main radio removed');
  await wait(() => a.evaluate('!document.body.innerText.includes("Private radio · Tower Guard") && !document.querySelector(".wt-ptt-button")?.disabled'), 'surviving guard returned to group');
  console.log('PASS: a fresh private session has new credentials, stale close is ignored, revoked peer closes the private room and surviving guard returns to group.');
  await hold(a);
  await wait(async () => (await publishing()).length === 1, 'speaker active before disconnect');
  await a.evaluate('document.querySelector("[aria-label=\\"Turn Radio OFF\\"]")?.click()');
  await wait(async () => (await publishing()).length === 0, 'radio off revoked publisher');
  await wait(async () => (await participants()).length === 0, 'radio off removed participant');
  const offJoinCount = joinCounts[0];
  await reload(a);
  await wait(() => a.evaluate('document.querySelector(".wt-status-heading")?.textContent==="Radio OFF"'), 'off reload');
  await sleep(1000);
  assert.equal(joinCounts[0], offJoinCount, 'Radio OFF survives reload');
  assert.deepEqual(failures, []);
  console.log('PASS: radio off disconnects and releases; revoked session evicted from media room.');
  }
} catch (error) {
  console.error(error.message);
  for (const tab of tabs) {
    try { console.error('Page:', String(await tab.evaluate('document.body.innerText')).slice(0, 800)); } catch {}
  }
  console.error('LiveKit log:', mediaLog.slice(-1500));
  process.exitCode = 1;
} finally {
  service.onModuleDestroy();
  for (const tab of tabs) tab.ws.close();
  chrome?.kill('SIGTERM');
  livekit?.kill('SIGTERM');
  await pool?.end().catch(() => undefined);
  if (pgStarted) {
    try { execFileSync('pg_ctl', ['-D', pgDir, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' }); } catch {}
  }
  await sleep(500);
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}