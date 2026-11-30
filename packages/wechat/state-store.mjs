import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_BYTES = 512 * 1024;
const statuses = new Set(['pending', 'accepted', 'failed_or_unknown']);

function validate(value, accountId) {
  if (!value || value.version !== 1 || value.accountId !== accountId || !value.pairing || !Array.isArray(value.deliveries) || value.deliveries.length > 1000) throw new Error('Invalid or mismatched gateway state');
  const p = value.pairing;
  if (!Number.isSafeInteger(p.lastChange) || p.lastChange < 0 || (p.openId !== null && (typeof p.openId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(p.openId))) ||
      (p.pending !== null && (!/^[a-f0-9]{48}$/.test(p.pending.scene ?? '') || !Number.isSafeInteger(p.pending.expiresAt)))) throw new Error('Invalid pairing state');
  const ids = new Set();
  for (const entry of value.deliveries) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid delivery state');
    const [id, delivery] = entry;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || ids.has(id) || !delivery || !statuses.has(delivery.status) || !Number.isSafeInteger(delivery.expiresAt)) throw new Error('Invalid delivery state');
    ids.add(id);
  }
  return value;
}

/** Private, atomic snapshots for one development gateway process. Never stores API secrets. */
export class FileGatewayStore {
  #file; #lock; #accountId; #closed = false;
  constructor({ file, accountId }) {
    if (!file || !accountId) throw new Error('State file and account are required');
    this.#file = resolve(file); this.#lock = this.#file + '.lock'; this.#accountId = accountId;
    const parent = dirname(this.#file);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const info = lstatSync(parent);
    if (!info.isDirectory() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) throw new Error('State directory must be private and owned by the current user');
    this.#acquire();
    try { this.load(); } catch (error) { this.close(); throw error; }
  }
  #acquire() {
    // Checking a stale lock and unlinking it cannot atomically exclude another starter.
    // Never reclaim an existing path: an administrator must first stop all instances.
    let fd;
    try { fd = openSync(this.#lock, 'wx', 0o600); }
    catch { throw new Error('Gateway state is already in use or unavailable; existing locks require manual review'); }
    try { writeFileSync(fd, String(process.pid)); fsyncSync(fd); }
    finally { closeSync(fd); }
  }
  load() {
    if (this.#closed) throw new Error('State store is closed');
    let fd;
    try { fd = openSync(this.#file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, accountId: this.#accountId, pairing: { openId: null, pending: null, lastChange: 0 }, deliveries: [] };
      throw new Error('Cannot read gateway state');
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_BYTES || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) throw new Error('Unsafe gateway state file');
      let value;
      try { value = JSON.parse(readFileSync(fd, 'utf8')); }
      catch { throw new Error('Invalid gateway state JSON'); }
      return validate(value, this.#accountId);
    } finally { closeSync(fd); }
  }
  save(value) {
    if (this.#closed) throw new Error('State store is closed');
    validate(value, this.#accountId);
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > MAX_BYTES) throw new Error('Gateway state is too large');
    const temporary = this.#file + '.' + randomBytes(8).toString('hex') + '.tmp';
    let fd;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      if (process.platform !== 'win32') fchmodSync(fd, 0o600);
      writeFileSync(fd, json); fsyncSync(fd); closeSync(fd); fd = undefined;
      renameSync(temporary, this.#file);
      if (process.platform !== 'win32') {
        const directory = openSync(dirname(this.#file), 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    try { if (readFileSync(this.#lock, 'utf8') === String(process.pid)) unlinkSync(this.#lock); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
