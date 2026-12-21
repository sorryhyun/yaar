/**
 * Point an ELF executable at another dynamic loader, in place.
 *
 * This is how Anthropic's glibc build of `claude` runs in Termux. The kernel starts a program
 * through the loader its PT_INTERP header names, and the one named there
 * (`/lib/ld-linux-aarch64.so.1`) does not exist on Android; Termux's glibc package has it
 * under `$PREFIX/glibc/lib`. Running the binary as an argument to that loader would work too,
 * but then `/proc/self/exe` is the loader, and the CLI re-executes itself by that path (its
 * built-in search tools are the same binary under another name).
 *
 * The new path is longer than the old one, so it cannot be written over it. It is appended to
 * the file instead, and only the header's file offset and size move: the kernel reads the path
 * from the file, not from memory, so nothing that gets mapped changes. `patchelf` does the same
 * job by adding a segment, which for a 350 MB executable is a rewrite YAAR does not need.
 *
 * Usage:
 *   bun scripts/dev/patch-elf-interpreter.ts <binary> <path/to/ld.so>
 */
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'fs';

const PT_INTERP = 3;

export function patchElfInterpreter(file: string, interpreter: string): void {
  const fd = openSync(file, 'r+');
  try {
    const header = Buffer.alloc(64);
    readSync(fd, header, 0, 64, 0);
    // 0x7f 'ELF', 64-bit, little-endian: every target Claude Code ships for Linux.
    if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) {
      throw new Error(`${file} is not a 64-bit little-endian ELF executable`);
    }
    const tableOffset = Number(header.readBigUInt64LE(32));
    const entrySize = header.readUInt16LE(54);
    const entryCount = header.readUInt16LE(56);

    for (let i = 0; i < entryCount; i++) {
      const at = tableOffset + i * entrySize;
      const entry = Buffer.alloc(entrySize);
      readSync(fd, entry, 0, entrySize, at);
      if (entry.readUInt32LE(0) !== PT_INTERP) continue;

      const path = Buffer.from(`${interpreter}\0`);
      const end = fstatSync(fd).size;
      writeSync(fd, path, 0, path.length, end);
      entry.writeBigUInt64LE(BigInt(end), 8); // p_offset
      entry.writeBigUInt64LE(BigInt(path.length), 32); // p_filesz
      entry.writeBigUInt64LE(BigInt(path.length), 40); // p_memsz
      writeSync(fd, entry, 0, entrySize, at);
      return;
    }
    throw new Error(`${file} has no PT_INTERP header (statically linked?)`);
  } finally {
    closeSync(fd);
  }
}

if (import.meta.main) {
  const [file, interpreter] = process.argv.slice(2);
  if (!file || !interpreter) {
    throw new Error('usage: bun patch-elf-interpreter.ts <binary> <path/to/ld.so>');
  }
  patchElfInterpreter(file, interpreter);
}
