import type { CloudQuotaModelInfo } from "@/modules/cloud-account/types";
import { parseClaudeModel } from "@/modules/cloud-account/utils/model-display";

const FAMILY_DISPLAY_NAMES: Record<string, string> = {
  "gemini-4-hydrogen": "Gemini Hydrogen",
  "gemini-helium": "Gemini Helium",
  "gemini-4-carbon": "Gemini Carbon",
  "gemini-4-neon": "Gemini Neon",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-3.1-pro": "Gemini 3.1 Pro",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini-flash-lite": "Gemini Flash Lite",
  "gemini-pro-image": "Gemini Pro Image",
  "gemini-flash-image": "Gemini Flash Image",
  "gemini-nano-banana": "Gemini Nano Banana",
  "gpt-oss-120b": "GPT OSS 120B",
};

export function getQuotaModelFamilyDisplayName(
  familyId: string,
): string | undefined {
  const parsed = parseClaudeModel(familyId);
  if (parsed) {
    return `Claude ${parsed.major}.${parsed.minor} ${parsed.variant}`;
  }
  return FAMILY_DISPLAY_NAMES[familyId];
}

function normalizeModelId(modelId: string): string {
  return modelId
    .replace(/^models\//i, "")
    .trim()
    .toLowerCase();
}

export function getQuotaModelFamilyId(modelId: string): string {
  const normalized = normalizeModelId(modelId);

  if (normalized.startsWith("gemini-nano-banana")) {
    return "gemini-nano-banana";
  }

  if (normalized.includes("image")) {
    if (normalized.startsWith("gemini-") && normalized.includes("flash")) {
      return "gemini-flash-image";
    }
    if (normalized.startsWith("gemini-")) {
      return "gemini-pro-image";
    }
  }

  if (
    normalized === "gemini-3.5-flash-lite" ||
    normalized === "gemini-3.1-flash-lite" ||
    normalized === "gemini-2.5-flash-lite" ||
    normalized === "gemini-2.5-flash" ||
    normalized === "gemini-2.5-flash-thinking"
  ) {
    return "gemini-flash-lite";
  }

  const gemini4Family =
    /^gemini-(?:4-)?(argon|hydrogen|helium|carbon|neon)(?:-|$)/.exec(normalized)?.[1];
  if (gemini4Family) {
    return gemini4Family === "helium" ? "gemini-helium" : `gemini-4-${gemini4Family}`;
  }

  if (
    normalized.startsWith("gemini-3.1-pro") ||
    normalized === "gemini-pro" ||
    normalized.startsWith("gemini-pro-agent")
  ) {
    return "gemini-3.1-pro";
  }

  if (normalized.startsWith("gemini-3.8-flash")) {
    return "gemini-3.8-flash";
  }

  if (
    normalized.startsWith("gemini-3.5-flash") ||
    normalized === "gemini-3-flash" ||
    normalized.startsWith("gemini-3-flash-agent")
  ) {
    return "gemini-3.5-flash";
  }

  if (
    /^model_placeholder_m40[0-3]$/i.test(normalized) ||
    normalized.startsWith("claude-opus-5-5") ||
    normalized.startsWith("claude-5-5-opus")
  ) {
    return "claude-opus-5-5";
  }

  const claudeFamily = normalized.match(
    /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)/,
  );
  if (claudeFamily) {
    return `claude-${claudeFamily[1]}-${claudeFamily[2]}-${claudeFamily[3]}`;
  }

  const legacyClaudeFamily = normalized.match(
    /^claude-(\d+)-(\d+)-(sonnet|opus|haiku)/,
  );
  if (legacyClaudeFamily) {
    return `claude-${legacyClaudeFamily[3]}-${legacyClaudeFamily[1]}-${legacyClaudeFamily[2]}`;
  }

  if (normalized.startsWith("gpt-oss-120b")) {
    return "gpt-oss-120b";
  }

  return normalized;
}

function chooseEarliestResetTime(current: string, candidate: string): string {
  if (!current) {
    return candidate;
  }
  if (!candidate) {
    return current;
  }

  const currentTimestamp = new Date(current).getTime();
  const candidateTimestamp = new Date(candidate).getTime();
  const currentIsValid = !Number.isNaN(currentTimestamp);
  const candidateIsValid = !Number.isNaN(candidateTimestamp);

  if (currentIsValid && candidateIsValid) {
    return candidateTimestamp < currentTimestamp ? candidate : current;
  }
  if (candidateIsValid) {
    return candidate;
  }
  return current;
}

/**
 * Collapse only known routing families. Unknown models remain independent,
 * including unknown ids containing words such as "thinking".
 */
export function aggregateQuotaModelFamilies(
  models: Record<string, CloudQuotaModelInfo>,
): Record<string, CloudQuotaModelInfo> {
  const aggregated: Record<string, CloudQuotaModelInfo> = {};

  for (const [modelId, info] of Object.entries(models)) {
    const normalizedModelId = normalizeModelId(modelId);
    const familyId = getQuotaModelFamilyId(normalizedModelId);
    const displayName = getQuotaModelFamilyDisplayName(familyId);
    const current = aggregated[familyId];

    if (!current) {
      aggregated[familyId] =
        familyId === normalizedModelId && !displayName
          ? info
          : {
              ...info,
              display_name: displayName ?? info.display_name,
            };
      continue;
    }

    aggregated[familyId] = {
      ...current,
      percentage: Math.min(current.percentage, info.percentage),
      resetTime: chooseEarliestResetTime(current.resetTime, info.resetTime),
      display_name: displayName ?? current.display_name ?? info.display_name,
    };
  }

  return aggregated;
}

export function aggregateVisibleQuotaModelFamilies(
  models: Record<string, CloudQuotaModelInfo>,
  visibilitySettings: Record<string, boolean>,
): Record<string, CloudQuotaModelInfo> {
  const visibleFamilies = new Set<string>();
  for (const modelId of Object.keys(models)) {
    if (visibilitySettings[modelId] !== false) {
      visibleFamilies.add(getQuotaModelFamilyId(modelId));
    }
  }

  const visibleModels: Record<string, CloudQuotaModelInfo> = {};
  for (const [familyId, info] of Object.entries(
    aggregateQuotaModelFamilies(models),
  )) {
    if (visibleFamilies.has(familyId)) {
      visibleModels[familyId] = info;
    }
  }
  return visibleModels;
}
