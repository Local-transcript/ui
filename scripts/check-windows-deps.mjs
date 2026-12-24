#!/usr/bin/env node
// Fails when a shipped .exe or .dll imports a DLL that a clean Windows 10/11 does
// not have and the folder does not carry (VCRUNTIME140.dll, MSVCP140.dll, …).
// Reads the import tables itself, so it needs no Visual Studio tools.
//
//   node scripts/check-windows-deps.mjs <folder with the unpacked package>
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** DLLs every Windows 10 and 11 includes. A new name fails until someone checks it and adds it here. */
const WINDOWS = new Set(`advapi32 avrt bcrypt bcryptprimitives cfgmgr32 combase comctl32 comdlg32 crypt32 cryptbase d2d1 d3d11 d3d12
  dbghelp dcomp dwmapi dwrite dxgi gdi32 gdiplus hid imm32 iphlpapi kernel32 kernelbase mf mfplat mfreadwrite mmdevapi msimg32 msvcrt
  ncrypt netapi32 normaliz ntdll ole32 oleacc oleaut32 opengl32 powrprof propsys psapi rpcrt4 rstrtmgr secur32 setupapi shcore shell32
  shlwapi urlmon user32 userenv uxtheme version winhttp wininet winmm winspool.drv wintrust wldap32 ws2_32 wsock32 wtsapi32`
  .split(/\s+/).map((n) => (n.includes('.') ? n : `${n}.dll`)));

/** `api-ms-win-*` and `ext-ms-*` are names Windows resolves itself (the C runtime ones are its Universal CRT). */
export const fromWindows = (dll) => /^(api-ms-win-|ext-ms-)/i.test(dll) || WINDOWS.has(dll.toLowerCase());

/** The DLLs a PE file imports, delay-loaded ones included. */
export function imports(buf) {
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', 0, 2) !== 'MZ' || buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('not a Windows program');
  const sections = buf.readUInt16LE(pe + 6);
  const optional = pe + 24;
  const plus = buf.readUInt16LE(optional) === 0x20b;
  const directories = optional + (plus ? 112 : 96);
  const table = optional + buf.readUInt16LE(pe + 20);
  const offset = (rva) => {
    for (let i = 0; i < sections; i++) {
      const s = table + i * 40;
      const va = buf.readUInt32LE(s + 12);
      const size = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
      if (rva >= va && rva < va + size) return rva - va + buf.readUInt32LE(s + 20);
    }
    throw new Error(`bad address 0x${rva.toString(16)}`);
  };
  const name = (rva) => {
    const at = offset(rva);
    return buf.toString('latin1', at, buf.indexOf(0, at));
  };
  const found = [];
  // [data directory, descriptor size, offset of the name's address in a descriptor]
  for (const [index, size, field] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = buf.readUInt32LE(directories + index * 8);
    if (!rva) continue;
    for (let d = offset(rva); buf.readUInt32LE(d + field); d += size) found.push(name(buf.readUInt32LE(d + field)));
  }
  return found;
}

function programs(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && /\.(exe|dll)$/i.test(e.name))
    .map((e) => path.join(e.parentPath ?? e.path, e.name));
}

/** `{file, dll}` for every import neither Windows nor the program's own folder satisfies. */
export function missing(dir) {
  const bad = [];
  for (const file of programs(dir)) {
    const carried = new Set(readdirSync(path.dirname(file)).map((n) => n.toLowerCase()));
    for (const dll of imports(readFileSync(file))) if (!fromWindows(dll) && !carried.has(dll.toLowerCase())) bad.push({ file, dll });
  }
  return bad;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: check-windows-deps.mjs <folder>');
  const all = programs(dir);
  if (!all.length) {
    console.error(`No .exe or .dll under ${dir}: nothing was checked.`);
    process.exit(1);
  }
  for (const file of all) console.log(`${path.relative(dir, file)}: ${imports(readFileSync(file)).join(' ')}`);
  const bad = missing(dir);
  for (const { file, dll } of bad) console.error(`::error::${path.relative(dir, file)} needs ${dll}, which Windows does not include and the package does not carry`);
  console.log(bad.length ? `${bad.length} missing` : `OK: ${all.length} programs need only Windows and their own files`);
  process.exit(bad.length ? 1 : 0);
}
