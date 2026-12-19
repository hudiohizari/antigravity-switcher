import { describe, expect, it } from "vitest";
import {
  aggregateQuotaModelFamilies,
  aggregateVisibleQuotaModelFamilies,
  getQuotaModelFamilyDisplayName,
  getQuotaModelFamilyId,
} from "@/modules/cloud-account/utils/quota-model-families";
import type { CloudQuotaModelInfo } from "@/modules/cloud-account/types";

function quota(percentage: number, resetTime: string): CloudQuotaModelInfo {
  return {
    percentage,
    resetTime,
  };
}

describe("quota model families", () => {
  it("uses the minimum remaining quota and earliest reset in a registered family", () => {
    const aggregated = aggregateQuotaModelFamilies({
      "gemini-3.1-pro-low": quota(80, "2026-07-30T10:00:00.000Z"),
      "gemini-pro-agent": quota(5, "2026-07-30T12:00:00.000Z"),
      "gemini-3.1-pro-preview": quota(40, "2026-07-30T08:00:00.000Z"),
    });

    expect(aggregated["gemini-3.1-pro"]).toMatchObject({
      percentage: 5,
      resetTime: "2026-07-30T08:00:00.000Z",
      display_name: "Gemini 3.1 Pro",
    });
    expect(Object.keys(aggregated)).toEqual(["gemini-3.1-pro"]);
  });

  it("aggregates Flash aliases without filtering thinking model names", () => {
    const aggregated = aggregateQuotaModelFamilies({
      "gemini-2.5-flash": quota(60, "2026-07-30T12:00:00.000Z"),
      "gemini-2.5-flash-thinking": quota(7, "2026-07-30T09:00:00.000Z"),
    });

    expect(aggregated["gemini-flash-lite"]).toMatchObject({
      percentage: 7,
      resetTime: "2026-07-30T09:00:00.000Z",
    });
  });

  it("keeps unknown models, including names containing thinking", () => {
    const aggregated = aggregateQuotaModelFamilies({
      "vendor-experimental-thinking-v9": quota(23, "not-a-date"),
    });

    expect(aggregated).toEqual({
      "vendor-experimental-thinking-v9": quota(23, "not-a-date"),
    });
  });

  it("does not merge independently routed Claude families", () => {
    expect(getQuotaModelFamilyId("claude-sonnet-4-6-thinking")).toBe(
      "claude-sonnet-4-6",
    );
    expect(getQuotaModelFamilyId("claude-opus-4-6-thinking")).toBe(
      "claude-opus-4-6",
    );
  });

  it("routes claude-opus-5-5 variants and placeholders to claude-opus-5-5 family", () => {
    expect(getQuotaModelFamilyId("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(getQuotaModelFamilyId("claude-opus-5-5-medium")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("claude-opus-5-5-high")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("claude-opus-5-5-low")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("claude-opus-5-5-max")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("claude-5-5-opus-thinking")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("MODEL_PLACEHOLDER_M400")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("MODEL_PLACEHOLDER_M401")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("MODEL_PLACEHOLDER_M402")).toBe(
      "claude-opus-5-5",
    );
    expect(getQuotaModelFamilyId("MODEL_PLACEHOLDER_M403")).toBe(
      "claude-opus-5-5",
    );

    const aggregated = aggregateQuotaModelFamilies({
      "claude-opus-5-5-medium": quota(50, "2026-10-23T12:00:00.000Z"),
      MODEL_PLACEHOLDER_M401: quota(30, "2026-10-23T10:00:00.000Z"),
    });

    expect(aggregated["claude-opus-5-5"]).toMatchObject({
      percentage: 30,
      resetTime: "2026-10-23T10:00:00.000Z",
      display_name: "Claude 5.5 Opus",
    });
  });

  it("routes gemini-4-argon variants to gemini-4-argon family", () => {
    expect(getQuotaModelFamilyId("gemini-4-argon")).toBe("gemini-4-argon");
    expect(getQuotaModelFamilyId("gemini-4-argon-low")).toBe("gemini-4-argon");
    expect(getQuotaModelFamilyId("gemini-4-argon-medium")).toBe(
      "gemini-4-argon",
    );
    expect(getQuotaModelFamilyId("gemini-4-argon-high")).toBe("gemini-4-argon");
    expect(
      aggregateQuotaModelFamilies({
        "gemini-4-argon": quota(90, "2026-10-23T12:00:00.000Z"),
        "gemini-4-argon-low": quota(80, "2026-10-23T11:00:00.000Z"),
        "gemini-4-argon-medium": quota(40, "2026-10-23T09:00:00.000Z"),
        "gemini-4-argon-high": quota(70, "2026-10-23T10:00:00.000Z"),
      })["gemini-4-argon"],
    ).toMatchObject({
      percentage: 40,
      resetTime: "2026-10-23T09:00:00.000Z",
      display_name: "Gemini 4 Argon",
    });
  });

  it("groups Antigravity 2.42's Gemini 4 families under their Antigravity names", () => {
    expect(
      aggregateQuotaModelFamilies({
        "gemini-4-hydrogen-high": quota(80, "2026-12-19T12:00:00.000Z"),
        "gemini-4-hydrogen-tiered-high": quota(60, "2026-12-19T11:00:00.000Z"),
        "gemini-helium-low": quota(70, "2026-12-19T10:00:00.000Z"),
      }),
    ).toMatchObject({
      "gemini-4-hydrogen": { percentage: 60, display_name: "Gemini Hydrogen" },
      "gemini-helium": { percentage: 70, display_name: "Gemini Helium" },
    });
    expect(getQuotaModelFamilyId("gemini-4-carbon-high")).toBe("gemini-4-carbon");
    expect(getQuotaModelFamilyId("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
  });

  it("files 2.42's gemini-3.5-flash-lite under Flash Lite and nano banana as an image family", () => {
    expect(getQuotaModelFamilyId("gemini-3.5-flash-lite")).toBe("gemini-flash-lite");
    expect(getQuotaModelFamilyId("gemini-nano-banana-3")).toBe("gemini-nano-banana");
  });

  it("routes gemini-3.8-flash variants to gemini-3.8-flash family", () => {
    expect(getQuotaModelFamilyId("gemini-3.8-flash-high")).toBe(
      "gemini-3.8-flash",
    );
    expect(getQuotaModelFamilyId("gemini-3.8-flash-medium")).toBe(
      "gemini-3.8-flash",
    );
    expect(getQuotaModelFamilyId("gemini-3.8-flash-low")).toBe(
      "gemini-3.8-flash",
    );
  });

  it("keeps hidden routed members in the conservative family value", () => {
    const aggregated = aggregateVisibleQuotaModelFamilies(
      {
        "gemini-3.1-pro-low": quota(5, "2026-07-30T08:00:00.000Z"),
        "gemini-pro-agent": quota(80, "2026-07-30T10:00:00.000Z"),
      },
      {
        "gemini-3.1-pro-low": false,
      },
    );

    expect(aggregated["gemini-3.1-pro"].percentage).toBe(5);
  });

  describe("getQuotaModelFamilyDisplayName and dynamic Claude family aggregation", () => {
    it("dynamically formats Claude families as Claude {Major}.{Minor} {Variant}", () => {
      expect(getQuotaModelFamilyDisplayName("claude-opus-4-6")).toBe(
        "Claude 4.6 Opus",
      );
      expect(getQuotaModelFamilyDisplayName("claude-sonnet-4-5")).toBe(
        "Claude 4.5 Sonnet",
      );
      expect(getQuotaModelFamilyDisplayName("claude-haiku-4-5")).toBe(
        "Claude 4.5 Haiku",
      );
      expect(getQuotaModelFamilyDisplayName("claude-opus-5-5")).toBe(
        "Claude 5.5 Opus",
      );
    });

    it("returns static display names for non-Claude families", () => {
      expect(getQuotaModelFamilyDisplayName("gemini-4-argon")).toBe(
        "Gemini 4 Argon",
      );
      expect(getQuotaModelFamilyDisplayName("gemini-3.1-pro")).toBe(
        "Gemini 3.1 Pro",
      );
      expect(getQuotaModelFamilyDisplayName("gemini-3.8-flash")).toBe(
        "Gemini 3.8 Flash",
      );
      expect(getQuotaModelFamilyDisplayName("gpt-oss-120b")).toBe(
        "GPT OSS 120B",
      );
      expect(
        getQuotaModelFamilyDisplayName("unknown-vendor-v1"),
      ).toBeUndefined();
    });

    it("aggregates Claude model families with dynamic family titles", () => {
      // claude-opus-4-6 and claude-opus-4-6-thinking
      const opusAggregated = aggregateQuotaModelFamilies({
        "claude-opus-4-6": quota(85, "2026-09-09T20:00:00.000Z"),
        "claude-opus-4-6-thinking": quota(60, "2026-09-09T18:00:00.000Z"),
      });
      expect(opusAggregated["claude-opus-4-6"]).toMatchObject({
        percentage: 60,
        resetTime: "2026-09-09T18:00:00.000Z",
        display_name: "Claude 4.6 Opus",
      });

      // claude-sonnet-4-5 and claude-sonnet-4-5-thinking
      const sonnetAggregated = aggregateQuotaModelFamilies({
        "claude-sonnet-4-5": quota(75, "2026-09-09T20:00:00.000Z"),
        "claude-sonnet-4-5-thinking": quota(90, "2026-09-09T22:00:00.000Z"),
      });
      expect(sonnetAggregated["claude-sonnet-4-5"]).toMatchObject({
        percentage: 75,
        resetTime: "2026-09-09T20:00:00.000Z",
        display_name: "Claude 4.5 Sonnet",
      });

      // claude-haiku-4-5 and claude-haiku-4-5-thinking
      const haikuAggregated = aggregateQuotaModelFamilies({
        "claude-haiku-4-5": quota(50, "2026-09-09T20:00:00.000Z"),
        "claude-haiku-4-5-thinking": quota(50, "2026-09-09T21:00:00.000Z"),
      });
      expect(haikuAggregated["claude-haiku-4-5"]).toMatchObject({
        percentage: 50,
        resetTime: "2026-09-09T20:00:00.000Z",
        display_name: "Claude 4.5 Haiku",
      });
    });
  });
});
