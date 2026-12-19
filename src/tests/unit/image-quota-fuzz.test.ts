import { describe, expect, it } from "vitest";
import {
  findUnrecognizedImageQuotaError,
  parseImageQuotaExhaustion,
  isImageModelId,
} from "@/modules/cloud-account/utils/image-quota-exhaustion";
import { createRandom } from "../helpers/random";

const CREATED_AT = "2026-12-03T07:21:25Z";
const AT = Date.parse(CREATED_AT);
const MAX_RESET = AT + 8 * 24 * 3_600_000;

function step(error: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "GENERIC",
    status: "ERROR",
    error,
    created_at: CREATED_AT,
    ...extra,
  });
}

function flat(delay: string): string {
  const message = `You have exhausted your capacity on this model. Your quota will reset after ${delay}.`;
  return `image generation quota exceeded, try again later: transport error (ResourceExhausted, HTTP 429): ${message}: RESOURCE_EXHAUSTED (code 429): ${message}`;
}

const STRUCTURED = `image failed to generate: failed to generate content: 429 Too Many Requests, body: ${JSON.stringify(
  {
    error: {
      code: 429,
      message:
        "You have exhausted your capacity on this model. Your quota will reset after 4h58m37s.",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "QUOTA_EXHAUSTED",
          domain: "cloudcode-pa.googleapis.com",
          metadata: {
            model: "gemini-3.1-flash-image",
            quotaResetDelay: "4h58m37.6s",
            quotaResetTimeStamp: "2026-12-03T12:20:02Z",
          },
        },
      ],
    },
  },
  null,
  2,
)}`;

const HARMLESS = [
  "image failed to generate: transport error (Unavailable, HTTP 503): No capacity available for model gemini-3.1-flash-image on the server: UNAVAILABLE (code 503): No capacity available for model gemini-3.1-flash-image on the server",
  'image failed to generate: failed to generate content: 500 Internal Server Error, body: {"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}',
  "image failed to generate: no image generated in response",
  "tool call denied by pre-tool hook: generating images is banned",
];

describe("image quota parser under random input", () => {
  it("reads every hour, minute and second combination exactly", () => {
    const random = createRandom(1);
    for (let i = 0; i < 2_000; i++) {
      const h = random.int(0, 190);
      const m = random.int(0, 59);
      const s = random.int(0, 59);
      const text =
        [h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean).join("") ||
        "0s";
      const expected = Math.min(AT + (h * 3600 + m * 60 + s) * 1000, MAX_RESET);
      expect(parseImageQuotaExhaustion(step(flat(text)))?.resetAtMs, text).toBe(
        expected,
      );
    }
  });

  it("never throws, and every result it returns is sane", () => {
    const random = createRandom(2);
    const seeds = [flat("4h34m35s"), STRUCTURED, ...HARMLESS];
    for (let i = 0; i < 20_000; i++) {
      const line = random.mutate(step(random.pick(seeds)));
      const event = parseImageQuotaExhaustion(line);
      findUnrecognizedImageQuotaError(line);
      if (!event) continue;
      expect(isImageModelId(event.model)).toBe(true);
      expect(Number.isFinite(event.occurredAtMs)).toBe(true);
      expect(Number.isFinite(event.resetAtMs)).toBe(true);
      expect(event.resetAtMs).toBeLessThanOrEqual(
        event.occurredAtMs + 8 * 24 * 3_600_000,
      );
    }
  });

  it("stays silent on harmless errors however their numbers change", () => {
    const random = createRandom(3);
    for (let i = 0; i < 2_000; i++) {
      const error = random
        .pick(HARMLESS)
        .replace(/\b(?!50[03]\b)\d+\b/g, () => `${random.int(0, 399)}`);
      expect(parseImageQuotaExhaustion(step(error)), error).toBeNull();
    }
  });

  it("needs a 429, not just the word quota", () => {
    expect(
      parseImageQuotaExhaustion(
        step("image failed to generate: HTTP 503: quota service unavailable"),
      ),
    ).toBeNull();
  });

  it("ignores a real error that is quoted, nested or not a failed step", () => {
    for (const error of [flat("1h"), STRUCTURED]) {
      expect(
        parseImageQuotaExhaustion(step(`the log says: ${error}`)),
      ).toBeNull();
      expect(
        parseImageQuotaExhaustion(step(error, { status: "DONE" })),
      ).toBeNull();
      expect(parseImageQuotaExhaustion(step({ message: error }))).toBeNull();
      expect(
        parseImageQuotaExhaustion(JSON.stringify([step(error)])),
      ).toBeNull();
      expect(
        parseImageQuotaExhaustion(
          step("ok", { status: "DONE", content: step(error) }),
        ),
      ).toBeNull();
    }
  });

  it.each([null, undefined, 5, "", "yesterday", "NaN"])(
    "ignores a step whose time is %s",
    (created_at) => {
      expect(
        parseImageQuotaExhaustion(step(flat("1h"), { created_at })),
      ).toBeNull();
    },
  );

  it.each(["null", "true", "12", '"text"', "[]", "{}", "", " ", "\u0000"])(
    "ignores the non-step line %j",
    (line) => {
      expect(parseImageQuotaExhaustion(line)).toBeNull();
      expect(findUnrecognizedImageQuotaError(line)).toBeNull();
    },
  );

  it("handles structured bodies with parts missing", () => {
    const body = JSON.parse(STRUCTURED.slice(STRUCTURED.indexOf("{")));
    const prefix = STRUCTURED.slice(0, STRUCTURED.indexOf("{"));
    const info = body.error.details[0];
    const withMetadata = (metadata: Record<string, unknown>) =>
      parseImageQuotaExhaustion(
        step(
          prefix +
            JSON.stringify({
              error: { ...body.error, details: [{ ...info, metadata }] },
            }),
        ),
      )?.resetAtMs;
    const model = info.metadata.model;

    expect(withMetadata(info.metadata)).toBe(
      Date.parse("2026-12-03T12:20:02Z"),
    );
    expect(withMetadata({ model, quotaResetDelay: "90s" })).toBe(AT + 90_000);
    expect(withMetadata({ model })).toBe(AT + 17_917_000);
    expect(
      parseImageQuotaExhaustion(
        step(
          prefix +
            JSON.stringify({
              error: {
                ...body.error,
                message: undefined,
                details: [{ ...info, metadata: { model } }],
              },
            }),
        ),
      )?.resetAtMs,
    ).toBe(AT + 3_600_000);
  });

  it("stays fast on huge hostile input", () => {
    const hostile = [
      "image generation quota exceeded 429 reset after " + "9".repeat(200_000),
      "image 429 quota reset after " + "1h".repeat(100_000),
      "image 429 quota " + "reset ".repeat(100_000),
      "image 429 quota gemini-" + "a-.".repeat(100_000),
    ];
    const started = performance.now();
    for (const error of hostile) parseImageQuotaExhaustion(step(error));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
