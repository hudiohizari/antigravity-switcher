import { z } from "zod";
import type { CloudQuotaData } from "@/modules/cloud-account/types";

/**
 * Google's quota endpoints do not expose the image-generation limit, so an
 * exhausted image model still reads ~100%. Antigravity records Google's raw
 * 429 body on the failed tool step; these helpers turn that into a per-account
 * mark that overrides the reported percentage until Google's own reset time.
 */

/** accountId -> normalized model id -> reset time (epoch ms). */
export type ImageQuotaMarks = Record<string, Record<string, number>>;

export const ImageQuotaMarksSchema: z.ZodType<ImageQuotaMarks> = z.record(
  z.string(),
  z.record(z.string(), z.number()),
);

export interface ImageQuotaExhaustionEvent {
  model: string;
  resetAtMs: number;
  occurredAtMs: number;
}

const TranscriptErrorStepSchema = z.object({
  status: z.literal("ERROR"),
  error: z.string(),
  created_at: z.string(),
});

const GoogleQuotaErrorBodySchema = z.object({
  error: z.object({
    code: z.literal(429),
    status: z.literal("RESOURCE_EXHAUSTED"),
    message: z.string().optional(),
    details: z.array(z.unknown()),
  }),
});

const QuotaErrorInfoSchema = z.object({
  "@type": z.literal("type.googleapis.com/google.rpc.ErrorInfo"),
  reason: z.literal("QUOTA_EXHAUSTED"),
  domain: z.string().endsWith(".googleapis.com"),
  metadata: z.object({
    model: z.string(),
    quotaResetTimeStamp: z.string().optional(),
    quotaResetDelay: z.string().optional(),
  }),
});

/** Antigravity's own prefixes for a failed image step; anchored so quoted errors never match. */
const IMAGE_ERROR_PREFIX = /^image\s/i;
const HTTP_429 = /\b429\b|RESOURCE_?EXHAUSTED/i;
const QUOTA_WORDING = /quota|exhausted your capacity/i;
const SHORT_THROTTLE = /RATE_?LIMIT_?EXCEEDED/i;

/**
 * Used when an error names no model. Antigravity 2.39+ generates images with
 * gemini-nano-banana-3 first; older builds used gemini-3.1-flash-image.
 */
const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3";
const IMAGE_MODEL_PATTERN = /image|nano-banana/i;

/** Image generation has its own limit; the nano-banana ids say nothing about images. */
export function isImageModelId(modelId: string): boolean {
  return IMAGE_MODEL_PATTERN.test(modelId);
}
/** Used when the error gives no readable reset time. */
const FALLBACK_RESET_MS = 60 * 60 * 1000;
/** Google's longest window is weekly; anything later is garbage. */
const MAX_RESET_MS = 8 * 24 * 60 * 60 * 1000;

const DURATION_UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
  ms: 1,
};

/** Parses Go-style delays such as "4h34m35s", "1d2h" or "17917.66s". */
function parseDelayMs(text: string): number | null {
  const match = /^(?:\d+(?:\.\d+)?(?:ms|[dhms]))+/i.exec(text.trim());
  if (!match) return null;
  let total = 0;
  for (const [, amount, unit] of match[0].matchAll(
    /(\d+(?:\.\d+)?)(ms|[dhms])/gi,
  )) {
    total += Number(amount) * DURATION_UNIT_MS[unit.toLowerCase()];
  }
  return Math.round(total);
}

function parseMessageDelayMs(text: string): number | null {
  const match = /reset(?:s)?\s+(?:after|in)\s+(\S+)/i.exec(text);
  return match ? parseDelayMs(match[1]) : null;
}

function resolveResetAtMs(
  occurredAtMs: number,
  resetAtMs: number | null,
  delayMs: number | null,
): number {
  const resolved = resetAtMs ?? occurredAtMs + (delayMs ?? FALLBACK_RESET_MS);
  return Math.min(resolved, occurredAtMs + MAX_RESET_MS);
}

function parseTextQuotaError(
  error: string,
  occurredAtMs: number,
): ImageQuotaExhaustionEvent | null {
  if (!HTTP_429.test(error) || !QUOTA_WORDING.test(error)) return null;
  if (SHORT_THROTTLE.test(error)) return null;

  const named = /\bgemini-[\w.-]*\w/i.exec(error)?.[0];
  const model = normalizeQuotaModelId(named ?? DEFAULT_IMAGE_MODEL);
  if (!isImageModelId(model)) return null;
  return {
    model,
    resetAtMs: resolveResetAtMs(occurredAtMs, null, parseMessageDelayMs(error)),
    occurredAtMs,
  };
}

function parseStructuredQuotaError(
  body: unknown,
  occurredAtMs: number,
): ImageQuotaExhaustionEvent | null {
  const parsedBody = GoogleQuotaErrorBodySchema.safeParse(body);
  if (!parsedBody.success) return null;

  for (const detail of parsedBody.data.error.details) {
    const info = QuotaErrorInfoSchema.safeParse(detail);
    if (!info.success) continue;

    const { metadata } = info.data;
    const model = normalizeQuotaModelId(metadata.model);
    if (!isImageModelId(model)) return null;
    return {
      model,
      resetAtMs: resolveResetAtMs(
        occurredAtMs,
        parseTimestamp(metadata.quotaResetTimeStamp ?? ""),
        parseDelayMs(metadata.quotaResetDelay ?? "") ??
          parseMessageDelayMs(parsedBody.data.error.message ?? ""),
      ),
      occurredAtMs,
    };
  }
  return null;
}

export function normalizeQuotaModelId(modelId: string): string {
  return modelId
    .replace(/^models\//i, "")
    .trim()
    .toLowerCase();
}

function parseTimestamp(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parseImageErrorStep(
  line: string,
): { error: string; occurredAtMs: number } | null {
  let step: unknown;
  try {
    step = JSON.parse(line);
  } catch {
    return null;
  }
  const parsedStep = TranscriptErrorStepSchema.safeParse(step);
  if (!parsedStep.success) return null;
  const { error, created_at } = parsedStep.data;
  const occurredAtMs = parseTimestamp(created_at);
  if (occurredAtMs === null || !IMAGE_ERROR_PREFIX.test(error)) return null;
  return { error, occurredAtMs };
}

/**
 * Accepts only a top-level transcript step that failed with an image quota 429,
 * as Google's JSON body (Antigravity <= 2.36) or as flat text (2.37+). Agent
 * prose, quoted output and non-image or non-quota errors return null.
 */
export function parseImageQuotaExhaustion(
  line: string,
): ImageQuotaExhaustionEvent | null {
  const step = parseImageErrorStep(line);
  if (!step) return null;

  const bodyStart = step.error.indexOf("body: ");
  if (bodyStart !== -1) {
    try {
      return parseStructuredQuotaError(
        JSON.parse(step.error.slice(bodyStart + "body: ".length)),
        step.occurredAtMs,
      );
    } catch {
      // A truncated body still carries the readable message; fall through to it.
    }
  }
  return parseTextQuotaError(step.error, step.occurredAtMs);
}

/** An image step that looks like a quota failure but could not be parsed, so a wording change gets noticed. */
export function findUnrecognizedImageQuotaError(line: string): string | null {
  const step = parseImageErrorStep(line);
  if (
    !step ||
    !/\b429\b|quota|exhaust|limit/i.test(step.error) ||
    SHORT_THROTTLE.test(step.error) ||
    parseImageQuotaExhaustion(line)
  ) {
    return null;
  }
  return step.error;
}

/** Adds a mark (keeping the later reset) and drops expired ones. */
export function mergeImageQuotaMark(
  marks: ImageQuotaMarks,
  accountId: string,
  event: Pick<ImageQuotaExhaustionEvent, "model" | "resetAtMs">,
  nowMs: number,
): ImageQuotaMarks {
  const next = pruneImageQuotaMarks(marks, nowMs);
  if (event.resetAtMs <= nowMs) return next;
  const accountMarks = { ...next[accountId] };
  accountMarks[event.model] = Math.max(
    accountMarks[event.model] ?? 0,
    event.resetAtMs,
  );
  return { ...next, [accountId]: accountMarks };
}

export function pruneImageQuotaMarks(
  marks: ImageQuotaMarks,
  nowMs: number,
): ImageQuotaMarks {
  const pruned: ImageQuotaMarks = {};
  for (const [accountId, models] of Object.entries(marks)) {
    const live = Object.fromEntries(
      Object.entries(models).filter(([, resetAtMs]) => resetAtMs > nowMs),
    );
    if (Object.keys(live).length > 0) pruned[accountId] = live;
  }
  return pruned;
}

/** Returns quota with marked image models at 0% and Google's reset time, until that time passes. */
export function applyImageQuotaMarks(
  quota: CloudQuotaData | undefined,
  accountMarks: Record<string, number> | undefined,
  nowMs: number,
): CloudQuotaData | undefined {
  if (!quota || !accountMarks) return quota;

  let models: CloudQuotaData["models"] | undefined;
  for (const [modelId, info] of Object.entries(quota.models)) {
    const resetAtMs = accountMarks[normalizeQuotaModelId(modelId)];
    if (resetAtMs === undefined || resetAtMs <= nowMs) continue;
    models ??= { ...quota.models };
    models[modelId] = {
      ...info,
      percentage: 0,
      resetTime: new Date(resetAtMs).toISOString(),
    };
  }
  return models ? { ...quota, models } : quota;
}
