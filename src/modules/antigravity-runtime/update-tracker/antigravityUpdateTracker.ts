import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import type { CanonicalAntigravityAppTarget } from "@/shared/platform/antigravityAppTarget";
import { logger } from "@/shared/logging/logger";
import {
  getAgentDir,
  getAntigravityConversationSummariesDbPath,
  getAntigravityDbPaths,
  isAntigravityTargetInstalled,
} from "@/shared/platform/paths";
import { resolveLanguageServerBinaryPath, resolveInstalledChangelist } from "@/shared/utils/antigravity-changelist";
import { getAntigravityVersion } from "@/modules/antigravity-runtime/utils/antigravityVersion";
import { detectAgyCliExecutablePath } from "@/modules/antigravity-runtime/binary-patch/agyCliPathDetection";
import {
  getDefaultLogPath,
  parseUpstreamFromLog,
  readLogTailSync,
} from "@/modules/relay/port-discovery";

const TRACKED_TARGETS: CanonicalAntigravityAppTarget[] = ["app", "ide", "cli"];
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 30_000;

/**
 * Strings in Antigravity's language server that the switcher depends on. One that
 * disappears after an update points straight at the feature most likely to break.
 */
export const LANGUAGE_SERVER_MARKERS = [
  "antigravity-unified",
  "-unified-session",
  "go-keyring-base64:",
  "antigravity-oauth-token",
  "ANTIGRAVITY_SERVER_CSRF_TOKEN",
  "GetUserStatus",
  "GetAuthStatus",
  "SendUserCascadeMessage",
  "retrieveUserQuotaSummary",
  "fetchAvailableModels",
  "loadCodeAssist",
] as const;

export interface AntigravityFingerprint {
  version: string;
  changelist: string | null;
  languageServerScheme: string | null;
  languageServerMarkers: string[];
  dataEntries: string[];
  summaryDbSchema: string[];
  stateKeyPrefixes: string[];
}

type FieldChange =
  | { added: string[]; removed: string[] }
  | { from: string | null; to: string | null };

export interface AntigravityUpdateRecord {
  target: CanonicalAntigravityAppTarget;
  detectedAt: string;
  fromVersion: string | null;
  toVersion: string;
  changes: Partial<Record<keyof AntigravityFingerprint, FieldChange>>;
}

type FingerprintStore = Partial<
  Record<CanonicalAntigravityAppTarget, AntigravityFingerprint>
>;

function fingerprintStorePath(): string {
  return path.join(getAgentDir(), "antigravity-fingerprints.json");
}

function updateLogPath(): string {
  return path.join(getAgentDir(), "antigravity-updates.jsonl");
}

function readInstalledVersion(target: CanonicalAntigravityAppTarget): string | null {
  if (target === "cli") {
    const agyPath = detectAgyCliExecutablePath();
    if (!agyPath) {
      return null;
    }
    const output = execFileSync(agyPath, ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.trim().split(/\r?\n/)[0] || null;
  }
  return getAntigravityVersion(target, { refresh: true }).shortVersion;
}

function languageServerBinaryPath(target: CanonicalAntigravityAppTarget): string | null {
  if (target === "cli") {
    return detectAgyCliExecutablePath();
  }
  return target === "app" ? resolveLanguageServerBinaryPath() : null;
}

/** Streams the binary once and reports which markers it contains. */
export async function scanBinaryForMarkers(
  binaryPath: string,
  markers: readonly string[] = LANGUAGE_SERVER_MARKERS,
): Promise<string[]> {
  const pending = new Set(markers);
  const overlap = Math.max(...markers.map((marker) => marker.length)) - 1;
  let carry = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(binaryPath, {
    highWaterMark: 4 * 1024 * 1024,
  })) {
    const window = Buffer.concat([carry, chunk as Buffer]);
    for (const marker of pending) {
      if (window.includes(marker)) {
        pending.delete(marker);
      }
    }
    if (pending.size === 0) {
      break;
    }
    carry = window.subarray(Math.max(0, window.length - overlap));
  }
  return markers.filter((marker) => !pending.has(marker));
}

function listDataEntries(dataDir: string): string[] {
  if (!fs.existsSync(dataDir)) {
    return [];
  }
  return fs.readdirSync(dataDir).filter((name) => !name.startsWith(".")).sort();
}

function readSqlite<T>(dbPath: string, read: (db: Database.Database) => T): T | null {
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function readSummaryDbSchema(dbPath: string): string[] {
  return (
    readSqlite(dbPath, (db) => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[];
      return tables.flatMap(({ name }) =>
        (db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all() as {
          name: string;
        }[]).map((column) => `${name}.${column.name}`),
      );
    }) ?? []
  ).sort();
}

function readStateKeyPrefixes(target: CanonicalAntigravityAppTarget): string[] {
  const dbPath = getAntigravityDbPaths(target).find((candidate) => fs.existsSync(candidate));
  if (!dbPath) {
    return [];
  }
  const keys =
    readSqlite(dbPath, (db) =>
      (db.prepare("SELECT key FROM ItemTable").all() as { key: string }[]).map(
        ({ key }) => key.split(".")[0],
      ),
    ) ?? [];
  return [...new Set(keys)].sort();
}

async function captureFingerprint(
  target: CanonicalAntigravityAppTarget,
  version: string,
): Promise<AntigravityFingerprint> {
  const binaryPath = languageServerBinaryPath(target);
  const summaryDbPath = getAntigravityConversationSummariesDbPath(target);
  const logTail = target === "cli" ? null : readLogTailSync(getDefaultLogPath(target));
  return {
    version,
    changelist:
      target === "app" ? await resolveInstalledChangelist({ forceScan: true }) : null,
    languageServerScheme: logTail ? (parseUpstreamFromLog(logTail)?.scheme ?? null) : null,
    languageServerMarkers:
      binaryPath && fs.existsSync(binaryPath) ? await scanBinaryForMarkers(binaryPath) : [],
    dataEntries: listDataEntries(path.dirname(summaryDbPath)),
    summaryDbSchema: readSummaryDbSchema(summaryDbPath),
    stateKeyPrefixes: target === "cli" ? [] : readStateKeyPrefixes(target),
  };
}

export function diffFingerprints(
  previous: AntigravityFingerprint,
  next: AntigravityFingerprint,
): AntigravityUpdateRecord["changes"] {
  const changes: AntigravityUpdateRecord["changes"] = {};
  for (const key of Object.keys(next) as (keyof AntigravityFingerprint)[]) {
    const before = previous[key];
    const after = next[key];
    if (Array.isArray(before) && Array.isArray(after)) {
      const added = after.filter((item) => !before.includes(item));
      const removed = before.filter((item) => !after.includes(item));
      if (added.length > 0 || removed.length > 0) {
        changes[key] = { added, removed };
      }
    } else if (before !== after) {
      changes[key] = { from: (before as string | null) ?? null, to: after as string | null };
    }
  }
  return changes;
}

function readFingerprintStore(): FingerprintStore {
  try {
    return JSON.parse(fs.readFileSync(fingerprintStorePath(), "utf-8")) as FingerprintStore;
  } catch {
    return {};
  }
}

/**
 * Records what changed in each installed Antigravity target since the switcher last
 * looked, so a broken feature after an update can be traced to what Antigravity moved.
 */
export async function checkForAntigravityUpdates(): Promise<AntigravityUpdateRecord[]> {
  const store = readFingerprintStore();
  const records: AntigravityUpdateRecord[] = [];

  for (const target of TRACKED_TARGETS) {
    try {
      if (!isAntigravityTargetInstalled(target)) {
        continue;
      }
      const version = readInstalledVersion(target);
      const previous = store[target];
      if (!version || previous?.version === version) {
        continue;
      }

      const fingerprint = await captureFingerprint(target, version);
      const record: AntigravityUpdateRecord = {
        target,
        detectedAt: new Date().toISOString(),
        fromVersion: previous?.version ?? null,
        toVersion: version,
        changes: previous ? diffFingerprints(previous, fingerprint) : {},
      };
      store[target] = fingerprint;
      records.push(record);
      fs.appendFileSync(updateLogPath(), `${JSON.stringify(record)}\n`);
      logger.info(
        previous
          ? `[AntigravityUpdate] ${target} ${record.fromVersion} -> ${version}: ${JSON.stringify(record.changes)}`
          : `[AntigravityUpdate] ${target} ${version}: first snapshot recorded`,
      );
    } catch (error) {
      logger.warn(`[AntigravityUpdate] Failed to check ${target}`, error);
    }
  }

  if (records.length > 0) {
    fs.writeFileSync(fingerprintStorePath(), JSON.stringify(store, null, 2));
  }
  return records;
}

export function startAntigravityUpdateTracker(): void {
  const run = () => {
    checkForAntigravityUpdates().catch((error) => {
      logger.warn("[AntigravityUpdate] Update check failed", error);
    });
  };
  setTimeout(run, FIRST_CHECK_DELAY_MS).unref();
  setInterval(run, CHECK_INTERVAL_MS).unref();
}
