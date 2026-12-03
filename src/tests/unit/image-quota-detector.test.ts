import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  state: {
    targetAccounts: { app: "acc-1", ide: "" },
    installedTargets: ["app"],
  },
  since: {} as Record<string, number>,
  marks: {} as Record<string, Record<string, number>>,
  brainDir: "",
}));

vi.mock(
  "@/modules/cloud-account/persistence/cloud-account-settings-store",
  () => ({
    CloudAccountSettingsStore: {
      getOperationalState: () => store.state,
      getActiveSince: (target: string) => store.since[target],
      setActiveSince: (target: string, ms: number) => {
        store.since[target] = ms;
      },
      getImageQuotaMarks: () => store.marks,
      setImageQuotaMarks: (marks: Record<string, Record<string, number>>) => {
        store.marks = marks;
      },
    },
  }),
);

vi.mock("@/modules/cloud-account/services/cloud-account-events", () => ({
  cloudAccountEvents: { emit: vi.fn() },
}));

vi.mock("@/shared/platform/paths", () => ({
  getAntigravityBrainDir: (target: string) =>
    target === "ide" ? path.join(store.brainDir, "ide") : store.brainDir,
}));

import { logger } from "@/shared/logging/logger";
import { ImageQuotaExhaustionDetector } from "@/modules/cloud-account/services/ImageQuotaExhaustionDetector";

/** First pending exhaustion, or null. */
async function scan(nowMs: number) {
  return (await ImageQuotaExhaustionDetector.scan(nowMs))[0] ?? null;
}

const NOW = Date.parse("2026-11-11T01:00:00Z");
const RESET = "2026-11-11T05:21:00Z";

function errorLine(createdAt: string, reset = RESET): string {
  const body = {
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "QUOTA_EXHAUSTED",
          domain: "cloudcode-pa.googleapis.com",
          metadata: {
            model: "gemini-3.1-flash-image",
            quotaResetTimeStamp: reset,
          },
        },
      ],
    },
  };
  return JSON.stringify({
    type: "GENERIC",
    status: "ERROR",
    error: `image failed to generate: failed to generate content: 429 Too Many Requests, body: ${JSON.stringify(body, null, 2)}`,
    created_at: createdAt,
  });
}

function writeTranscript(conversation: string, lines: string[]): void {
  const dir = path.join(
    store.brainDir,
    conversation,
    ".system_generated",
    "logs",
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), lines.join("\n"));
}

describe("ImageQuotaExhaustionDetector", () => {
  beforeEach(() => {
    store.brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-"));
    store.state = {
      targetAccounts: { app: "acc-1", ide: "" },
      installedTargets: ["app"],
    };
    store.since = { app: Date.parse("2026-11-11T00:00:00Z") };
    store.marks = {};
    ImageQuotaExhaustionDetector.resetStateForTesting();
  });

  afterEach(() => {
    fs.rmSync(store.brainDir, { recursive: true, force: true });
  });

  it("marks the active account from an error after activation", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);

    expect(await scan(NOW)).not.toBeNull();
    expect(store.marks).toEqual({
      "acc-1": { "gemini-3.1-flash-image": Date.parse(RESET) },
    });
  });

  it("ignores errors from before the switch and within the grace window", async () => {
    writeTranscript("conv-1", [
      errorLine("2026-11-10T23:59:00Z"),
      errorLine("2026-11-11T00:00:02Z"),
    ]);

    expect(await scan(NOW)).toBeNull();
    expect(store.marks).toEqual({});
  });

  it("counts an error a few seconds after the switch", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:00:10Z")]);

    expect(await scan(NOW)).not.toBeNull();
  });

  it("ignores errors whose reset already passed", async () => {
    writeTranscript("conv-1", [
      errorLine("2026-11-11T00:28:04Z", "2026-11-11T00:59:00Z"),
    ]);

    expect(await scan(NOW)).toBeNull();
  });

  it("attributes each target's errors to that target's own account", async () => {
    store.state = {
      targetAccounts: { app: "acc-1", ide: "acc-2" },
      installedTargets: ["app", "ide", "cli"],
    };
    store.since = { app: store.since.app, ide: store.since.app };
    writeTranscript(path.join("ide", "conv-1"), [
      errorLine("2026-11-11T00:28:04Z"),
    ]);

    expect(await scan(NOW)).toMatchObject({
      target: "ide",
      accountId: "acc-2",
    });
    expect(Object.keys(store.marks)).toEqual(["acc-2"]);
  });

  it("reports every target that ran dry, so a failing one cannot hide the other", async () => {
    store.state = {
      targetAccounts: { app: "acc-1", ide: "acc-2" },
      installedTargets: ["app", "ide"],
    };
    store.since = { app: store.since.app, ide: store.since.app };
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    writeTranscript(path.join("ide", "conv-1"), [
      errorLine("2026-11-11T00:29:04Z"),
    ]);

    const pending = await ImageQuotaExhaustionDetector.scan(NOW);
    expect(pending.map((found) => found.accountId)).toEqual(["acc-1", "acc-2"]);
  });

  it("is not hidden by a newer error whose short limit already reset", async () => {
    writeTranscript("conv-1", [
      errorLine("2026-11-11T00:28:04Z"),
      errorLine("2026-11-11T00:40:00Z", "2026-11-11T00:41:00Z"),
    ]);
    expect((await scan(NOW))?.eventMs).toBe(Date.parse("2026-11-11T00:28:04Z"));
  });

  it("never reports another account's error, even without a new activation time", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    expect(await scan(NOW)).not.toBeNull();
    store.state = { ...store.state, targetAccounts: { app: "acc-2", ide: "" } };
    expect(await scan(NOW)).toBeNull();
  });

  it("does not report an old error after switching away and back", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    expect(await scan(NOW)).not.toBeNull();
    store.since = { app: Date.parse("2026-11-11T00:50:00Z") };
    expect(await scan(NOW)).toBeNull();
  });

  it("logs an unreadable limit error once, and known throttling never", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const line = (error: string) =>
      JSON.stringify({
        status: "ERROR",
        error,
        created_at: "2026-11-11T00:28:04Z",
      });
    writeTranscript("conv-1", [
      line("image failed to generate: daily limit 5 reached"),
      line("image failed to generate: daily limit 9 reached"),
      line("image failed to generate: HTTP 429 RATE_LIMIT_EXCEEDED"),
    ]);
    expect(await scan(NOW)).toBeNull();
    const messages = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("daily limit 5 reached");
  });

  it("does nothing when no account is active", async () => {
    store.state = { ...store.state, targetAccounts: { app: "", ide: "" } };
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    expect(await scan(NOW)).toBeNull();
  });

  it("recovers when the saved activation time is in the future", async () => {
    store.since = { app: NOW + 86_400_000 };
    expect(await scan(NOW)).toBeNull();
    writeTranscript("conv-1", [errorLine("2026-11-11T01:01:00Z")]);
    expect(await scan(NOW + 120_000)).not.toBeNull();
  });

  it("stops reporting an unhandled 429 once its reset passes", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    expect(await scan(NOW)).not.toBeNull();
    expect(await scan(Date.parse(RESET) + 1)).toBeNull();
  });

  it("retries an unreadable transcript and still reads the others", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    writeTranscript("conv-2", [errorLine("2026-11-11T00:40:00Z")]);
    const open = vi
      .spyOn(fs.promises, "open")
      .mockRejectedValueOnce(new Error("EBUSY"));
    const first = await scan(NOW);
    open.mockRestore();
    expect(first).not.toBeNull();
    expect((await scan(NOW))?.eventMs).toBe(Date.parse("2026-11-11T00:40:00Z"));
  });

  it("reads past garbage, half-written and oversized content", async () => {
    writeTranscript("conv-1", [
      "x".repeat(9 * 1024 * 1024),
      "{broken",
      `${errorLine("2026-11-11T00:28:04Z")}\r`,
      '{"status":"ERR',
    ]);
    expect(await scan(NOW)).not.toBeNull();
  });

  it("starts counting from now when the activation time is unknown", async () => {
    store.since = {};
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);

    expect(await scan(NOW)).toBeNull();
    expect(store.since.app).toBe(NOW);
    expect(store.marks).toEqual({});
  });

  it("reports each new 429 once, after it is acknowledged", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);

    const first = await scan(NOW);
    expect(first).toEqual({
      target: "app",
      accountId: "acc-1",
      eventMs: Date.parse("2026-11-11T00:28:04Z"),
      resetAtMs: Date.parse(RESET),
    });
    ImageQuotaExhaustionDetector.acknowledge(first!);
    expect(await scan(NOW)).toBeNull();

    writeTranscript("conv-2", [errorLine("2026-11-11T00:40:00Z")]);
    expect((await scan(NOW))?.eventMs).toBe(Date.parse("2026-11-11T00:40:00Z"));
  });

  it("keeps reporting an unacknowledged 429 even though its file is unchanged", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);

    expect(await scan(NOW)).not.toBeNull();
    expect(await scan(NOW)).not.toBeNull();
  });

  it("stops reporting once a different account is active", async () => {
    writeTranscript("conv-1", [errorLine("2026-11-11T00:28:04Z")]);
    expect(await scan(NOW)).not.toBeNull();

    store.state = {
      ...store.state,
      targetAccounts: { app: "acc-2", ide: "" },
    };
    store.since = { app: Date.parse("2026-11-11T00:50:00Z") };
    expect(await scan(NOW)).toBeNull();
    expect(store.marks["acc-2"]).toBeUndefined();
  });
});
