#!/usr/bin/env node
// Install, update and uninstall tests of the Windows installers, for a throwaway
// GitHub runner: it installs, kills processes and deletes the app's data.
//
//   node scripts/windows-installer-test.mjs <setup|msi> <old-installer> <new-installer> [before]
//
// `before` only records what an update does while the old core runs; it fails
// only when the test itself cannot run.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const [kind, OLD, NEW, mode] = process.argv.slice(2);
if (process.env.CI !== 'true' || process.platform !== 'win32') throw new Error('Runs only on a Windows CI runner.');
if (!['setup', 'msi'].includes(kind) || !OLD || !NEW) throw new Error('usage: <setup|msi> <old> <new> [before]');
const before = mode === 'before';

const env = process.env;
const INSTALL = kind === 'msi' ? path.join(env.ProgramFiles, 'Local Transcribe') : path.join(env.LOCALAPPDATA, 'Local Transcribe');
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
  const r = kind === 'msi'
    ? run('msiexec.exe', ['/i', file, '/qn', '/norestart', '/l*v', log])
    : run(file, ['/S']);
  note(`  installer ${path.basename(file)} ${busy ? 'while busy ' : ''}exit code ${r.status}`);
  if (kind === 'msi' && existsSync(log)) {
    const text = readFileSync(log, 'utf16le');
    rebootWanted = /Must reboot to complete/i.test(text);
    const lines = text.split(/\r?\n/).filter((l) => /in use|reboot|restart manager|RmShutdown|LtStopCore|Local Transcribe is|return value 3|Error 1[0-9]{3}/i.test(l));
    for (const l of lines.slice(0, 25)) console.log(`    msi: ${l}`);
  }
  return r.status;
}

const registered = () => ps(`Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'Local Transcribe' | ForEach-Object { "$($_.PSChildName)|$($_.DisplayVersion)" }`)
  .split(/\r?\n/).filter(Boolean).map((l) => { const [key, version] = l.split('|'); return { key, version }; });

function uninstall() {
  if (kind === 'msi') {
    const found = registered()[0];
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
const hashes = () => Object.fromEntries(PROGRAMS.map((n) => [n, existsSync(path.join(INSTALL, n)) ? sha(path.join(INSTALL, n)) : null]));

/** The programs a package carries, unpacked without installing it. */
function packed(file) {
  const dir = path.join(TMP, `packed-${++logs}`);
  if (kind === 'msi') run('msiexec.exe', ['/a', file, '/qn', `TARGETDIR=${dir}`]);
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

async function startCore() {
  const child = spawn(path.join(INSTALL, 'ltcd.exe'), [], {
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

async function main() {
  const expected = packed(NEW);
  if (PROGRAMS.some((n) => !expected[n])) throw new Error(`Could not unpack every program: ${JSON.stringify(expected)}`);
  note(`## ${kind}: ${path.basename(OLD)} → ${path.basename(NEW)}${before ? ' (before the fix)' : ''}`);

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
  check('only one copy is registered, as 0.3.0', registered().length === 1 && registered()[0].version === '0.3.0');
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
