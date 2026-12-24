#!/usr/bin/env node
// Install, update and uninstall tests of the Windows installers, for a throwaway
// GitHub runner: it installs, kills processes and deletes the app's data.
//
//   node scripts/windows-installer-test.mjs <setup|msi> <old-installer> <new-installer> [before|wizard|window|inplace|mixed|mixed-before]
//
// `before` only records what an update does while the old core runs; it fails
// only when the test itself cannot run. `wizard` runs only the cases that click
// through the installer and those with a core that never answers.
// `window` runs only the msi's full wizard while the old window is open.
// `inplace` runs only the setup.exe updates over an installed copy, any version:
// nothing is uninstalled first, so "Delete the application data" never shows.
// `mixed` installs the old version with the other kind of file (.msi under a new
// setup.exe, and the reverse): nothing may change. `mixed-before` only records.
// LT_WAY and LT_LOAD narrow it to one way of running and `idle` or `busy`.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const [kind, OLD, NEW, mode] = process.argv.slice(2);
if (process.env.CI !== 'true' || process.platform !== 'win32') throw new Error('Runs only on a Windows CI runner.');
if (!['setup', 'msi'].includes(kind) || !OLD || !NEW) throw new Error('usage: <setup|msi> <old> <new> [before|wizard]');
const before = mode === 'before';
const mixed = mode === 'mixed' || mode === 'mixed-before';

const env = process.env;
// From the file name, as collect-release.mjs writes it. A canary is named
// 0.3.1-canary.5 and registers as 0.3.1-5 (the msi with a dot).
const label = /_([^_\\/]+)_windows_/.exec(NEW)?.[1];
if (!label) throw new Error(`No version in the file name: ${NEW}`);
const VERSION = label.replace('-canary.', kind === 'msi' ? '.' : '-');
const kindOf = (file) => (file.toLowerCase().endsWith('.msi') ? 'msi' : 'setup');
const installDir = (k) => path.join(k === 'msi' ? env.ProgramFiles : env.LOCALAPPDATA, 'Local Transcribe');
const INSTALL = installDir(kind);
const DATA = path.join(env.LOCALAPPDATA, 'Local Transcript Core');
const TMP = path.join(env.RUNNER_TEMP, `wit-${kind}`);
const PIPE = `\\\\.\\pipe\\local-transcript-core-${env.USERNAME}`;
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const note = (line) => { console.log(line); results.push(line); };
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  note(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ` (${detail})` : ''}`);
}

function run(exe, args, opts = {}) {
  const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 600_000, ...opts });
  if (r.error) throw new Error(`${exe} ${args.join(' ')}: ${r.error.message}`);
  return r;
}
const ps = (script) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).stdout.trim();

// ---- installers ----
let logs = 0;
let rebootWanted = false; // the msi log of the last install asked for a restart
function install(file, { busy = false } = {}) {
  const log = path.join(TMP, `msi-${++logs}.log`);
  const msi = kindOf(file) === 'msi';
  const r = msi
    ? run('msiexec.exe', ['/i', file, '/qn', '/norestart', '/l*v', log])
    : run(file, ['/S']);
  note(`  installer ${path.basename(file)} ${busy ? 'while busy ' : ''}exit code ${r.status}`);
  if (msi && existsSync(log)) {
    const text = readFileSync(log, 'utf16le');
    rebootWanted = /Must reboot to complete/i.test(text);
    const lines = text.split(/\r?\n/).filter((l) => /in use|reboot|restart manager|RmShutdown|LtStopCore|Local Transcribe is|return value 3|Error 1[0-9]{3}/i.test(l));
    for (const l of lines.slice(0, 25)) console.log(`    msi: ${l}`);
  }
  return r.status;
}

const registered = () => ps(`Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'Local Transcribe' | ForEach-Object { "$($_.PSChildName)|$($_.DisplayVersion)" }`)
  .split(/\r?\n/).filter(Boolean).map((l) => { const [key, version] = l.split('|'); return { key, version }; });

function uninstall(of = kind) {
  const INSTALL = installDir(of);
  if (of === 'msi') {
    const found = registered().find((r) => r.key.startsWith('{'));
    if (!found) return 0;
    return run('msiexec.exe', ['/x', found.key, '/qn', '/norestart', '/l*v', path.join(TMP, `msi-${++logs}.log`)]).status;
  }
  const un = path.join(INSTALL, 'uninstall.exe');
  if (!existsSync(un)) return 0;
  // `_?=` runs the uninstaller in place so its exit code is ours; NSIS wants it last and unquoted.
  return run(un, ['/S', `_?=${INSTALL}`], { windowsVerbatimArguments: true }).status;
}

// ---- what is installed ----
function files(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out); else out.push(p);
  }
  return out;
}
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const PROGRAMS = ['local-transcribe.exe', 'ltcd.exe', 'ltc.exe', 'lt-whisper.exe'];
const hashes = (dir = INSTALL) => Object.fromEntries(PROGRAMS.map((n) => [n, existsSync(path.join(dir, n)) ? sha(path.join(dir, n)) : null]));

/** The programs a package carries, unpacked without installing it. */
function packed(file) {
  const dir = path.join(TMP, `packed-${++logs}`);
  if (kindOf(file) === 'msi') run('msiexec.exe', ['/a', file, '/qn', `TARGETDIR=${dir}`]);
  else run('C:\\Program Files\\7-Zip\\7z.exe', ['x', '-y', `-o${dir}`, file]);
  const all = files(dir);
  return Object.fromEntries(PROGRAMS.map((n) => {
    const hit = all.find((p) => path.basename(p).toLowerCase() === n);
    return [n, hit ? sha(hit) : null];
  }));
}
const same = (a, b) => PROGRAMS.every((n) => a[n] === b[n]);
const differing = (a, b) => PROGRAMS.filter((n) => a[n] !== b[n]).join(', ');

// ---- the core ----
function pids(name = 'ltcd.exe') {
  return run('tasklist.exe', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH']).stdout
    .split(/\r?\n/).filter((l) => l.startsWith('"')).map((l) => Number(l.split('","')[1]));
}
let nextId = 0;
function rpc(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const socket = net.connect(PIPE);
    let text = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`${method}: no answer in 15 s`)); }, 15_000);
    socket.on('error', (e) => { clearTimeout(timer); reject(new Error(`${method}: ${e.message}`)); });
    socket.on('connect', () => socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`));
    socket.on('data', (d) => {
      text += d;
      for (const line of text.split('\n').slice(0, -1)) {
        const msg = JSON.parse(line);
        if (msg.id !== id) continue;
        clearTimeout(timer);
        socket.end();
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`)); else resolve(msg.result);
      }
    });
  });
}
const answers = async () => { try { return await rpc('core.status'); } catch { return null; } };

/** An engine that answers `--version` and then never finishes: a transcription that stays running. */
const fakeEngine = path.join(TMP, 'whisper-cli.bat');
writeFileSync(fakeEngine, '@echo off\r\nif "%~1"=="--version" (echo fake 1.0& exit /b 0)\r\nping -n 900 127.0.0.1 >nul\r\n');

async function startCore(dir = INSTALL) {
  const child = spawn(path.join(dir, 'ltcd.exe'), [], {
    detached: true, stdio: 'ignore', cwd: env.RUNNER_TEMP,
    env: { ...env, WHISPER_CLI_PATH: fakeEngine },
  });
  child.on('error', () => {});
  child.unref();
  for (let i = 0; i < 100; i++) {
    const s = await answers();
    if (s) return s;
    await sleep(100);
  }
  throw new Error('The installed core did not answer within 10 s.');
}

function killAll() {
  for (const n of ['local-transcribe.exe', 'ltcd.exe', 'ltc.exe', 'PING.EXE']) run('taskkill.exe', ['/F', '/T', '/IM', n]);
}
async function clean() {
  killAll();
  await sleep(1500);
  uninstall();
  // Windows can hold a folder for a moment after its programs end.
  const gone = { recursive: true, force: true, maxRetries: 20, retryDelay: 500 };
  rmSync(INSTALL, gone);
  rmSync(DATA, gone);
}

// ---- meetings and settings ----
function wav() {
  const rate = 8000, n = 12000; // 1.5 s of an 8-bit tone, small enough for one request
  const b = Buffer.alloc(44 + n);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34);
  b.write('data', 36); b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(90 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return b.toString('base64');
}
async function seed() {
  // A transcription only starts with a model file present; the fake engine never reads it.
  const models = path.join(env.LOCALAPPDATA, 'Local Transcribe', 'models');
  mkdirSync(models, { recursive: true });
  writeFileSync(path.join(models, 'ggml-base.en.bin'), 'not a real model');
  const now = Date.now();
  for (const id of ['ci-kept', 'ci-busy']) {
    await rpc('db.put', { store: 'meetings', value: { id, title: `Spotkanie ${id} żółć`, createdAt: now, startedAt: now, endedAt: now + 1500, durationMs: 1500, transcriptionStatus: 'not_started' } });
    await rpc('recordings.writeChunk', { request: { meetingId: id, track: '', name: '000000.wav', dataBase64: wav() } });
  }
  await rpc('db.put', { store: 'segments', value: { id: 'ci-kept-0', meetingId: 'ci-kept', index: 0, startMs: 0, endMs: 1000, text: 'Zażółć gęślą jaźń.' } });
  await rpc('settings.set', { key: 'ci-setting', value: { kept: true, name: 'żółć' } });
}
async function snapshot() {
  const meetings = await rpc('db.getAll', { store: 'meetings' });
  return JSON.stringify({
    meetings: meetings.sort((a, b) => a.id.localeCompare(b.id)),
    segments: await rpc('db.getAll', { store: 'segments' }),
    setting: await rpc('settings.get', { key: 'ci-setting' }),
    audio: await rpc('recordings.list', { meetingId: 'ci-kept' }),
  });
}

async function makeBusy() {
  await rpc('transcription.start', { meetingId: 'ci-busy' });
  await sleep(2000);
  const s = await rpc('core.status');
  if (!s.busy) throw new Error(`The core is not busy after transcription.start: ${JSON.stringify(await rpc('db.get', { store: 'meetings', key: 'ci-busy' }))}`);
}

async function freshOld() {
  await clean();
  const code = install(OLD);
  if (code !== 0) throw new Error(`Old installer failed with ${code}`);
  const status = await startCore();
  await seed();
  return status;
}

// ---- scenarios ----
/** Nobody closes anything: the 0.2.0 window is open, with the core it started itself. */
async function updateWithAppOpen(expected) {
  note('\n### Update over 0.2.0 while its window is open (core idle)');
  await clean();
  if (install(OLD) !== 0) throw new Error('Old installer failed');
  spawn(path.join(INSTALL, 'local-transcribe.exe'), [], { detached: true, stdio: 'ignore' }).unref();
  let status = null;
  for (let i = 0; i < 100 && !(status = await answers()); i++) await sleep(200);
  check('the 0.2.0 window started its core', !!status, `pid ${status?.pid}`);
  await sleep(5000);
  await seed();
  const data = await snapshot();
  const code = install(NEW);
  await sleep(5000);
  check('update with the window open exits 0', code === 0, `exit ${code}`);
  if (kind === 'msi') check('no restart is needed to finish', !rebootWanted);
  check('the old core was stopped', !pids().includes(status.pid));
  const now = hashes();
  check('every program is the new one', same(now, expected), differing(now, expected));
  if (!(await answers())) await startCore();
  check('meetings and settings are unchanged', (await snapshot()) === data);
}

async function updateOverRunningCore(busy, expected) {
  note(`\n### Update over 0.2.0 while its core is ${busy ? 'busy (transcribing)' : 'idle'}`);
  const status = await freshOld();
  if (busy) await makeBusy();
  const old = hashes();
  const data = await snapshot();
  note(`  old core: pid ${status.pid}`);
  const code = install(NEW, { busy });
  await sleep(2000);
  const alive = pids().includes(status.pid);
  const now = hashes();
  note(`  old core process still running: ${alive}`);
  note(`  programs that are still the old ones: ${PROGRAMS.filter((n) => now[n] && now[n] === old[n]).join(', ') || 'none'}`);
  note(`  programs that are not the new ones: ${differing(now, expected) || 'none'}`);
  note(`  registered version: ${registered().map((r) => r.version).join(', ') || 'none'}`);
  return { status, old, data, code, alive, now };
}

// ---- the installer's windows, clicked the way a person does ----
const clicker = path.join(TMP, 'wizard.ps1');
writeFileSync(clicker, `param([string]$names, [string]$click = '', [string]$how = '')
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Name Ui -Namespace '' -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f); [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h); [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);'
$ids = @(Get-Process -Name ($names -split ',') -ErrorAction SilentlyContinue | ForEach-Object Id)
$any = [Windows.Automation.Condition]::TrueCondition
$buttons = @()
foreach ($w in [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $any)) {
  if ($ids -notcontains $w.Current.ProcessId) { continue }
  foreach ($e in $w.FindAll([Windows.Automation.TreeScope]::Subtree, $any)) {
    $n = $e.Current.Name
    if (-not $n) { continue }
    "text $($n -replace '\\s+', ' ')"
    if ($e.Current.IsEnabled -and $e.Current.NativeWindowHandle) { $buttons += $e }
  }
}
if ($click) {
  foreach ($p in $click -split ',') {
    $hit = $buttons | Where-Object { ($_.Current.ClassName -like '*Button*') -and (($_.Current.Name -replace '&', '') -match "^$p( >)?$") } | Select-Object -First 1
    if (-not $hit) { continue }
    $h = [IntPtr]$hit.Current.NativeWindowHandle
    # A message box takes BM_CLICK only while it is the active window.
    [void][Ui]::SetForegroundWindow([Ui]::GetAncestor($h, 2))
    # BM_CLICK, or what a click sends to the dialog (WM_COMMAND) when that did nothing.
    if ($how -eq 'command') { [void][Ui]::PostMessage([Ui]::GetParent($h), 0x0111, [IntPtr][Ui]::GetDlgCtrlID($h), $h) }
    else { [void][Ui]::PostMessage($h, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) }
    "clicked $($hit.Current.Name)"
    break
  }
}`);

const FORWARD = 'OK,Next,Install,Uninstall,Close,Finish';
const running = []; // wizards still open, so a failed scenario cannot leave one behind

/** Starts an installer with its windows, and clicks in them on request. */
function wizard(args = [], exe = NEW) {
  // A setup.exe over an msi install may start msiexec, with windows of its own.
  const names = kind === 'msi' ? 'msiexec' : `${path.basename(exe, '.exe')},uninstall${mixed ? ',msiexec' : ''}`;
  const child = kind === 'msi'
    // Full interface, as on a double click: /passive and /qn show no messages at all.
    ? spawn('msiexec.exe', ['/i', NEW, '/norestart', ...args], { stdio: 'ignore' })
    : spawn(exe, args, { stdio: 'ignore', windowsVerbatimArguments: exe !== NEW, argv0: `"${exe}"` });
  const w = { code: null, seen: new Set() };
  running.push(child);
  child.on('exit', (c) => { w.code = c; });
  w.look = async (click = '', how = '') => {
    await sleep(1000); // also lets the exit event of the installer arrive
    const out = run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', clicker, names, click, how]);
    const lines = out.stdout.split(/\r?\n/);
    for (const l of lines.filter((l) => l.startsWith('clicked '))) note(`    ${l}`);
    const texts = lines.filter((l) => l.startsWith('text ')).map((l) => l.slice(5));
    for (const t of texts.filter((t) => t.length > 25)) {
      if (!w.seen.has(t)) note(`    shows: ${t.slice(0, 300)}`);
      w.seen.add(t);
    }
    return { text: texts.join('\n'), clicked: lines.find((l) => l.startsWith('clicked ')), errors: out.stderr };
  };
  /** Clicks `click` until a window shows `pattern`; does not click on that window. */
  w.until = async (pattern, click = 'OK', tries = 30) => {
    for (let i = 0; i < tries && w.code === null; i++) {
      const r = await w.look();
      if (pattern.test(r.text)) return r.text;
      if (r.text) await w.look(click);
    }
    return null;
  };
  /** Clicks forward until the installer ends or nothing can be clicked any more. */
  w.finish = async (click = FORWARD) => {
    let idle = 0, last, same = 0;
    for (let i = 0; i < 60 && w.code === null && idle < 15 && same < 8; i++) {
      const r = await w.look(click, same >= 2 ? 'command' : '');
      idle = r.clicked ? 0 : idle + 1;
      same = r.clicked && r.clicked === last ? same + 1 : 0;
      last = r.clicked;
    }
    if (w.code === null) {
      note('    the installer is still open: closing it');
      console.log(ps(`Get-Process | Where-Object { $_.Name -like '*setup*' -or $_.Name -in 'uninstall','msiexec','local-transcribe' } | ForEach-Object { "$($_.Name) $($_.Id) '$($_.MainWindowTitle)'" }`));
      run('taskkill.exe', ['/F', '/T', '/IM', kind === 'msi' ? 'msiexec.exe' : path.basename(exe)]);
      await sleep(2000);
    }
    note(`    installer exit code ${w.code}`);
  };
  w.said = (pattern) => [...w.seen].find((t) => pattern.test(t));
  return w;
}
const FIRST_PAGE = /Welcome|Setup Wizard/i;
const BUSY = /recording or transcribing/i;

// ---- the 0.2.0 window, asked to call its core the way its own buttons do ----
const DEBUG_PORT = 9223;
// The runner is elevated, and WebView2 then takes extra arguments only from the
// machine-wide policy.
function allowDebugging() {
  ps(`$k = 'HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments'; New-Item $k -Force | Out-Null; Set-ItemProperty $k 'local-transcribe.exe' '--remote-debugging-port=${DEBUG_PORT}'`);
}
function openApp(dir = INSTALL) {
  allowDebugging();
  spawn(path.join(dir, 'local-transcribe.exe'), [], {
    detached: true, stdio: 'ignore',
    env: { ...env, WHISPER_CLI_PATH: fakeEngine },
  }).unref();
}
/** `{ ok }` or `{ err }` from the window's own `core_call`; `{ closed }` when there is no window. */
async function windowCall(method, params = {}) {
  let pages;
  try {
    pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  } catch (e) { return { closed: e.cause?.code ?? e.message }; }
  const page = pages.find((p) => p.type === 'page');
  if (!page) return { closed: 'no page' };
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve) => {
      setTimeout(() => resolve({ err: 'no answer in 30 s' }), 30_000).unref();
      socket.onerror = (e) => resolve({ closed: e.message ?? 'socket error' });
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
        awaitPromise: true, returnByValue: true,
        expression: `window.__TAURI_INTERNALS__.invoke('core_call', ${JSON.stringify({ method, params })}).then((v) => ({ ok: v ?? null }), (e) => ({ err: String(e) }))`,
      } }));
      socket.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id === 1) resolve(msg.result?.result?.value ?? { err: m.data }); };
    });
  } finally { socket.close(); }
}

/**
 * As a person who clicks a second time: after its core was stopped, the 0.2.0
 * window never gets an answer to its first call, and the next one starts it again.
 */
async function windowCallTwice(method, params) {
  const first = await windowCall(method, params);
  if (first.err !== 'no answer in 30 s') return first;
  note(`    ${method}: ${first.err}, asking again`);
  return windowCall(method, params);
}

/** 0.2.0 installed, its window open and connected to the core it started. */
async function oldWithWindow() {
  await clean();
  if (install(OLD) !== 0) throw new Error('Old installer failed');
  openApp();
  let call = {};
  for (let i = 0; i < 60 && !call.ok; i++) { await sleep(500); call = await windowCall('core.status'); }
  if (!call.ok) console.log(ps(`Get-CimInstance Win32_Process | Where-Object Name -in 'local-transcribe.exe','msedgewebview2.exe','ltcd.exe' | ForEach-Object { "$($_.Name) $($_.ProcessId) $($_.CommandLine)" }; netstat -ano | Select-String LISTENING | Select-String 127.0.0.1; reg query HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2 /s`));
  if (!call.ok) throw new Error(`The 0.2.0 window could not be asked to call its core: ${JSON.stringify(call)}`);
  await seed();
  return { old: hashes(), data: await snapshot() };
}

/**
 * The 0.2.0 service sometimes misses a stop request. Here its ltc.exe loses the
 * first one for certain: a stand-in that says yes and does nothing, once.
 */
async function lostStopRequest(expected) {
  await scenario('Silent update when the first stop request to the 0.2.0 core is lost', async () => {
    const status = await freshOld();
    const ltc = path.join(INSTALL, 'ltc.exe'), real = path.join(INSTALL, 'ltc-real.exe'), lost = path.join(TMP, 'stop-lost');
    rmSync(lost, { force: true });
    renameSync(ltc, real);
    const source = `using System; using System.Diagnostics; using System.IO; class Ltc { static int Main(string[] a) {
      if (!File.Exists(@"${lost}")) { File.WriteAllText(@"${lost}", ""); return 0; }
      var p = Process.Start(new ProcessStartInfo(@"${real}", String.Join(" ", a)) { UseShellExecute = false });
      p.WaitForExit(); return p.ExitCode; } }`;
    ps(`Add-Type -OutputType ConsoleApplication -OutputAssembly '${ltc}' -TypeDefinition @'\n${source}\n'@`);
    const r = kind === 'msi' ? await timed('msiexec.exe', ['/i', NEW, '/qn', '/norestart']) : await timed(NEW, ['/S']);
    check('the stand-in lost a request', existsSync(lost));
    check('the update goes through', r.code === 0, `exit ${r.code}`);
    check('the old core was stopped', !pids().includes(status.pid));
    check('every program is the new one', same(hashes(), expected), differing(hashes(), expected));
  });
}

/** A second installer says that another one is open, not that the app is running. */
async function setupOpenedTwice(expected) {
  await scenario('A second setup.exe while the first is open', async () => {
    await freshOld();
    const start = { old: hashes() };
    const first = wizard();
    check('the first one reaches its first page', !!(await first.until(FIRST_PAGE)));
    const second = await timed(NEW, ['/S']);
    check('the second one is refused at once', second.code === 10 && second.seconds < 15, `exit ${second.code}, ${second.seconds} s`);
    await first.finish();
    await outcome(first, start, expected, 'new');
  });
}

// ---- an update goes over the installed copy and never offers to delete data ----
const DELETE_DATA = /Delete the application data/i;
const OLD_VERSION = /_([^_\\/]+)_windows_/.exec(OLD)?.[1].replace('-canary.', '-');
/** Every installed file and its hash; the uninstaller by name only. */
const tree = (dir) => files(dir).map((p) => {
  const name = path.relative(dir, p).toLowerCase();
  return name === 'uninstall.exe' ? name : `${name} ${sha(p)}`;
}).sort();
const treeDiff = (a, b) => [...a.filter((x) => !b.includes(x)).map((x) => `extra ${x.split(' ')[0]}`), ...b.filter((x) => !a.includes(x)).map((x) => `missing ${x.split(' ')[0]}`)].join(', ');

// What a version before 0.2.0 kept, and 0.2.0 has not moved over.
const EARLIER = [
  path.join(env.APPDATA, 'io.localtranscribe.app', 'recordings', 'meetings', 'old-meeting', '000000.wav'),
  path.join(env.APPDATA, 'io.localtranscribe.app', 'settings.json'),
  path.join(env.LOCALAPPDATA, 'io.localtranscribe.app', 'EBWebView', 'Default', 'IndexedDB', 'old-transcripts'),
];
function plantEarlier() {
  for (const f of EARLIER) { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, 'from before 0.2.0'); }
}
const earlierKept = () => EARLIER.every((f) => existsSync(f) && readFileSync(f, 'utf8') === 'from before 0.2.0');

/** `name -> target` of the Desktop and Start menu shortcuts that exist. */
const shortcuts = () => ps(`$s = New-Object -ComObject WScript.Shell; foreach ($p in 'Desktop','Programs') { $l = Join-Path ([Environment]::GetFolderPath($p)) 'Local Transcribe.lnk'; if (Test-Path $l) { "$p|$($s.CreateShortcut($l).TargetPath)" } }`)
  .split(/\r?\n/).filter(Boolean);
const shortcutsTo = (dir) => ['Desktop', 'Programs'].every((p) => shortcuts().some((l) => l.toLowerCase() === `${p}|${path.join(dir, 'local-transcribe.exe')}`.toLowerCase()));

async function inPlaceUpdate(way, busy, clean0, dir = INSTALL) {
  const custom = dir !== INSTALL;
  await scenario(`${way} over ${OLD_VERSION}${custom ? ' in a folder of its own' : ''}, core ${busy ? 'busy' : 'idle'}`, async () => {
    await clean();
    if (custom) {
      rmSync(dir, { recursive: true, force: true });
      const r = run(OLD, ['/S', `/D=${dir}`], { windowsVerbatimArguments: true });
      if (r.status !== 0) throw new Error(`Old installer failed with ${r.status}`);
    } else if (install(OLD) !== 0) throw new Error('Old installer failed');
    plantEarlier();
    const status = await startCore(dir);
    await seed();
    if (busy) await makeBusy();
    const before = tree(dir), data = await snapshot();
    let code, w;
    if (way === 'silent') {
      code = (await timed(NEW, ['/S'])).code;
    } else {
      w = wizard(way === '/P' ? ['/P'] : []);
      if (way === 'wizard' && !busy) {
        check('the first page offers to install over the copy', !!(await w.until(/is already on this computer/i, '')) && !!w.said(/Your meetings and settings stay/i));
      }
      await w.finish();
      code = w.code;
      check('no uninstall and no "Delete the application data" is offered', !w.said(DELETE_DATA) && !w.said(/already installed|Uninstall before/i));
    }
    await sleep(3000);
    const versions = registered().map((r) => r.version).join(', ');
    check('what versions before 0.2.0 kept is still there', earlierKept());
    check('the shortcuts point at the app', shortcutsTo(dir), shortcuts().join('; '));
    if (busy) {
      // Closing the message of a wizard or /P run may end it with 10 as well.
      check('the update is refused', code === 10, `exit ${code}`);
      if (w) check('a plain message says it is busy', !!w.said(BUSY));
      check('nothing was changed', !treeDiff(tree(dir), before) && versions === OLD_VERSION, `${versions}; ${treeDiff(tree(dir), before)}`);
      check('the busy core goes on', pids().includes(status.pid) && (await answers())?.busy === true);
      return;
    }
    check('the update exits 0', code === 0, `exit ${code}`);
    check(`listed once, as ${VERSION}`, versions === VERSION, versions);
    check('the files are exactly those of a clean install', !treeDiff(tree(dir), clean0), treeDiff(tree(dir), clean0));
    if (custom) check('no second copy in the usual folder', files(INSTALL).length === 0);
    check('the old service was stopped', !pids().includes(status.pid));
    killAll(); // the finish page may have started the app
    await sleep(1500);
    await startCore(dir);
    check('meetings and settings are unchanged', (await snapshot()) === data);
    killAll();
    await sleep(1500);
    ps(`Start-Process (Join-Path ([Environment]::GetFolderPath('Programs')) 'Local Transcribe.lnk')`);
    await sleep(8000);
    check('the Start menu shortcut starts the app', pids('local-transcribe.exe').length > 0);
    if (way !== 'wizard') return;

    // Uninstalling is where the tick belongs; here it is ticked.
    killAll();
    await sleep(1500);
    plantEarlier(); // the app that just ran may have touched them
    const u = wizard([`_?=${dir}`], path.join(dir, 'uninstall.exe'));
    check('a later uninstall offers "Delete the application data"', !!(await u.until(DELETE_DATA, 'OK,Next')));
    await u.look('Delete the application data');
    await u.finish('OK,Next,Uninstall,Close');
    await sleep(3000);
    check('the uninstall leaves no program', tree(dir).every((f) => f === 'uninstall.exe'), tree(dir).join(', '));
    check('the uninstall removes the entry and the shortcuts', registered().length === 0 && shortcuts().length === 0, shortcuts().join('; '));
    check('the ticked box deletes the app data', EARLIER.every((f) => !existsSync(f)));
    check('the meetings of 0.2.0 and later stay', existsSync(path.join(DATA, 'meetings.db')));
  });
}

async function inPlaceUpdates() {
  await clean();
  if (install(NEW) !== 0) throw new Error('New installer failed');
  const clean0 = tree(INSTALL);
  for (const way of ['wizard', '/P', 'silent']) {
    for (const busy of [false, true]) await inPlaceUpdate(way, busy, clean0);
  }
  await inPlaceUpdate('wizard', false, clean0, path.join(env.LOCALAPPDATA, 'Elsewhere LT'));
  rmSync(path.join(env.APPDATA, 'io.localtranscribe.app'), { recursive: true, force: true });
  rmSync(path.join(env.LOCALAPPDATA, 'io.localtranscribe.app'), { recursive: true, force: true });
}

/** Never half an app: either all of 0.3.0, or all of 0.2.0 untouched. */
async function outcome(w, start, expected, want) {
  await sleep(3000);
  const now = hashes();
  const versions = registered().map((r) => r.version).join(', ') || 'none';
  const missing = PROGRAMS.filter((n) => !now[n]);
  note(`    afterwards: registered ${versions}; missing programs: ${missing.join(', ') || 'none'}; ltcd running: ${pids().length}`);
  const isNew = same(now, expected) && versions === VERSION;
  const isOld = same(now, start.old) && versions === '0.2.0';
  check('the app is complete (not half removed)', isNew || isOld, isNew ? `all ${VERSION}` : isOld ? 'all 0.2.0' : `missing ${missing.join(', ')}`);
  const claim = w.said(/nothing was changed/i);
  if (claim) check('"nothing was changed" is true', isOld, claim);
  if (want === 'new') check(`${VERSION} is installed`, isNew && w.code === 0, `exit ${w.code}`);
  if (want === 'old') check('0.2.0 is left as it was', isOld);
  if (!(await answers())) await startCore();
  check('meetings and settings are unchanged', (await rpc('db.getAll', { store: 'meetings' })).length === 2
    && (await rpc('db.get', { store: 'meetings', key: 'ci-kept' })).title === 'Spotkanie ci-kept żółć');
}

async function scenario(title, body) {
  note(`\n### ${title}`);
  try { await body(); } catch (e) { check('the scenario ran', false, e.message); }
  for (const c of running.splice(0)) if (c.exitCode === null) run('taskkill.exe', ['/F', '/T', '/PID', String(c.pid)]);
}

async function setupWizard(expected) {
  await scenario('Full wizard over 0.2.0; its window calls the core after the first page', async () => {
    const start = await oldWithWindow();
    const w = wizard();
    check('the wizard reaches its first page', !!(await w.until(FIRST_PAGE)));
    note(`    window asked for core.status: ${JSON.stringify(await windowCallTwice('core.status')).slice(0, 120)}; ltcd running: ${pids().length}`);
    await w.finish();
    await outcome(w, start, expected, 'new');
  });

  await scenario('Full wizard over 0.2.0; a transcription is asked for while it is open', async () => {
    const start = await oldWithWindow();
    const w = wizard();
    check('the wizard reaches its first page', !!(await w.until(FIRST_PAGE)));
    let call = await windowCall('transcription.start', { meetingId: 'ci-busy' });
    if (call.closed) {
      note('    the window was closed by setup; the person opens it again');
      openApp();
      await sleep(8000);
      call = await windowCall('transcription.start', { meetingId: 'ci-busy' });
    }
    await sleep(2000);
    note(`    transcription asked for in the window: ${JSON.stringify(call).slice(0, 300)}`);
    const busy = (await answers())?.busy === true;
    note(`    core busy: ${busy}`);
    await w.finish();
    await outcome(w, start, expected, busy ? 'old' : 'new');
  });

  await scenario('A transcription starts while setup asks to close the 0.2.0 window', async () => {
    const start = await oldWithWindow();
    const w = wizard();
    const asked = await w.until(/is running|OK to kill/i, '');
    check('setup asks before it closes the window', !!asked);
    if (!asked) return;
    const call = await windowCallTwice('transcription.start', { meetingId: 'ci-busy' });
    await sleep(2000);
    note(`    transcription asked for in the window: ${JSON.stringify(call).slice(0, 200)}`);
    await w.finish('OK');
    check('a plain message says it is busy', !!w.said(BUSY));
    check('the core is still running and busy', (await answers())?.busy === true);
    await outcome(w, start, expected, 'old');
  });

  await scenario('The person says no to closing the 0.2.0 window', async () => {
    const start = await oldWithWindow();
    const w = wizard();
    const asked = await w.until(/is running|OK to kill/i, '');
    check('setup asks before it closes the window', !!asked);
    if (!asked) return;
    await w.look('Cancel');
    await w.finish('OK');
    check('the window stays open', pids('local-transcribe.exe').length > 0);
    await outcome(w, start, expected, 'old');
  });
}

// ---- the old version from one kind of file, the new one from the other ----
/** Everything either kind of installer may have left behind. */
async function cleanBoth() {
  killAll();
  await sleep(1500);
  uninstall('msi');
  uninstall('setup');
  // The folder the last install chose; an msi takes it over.
  ps(`Remove-Item 'HKCU:\\Software\\GrzeskoByte\\Local Transcribe','HKLM:\\Software\\GrzeskoByte\\Local Transcribe' -Recurse -Force -ErrorAction SilentlyContinue`);
  const gone = { recursive: true, force: true, maxRetries: 20, retryDelay: 500 };
  for (const dir of [installDir('msi'), installDir('setup'), DATA]) rmSync(dir, gone);
}

const entries = () => ps(`Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'Local Transcribe' | ForEach-Object { "$(($_.PSPath -split '::')[1] -replace '\\\\.*') $($_.DisplayVersion) at $($_.InstallLocation)" }`).split(/\r?\n/).filter(Boolean);
const services = () => ps(`Get-CimInstance Win32_Process -Filter "Name='ltcd.exe'" | ForEach-Object { "$($_.ProcessId) $($_.ExecutablePath)" }`).split(/\r?\n/).filter(Boolean);
/** Files Windows will only replace or delete at the next start. */
const pending = () => ps(`(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager' -ErrorAction SilentlyContinue).PendingFileRenameOperations`).split(/\r?\n/).filter((l) => /Local Transcribe|ltcd|ltc\.exe|\.rbf/i.test(l));
const restartEvents = (since) => ps(`Get-WinEvent -FilterHashtable @{LogName='Application'; ProviderName='MsiInstaller'; StartTime=[DateTimeOffset]::FromUnixTimeMilliseconds(${since}).LocalDateTime} -ErrorAction SilentlyContinue | Where-Object { $_.Id -in 1038,1033,1034 } | ForEach-Object { "$($_.Id) $($_.Message -replace '\s+',' ')" }`).split(/\r?\n/).filter(Boolean);

/** Clicks an installer forward the way a person in a hurry would, until it ends. */
async function drive(w) {
  let idle = 0, clicks = 0;
  for (let i = 0; i < 60 && w.code === null && idle < 20; i++) {
    const r = await w.look();
    if (/unable to uninstall/i.test(r.text)) { await w.look('OK'); break; }
    const restart = /restart your (system|computer) for|restart now/i.test(r.text);
    const hit = r.text ? await w.look(restart ? 'No' : `Yes,${FORWARD}`, clicks > 6 ? 'command' : '') : r;
    idle = hit.clicked ? 0 : idle + 1;
    if (hit.clicked) clicks++;
  }
}

async function mixedUpdate(way, load, expected, oldPacked) {
  const oldKind = kindOf(OLD), oldDir = installDir(oldKind);
  note(`\n### ${path.basename(NEW)} (${way}) over 0.2.0 from ${path.basename(OLD)}, ${load}`);
  await cleanBoth();
  if (install(OLD) !== 0) throw new Error('Old installer failed');
  let status;
  if (load === 'window open') {
    openApp(oldDir);
    for (let i = 0; i < 100 && !(status = await answers()); i++) await sleep(300);
    if (!status) throw new Error('The 0.2.0 window did not start its core');
    await sleep(3000);
  } else status = await startCore(oldDir);
  await seed();
  if (load === 'busy') await makeBusy();
  const data = await snapshot();
  const old = hashes(oldDir);
  note(`  before: ${entries().join('; ')}; ltcd ${services().join('; ')}`);

  const since = Date.now();
  let w = null, code;
  if (way === '/S' || way === '/qn') {
    code = (kind === 'msi' ? await timed('msiexec.exe', ['/i', NEW, '/qn', '/norestart']) : await timed(NEW, ['/S'])).code;
  } else {
    w = wizard(way === 'wizard' ? [] : [way]);
    await drive(w);
    code = w.code;
    if (code === null) note('  the installer is still open: closing it');
    run('taskkill.exe', ['/F', '/T', '/IM', kind === 'msi' ? 'msiexec.exe' : path.basename(NEW)]);
  }
  await sleep(5000);

  note(`  installer exit code: ${code ?? 'did not end by itself'}`);
  for (const k of ['msi', 'setup']) {
    const h = hashes(installDir(k));
    const of = (n) => (!h[n] ? 'missing' : h[n] === expected[n] ? 'new' : h[n] === oldPacked[n] || h[n] === old[n] ? 'old' : 'other');
    note(`  ${installDir(k)} (${files(installDir(k)).length} files): ${PROGRAMS.map((n) => `${n} ${of(n)}`).join(', ')}`);
  }
  note(`  Windows lists: ${entries().join('; ') || 'nothing'}`);
  note(`  ltcd running: ${services().join('; ') || 'none'}; the old one (${status.pid}) ${pids().includes(status.pid) ? 'is still there' : 'is gone'}`);
  note(`  app window running: ${pids('local-transcribe.exe').length > 0}`);
  note(`  waiting for a restart: ${pending().join(' | ') || 'no file'}; installer events: ${restartEvents(since).join(' | ') || 'none'}`);
  if (mode === 'mixed-before') return;

  check('the installer ends with an error', code !== null && code !== 'hung' && code !== 0 && code !== 3010, `exit ${code}`);
  check('0.2.0 is left as it was', PROGRAMS.every((n) => hashes(oldDir)[n] === old[n]), differing(hashes(oldDir), old));
  check('nothing was put in the other folder', PROGRAMS.every((n) => !hashes(installDir(kind))[n]));
  check('it is listed once, as 0.2.0', registered().length === 1 && registered()[0].version === '0.2.0', entries().join('; '));
  check('the old core was not stopped', pids().includes(status.pid));
  check('no file waits for a restart', pending().length === 0);
  // Windows Installer shows no message with /passive.
  if (w && way !== '/passive') {
    const said = w.said(/nothing was changed/i);
    check('a sentence says which file to use', !!said && /\.msi|setup\.exe/i.test(said), said);
    check('nothing is asked before the refusal', !w.said(/is running|OK to kill|already installed/i));
  }
  if (load === 'window open') check('the window stays open', pids('local-transcribe.exe').length > 0);
  check('meetings and settings are unchanged', (await snapshot()) === data);
}

async function mixedUpdates(expected) {
  const oldPacked = packed(OLD);
  const ways = env.LT_WAY ? [env.LT_WAY] : kind === 'msi' ? ['wizard', '/passive', '/qn'] : ['wizard', '/P', '/S'];
  const loads = env.LT_LOAD ? [env.LT_LOAD] : ['idle', 'busy', 'window open'];
  for (const way of ways) {
    for (const load of loads) {
      try { await mixedUpdate(way, load, expected, oldPacked); }
      catch (e) { check(`${way}, ${load}: the scenario ran`, false, e.message); }
      for (const c of running.splice(0)) if (c.exitCode === null) run('taskkill.exe', ['/F', '/T', '/PID', String(c.pid)]);
    }
  }
  await cleanBoth();
}

/** 0.2.0's window is open and nobody closes it: the msi's own pages, start to end. */
async function msiWindowOpen(expected) {
  await scenario('Full msi wizard over 0.2.0 while its window is open', async () => {
    const start = await oldWithWindow();
    const w = wizard();
    check('the wizard reaches its first page', !!(await w.until(FIRST_PAGE)));
    await drive(w);
    check('the person is asked before the window is closed', !!w.said(/Choose OK to close it/i));
    await sleep(3000);
    note(`    restart: ${pending().join(' | ') || 'no file waits'}; app running: ${pids('local-transcribe.exe').length > 0}`);
    check('no file waits for a restart', pending().length === 0);
    await outcome(w, start, expected, 'new');
  });
}

async function msiWizard(expected) {
  await msiWindowOpen(expected);

  await scenario('The person says no to closing the 0.2.0 window (msi)', async () => {
    const start = await oldWithWindow();
    const w = wizard();
    const asked = await w.until(/Choose OK to close it/i, 'OK,Next,Install');
    check('the msi asks before it closes the window', !!asked);
    if (!asked) return;
    await w.look('Cancel');
    await w.finish('Finish,Close');
    check('the window stays open', pids('local-transcribe.exe').length > 0);
    await outcome(w, start, expected, 'old');
  });
  await scenario('A transcription starts while the msi wizard is open', async () => {
    const status = await freshOld();
    const start = { old: hashes() };
    const w = wizard();
    check('the wizard reaches its first page', !!(await w.until(FIRST_PAGE)));
    await makeBusy();
    await w.finish('OK,Next,Install,Finish');
    check('a plain message says it is busy', !!w.said(BUSY));
    check('the busy core was not stopped', pids().includes(status.pid));
    await outcome(w, start, expected, 'old');
  });
}

// ---- a core that takes a request and never answers ----
/** Freezes the process: its pipe still takes a connection, nothing ever reads it. */
function freeze(pid, call = 'NtSuspendProcess') {
  ps(`Add-Type -Name Nt -Namespace '' -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${call}(IntPtr h);'; [void][Nt]::${call}((Get-Process -Id ${pid}).Handle)`);
}
const thaw = (pid) => freeze(pid, 'NtResumeProcess');

/** How a silent installer ends, or `hung` when it is still there after two minutes. */
async function timed(exe, args, opts = {}) {
  const t = Date.now();
  const child = spawn(exe, args, { stdio: 'ignore', ...opts });
  const code = await new Promise((resolve) => {
    child.on('exit', resolve);
    setTimeout(() => resolve('hung'), 120_000).unref();
  });
  if (code === 'hung') run('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)]);
  const seconds = Math.round((Date.now() - t) / 1000);
  note(`    exit ${code} after ${seconds} s`);
  return { code, seconds };
}

async function neverAnswers(expected) {
  await scenario('Silent update while the 0.2.0 core never answers', async () => {
    const status = await freshOld();
    const old = hashes();
    freeze(status.pid);
    const r = kind === 'msi' ? await timed('msiexec.exe', ['/i', NEW, '/qn', '/norestart']) : await timed(NEW, ['/S']);
    if (kind === 'msi' && r.code === 'hung') run('taskkill.exe', ['/F', '/IM', 'ltc.exe']);
    await sleep(2000);
    check('the installer gives up with an error in under 90 s', r.code !== 'hung' && r.code !== 0 && r.code !== 3010 && r.seconds < 90, `exit ${r.code}, ${r.seconds} s`);
    check('nothing was changed', same(hashes(), old) && registered().map((x) => x.version).join() === '0.2.0', differing(hashes(), old));
    check('no ltc is left behind', pids('ltc.exe').length === 0);
    thaw(status.pid);
    check('the old core is still there', pids().includes(status.pid));
  });

  await scenario('A person updates while the 0.2.0 core never answers', async () => {
    const status = await freshOld();
    const start = { old: hashes() };
    freeze(status.pid);
    const w = wizard(kind === 'msi' ? [] : ['/P']);
    // The page stays without buttons for the whole time limit: wait for the message.
    await w.until(/not answering/i, 'OK,Next,Install', 40);
    await w.finish('OK,Next,Install,Finish');
    check('a plain message says it is not answering', !!w.said(/not answering/i));
    thaw(status.pid);
    await outcome(w, start, expected, 'old');
  });

  await scenario('Uninstall of 0.3.0 while its core never answers', async () => {
    await clean();
    if (install(NEW) !== 0) throw new Error('New installer failed');
    const status = await startCore();
    freeze(status.pid);
    const key = registered()[0]?.key;
    const r = kind === 'msi'
      ? await timed('msiexec.exe', ['/x', key, '/qn', '/norestart'])
      : await timed(path.join(INSTALL, 'uninstall.exe'), ['/S', `_?=${INSTALL}`], { windowsVerbatimArguments: true });
    if (kind === 'msi' && r.code === 'hung') run('taskkill.exe', ['/F', '/IM', 'ltc.exe']);
    check('the uninstaller gives up with an error in under 90 s', r.code !== 'hung' && r.code !== 0 && r.code !== 3010 && r.seconds < 90, `exit ${r.code}, ${r.seconds} s`);
    check('the programs are still installed', same(hashes(), expected), differing(hashes(), expected));
    thaw(status.pid);
  });
}

async function withWindows(expected) {
  await (kind === 'msi' ? msiWizard(expected) : setupWizard(expected));
  if (kind === 'setup') {
    await setupOpenedTwice(expected);
    await inPlaceUpdates();
  }
  await lostStopRequest(expected);
  await neverAnswers(expected);
}

async function main() {
  const expected = packed(NEW);
  if (PROGRAMS.some((n) => !expected[n])) throw new Error(`Could not unpack every program: ${JSON.stringify(expected)}`);
  note(`## ${kind}: ${path.basename(OLD)} → ${path.basename(NEW)}${before ? ' (before the fix)' : ''}`);

  if (mode === 'inplace') {
    await inPlaceUpdates();
    await clean();
    return;
  }
  if (mode === 'window') {
    await msiWindowOpen(expected);
    await clean();
    return;
  }
  if (mixed) {
    await mixedUpdates(expected);
    return;
  }
  if (before) {
    for (const busy of [false, true]) {
      await updateOverRunningCore(busy, expected);
      const s = await answers();
      const u = ps("Get-CimInstance Win32_Process -Filter \"Name='ltcd.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.ExecutablePath)\" }");
      note(`  core answering afterwards: ${s ? `pid ${s.pid}, busy ${s.busy}` : 'no'}`);
      note(`  ltcd processes afterwards: ${u.replace(/\r?\n/g, '; ') || 'none'}`);
    }
    await clean();
    return;
  }
  if (mode === 'wizard') {
    await withWindows(expected);
    await clean();
    return;
  }

  note('\n### Clean install, start, uninstall');
  await clean();
  check('clean install exits 0', install(NEW) === 0);
  check('installed programs are the packaged ones', same(hashes(), expected), differing(hashes(), expected));
  let s = await startCore();
  check('installed core answers', (await rpc('core.hello')).name === 'local-transcript-core', `pid ${s.pid}`);
  await seed();
  let data = await snapshot();
  const app = spawn(path.join(INSTALL, 'local-transcribe.exe'), [], { detached: true, stdio: 'ignore' });
  app.unref();
  await sleep(8000);
  check('the app starts and stays open', pids('local-transcribe.exe').length > 0);
  run('taskkill.exe', ['/F', '/IM', 'local-transcribe.exe']);
  await sleep(1000);
  check('uninstall while the core runs idle exits 0', uninstall() === 0);
  await sleep(2000);
  check('uninstall stopped the core', pids().length === 0);
  check('uninstall removed the programs', Object.values(hashes()).every((h) => h === null));
  check('uninstall left the meetings', existsSync(path.join(DATA, 'meetings.db')) && existsSync(path.join(DATA, 'recordings')));
  check('reinstall exits 0', install(NEW) === 0);
  await startCore();
  check('meetings and settings are unchanged after uninstall and reinstall', (await snapshot()) === data);

  let u = await updateOverRunningCore(false, expected);
  check('update while the core runs idle exits 0 (no restart asked)', u.code === 0, `exit ${u.code}`);
  check('the old core was stopped', !u.alive);
  check('every program is the new one', same(u.now, expected), differing(u.now, expected));
  check(`only one copy is registered, as ${VERSION}`, registered().length === 1 && registered()[0].version === VERSION,
    registered().map((r) => r.version).join(', '));
  s = await startCore();
  check('the new core answers', !!s, `pid ${s.pid}`);
  check('meetings and settings from 0.2.0 are unchanged', (await snapshot()) === u.data);

  await updateWithAppOpen(expected);

  u = await updateOverRunningCore(true, expected);
  check('silent update while busy fails with an error code', u.code !== 0 && u.code !== 3010, `exit ${u.code}`);
  check('the busy core was not stopped', u.alive);
  s = await answers();
  check('the old core still answers and is still busy', s?.pid === u.status.pid && s.busy === true);
  check('the old programs are untouched', same(u.now, u.old), differing(u.now, u.old));
  check('the old version stays registered', registered().length === 1 && registered()[0].version === '0.2.0');
  check('meetings and settings are still there', (await rpc('db.getAll', { store: 'meetings' })).length === 2);

  note('\n### A person runs the 0.3.0 installer over the busy 0.2.0');
  await personSeesMessage(u.status.pid);

  note('\n### Uninstall of 0.3.0 while its core is busy');
  await clean();
  install(NEW);
  s = await startCore();
  await seed();
  await makeBusy();
  const code = uninstall();
  check('silent uninstall while busy fails with an error code', code !== 0 && code !== 3010, `exit ${code}`);
  check('the busy core was not stopped', pids().includes(s.pid));
  check('the programs are still installed', same(hashes(), expected), differing(hashes(), expected));
  check('installing again while busy is refused too', install(NEW, { busy: true }) !== 0);
  check('the busy core was still not stopped', pids().includes(s.pid));


  note('\n### A recording (needs a sound device)');
  run('taskkill.exe', ['/F', '/T', '/IM', 'PING.EXE']);
  await clean();
  install(NEW);
  s = await startCore();
  try {
    await rpc('recording.start', { mode: 'dual' });
    await sleep(3000);
    check('a recording makes the core busy', (await rpc('core.status')).busy === true);
    const rc = install(NEW, { busy: true });
    check('silent install while recording fails', rc !== 0 && rc !== 3010, `exit ${rc}`);
    check('the recording goes on', (await rpc('recording.status')).state === 'recording');
    await rpc('recording.stop');
  } catch (e) {
    note(`NOT RUN: recording on this machine (${e.message})`);
  }
  await withWindows(expected);
  await clean();

  await withoutVcRuntime();
}

/** A PC without the Visual C++ runtime: hide the runner's copy and start every shipped program. */
async function withoutVcRuntime() {
  note('\n### Without the Visual C++ runtime');
  check('install exits 0', install(NEW) === 0);
  const old = path.join(TMP, 'old-packed');
  if (kind === 'msi') run('msiexec.exe', ['/a', OLD, '/qn', `TARGETDIR=${old}`]);
  else run('C:\\Program Files\\7-Zip\\7z.exe', ['x', '-y', `-o${old}`, OLD]);
  const oldCore = files(old).find((p) => path.basename(p).toLowerCase() === 'ltcd.exe');
  const system32 = path.join(env.SystemRoot, 'System32');
  const names = readdirSync(system32).filter((n) => /^(vcruntime140|msvcp140|concrt140|vccorlib140|vcomp140).*\.dll$/i.test(n));
  const hidden = [];
  try {
    for (const n of names) {
      const file = path.join(system32, n);
      run('takeown.exe', ['/F', file, '/A']);
      run('icacls.exe', [file, '/grant', 'Administrators:F']);
      renameSync(file, `${file}.hidden`);
      hidden.push(file);
    }
    note(`  hidden from System32: ${hidden.map((f) => path.basename(f)).join(', ') || 'nothing was there'}`);
    // Only Windows on the PATH: other tools on the runner carry their own copies.
    const bare = { ...env };
    for (const k of Object.keys(bare)) if (k.toLowerCase() === 'path') delete bare[k];
    bare.PATH = `${system32};${env.SystemRoot}`;
    const start = (exe, args) => spawnSync(exe, args, { env: bare, cwd: TMP, encoding: 'utf8', timeout: 60_000 }).status;
    const NO_DLL = 3221225781; // 0xC0000135: a DLL was not found
    const oldCode = start(oldCore, ['--version']);
    check('the 0.2.0 core does not start here (so the runtime really is gone)', oldCode === NO_DLL, `exit ${oldCode}`);
    for (const [name, args] of [['ltcd.exe', ['--version']], ['ltc.exe', ['--version']], ['lt-whisper.exe', ['--help']],
      [path.join('diarize', 'sherpa-onnx-offline-speaker-diarization.exe'), ['--help']]]) {
      const code = start(path.join(INSTALL, name), args);
      check(`${path.basename(name)} starts`, code === 0, `exit ${code}`);
    }
    const app = spawn(path.join(INSTALL, 'local-transcribe.exe'), [], { env: bare, stdio: 'ignore', detached: true });
    app.unref();
    await sleep(8000);
    check('the app starts and stays open', pids('local-transcribe.exe').length > 0);
    check('the core it started answers', !!(await answers()));
  } finally {
    for (const file of hidden) renameSync(`${file}.hidden`, file);
  }
  await clean();
}

/** The interactive installer (and uninstaller window) must show a readable message and change nothing. */
async function personSeesMessage(pid) {
  const old = hashes();
  const child = kind === 'msi'
    // Full interface, as on a double click: /passive and /qn show no messages at all.
    ? spawn('msiexec.exe', ['/i', NEW, '/norestart'], { stdio: 'ignore' })
    : spawn(NEW, ['/P'], { stdio: 'ignore' });
  let code = null;
  child.on('exit', (c) => { code = c; });
  const reader = path.join(TMP, 'windows.ps1');
  writeFileSync(reader, `Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Name Ui -Namespace '' -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);'
$all = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
foreach ($w in $all) {
  foreach ($e in $w.FindAll([Windows.Automation.TreeScope]::Subtree, [Windows.Automation.Condition]::TrueCondition)) {
    $n = $e.Current.Name
    if ($n) { $n }
    # Click through the msi's pages; its check runs after the person presses Install.
    if ($args[0] -eq 'msi' -and $w.Current.Name -like '*Local Transcribe*' -and $n -match '^&?(Next|Install)$' -and $e.Current.IsEnabled) {
      # BM_CLICK on the button's own window: msi buttons ignore UIAutomation's Invoke here.
      [void][Ui]::SetForegroundWindow([IntPtr]$w.Current.NativeWindowHandle)
      $sent = [Ui]::PostMessage([IntPtr]$e.Current.NativeWindowHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
      "clicked $n (handle $($e.Current.NativeWindowHandle), sent $sent)"
    }
  }
}`);
  let message = '', seen = '';
  for (let i = 0; i < 30 && !message && code === null; i++) {
    await sleep(2000);
    const out = run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', reader, kind]);
    if (i === 1 && out.stderr) console.log(`    reader: ${out.stderr.slice(0, 1500)}`);
    const text = out.stdout;
    for (const l of text.split(/\r?\n/).filter((l) => l.startsWith('clicked '))) console.log(`    ${l}`);
    message = text.split(/\r?\n/).find((l) => /recording or transcribing/i.test(l)) ?? '';
    if (text.trim()) seen = text;
  }
  if (!message) console.log(`    on screen: ${[...new Set(seen.split(/\r?\n/))].join(' | ').slice(0, 3000)}`);
  check('a plain message appears', !!message, message || `installer exit ${code}`);
  run('taskkill.exe', ['/F', '/T', '/IM', kind === 'msi' ? 'msiexec.exe' : path.basename(NEW)]);
  await sleep(3000);
  check('the busy core was not stopped', pids().includes(pid));
  check('the programs are unchanged', same(hashes(), old), differing(hashes(), old));
}

try {
  await main();
} catch (e) {
  failed++;
  note(`FAIL: the test stopped: ${e.stack}`);
}
killAll();
if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${results.join('\n')}\n`);
process.exit(failed ? 1 : 0);
