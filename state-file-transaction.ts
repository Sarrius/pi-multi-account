/** Shared JSON transactions: lock before reading, merge local deltas, publish atomically. */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const require = createRequire(import.meta.url);
const pause = new Int32Array(new SharedArrayBuffer(4));
const MAP_FIELDS = ["exhaustedUntilByProvider", "balanceUntilByProvider", "exhaustedUntilByModel", "invalidatedByProvider",
  "usageUntrustedUntilByProvider", "limitRefusalByProvider", "usageByProvider", "codexModelCatalogByProvider", "lastProbeAtByProvider"];
type State = Record<string, any>;

/** One read-only, negative-only view for optional routing. Never run migration,
 * create a file, wait for the writer lock, or replace the caller's live state.
 * The publisher renames complete files. This is not a reservation against a
 * subsequent writer: obtain another view at each physical dispatch. */
export function sharedRouteVeto(path: string, version: number, now: number): (provider: string, model?: string) => boolean {
  const deny = () => true;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: any) {
    return error?.code === "ENOENT" ? () => false : deny; // A fresh agent need not have persisted anything yet.
  }
  try {
    let raw: Buffer;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size < 2 || stat.size > 8 * 1024 * 1024) return deny;
      raw = Buffer.alloc(stat.size + 1);
      if (readSync(fd, raw, 0, raw.length, 0) !== stat.size) return deny;
    } finally { closeSync(fd); }
    const disk = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, -1)));
    if (disk?.stateVersion !== version) return deny;
    const record = (x: unknown) => !!x && typeof x === "object" && !Array.isArray(x);
    const time = (x: number) => Number.isSafeInteger(x) && x >= 0;
    const blocked = new Set<string>(), models = new Set<string>();
    for (const name of ["exhaustedUntilByProvider", "balanceUntilByProvider", "exhaustedUntilByModel",
      "limitRefusalByProvider", "invalidatedByProvider"]) {
      if (!Object.hasOwn(disk, name)) continue;
      if (!record(disk[name])) return deny;
      for (const [key, value] of Object.entries<any>(disk[name])) {
        if (name === "limitRefusalByProvider") {
          if (!record(value) || !time(value.observedAt) || !time(value.retryAt) || value.retryAt < value.observedAt ||
              (value.reportedUntil !== undefined && !time(value.reportedUntil))) return deny;
          if (value.retryAt > now) blocked.add(key);
        } else if (name === "invalidatedByProvider") {
          if (!record(value) || !time(value.at) || typeof value.tokenHash !== "string") return deny;
          blocked.add(key);
        } else {
          if (!time(value)) return deny;
          // A 402 marker qualifies the ordinary cooldown; alone it is never a veto.
          if (name !== "balanceUntilByProvider" && value > now)
            (name === "exhaustedUntilByModel" ? models : blocked).add(key);
        }
      }
    }
    return (provider, model) => blocked.has(provider) || (!!model && models.has(provider + "/" + model));
  } catch { return deny; }
}

export function mergeStateDeltas<T extends State>(base: T, local: T, disk: T): T {
  const merged = { ...local };
  for (const field of MAP_FIELDS) {
    const before = base[field] ?? {}, after = local[field] ?? {};
    const values = { ...(disk[field] ?? {}) };
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
      if (Object.hasOwn(after, key)) {
        // A slower fetch must not overwrite a newer observation of the same credential.
        const newer = values[key], candidate = after[key];
        if ((field === "usageByProvider" || field === "codexModelCatalogByProvider") &&
            newer?.credentialHash === candidate?.credentialHash && newer?.fetchedAt > candidate?.fetchedAt) continue;
        if (field === "limitRefusalByProvider" && newer?.observedAt > candidate?.observedAt) continue;
        // A local shorten based on an older snapshot cannot roll back a newer sibling refusal.
        if (["exhaustedUntilByProvider", "balanceUntilByProvider", "usageUntrustedUntilByProvider"].includes(field) &&
            JSON.stringify(newer) !== JSON.stringify(before[key]) && newer > candidate) continue;
        values[key] = candidate;
      } else if (JSON.stringify(values[key]) === JSON.stringify(before[key])) {
        // CAS deletion: an old meter/cleanup may clear what it saw, never a newer observation.
        delete values[key];
      }
    }
    (merged as State)[field] = values;
  }
  return merged;
}

export function mutateStateFile<T extends State>(path: string, transform: (disk: T) => T): T {
  return mutateJsonFile(path, transform, true);
}

/** User-authored config is not a derived cache: malformed data must never be replaced. */
export function mutateConfigFile<T extends State>(path: string, transform: (disk: T) => T): T {
  return mutateJsonFile(path, transform, false);
}

function mutateJsonFile<T extends State>(path: string, transform: (disk: T) => T, recoverMalformed: boolean): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) {
    try { writeFileSync(path, "{}\n", { mode: 0o600, flag: "wx" }); }
    catch (error: any) { if (error?.code !== "EEXIST") throw error; }
  }
  const lockfile = require("proper-lockfile") as { lockSync(path: string, options: object): () => void };
  let release: (() => void) | undefined;
  // Writes are synchronous and short. Bound contention rather than hanging the Pi event loop.
  const deadline = Date.now() + 250;
  while (!release) {
    try { release = lockfile.lockSync(path, { realpath: false }); }
    catch (error: any) {
      if (error?.code !== "ELOCKED" || Date.now() >= deadline) throw error;
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  // After the rename the file has changed. A cleanup failure from then on must not be reported
  // as a failed write, or a caller would claim nothing changed.
  let committed = false;
  try {
    let disk: T;
    try {
      disk = JSON.parse(readFileSync(path, "utf8"));
      if (!disk || typeof disk !== "object" || Array.isArray(disk)) {
        if (!recoverMalformed) throw new Error("Config must be a JSON object");
        disk = {} as T;
      }
    } catch (error) {
      if (!recoverMalformed || !(error instanceof SyntaxError)) throw error;
      disk = {} as T; // Derived state is recoverable; credentials never enter this file.
    }
    const next = transform(disk);
    writeFileSync(temp, `${JSON.stringify(next, null, "\t")}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
    committed = true;
    return next;
  } finally {
    try {
      try { rmSync(temp, { force: true }); } finally { release(); }
    } catch (error) {
      if (!committed) throw error;
    }
  }
}
