// Opt-in: only a disposable emulator. Never runs against the real database.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export async function nativeSmoke({ service, context, sessions, a, hold, release, wait, participants, publishing }) {
  const serial = process.env.RADIO_TEST_ANDROID_SERIAL;
  assert.match(serial || '', /^emulator-\d+$/);
  const exec = promisify(execFile);
  // Do not block the fixture HTTP server or the browser's radio heartbeat
  // while ADB installs the APK or waits for Android.
  const adb = async (...args) => {
    const { stdout } = await exec('adb', ['-s', serial, ...args], {
      encoding: 'utf8', timeout: args[0] === 'install' ? 120_000 : 25_000,
    });
    return stdout.trim();
  };
  assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1');
  assert.equal(await adb('reverse', '--list'), '', 'Use a disposable emulator with no reverse mappings');
  const pkg = 'com.societyos.guard';
  const owner = randomUUID();
  let pulses = 0, ws, forward, installed = false, currentNativeId;
  const mappings = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/api/v1/radio/native/control') { res.writeHead(401).end(); return; }
      let input = ''; for await (const chunk of req) input += chunk;
      const command = JSON.parse(input);
      const data = await service.nativeControl(req.headers['x-radio-credential'], command);
      if (command.action === 'pulse') pulses++;
      if (command.action === 'rejoin' && data.ticket) currentNativeId = data.ticket.connectionId;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, data }));
    } catch (error) { res.writeHead(error.getStatus?.() || 403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: false })); }
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    for (const [device, host] of [[5050, server.address().port], [17880,17880], [17881,17881]]) {
      await adb('reverse', `tcp:${device}`, `tcp:${host}`); mappings.push(device);
    }
    await adb('install', '-r', fileURLToPath(new URL('../../../mobile/guard-app/android/app/build/outputs/apk/debug/app-debug.apk', import.meta.url)));
    installed = true;
    console.log('PASS: Guard debug APK installed on emulator');
    await adb('shell', 'pm', 'clear', pkg);
    for (const permission of ['POST_NOTIFICATIONS','BLUETOOTH_CONNECT']) await adb('shell', 'pm', 'grant', pkg, `android.permission.${permission}`);
    await adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
    await adb('shell', 'wm', 'dismiss-keyguard');
    await adb('shell', 'am', 'start', '-n', `${pkg}/.MainActivity`);
    let pid, target;
    await wait(async () => { pid = await adb('shell','pidof',pkg); return /^\d+$/.test(pid); }, 'native app process', 12000);
    forward = await adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
    await wait(async () => { const list = await fetch(`http://127.0.0.1:${forward}/json/list`).then(r => r.json()); target = list.find(t => t.type === 'page' && t.url.startsWith('https://localhost')); return !!target; }, 'native WebView', 15000);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve,reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0; const pending = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); };
    async function evaluate(expression) {
      const id = ++seq;
      const result = await new Promise((resolve,reject) => { const timer = setTimeout(() => { pending.delete(id); reject(Error('Native bridge response timeout')); }, 12000); pending.set(id, m => { clearTimeout(timer); pending.delete(id); resolve(m); }); ws.send(JSON.stringify({ id, method:'Runtime.evaluate', params:{ expression, awaitPromise:true, returnByValue:true } })); });
      if (result.error || result.result?.exceptionDetails) throw Error('Native bridge evaluation failed');
      return result.result?.result?.value;
    }
    await wait(() => evaluate('document.readyState === "complete" && typeof window.Capacitor?.nativePromise === "function" && !document.hidden'), 'Capacitor bridge', 25000);
    const call = (method, args = {}) => evaluate(`window.Capacitor.nativePromise('NativeRadio',${JSON.stringify(method)},${JSON.stringify({ owner, ...args })})`);
    await wait(async () => (await call('prepare'))?.allowed === true, 'native radio foreground and permission', 25000);
    const admission = await service.joinNative(context(1), sessions[1]);
    currentNativeId = admission.ticket.connectionId;
    try {
      await call('begin', { ...admission, origin:'http://127.0.0.1:5050', route:'speaker', sound:false, vibration:false });
      await wait(async () => (await participants()).some(p => p.identity === currentNativeId && p.state === 2), 'native LiveKit connection', 35000);
      await wait(async () => (await call('snapshot')).status === 'ON', 'native ON state', 10000);
    } catch (error) {
      // Report only bounded state, not room names, tokens or guard details.
      try {
        const state = await call('snapshot');
        console.error('Native connection diagnostic:', JSON.stringify({
          status: state?.status, nativeService: state?.nativeService,
          controlPulses: pulses, participantStates: (await participants()).map(p => p.state),
          originalAdmissionPresent: (await participants()).some(p => p.identity === admission.ticket.connectionId),
          currentAdmissionPresent: (await participants()).some(p => p.identity === currentNativeId),
        }));
      } catch { console.error('Native service snapshot unavailable'); }
      try {
        const logs = await adb('logcat', '-d', '-t', '1500', '-v', 'brief');
        // Only report error categories, never full log lines that might contain credentials.
        const categories = ['SecurityException','ForegroundServiceStartNotAllowedException','MissingForegroundServiceTypeException','Cleartext HTTP traffic','UnknownHostException','ConnectException','SocketTimeoutException','TimeoutCancellationException','SSLHandshakeException','UnsatisfiedLinkError','FATAL EXCEPTION','ICE connection failed'];
        console.error('Android diagnostic categories:', categories.filter(s => logs.includes(s)).join(', ') || 'none');
      } catch { console.error('Android diagnostics unavailable'); }
      throw error;
    }
    assert.match(await adb('shell','dumpsys','activity','services',pkg), /isForeground=true/);
    console.log('PASS: native APK installed, service foreground, authenticated native LiveKit room joined');
    await hold(a);
    await wait(async () => (await call('debugReceiveStats')).packetsReceived > 5, 'native inbound audio RTP', 10000);
    const baseline = (await call('debugReceiveStats')).packetsReceived;
    console.log('PASS: Android receives actual audio RTP from browser guard');
    await adb('shell','input','keyevent','KEYCODE_HOME');
    await adb('shell','input','keyevent','KEYCODE_SLEEP');
    const before = pulses;
    await wait(() => pulses > before, 'native heartbeat while screen off', 13000);
    assert.match(await adb('shell','dumpsys','power'), /mWakefulness=Asleep|Display Power: state=OFF/);
    assert.match(await adb('shell','dumpsys','activity','services',pkg), /isForeground=true/);
    assert.equal((await publishing()).length, 1);
    await adb('shell','input','keyevent','KEYCODE_WAKEUP');
    await adb('shell','wm','dismiss-keyguard');
    await adb('shell','am','start','-n',`${pkg}/.MainActivity`);
    const after = (await call('debugReceiveStats')).packetsReceived;
    assert.ok(after > baseline, 'audio RTP continued during screen-off interval');
    await release(a);
    console.log('PASS: screen-off/background heartbeat, foreground service and growing native audio packet count');
    await call('end');
    await wait(async () => !(await participants()).some(p => p.identity === currentNativeId), 'native participant removed', 10000);
    console.log('PASS: native radio stop disconnects participant');
  } finally {
    await release(a).catch(() => undefined);
    ws?.close();
    if (installed) { try { await adb('shell','am','force-stop',pkg); } catch {} }
    if (forward) { try { await adb('forward','--remove',`tcp:${forward}`); } catch {} }
    for (const port of mappings) { try { await adb('reverse','--remove',`tcp:${port}`); } catch {} }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
}