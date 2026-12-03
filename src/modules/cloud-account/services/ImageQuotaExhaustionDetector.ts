import fs from "fs";
import path from "path";
import { CloudAccountSettingsStore } from "@/modules/cloud-account/persistence/cloud-account-settings-store";
import { cloudAccountEvents } from "./cloud-account-events";
import {
  type ImageQuotaExhaustionEvent,
  type ImageQuotaMarks,
  findUnrecognizedImageQuotaError,
  mergeImageQuotaMark,
  parseImageQuotaExhaustion,
} from "@/modules/cloud-account/utils/image-quota-exhaustion";
import { getAntigravityBrainDir } from "@/shared/platform/paths";
import type { AntigravityAppTarget } from "@/shared/platform/antigravityAppTarget";
import { logger } from "@/shared/logging/logger";

/**
 * Activation is recorded after Antigravity restarts on the new account, so later
 * errors belong to it; this only absorbs timestamp rounding between processes.
 */
const ACTIVATION_GRACE_MS = 5_000;
const MAX_TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_PATH = path.join(
  ".system_generated",
  "logs",
  "transcript.jsonl",
);
const BRAIN_TARGETS: AntigravityAppTarget[] = ["app", "ide"];

export interface NewImageExhaustion {
  target: AntigravityAppTarget;
  accountId: string;
  eventMs: number;
  resetAtMs: number;
}

interface FileStamp {
  mtimeMs: number;
  size: number;
}

/**
 * Reads Google's image-generation 429s from Antigravity transcripts and marks
 * the account that was active when they happened. Each target has its own
 * transcripts and account, so one failed target never blinds the others. The CLI
 * is excluded: a running CLI keeps its old account after a switch.
 */
export class ImageQuotaExhaustionDetector {
  private static scanned = new Map<string, FileStamp>();
  /** Newest 429 already handled per target, so each failure triggers at most one switch. */
  private static lastHandledEventMs = new Map<AntigravityAppTarget, number>();
  /** Newest 429 seen per target, kept because its transcript is not re-read once unchanged. */
  private static latest = new Map<AntigravityAppTarget, NewImageExhaustion>();
  private static warnedErrors = new Set<string>();
  private static inFlight: Promise<NewImageExhaustion[]> | null = null;

  static resetStateForTesting(): void {
    this.scanned.clear();
    this.lastHandledEventMs.clear();
    this.latest.clear();
    this.warnedErrors.clear();
    this.inFlight = null;
  }

  /**
   * Records image-quota marks and returns each target's active account that has
   * a 429 newer than the last handled one; call acknowledge() once handled.
   */
  static scan(nowMs = Date.now()): Promise<NewImageExhaustion[]> {
    this.inFlight ??= this.runScan(nowMs).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  static acknowledge({ target, eventMs }: NewImageExhaustion): void {
    this.lastHandledEventMs.set(
      target,
      Math.max(this.lastHandledEventMs.get(target) ?? 0, eventMs),
    );
  }

  private static async runScan(nowMs: number): Promise<NewImageExhaustion[]> {
    const state = CloudAccountSettingsStore.getOperationalState();
    const targets: AntigravityAppTarget[] =
      state.installedTargets.length > 0 ? state.installedTargets : ["app"];

    const pending: NewImageExhaustion[] = [];
    for (const target of BRAIN_TARGETS.filter((t) => targets.includes(t))) {
      const accountId = state.targetAccounts[target];
      const found = accountId
        ? await this.scanTarget(target, accountId, nowMs)
        : null;
      if (found) pending.push(found);
    }
    return pending;
  }

  private static async scanTarget(
    target: AntigravityAppTarget,
    accountId: string,
    nowMs: number,
  ): Promise<NewImageExhaustion | null> {
    const brainDir = getAntigravityBrainDir(target);
    const countFromMs =
      this.resolveActiveSince(target, nowMs) + ACTIVATION_GRACE_MS;
    if (!brainDir || countFromMs > nowMs) {
      return null;
    }

    const events = await this.collectEvents(brainDir, countFromMs);
    const fresh = events.filter(
      (event) => event.occurredAtMs >= countFromMs && event.resetAtMs > nowMs,
    );
    if (fresh.length > 0) {
      const newest = fresh.reduce((a, b) =>
        b.occurredAtMs > a.occurredAtMs ? b : a,
      );
      if (newest.occurredAtMs > (this.latest.get(target)?.eventMs ?? 0)) {
        this.latest.set(target, {
          target,
          accountId,
          eventMs: newest.occurredAtMs,
          resetAtMs: newest.resetAtMs,
        });
      }
      this.recordMarks(accountId, fresh, nowMs);
    }

    const latest = this.latest.get(target);
    return latest &&
      latest.accountId === accountId &&
      latest.eventMs >= countFromMs &&
      latest.resetAtMs > nowMs &&
      latest.eventMs > (this.lastHandledEventMs.get(target) ?? 0)
      ? latest
      : null;
  }

  private static recordMarks(
    accountId: string,
    fresh: ImageQuotaExhaustionEvent[],
    nowMs: number,
  ): void {
    const before = CloudAccountSettingsStore.getImageQuotaMarks();
    let marks = before;
    for (const event of fresh) {
      marks = mergeImageQuotaMark(marks, accountId, event, nowMs);
    }
    const accountBefore = before[accountId] ?? {};
    const accountAfter = marks[accountId] ?? {};
    const changed = Object.entries(accountAfter).some(
      ([model, resetAtMs]) => accountBefore[model] !== resetAtMs,
    );
    if (changed) {
      this.saveMarks(accountId, marks, accountAfter);
    }
  }

  private static saveMarks(
    accountId: string,
    marks: ImageQuotaMarks,
    accountAfter: Record<string, number>,
  ): void {
    CloudAccountSettingsStore.setImageQuotaMarks(marks);
    // Lets the window and tray re-read the account so the image row turns red now.
    cloudAccountEvents.emit("account:quota_updated", { accountId });
    logger.warn(
      `ImageQuota: account ${accountId} exhausted ${Object.entries(accountAfter)
        .map(
          ([model, resetAtMs]) =>
            `${model} until ${new Date(resetAtMs).toISOString()}`,
        )
        .join(", ")}`,
    );
  }

  /** Unknown or future (clock moved back) times start now, so older errors never count. */
  private static resolveActiveSince(
    target: AntigravityAppTarget,
    nowMs: number,
  ): number {
    const since = CloudAccountSettingsStore.getActiveSince(target);
    if (since !== undefined && since <= nowMs) return since;
    CloudAccountSettingsStore.setActiveSince(target, nowMs);
    return nowMs;
  }

  private static async collectEvents(
    brainDir: string,
    countFromMs: number,
  ): Promise<ImageQuotaExhaustionEvent[]> {
    let conversations: fs.Dirent[];
    try {
      conversations = await fs.promises.readdir(brainDir, {
        withFileTypes: true,
      });
    } catch {
      return [];
    }

    const events: ImageQuotaExhaustionEvent[] = [];
    for (const conversation of conversations) {
      if (!conversation.isDirectory()) continue;
      const filePath = path.join(brainDir, conversation.name, TRANSCRIPT_PATH);

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < countFromMs) continue;

      const previous = this.scanned.get(filePath);
      if (previous?.mtimeMs === stat.mtimeMs && previous.size === stat.size) {
        continue;
      }

      let lines: string[];
      try {
        lines = await readTailLines(filePath, stat.size);
      } catch (error) {
        // Not stamped, so the next scan retries it; other transcripts still count.
        logger.warn(`ImageQuota: could not read ${filePath}`, error);
        continue;
      }
      this.scanned.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size });

      for (const line of lines) {
        const event = parseImageQuotaExhaustion(line);
        if (event) events.push(event);
        else this.warnIfUnrecognized(line);
      }
    }
    return events;
  }

  private static warnIfUnrecognized(line: string): void {
    const error = findUnrecognizedImageQuotaError(line);
    if (!error) return;
    const shape = error.replace(/\d+/g, "#").slice(0, 200);
    if (this.warnedErrors.has(shape)) return;
    this.warnedErrors.add(shape);
    logger.warn(
      `ImageQuota: unrecognized image error, not switching: ${error.slice(0, 300)}`,
    );
  }
}

async function readTailLines(
  filePath: string,
  size: number,
): Promise<string[]> {
  const length = Math.min(size, MAX_TRANSCRIPT_TAIL_BYTES);
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    // A partial first line from a truncated read is not valid JSON; drop it explicitly.
    return length < size ? lines.slice(1) : lines;
  } finally {
    await handle.close();
  }
}
