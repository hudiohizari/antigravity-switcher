export type ContextPressureState = "normal" | "high_pressure" | "critical_risk";

export interface ModelCeilingDefinition {
  id: string;
  displayName: string;
  pattern: RegExp;
  maxTokens: number;
  isAuthoritative: boolean;
}

export interface ModelCeilingInfo {
  id: string;
  displayName: string;
  maxTokens: number;
  isAuthoritative: boolean;
}

const OPUS_55_TIERS = [
  ["high", " (High)", /(?:claude-(?:opus-5-5|5-5-opus)-high)/i],
  [
    "medium",
    " (Medium)",
    /(?:claude-(?:opus-5-5|5-5-opus)-medium|MODEL_PLACEHOLDER_M401)/i,
  ],
  [
    "low",
    " (Low)",
    /(?:claude-(?:opus-5-5|5-5-opus)-low|MODEL_PLACEHOLDER_M400)/i,
  ],
  [
    "max",
    " (Max)",
    /(?:claude-(?:opus-5-5|5-5-opus)-max|MODEL_PLACEHOLDER_M402)/i,
  ],
  ["thinking", " (Thinking)", /(?:claude-(?:opus-5-5|5-5-opus)-thinking)/i],
  ["", "", /(?:claude-(?:opus-5-5|5-5-opus)|MODEL_PLACEHOLDER_M40[0-3])/i],
] as const;

const ARGON_TIERS = [
  ["high", " (High)", /(?:gemini-4-argon-high)/i],
  ["medium", " (Medium)", /(?:gemini-4-argon-medium|MODEL_PLACEHOLDER_M418)/i],
  ["low", " (Low)", /(?:gemini-4-argon-low)/i],
  ["", "", /(?:gemini-4-argon|MODEL_PLACEHOLDER_M4(?:0[89]|1[0-79]|2[01]))/i],
] as const;

export const FALLBACK_MODEL_CEILING: ModelCeilingDefinition = {
  id: "unknown-model",
  displayName: "Unknown Model",
  pattern: /.*/,
  maxTokens: 128_000,
  isAuthoritative: false,
};

const THINKING_TIERS = [
  ["low", " (Low)"],
  ["medium", " (Medium)"],
  ["high", " (High)"],
  ["xhigh", " (XHigh)"],
  ["", ""],
] as const;

/** Antigravity 2.42 families: `<family>-<tier>` and `<family>-tiered-<tier>` share a label. */
function tieredFamilyCeilings(
  family: string,
  displayName: string,
  maxTokens: number,
  isAuthoritative: boolean,
): ModelCeilingDefinition[] {
  return THINKING_TIERS.map(([tier, label]) => ({
    id: tier ? `${family}-${tier}` : family,
    displayName: `${displayName}${label}`,
    pattern: new RegExp(tier ? `${family}-(?:tiered-)?${tier}` : family, "i"),
    maxTokens,
    isAuthoritative,
  }));
}

/**
 * Antigravity 2.42 model placeholders -> model ids (language server GetAvailableModels),
 * so enum-only reads (steps fallback) resolve like named gen_metadata reads.
 */
const PLACEHOLDER_MODEL_IDS = new Map<string, string>([
  ["MODEL_PLACEHOLDER_M322", "gemini-3.8-flash-tiered"],
  ["MODEL_PLACEHOLDER_M525", "gemini-4-hydrogen-high"],
  ["MODEL_PLACEHOLDER_M526", "gemini-4-hydrogen-medium"],
  ["MODEL_PLACEHOLDER_M527", "gemini-4-hydrogen-low"],
  ["MODEL_PLACEHOLDER_M528", "gemini-4-hydrogen-xhigh"],
  ["MODEL_PLACEHOLDER_M530", "gemini-4-hydrogen-tiered-high"],
  ["MODEL_PLACEHOLDER_M531", "gemini-4-hydrogen-tiered-xhigh"],
  ["MODEL_PLACEHOLDER_M533", "gemini-4-neon"],
  ["MODEL_PLACEHOLDER_M536", "gemini-4-neon"],
  ["MODEL_PLACEHOLDER_M538", "claude-opus-5-5"],
  ["MODEL_PLACEHOLDER_M539", "claude-sonnet-5-5"],
  ["MODEL_PLACEHOLDER_M556", "gemini-helium-high"],
  ["MODEL_PLACEHOLDER_M557", "gemini-helium-medium"],
  ["MODEL_PLACEHOLDER_M558", "gemini-helium-low"],
  ["MODEL_PLACEHOLDER_M559", "gemini-helium-xhigh"],
  ["MODEL_PLACEHOLDER_M561", "gemini-helium-tiered-high"],
  ["MODEL_PLACEHOLDER_M562", "gemini-helium-tiered-xhigh"],
  ["MODEL_PLACEHOLDER_M670", "gemini-4-carbon"],
]);

export const KNOWN_MODEL_CEILINGS: ModelCeilingDefinition[] = [
  ...OPUS_55_TIERS.map(([suffix, label, pattern]) => ({
    id: suffix ? `claude-5.5-opus-${suffix}` : "claude-5.5-opus",
    displayName: `Claude 5.5 Opus${label}`,
    pattern,
    maxTokens: 840_000,
    isAuthoritative: true,
  })),
  // Claude 4.6 Opus (Thinking)
  {
    id: "claude-4.6-opus-thinking",
    displayName: "Claude 4.6 Opus (Thinking)",
    pattern: /(?:claude-opus-4-6-thinking|claude-opus-4-6)/i,
    maxTokens: 160_000,
    isAuthoritative: true,
  },
  // Claude 4.6 Sonnet (Thinking)
  {
    id: "claude-4.6-sonnet-thinking",
    displayName: "Claude 4.6 Sonnet (Thinking)",
    pattern:
      /(?:claude-sonnet-4-6-thinking|claude-sonnet-4-6|claude-3-7-sonnet)/i,
    maxTokens: 160_000,
    isAuthoritative: true,
  },
  // Claude 4.5 Opus (Thinking)
  {
    id: "claude-4.5-opus-thinking",
    displayName: "Claude 4.5 Opus (Thinking)",
    pattern: /(?:claude-opus-4-5-thinking|claude-opus-4-5)/i,
    maxTokens: 160_000,
    isAuthoritative: true,
  },
  // Claude 4.5 Sonnet (Thinking)
  {
    id: "claude-4.5-sonnet-thinking",
    displayName: "Claude 4.5 Sonnet (Thinking)",
    pattern: /(?:claude-sonnet-4-5-thinking|claude-sonnet-4-5)/i,
    maxTokens: 160_000,
    isAuthoritative: true,
  },
  // Claude 3.5 Sonnet
  {
    id: "claude-3.5-sonnet",
    displayName: "Claude 3.5 Sonnet",
    pattern:
      /(?:claude-(?:3-5|3\.5)-sonnet|MODEL_PLACEHOLDER_M26|MODEL_PLACEHOLDER_M34)/i,
    maxTokens: 160_000,
    isAuthoritative: true,
  },
  ...ARGON_TIERS.map(([suffix, label, pattern]) => ({
    id: suffix ? `gemini-4-argon-${suffix}` : "gemini-4-argon",
    displayName: `Gemini 4 Argon${label}`,
    pattern,
    maxTokens: 256_000,
    isAuthoritative: true,
  })),
  // Every 2.42 Hydrogen and Neon gen_metadata row reports max_context_tokens 512,000
  ...tieredFamilyCeilings("gemini-4-hydrogen", "Gemini Hydrogen", 512_000, true),
  {
    id: "gemini-4-neon",
    displayName: "Gemini Neon",
    pattern: /gemini-4-neon/i,
    maxTokens: 512_000,
    isAuthoritative: true,
  },
  // Helium ceiling not observed yet: label only, ratio relies on max_context_tokens
  ...tieredFamilyCeilings(
    "gemini-helium",
    "Gemini Helium",
    FALLBACK_MODEL_CEILING.maxTokens,
    false,
  ),
  // Gemini 3.8 Flash (High)
  {
    id: "gemini-3.8-flash-high",
    displayName: "Gemini 3.8 Flash (High)",
    pattern: /(?:gemini-(?:3\.8|3\.5)-flash-high)/i,
    maxTokens: 256_000,
    isAuthoritative: true,
  },
  // Gemini 3.8 Flash
  {
    id: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    pattern:
      /(?:gemini-(?:3\.8|3\.5|3\.1|3|2\.5|2\.0)-flash|gemini-flash|MODEL_PLACEHOLDER_M318)/i,
    maxTokens: 256_000,
    isAuthoritative: true,
  },
  // Gemini 3.1 Pro
  {
    id: "gemini-3.1-pro",
    displayName: "Gemini 3.1 Pro",
    pattern:
      /(?:gemini-(?:3\.1|3|2\.5|2\.0)-pro|gemini-pro|MODEL_PLACEHOLDER_M29)/i,
    maxTokens: 256_000,
    isAuthoritative: true,
  },
  // GPT OSS 120B
  {
    id: "gpt-oss-120b",
    displayName: "GPT OSS 120B",
    pattern: /(?:^|[-_/])gpt-oss-120b(?:[-_/]|$)/i,
    maxTokens: 128_000,
    isAuthoritative: true,
  },
];

export const CLAUDE_BOUNDARY_REGEX = /(?:^|[-_/])claude(?:[-_/]|$)/i;
export const GEMINI_BOUNDARY_REGEX = /(?:^|[-_/])gemini(?:[-_/]|$)/i;

/**
 * Resolves the maximum context window ceiling from a model identifier or proto enum.
 */
export function resolveModelContextWindow(rawModel?: string): ModelCeilingInfo {
  if (!rawModel || typeof rawModel !== "string") {
    return {
      id: FALLBACK_MODEL_CEILING.id,
      displayName: FALLBACK_MODEL_CEILING.displayName,
      maxTokens: FALLBACK_MODEL_CEILING.maxTokens,
      isAuthoritative: FALLBACK_MODEL_CEILING.isAuthoritative,
    };
  }

  const trimmed =
    PLACEHOLDER_MODEL_IDS.get(rawModel.trim()) ?? rawModel.trim();
  for (const def of KNOWN_MODEL_CEILINGS) {
    if (def.pattern.test(trimmed)) {
      return {
        id: def.id,
        displayName: def.displayName,
        maxTokens: def.maxTokens,
        isAuthoritative: def.isAuthoritative,
      };
    }
  }

  if (CLAUDE_BOUNDARY_REGEX.test(trimmed)) {
    const cleaned = trimmed.replace(/^models\//i, "");
    const dynamicMatch = cleaned.match(
      /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)(?:-(thinking|low|medium|high|max))?$/i,
    );
    let displayName = "Claude (Dynamic)";
    if (dynamicMatch) {
      const [, rawVariant, major, minor, rawSuffix] = dynamicMatch;
      const variant =
        rawVariant.charAt(0).toUpperCase() + rawVariant.slice(1).toLowerCase();
      const suffix = rawSuffix
        ? ` (${rawSuffix.charAt(0).toUpperCase() + rawSuffix.slice(1).toLowerCase()})`
        : "";
      displayName = `Claude ${major}.${minor} ${variant}${suffix}`;
    } else {
      const legacyMatch = cleaned.match(
        /^claude-(\d+)-(\d+)-(sonnet|opus|haiku)(?:-(thinking|low|medium|high|max))?$/i,
      );
      if (legacyMatch) {
        const [, major, minor, rawVariant, rawSuffix] = legacyMatch;
        const variant =
          rawVariant.charAt(0).toUpperCase() +
          rawVariant.slice(1).toLowerCase();
        const suffix = rawSuffix
          ? ` (${rawSuffix.charAt(0).toUpperCase() + rawSuffix.slice(1).toLowerCase()})`
          : "";
        displayName = `Claude ${major}.${minor} ${variant}${suffix}`;
      }
    }

    return {
      id: trimmed,
      displayName,
      maxTokens: 160_000,
      isAuthoritative: true,
    };
  }

  if (GEMINI_BOUNDARY_REGEX.test(trimmed)) {
    const cleaned = trimmed.replace(/^models\//i, "");
    const match = cleaned.match(/^gemini(?:-(\d+(?:\.\d+)?))?(?:-(.+))?$/i);
    let displayName = "Gemini (Dynamic)";
    if (match) {
      const [, version, variant] = match;
      if (version && variant) {
        const formattedVariant = variant
          .split("-")
          .map(
            (word) =>
              word.charAt(0).toUpperCase() + word.slice(1).toLowerCase(),
          )
          .join(" ");
        displayName = `Gemini ${version} ${formattedVariant}`;
      } else if (variant) {
        const formattedVariant = variant
          .split("-")
          .map(
            (word) =>
              word.charAt(0).toUpperCase() + word.slice(1).toLowerCase(),
          )
          .join(" ");
        displayName = `Gemini ${formattedVariant}`;
      } else if (version) {
        displayName = `Gemini ${version}`;
      }
    }

    return {
      id: trimmed,
      displayName,
      maxTokens: 256_000,
      isAuthoritative: true,
    };
  }

  return {
    id: FALLBACK_MODEL_CEILING.id,
    displayName: trimmed || FALLBACK_MODEL_CEILING.displayName,
    maxTokens: FALLBACK_MODEL_CEILING.maxTokens,
    isAuthoritative: FALLBACK_MODEL_CEILING.isAuthoritative,
  };
}

/**
 * Evaluates context pressure based on exact percentage boundaries:
 * - < 70.0%: normal
 * - 70.0% - 89.9%: high_pressure
 * - >= 90.0%: critical_risk
 *
 * Can be invoked with:
 * - ratio percentage directly: calculatePressureState(ratioPct)
 * - used tokens and max tokens: calculatePressureState(usedTokens, maxTokens)
 */
export function calculatePressureState(
  ratioPctOrUsed: number,
  maxTokens?: number,
): ContextPressureState {
  const ratioPct =
    maxTokens !== undefined && maxTokens > 0
      ? Number(((ratioPctOrUsed / maxTokens) * 100).toFixed(1))
      : ratioPctOrUsed;

  if (ratioPct >= 90.0) {
    return "critical_risk";
  }
  if (ratioPct >= 70.0) {
    return "high_pressure";
  }
  return "normal";
}

/**
 * Returns canonical list of available models for client-side switch preview calculations.
 * Empty since preview was removed per user request.
 */
export function getAvailableModelCeilings(): ModelCeilingInfo[] {
  return [];
}
