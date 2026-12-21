/**
 * The interpreter patch that lets the glibc `claude` run in Termux
 * (`scripts/dev/patch-elf-interpreter.ts`). Run against a hand-built ELF, since what matters
 * is which bytes move: the header entry that names the loader, and nothing that gets mapped.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Run as the shell script runs it; `scripts/` is outside this package's rootDir.
const SCRIPT = join(import.meta.dir, '../../../../scripts/dev/patch-elf-interpreter.ts');

const dir = mkdtempSync(join(tmpdir(), 'yaar-elf-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PT_LOAD = 1;
const PT_INTERP = 3;
const OLD = '/lib/ld-linux-aarch64.so.1\0';
const NEW = '/data/data/com.termux/files/usr/glibc/lib/ld-linux-aarch64.so.1';

/** An ELF64 file with a program header per type, and the old loader path after them. */
function elf(types: number[]): Buffer {
  const pathAt = 64 + types.length * 56;
  const buf = Buffer.alloc(pathAt + OLD.length);
  buf.write('\x7fELF', 0, 'latin1');
  buf[4] = 2;
  buf[5] = 1;
  buf.writeBigUInt64LE(64n, 32);
  buf.writeUInt16LE(56, 54);
  buf.writeUInt16LE(types.length, 56);
  types.forEach((type, i) => {
    const at = 64 + i * 56;
    buf.writeUInt32LE(type, at);
    buf.writeBigUInt64LE(BigInt(pathAt), at + 8);
    buf.writeBigUInt64LE(0x200350n, at + 16);
    buf.writeBigUInt64LE(BigInt(OLD.length), at + 32);
    buf.writeBigUInt64LE(BigInt(OLD.length), at + 40);
  });
  buf.write(OLD, pathAt, 'latin1');
  return buf;
}

function patched(name: string, input: Buffer): Buffer {
  const file = join(dir, name);
  writeFileSync(file, input);
  const run = Bun.spawnSync([process.execPath, SCRIPT, file, NEW]);
  if (!run.success) throw new Error(run.stderr.toString());
  return readFileSync(file);
}

describe('patchElfInterpreter', () => {
  it('names the new loader, and changes no other byte of the original', () => {
    const before = elf([PT_LOAD, PT_INTERP, PT_LOAD]);
    const after = patched('claude', before);

    const entry = 64 + 56;
    const offset = Number(after.readBigUInt64LE(entry + 8));
    const size = Number(after.readBigUInt64LE(entry + 32));
    expect(after.subarray(offset, offset + size).toString('latin1')).toBe(`${NEW}\0`);

    const restored = Buffer.from(after.subarray(0, before.length));
    before.copy(restored, entry + 8, entry + 8, entry + 16);
    before.copy(restored, entry + 32, entry + 32, entry + 48);
    expect(restored.equals(before)).toBe(true);
  });

  it('refuses a file it does not understand', () => {
    expect(() => patched('script', Buffer.from('#!/bin/sh\n'.padEnd(80)))).toThrow(/not a 64-bit/);
    expect(() => patched('static', elf([PT_LOAD]))).toThrow(/no PT_INTERP/);
  });
});
