/**
 * One file holding a JSON header and a list of byte blocks, with a checksum.
 * Written beside the old file and swapped in, so a power cut leaves one whole
 * file, old or new.
 */
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";

const MAGIC = "2048PRT1";

function writeAll(fd: number, b: Uint8Array): void {
  for (let at = 0; at < b.length; ) at += writeSync(fd, b, at, b.length - at);
}

export function writeParts(path: string, header: unknown, parts: Uint8Array[]): void {
  const head = Buffer.from(JSON.stringify({ header, sizes: parts.map((p) => p.length) }));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(head.length);
  const hash = createHash("sha256");
  const fd = openSync(`${path}.new`, "w");
  try {
    for (const b of [Buffer.from(MAGIC), len, head, ...parts]) {
      hash.update(b);
      writeAll(fd, b);
    }
    writeAll(fd, hash.digest());
    fsyncSync(fd);
  } catch (e) {
    rmSync(`${path}.new`, { force: true }); // half a file on a full card helps nobody
    throw e;
  } finally {
    closeSync(fd);
  }
  renameSync(`${path}.new`, path);
  try {
    const d = openSync(dirname(path), "r");
    fsyncSync(d);
    closeSync(d);
  } catch {
    // Windows can't sync a folder.
  }
}

export function readParts<T = unknown>(path: string): { header: T; parts: Uint8Array[] } {
  const b = readFileSync(path);
  const body = b.subarray(0, Math.max(0, b.length - 32));
  const sum = createHash("sha256").update(body).digest();
  if (body.length < 12 || body.toString("latin1", 0, 8) !== MAGIC || !sum.equals(b.subarray(b.length - 32))) {
    throw new Error(`${path} is damaged`);
  }
  let at = 12 + body.readUInt32LE(8);
  const { header, sizes } = JSON.parse(body.toString("utf8", 12, at)) as { header: T; sizes: number[] };
  const parts = sizes.map((n) => body.subarray(at, (at += n)));
  return { header, parts };
}
