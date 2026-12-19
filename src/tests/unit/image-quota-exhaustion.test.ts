import { describe, expect, it } from "vitest";

import {
  applyImageQuotaMarks,
  findUnrecognizedImageQuotaError,
  mergeImageQuotaMark,
  parseImageQuotaExhaustion,
} from "@/modules/cloud-account/utils/image-quota-exhaustion";
import type { CloudQuotaData } from "@/modules/cloud-account/types";

function googleBody(
  overrides: {
    code?: number;
    status?: string;
    reason?: string;
    model?: string;
    reset?: string;
  } = {},
): string {
  return JSON.stringify(
    {
      error: {
        code: overrides.code ?? 429,
        message:
          "You have exhausted your capacity on this model. Your quota will reset after 4h58m37s.",
        status: overrides.status ?? "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: overrides.reason ?? "QUOTA_EXHAUSTED",
            domain: "cloudcode-pa.googleapis.com",
            metadata: {
              uiMessage: "true",
              model: overrides.model ?? "gemini-3.1-flash-image",
              quotaResetDelay: "4h58m37.666476761s",
              quotaResetTimeStamp: overrides.reset ?? "2026-11-11T04:48:33Z",
            },
          },
          {
            "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay: "17917.666476761s",
          },
        ],
      },
    },
    null,
    2,
  );
}

function errorStep(body: string, status = "ERROR"): string {
  return JSON.stringify({
    step_index: 6,
    source: "MODEL",
    type: "GENERIC",
    status,
    error: `image failed to generate: failed to generate content: 429 Too Many Requests, body: ${body}\n`,
    created_at: "2026-11-10T23:49:54Z",
  });
}

describe("parseImageQuotaExhaustion", () => {
  it("parses Antigravity's recorded image 429 step", () => {
    expect(parseImageQuotaExhaustion(errorStep(googleBody()))).toEqual({
      model: "gemini-3.1-flash-image",
      resetAtMs: Date.parse("2026-11-11T04:48:33Z"),
      occurredAtMs: Date.parse("2026-11-10T23:49:54Z"),
    });
  });

  function flatStep(error: string): string {
    return JSON.stringify({
      type: "GENERIC",
      status: "ERROR",
      error,
      created_at: "2026-12-03T07:21:25Z",
    });
  }
  function flatQuotaError(delay: string): string {
    const message = `You have exhausted your capacity on this model. Your quota will reset after ${delay}.`;
    return `image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): ${message}: RESOURCE_EXHAUSTED (code 429): ${message}`;
  }

  it.each([
    ["4h34m35s", "2026-12-03T11:56:00Z"],
    ["45h49m45s", "2026-12-05T05:11:10Z"],
    ["8m28s", "2026-12-03T07:29:53Z"],
    ["35s", "2026-12-03T07:22:00Z"],
  ])("charges Antigravity 2.37+'s unnamed flat 429 to its image model (%s)", (delay, resetAt) => {
    expect(parseImageQuotaExhaustion(flatStep(flatQuotaError(delay)))).toEqual({
      model: "gemini-nano-banana-3",
      resetAtMs: Date.parse(resetAt),
      occurredAtMs: Date.parse("2026-12-03T07:21:25Z"),
    });
  });

  it("parses a 429 that names Antigravity 2.39+'s gemini-nano-banana-3", () => {
    const message =
      "Resource has been exhausted (e.g. check quota) for model gemini-nano-banana-3. Your quota will reset after 1h.";
    expect(
      parseImageQuotaExhaustion(
        flatStep(
          `image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): ${message}`,
        ),
      ),
    ).toEqual({
      model: "gemini-nano-banana-3",
      resetAtMs: Date.parse("2026-12-03T08:21:25Z"),
      occurredAtMs: Date.parse("2026-12-03T07:21:25Z"),
    });
  });

  it.each([
    [
      "503 capacity errors",
      "image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-3.1-flash-image on the server: UNAVAILABLE (code 503): No capacity available for model gemini-3.1-flash-image on the server",
    ],
    ["a quoted flat error", `command failed: ${flatQuotaError("4h34m35s")}`],
    [
      "short rate-limit throttling",
      "image failed to generate: transport error (ResourceExhausted, HTTP 429): RATE_LIMIT_EXCEEDED quota",
    ],
    [
      "a quota error naming a chat model",
      "image failed to generate: HTTP 429 quota exceeded for gemini-3.5-flash",
    ],
    [
      "an empty response",
      "image failed to generate: no image generated in response",
    ],
  ])("ignores %s", (_name, error) => {
    expect(parseImageQuotaExhaustion(flatStep(error))).toBeNull();
  });

  const at = Date.parse("2026-12-03T07:21:25Z");
  const hour = 3_600_000;
  it.each([
    ["days", flatQuotaError("1d2h"), 26 * hour],
    ["fractions", flatQuotaError("1.5s"), 1500],
    ["milliseconds", flatQuotaError("500ms"), 500],
    ["no delay at all", flatQuotaError(""), hour],
    ["an unreadable delay", flatQuotaError("tomorrow"), hour],
    ["an absurd delay", flatQuotaError("9999h"), 8 * 24 * hour],
    [
      "reworded text",
      "image failed to generate: HTTP 429: quota used up, resets in 2h5m",
      2 * hour + 300_000,
    ],
  ])("still detects a flat 429 with %s", (_name, error, delayMs) => {
    expect(parseImageQuotaExhaustion(flatStep(error))?.resetAtMs).toBe(
      at + delayMs,
    );
  });

  it("uses the model the flat text names", () => {
    expect(
      parseImageQuotaExhaustion(
        flatStep(
          "image generation quota exceeded: HTTP 429 for gemini-4-pro-image. Your quota will reset after 1h.",
        ),
      )?.model,
    ).toBe("gemini-4-pro-image");
  });

  it("falls back to the delay when the structured timestamp is unreadable", () => {
    const occurred = Date.parse("2026-11-10T23:49:54Z");
    expect(
      parseImageQuotaExhaustion(errorStep(googleBody({ reset: "soon" })))
        ?.resetAtMs,
    ).toBe(occurred + 17_917_666);
  });

  it("reads the message when the structured body is truncated", () => {
    expect(
      parseImageQuotaExhaustion(errorStep(googleBody().slice(0, 250)))
        ?.resetAtMs,
    ).toBe(Date.parse("2026-11-10T23:49:54Z") + 17_917_000);
  });

  it("flags unreadable quota-like image errors but not known harmless ones", () => {
    const odd = "image failed to generate: daily limit reached";
    expect(findUnrecognizedImageQuotaError(flatStep(odd))).toBe(odd);
    expect(
      findUnrecognizedImageQuotaError(flatStep(flatQuotaError("1h"))),
    ).toBeNull();
    expect(
      findUnrecognizedImageQuotaError(
        flatStep("image failed to generate: HTTP 503: No capacity available"),
      ),
    ).toBeNull();
  });

  it("ignores agent prose that mentions the error", () => {
    const line = JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-11T00:30:25Z",
      content:
        "Blocked by model quota on `gemini-3.1-flash-image`.\n- **Error**: `429 RESOURCE_EXHAUSTED`",
    });
    expect(parseImageQuotaExhaustion(line)).toBeNull();
  });

  it("ignores the error quoted inside a successful step's output", () => {
    const quoted = JSON.stringify({
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-11T00:07:35Z",
      content: `Command output:\n${errorStep(googleBody())}`,
    });
    expect(parseImageQuotaExhaustion(quoted)).toBeNull();
  });

  it("ignores quota errors for non-image models", () => {
    expect(
      parseImageQuotaExhaustion(
        errorStep(googleBody({ model: "gemini-3.5-flash" })),
      ),
    ).toBeNull();
  });

  it("ignores other 429 reasons such as capacity throttling", () => {
    expect(
      parseImageQuotaExhaustion(
        errorStep(googleBody({ reason: "RATE_LIMIT_EXCEEDED" })),
      ),
    ).toBeNull();
  });

  it("ignores non-429 errors and malformed bodies", () => {
    expect(
      parseImageQuotaExhaustion(errorStep(googleBody({ code: 500 }))),
    ).toBeNull();
    expect(parseImageQuotaExhaustion(errorStep("{not json"))).toBeNull();
    expect(parseImageQuotaExhaustion("not json at all")).toBeNull();
  });
});

describe("image quota marks", () => {
  const now = Date.parse("2026-11-11T01:00:00Z");
  const reset = Date.parse("2026-11-11T05:21:00Z");
  const quota: CloudQuotaData = {
    models: {
      "gemini-3.1-flash-image": {
        percentage: 97,
        resetTime: "2026-11-11T05:34:13Z",
      },
      "models/gemini-3.5-flash": {
        percentage: 97,
        resetTime: "2026-11-11T05:34:13Z",
      },
    },
  };

  it("overrides only the marked image model until reset", () => {
    const marks = mergeImageQuotaMark(
      {},
      "acc-1",
      { model: "gemini-3.1-flash-image", resetAtMs: reset },
      now,
    );
    const applied = applyImageQuotaMarks(quota, marks["acc-1"], now);
    expect(applied?.models["gemini-3.1-flash-image"]).toEqual({
      percentage: 0,
      resetTime: "2026-11-11T05:21:00.000Z",
    });
    expect(applied?.models["models/gemini-3.5-flash"].percentage).toBe(97);
    expect(quota.models["gemini-3.1-flash-image"].percentage).toBe(97);
  });

  it("stops overriding once Google's reset time passes", () => {
    const marks = mergeImageQuotaMark(
      {},
      "acc-1",
      { model: "gemini-3.1-flash-image", resetAtMs: reset },
      now,
    );
    expect(applyImageQuotaMarks(quota, marks["acc-1"], reset + 1)).toBe(quota);
    expect(
      mergeImageQuotaMark(
        marks,
        "acc-2",
        { model: "gemini-3.1-flash-image", resetAtMs: reset - 10 },
        reset + 1,
      ),
    ).toEqual({});
  });

  it("keeps the later reset when the same model is marked twice", () => {
    let marks = mergeImageQuotaMark(
      {},
      "acc-1",
      { model: "gemini-3.1-flash-image", resetAtMs: reset },
      now,
    );
    marks = mergeImageQuotaMark(
      marks,
      "acc-1",
      { model: "gemini-3.1-flash-image", resetAtMs: reset - 60_000 },
      now,
    );
    expect(marks["acc-1"]["gemini-3.1-flash-image"]).toBe(reset);
  });
});
