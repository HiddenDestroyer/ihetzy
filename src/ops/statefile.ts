// Small durable-file helpers shared by ops: atomic JSON replace, fsync'd JSONL append, a
// create-once write and a PID lock that survives crashes (stale PIDs are taken over).
import * as fs from "node:fs";
import * as path from "node:path";

const json = (value: unknown, indent?: number): string =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), indent);

function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* some platforms cannot fsync a directory; the file itself is synced */ }
}

/** Replace `file` atomically (temp file + fsync + rename). */
export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    writeAll(fd, json(value, 2) + "\n");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

/** Write `file` only if it does not exist yet. Returns false when it already exists. */
export function writeJsonOnce(file: string, value: unknown): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd: number;
  try { fd = fs.openSync(file, "wx", 0o600); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  try {
    writeAll(fd, json(value, 2) + "\n");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fsyncDir(path.dirname(file));
  return true;
}

export function readJson<T>(file: string): T | null {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return JSON.parse(text) as T;
}

function writeAll(fd: number, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/**
 * Append one JSON line and fsync it before returning. Refuses to append after a torn
 * (newline-less) tail: concatenating onto it would corrupt the ledger.
 */
export function appendJsonl(file: string, row: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, "a+", 0o600);
  try {
    const size = fs.fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) throw new Error(`${path.basename(file)} has a torn last line: repair it before appending`);
    }
    writeAll(fd, json(row) + "\n");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/**
 * Every complete line of a JSONL file. A torn final line (crash mid-write) is ignored and
 * reported via `torn`; a corrupt line anywhere else throws, because an append-only ledger
 * must not silently lose history.
 */
export function readJsonl<T>(file: string): { rows: T[]; torn: boolean } {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { rows: [], torn: false };
    throw e;
  }
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  const rows: T[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try { rows.push(JSON.parse(line) as T); } catch {
      throw new Error(`${path.basename(file)} line ${i + 1} is corrupt`);
    }
  });
  let torn = false;
  if (last.trim()) {
    try { rows.push(JSON.parse(last) as T); torn = true; } catch { torn = true; }
  }
  return { rows, torn };
}

export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface PidLock { release(): void; file: string }

const readPid = (f: string): number => { try { return Number(fs.readFileSync(f, "utf8").trim()); } catch { return NaN; } };

/**
 * Exclusive lock `file` holding this PID. The file appears atomically WITH its content
 * (written to a temp file, then hard-linked into place: link fails if the lock exists), so a
 * contender never sees an empty lock. A lock whose PID is dead is removed under a second
 * exclusive file (`<lock>.takeover`) and the link retried; an unreadable or live holder throws.
 * Belt and braces next to systemd's one-unit-one-process rule (it catches a second maker started
 * by hand on the same host and state directory). Node has no flock(2).
 */
export function acquirePidLock(file: string, pid: number = process.pid, opts: { holderAlive?: (pid: number) => boolean } = {}): PidLock {
  const holderAlive = opts.holderAlive ?? alive;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try { writeAll(fd, `${pid}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tmp, file);
        return {
          file,
          release: () => { try { if (readPid(file) === pid) fs.unlinkSync(file); } catch { /* gone */ } },
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const holder = readPid(file);
      if (!Number.isInteger(holder) || holder <= 0) throw new Error(`${path.basename(file)} is unreadable: remove it by hand after checking`);
      if (holder === pid || holderAlive(holder)) throw new Error(`${path.basename(file)} is held by live pid ${holder}`);
      // A stale lock is removed only under a second exclusive file (`<lock>.takeover`), so two contenders can never
      // both remove locks: while the stale lock is in place nobody else can link a fresh one, and only the takeover
      // holder may remove it. A takeover file left by a dead process is not guessed at (remove it by hand).
      const mutex = `${file}.takeover`;
      try { fs.linkSync(tmp, mutex); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const m = readPid(mutex);
        throw new Error(`${path.basename(mutex)} is held by ${Number.isInteger(m) && m > 0 && alive(m) ? `live pid ${m}: another start is taking the lock over` : `dead pid ${m}: remove it by hand after checking`}`);
      }
      try {
        if (readPid(file) === holder) fs.unlinkSync(file); // still the stale one: nobody else can have replaced it
      } finally { try { if (readPid(mutex) === pid) fs.unlinkSync(mutex); } catch { /* gone */ } }
    }
    throw new Error(`could not acquire ${path.basename(file)}`);
  } finally { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
}
