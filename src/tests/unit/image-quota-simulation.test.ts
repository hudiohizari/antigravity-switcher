import fs from "fs";
import nodeOs from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudAccount,
  CloudQuotaData,
} from "@/modules/cloud-account/types";
import { createRandom } from "../helpers/random";

// Runs the real detector, switch logic and monitor together against a simulated
// Antigravity: real transcript files, simulated accounts, clock and switching.

const MODEL = "gemini-3.1-flash-image";
const TICK_MS = 15_000;
const HOUR_MS = 3_600_000;

interface Attempt {
  from: string;
  to: string;
  atMs: number;
  ok: boolean;
}

const world = vi.hoisted(() => ({
  accountIds: [] as string[],
  active: {} as Record<string, string>,
  since: {} as Record<string, number>,
  marks: {} as Record<string, Record<string, number>>,
  installed: ["app"] as string[],
  unified: true,
  autoSwitch: true,
  switchOutcome: (() => "ok") as (to: string) => "ok" | "failed" | "throws",
  attempts: [] as Attempt[],
  brainDir: "",
}));

vi.mock(
  "@/modules/cloud-account/persistence/cloud-account-settings-store",
  () => ({
    CloudAccountSettingsStore: {
      getSetting: (key: string, fallback: unknown) =>
        key === "auto_switch_enabled" ? world.autoSwitch : fallback,
      getPreferredAccountIds: () => [],
      isUnifiedMode: () => world.unified,
      getActiveAccountIdForTarget: (target = "app") =>
        world.active[target] ?? "",
      getOperationalState: () => ({
        installedTargets: world.installed,
        targetAccounts: world.active,
      }),
      getActiveSince: (target: string) => world.since[target],
      setActiveSince: (target: string, ms: number) => {
        world.since[target] = ms;
      },
      getImageQuotaMarks: () => world.marks,
      setImageQuotaMarks: (marks: typeof world.marks) => {
        world.marks = marks;
      },
    },
  }),
);

vi.mock("@/modules/cloud-account/persistence/cloudHandler", () => ({
  CloudAccountRepo: { getAccounts: async () => accounts() },
}));

vi.mock("@/modules/cloud-account/ipc/handler", () => ({
  switchCloudAccount: async (to: string, target: string | undefined) => {
    const targets = target === "all" ? world.installed : [target ?? "app"];
    const outcome = world.switchOutcome(to);
    world.attempts.push({
      from: world.active[targets[0]],
      to,
      atMs: Date.now(),
      ok: outcome === "ok",
    });
    if (outcome === "throws") throw new Error("switch crashed");
    if (outcome === "failed") {
      return {
        overall: "failed",
        failedTargets: targets.map((t) => ({ target: t, error: "denied" })),
      };
    }
    for (const t of targets) activate(t, to);
    return { overall: "success", failedTargets: [] };
  },
}));

vi.mock("@/modules/antigravity-runtime/switch/switchGuard", () => ({
  runWithSwitchGuard: (_owner: string, action: () => Promise<unknown>) =>
    action(),
}));
vi.mock("@/modules/chat-resume/activeTurnDetector", () => ({
  detectActiveTurn: vi.fn(),
}));
vi.mock("@/modules/chat-resume/telemetry", () => ({ chatResumeEvents: {} }));
vi.mock("@/modules/cloud-account/services/cloud-account-events", () => ({
  cloudAccountEvents: { emit: vi.fn() },
}));
vi.mock("@/shared/platform/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/platform/paths")>()),
  getAntigravityBrainDir: (target: string) => path.join(world.brainDir, target),
}));
vi.mock("@/shared/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { applyImageQuotaMarks } from "@/modules/cloud-account/utils/image-quota-exhaustion";
import { AutoSwitchService } from "@/modules/cloud-account/services/AutoSwitchService";
import { CloudMonitorService } from "@/modules/cloud-account/services/CloudMonitorService";
import { ImageQuotaExhaustionDetector } from "@/modules/cloud-account/services/ImageQuotaExhaustionDetector";

function accounts(): CloudAccount[] {
  return world.accountIds.map((id) => {
    // Google keeps reporting 100%, as it does for the real image model.
    const reported: CloudQuotaData = {
      models: {
        "gemini-3.5-flash": { percentage: 100, resetTime: "" },
        [MODEL]: { percentage: 100, resetTime: "" },
      },
    };
    return {
      id,
      provider: "google",
      email: `${id}@example.com`,
      token: {
        access_token: "a",
        refresh_token: "r",
        expires_in: 1,
        expiry_timestamp: 1,
        token_type: "Bearer",
      },
      quota: applyImageQuotaMarks(reported, world.marks[id], Date.now()),
      created_at: 1,
      last_used: 1,
      status: "active",
    };
  });
}

function activate(target: string, id: string): void {
  if (world.active[target] === id) return;
  world.active[target] = id;
  world.since[target] = Date.now();
}

function delayText(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m${s % 60}s`;
}

type Format = "flat" | "structured" | "reworded";

function quotaError(format: Format, delayMs: number): string {
  if (format === "reworded") {
    return `image generation blocked: HTTP 429, quota used up, resets in ${delayText(delayMs)}`;
  }
  const message = `You have exhausted your capacity on this model. Your quota will reset after ${delayText(delayMs)}.`;
  if (format === "flat") {
    return `image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): ${message}: RESOURCE_EXHAUSTED (code 429): ${message}`;
  }
  return `image failed to generate: failed to generate content: 429 Too Many Requests, body: ${JSON.stringify(
    {
      error: {
        code: 429,
        message,
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "QUOTA_EXHAUSTED",
            domain: "cloudcode-pa.googleapis.com",
            metadata: {
              model: MODEL,
              quotaResetTimeStamp: new Date(Date.now() + delayMs).toISOString(),
            },
          },
        ],
      },
    },
    null,
    2,
  )}`;
}

const BUSY =
  "image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-3.1-flash-image on the server";

let lastWriteMs = 0;

function write(
  error: string,
  { target = "app", chat = "chat-1", eol = "\n", raw = false } = {},
): void {
  const dir = path.join(
    world.brainDir,
    target,
    chat,
    ".system_generated",
    "logs",
  );
  const file = path.join(dir, "transcript.jsonl");
  fs.mkdirSync(dir, { recursive: true });
  const line = raw
    ? error
    : JSON.stringify({
        type: "GENERIC",
        status: "ERROR",
        error,
        created_at: new Date().toISOString(),
      });
  fs.appendFileSync(file, line + eol);
  // The simulated clock decides the file time too.
  lastWriteMs = Math.max(lastWriteMs + 1, Date.now());
  fs.utimesSync(file, lastWriteMs / 1000, lastWriteMs / 1000);
}

async function tick(count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    vi.setSystemTime(Date.now() + TICK_MS);
    await CloudMonitorService.checkImageExhaustion();
  }
}

function restartSwitcher(): void {
  ImageQuotaExhaustionDetector.resetStateForTesting();
  AutoSwitchService.resetCircuitBreakerForTesting();
}

function reset(accountIds: string[]): void {
  fs.rmSync(world.brainDir, { recursive: true, force: true });
  Object.assign(world, {
    accountIds,
    active: { app: accountIds[0] },
    since: { app: Date.now() },
    marks: {},
    installed: ["app"],
    unified: true,
    autoSwitch: true,
    switchOutcome: () => "ok",
    attempts: [],
    brainDir: fs.mkdtempSync(path.join(nodeOs.tmpdir(), "brain-sim-")),
  });
  lastWriteMs = 0;
  restartSwitcher();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-03T00:00:00Z"));
  reset(["a", "b", "c"]);
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(world.brainDir, { recursive: true, force: true });
});

describe("image limit switching, end to end", () => {
  it.each(["flat", "structured", "reworded"] as const)(
    "switches within one check on a %s error",
    async (format) => {
      await tick();
      write(quotaError(format, 4 * HOUR_MS));
      await tick();
      expect(world.active.app).not.toBe("a");
      expect(Object.keys(world.marks)).toEqual(["a"]);
    },
  );

  it.each(["\n", "\r\n"])("reads line ending %j", async (eol) => {
    await tick();
    write(quotaError("flat", HOUR_MS), { eol });
    await tick();
    expect(world.active.app).not.toBe("a");
  });

  it("works through every account, then stays put without looping", async () => {
    for (let i = 0; i < 3; i++) {
      await tick();
      write(quotaError("flat", 4 * HOUR_MS));
      await tick();
    }
    await tick(40);
    expect(world.attempts.filter((a) => a.ok)).toHaveLength(2);
    expect(Object.keys(world.marks).sort()).toEqual(["a", "b", "c"]);
  });

  it("handles each error once, even when there is nowhere to switch", async () => {
    reset(["only"]);
    const attempt = vi.spyOn(AutoSwitchService, "switchForImageExhaustion");
    await tick();
    write(quotaError("flat", 4 * HOUR_MS));
    await tick(10);
    const calls = attempt.mock.calls.length;
    attempt.mockRestore();
    expect(calls).toBe(1);
  });

  it("waits longer after each failed switch", async () => {
    reset(Array.from({ length: 20 }, (_, i) => `acc-${i}`));
    world.switchOutcome = () => "throws";
    await tick();
    write(quotaError("flat", 4 * HOUR_MS));
    await tick((10 * 60_000) / TICK_MS);
    const gaps = world.attempts
      .slice(1)
      .map((attempt, i) => attempt.atMs - world.attempts[i].atMs);
    expect(gaps.slice(0, 4)).toEqual([15_000, 30_000, 60_000, 120_000]);
  });

  it("uses an account again once its limit has reset", async () => {
    await tick();
    write(quotaError("flat", HOUR_MS));
    await tick();
    write(quotaError("flat", 9 * HOUR_MS));
    await tick(2);
    const last = world.active.app;
    vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    write(quotaError("flat", 9 * HOUR_MS));
    await tick();
    expect(last).not.toBe("a");
    expect(world.active.app).toBe("a");
  });

  it("switches once when several chats fail together", async () => {
    await tick();
    for (let i = 0; i < 8; i++) {
      write(quotaError("flat", HOUR_MS), { chat: `chat-${i}` });
    }
    await tick(10);
    expect(world.attempts).toHaveLength(1);
  });

  it("never switches on busy-server errors", async () => {
    for (let i = 0; i < 20; i++) {
      write(BUSY, { chat: `chat-${i}` });
      await tick();
    }
    expect(world.attempts).toEqual([]);
    expect(world.marks).toEqual({});
  });

  it("does nothing while auto-switch is off", async () => {
    world.autoSwitch = false;
    await tick();
    write(quotaError("flat", HOUR_MS));
    await tick(5);
    expect(world.attempts).toEqual([]);
  });

  it("catches an error that happened while the Switcher was closed", async () => {
    await tick();
    write(quotaError("flat", 4 * HOUR_MS));
    vi.setSystemTime(Date.now() + HOUR_MS);
    restartSwitcher();
    await tick();
    expect(world.active.app).not.toBe("a");
  });

  it("ignores an error whose limit already reset while it was closed", async () => {
    await tick();
    write(quotaError("flat", HOUR_MS));
    vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    restartSwitcher();
    await tick(3);
    expect(world.attempts).toEqual([]);
  });

  it("does not blame the account you switched to by hand", async () => {
    await tick();
    write(quotaError("flat", HOUR_MS));
    vi.setSystemTime(Date.now() + 1_000);
    activate("app", "b");
    await tick(5);
    expect(world.active.app).toBe("b");
    expect(world.marks.b).toBeUndefined();
  });

  it.each(["failed", "throws"] as const)(
    "moves on to another account when a switch %s",
    async (outcome) => {
      let first = "";
      world.switchOutcome = (to) => {
        first ||= to;
        return to === first ? outcome : "ok";
      };
      await tick();
      write(quotaError("flat", 4 * HOUR_MS));
      await tick(4);
      expect(world.active.app).not.toBe("a");
      expect(world.active.app).not.toBe(first);
    },
  );

  it("backs off when every switch fails, and recovers when they work again", async () => {
    world.switchOutcome = () => "throws";
    await tick();
    write(quotaError("flat", 5 * HOUR_MS));
    await tick((2 * HOUR_MS) / TICK_MS);
    expect(world.attempts.length).toBeGreaterThan(2);
    // At most two accounts, each retried no more than every ten minutes.
    expect(world.attempts.length).toBeLessThanOrEqual(26);

    world.switchOutcome = () => "ok";
    await tick((20 * 60_000) / TICK_MS);
    expect(world.active.app).not.toBe("a");
  });

  it("handles app and IDE separately when they use different accounts", async () => {
    world.unified = false;
    world.installed = ["app", "ide"];
    world.active = { app: "a", ide: "b" };
    world.since = { app: Date.now(), ide: Date.now() };
    await tick();
    write(quotaError("flat", 4 * HOUR_MS), { target: "ide" });
    await tick();
    expect(world.active.app).toBe("a");
    expect(world.active.ide).not.toBe("b");
    expect(Object.keys(world.marks)).toEqual(["b"]);
  });

  it("still rescues the IDE while the app's switch keeps failing", async () => {
    world.unified = false;
    world.accountIds = ["a", "b", "c", "d", "e"];
    world.installed = ["app", "ide"];
    world.active = { app: "a", ide: "b" };
    world.since = { app: Date.now(), ide: Date.now() };
    let calls = 0;
    world.switchOutcome = () => (calls++ === 0 ? "throws" : "ok");
    await tick();
    write(quotaError("flat", 4 * HOUR_MS), { target: "app" });
    write(quotaError("flat", 4 * HOUR_MS), { target: "ide" });
    await tick();
    expect(world.active.ide).not.toBe("b");
    expect(world.active.app).toBe("a");
    await tick(3);
    expect(world.active.app).not.toBe("a");
  });

  it("survives deleted chats, junk files and half-written lines", async () => {
    await tick();
    write("not json at all", { raw: true });
    write('{"status":"ERROR","error":"image gen', { raw: true, eol: "" });
    fs.writeFileSync(path.join(world.brainDir, "app", "stray.txt"), "x");
    fs.mkdirSync(path.join(world.brainDir, "app", "empty-chat"));
    await tick();
    fs.rmSync(path.join(world.brainDir, "app", "chat-1"), { recursive: true });
    write(quotaError("flat", HOUR_MS), { chat: "chat-2" });
    await tick();
    expect(world.active.app).not.toBe("a");
  });

  it("survives the whole data folder being missing", async () => {
    fs.rmSync(world.brainDir, { recursive: true, force: true });
    await tick(3);
    expect(world.attempts).toEqual([]);
  });
});

describe("image limit switching over thousands of random days", () => {
  it.each(Array.from({ length: 60 }, (_, i) => i + 1))(
    "keeps its promises (seed %i)",
    async (seed) => {
      const random = createRandom(seed);
      reset(Array.from({ length: random.int(1, 6) }, (_, i) => `acc-${i}`));
      const dryUntil: Record<string, number> = {};
      world.switchOutcome = () =>
        random.chance(0.15) ? random.pick(["failed", "throws"] as const) : "ok";
      let errorsWritten = 0;

      for (let turn = 0; turn < 250; turn++) {
        vi.setSystemTime(Date.now() + random.int(1, 14) * 1_000);
        const active = world.active.app;
        const now = Date.now();
        const action = random.next();

        if (action < 0.35) {
          // A picture is requested: an account may run dry, then keeps failing.
          if (random.chance(0.4) && !(dryUntil[active] > now)) {
            dryUntil[active] = now + random.int(1, 300) * 60_000;
          }
          const settled = now - world.since.app > 6_000;
          if (dryUntil[active] > now + 60_000 && settled) {
            write(
              quotaError(
                random.pick(["flat", "structured", "reworded"] as const),
                dryUntil[active] - now,
              ),
              {
                chat: `chat-${random.int(0, 4)}`,
                eol: random.pick(["\n", "\r\n"]),
              },
            );
            errorsWritten++;
          }
        } else if (action < 0.5) {
          write(BUSY, { chat: `chat-${random.int(0, 4)}` });
        } else if (action < 0.6) {
          write(random.mutate('{"status":"DONE","content":"hello"}'), {
            raw: true,
          });
        } else if (action < 0.63) {
          restartSwitcher();
        } else if (action < 0.66) {
          activate("app", random.pick(world.accountIds));
        } else if (action < 0.69) {
          vi.setSystemTime(Date.now() + random.int(1, 180) * 60_000);
        }

        const before = world.attempts.length;
        await tick();

        for (const attempt of world.attempts.slice(before)) {
          // Only leaves an account that really ran dry, only for one not known to be dry.
          expect(dryUntil[attempt.from]).toBeDefined();
          expect(attempt.to).not.toBe(attempt.from);
          const knownDry = Object.values(world.marks[attempt.to] ?? {});
          expect(knownDry.every((ms) => ms <= attempt.atMs)).toBe(true);
        }
        // At most one switch attempt per check.
        expect(world.attempts.length - before).toBeLessThanOrEqual(1);
        // Only accounts that really ran dry are marked, never past their reset.
        for (const [id, models] of Object.entries(world.marks)) {
          expect(dryUntil[id]).toBeDefined();
          for (const ms of Object.values(models)) {
            expect(ms).toBeLessThanOrEqual(dryUntil[id] + 2_000);
          }
        }
      }

      expect(world.attempts.length).toBeLessThanOrEqual(errorsWritten + 250);
      if (errorsWritten === 0) expect(world.attempts).toEqual([]);

      // Whatever happened before, a fresh error with a healthy spare still switches.
      world.switchOutcome = () => "ok";
      vi.setSystemTime(Date.now() + 10 * HOUR_MS);
      if (world.accountIds.length > 1) {
        await tick();
        const active = world.active.app;
        vi.setSystemTime(Date.now() + 10_000);
        write(quotaError("flat", HOUR_MS));
        await tick(2);
        expect(world.active.app).not.toBe(active);
      }
    },
  );
});
