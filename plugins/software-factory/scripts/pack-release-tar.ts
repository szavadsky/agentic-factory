/**
 * Deterministic ustar + gzip writer for a staged release tree. Archive entries
 * are sorted by path with fixed modes and mtime, so no system `tar` flags or
 * filesystem ordering leak into the tarball.
 */

import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const BLOCK = 512;
const FIXED_MTIME = 0;

interface TarEntry {
  name: string;
  isDir: boolean;
}

function walkEntries(root: string, relDir: string, out: TarEntry[]): void {
  const dir = relDir === "" ? root : path.join(root, relDir);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push({ name: rel, isDir: true });
      walkEntries(root, rel, out);
    } else if (entry.isFile()) {
      out.push({ name: rel, isDir: false });
    }
  }
}

function writeOctal(
  buffer: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const digits = value.toString(8).padStart(length - 1, "0");
  buffer.write(`${digits}\0`, offset, length, "ascii");
}

function splitName(name: string): { prefix: string; base: string } {
  if (Buffer.byteLength(name, "utf8") <= 100) return { prefix: "", base: name };
  const suffix = name.endsWith("/") ? "/" : "";
  const trimmed = suffix === "" ? name : name.slice(0, -1);
  for (
    let i = trimmed.lastIndexOf("/");
    i > 0;
    i = trimmed.lastIndexOf("/", i - 1)
  ) {
    const prefix = trimmed.slice(0, i);
    const base = trimmed.slice(i + 1) + suffix;
    if (
      Buffer.byteLength(prefix, "utf8") <= 155 &&
      Buffer.byteLength(base, "utf8") <= 100
    ) {
      return { prefix, base };
    }
  }
  throw new Error(`path too long for a ustar header: ${name}`);
}

function tarHeader(name: string, isDir: boolean, size: number): Buffer {
  const buffer = Buffer.alloc(BLOCK);
  const { prefix, base } = splitName(isDir ? `${name}/` : name);
  buffer.write(base, 0, Buffer.byteLength(base, "utf8"), "utf8");
  writeOctal(buffer, 100, 8, isDir ? 0o755 : 0o644);
  writeOctal(buffer, 108, 8, 0);
  writeOctal(buffer, 116, 8, 0);
  writeOctal(buffer, 124, 12, size);
  writeOctal(buffer, 136, 12, FIXED_MTIME);
  buffer.fill(0x20, 148, 156);
  buffer.write(isDir ? "5" : "0", 156, 1, "ascii");
  buffer.write("ustar\0", 257, 6, "ascii");
  buffer.write("00", 263, 2, "ascii");
  if (prefix !== "") buffer.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of buffer) sum += byte;
  buffer.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return buffer;
}

function entryBlocks(
  stageDir: string,
  archiveName: string,
  entry: TarEntry,
): Buffer[] {
  if (entry.isDir) return [tarHeader(archiveName, true, 0)];
  const data = fs.readFileSync(path.join(stageDir, entry.name));
  const header = tarHeader(archiveName, false, data.length);
  const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return pad === 0 ? [header, data] : [header, data, Buffer.alloc(pad)];
}

/** Writes `<stageDir>` into `<tarball>` as `<rootName>/...` reproduced deterministically. */
export function writeDeterministicTarGz(
  stageDir: string,
  rootName: string,
  tarball: string,
): void {
  const entries: TarEntry[] = [];
  walkEntries(stageDir, "", entries);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const chunks: Buffer[] = [tarHeader(rootName, true, 0)];
  for (const entry of entries) {
    chunks.push(...entryBlocks(stageDir, `${rootName}/${entry.name}`, entry));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  fs.mkdirSync(path.dirname(tarball), { recursive: true });
  fs.writeFileSync(tarball, gz);
}
