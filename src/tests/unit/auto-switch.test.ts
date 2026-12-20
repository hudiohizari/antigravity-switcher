import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CloudAccount,
  CloudQuotaData,
} from "@/modules/cloud-account/types";
import { cloudAccountEvents } from "@/modules/cloud-account/services/cloud-account-events";

vi.mock("@/modules/cloud-account/persistence/cloudHandler", () => ({
  CloudAccountRepo: {
    getAccounts: vi.fn(),
    setAccountStatus: vi.fn(),
  },
}));

vi.mock(
  "@/modules/cloud-account/persistence/cloud-account-settings-store",
  () => ({
    CloudAccountSettingsStore: {
      getSetting: vi.fn(),
      getActiveAccountIdForTarget: vi.fn(),
      getPreferredAccountIds: vi.fn((): string[] => []),
      getImageQuotaMarks: vi.fn(() => ({})),
      isUnifiedMode: vi.fn(() => false),
      setUnifiedMode: vi.fn(),
      getOperationalState: vi.fn(),
    },
  }),
);

vi.mock("@/modules/cloud-account/ipc/handler", () => ({
  switchCloudAccount: vi.fn(),
}));

const mockNotificationShow = vi.fn();
vi.mock("electron", () => ({
  Notification: class {
    show = mockNotificationShow;
  },
}));

vi.mock("@/shared/logging/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

function createAccount(
  id: string,
  quota: CloudQuotaData,
  options: Partial<CloudAccount> = {},
): CloudAccount {
  return {
    id,
    provider: "google",
    email: `${id}@example.com`,
    token: {
      access_token: "access-token",
      refresh_token: "refresh-token",
      expires_in: 3600,
      expiry_timestamp: 1700000000,
      token_type: "Bearer",
    },
    quota,
    created_at: 1700000000,
    last_used: 1700000000,
    status: "active",
    ...options,
  };
}

function quotaWithClaudeGroup(
  modelPercentage: number,
  groupFraction: number,
): CloudQuotaData {
  return {
    models: {
      "claude-sonnet-4-5": {
        percentage: modelPercentage,
        resetTime: "",
      },
    },
    quota_groups: [
      {
        display_name: "Claude and GPT models",
        buckets: [
          {
            bucket_id: "3p-5h",
            window: "5h",
            remaining_fraction: groupFraction,
            reset_time: "",
          },
        ],
      },
    ],
  };
}

describe("AutoSwitchService", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");
    AutoSwitchService.resetCircuitBreakerForTesting();
  });

  it("skips accounts whose Claude/GPT grouped quota bucket is depleted", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      createAccount("current", quotaWithClaudeGroup(1, 0.01)),
      createAccount("model-high-group-low", quotaWithClaudeGroup(90, 0.02)),
      createAccount(
        "model-medium-group-healthy",
        quotaWithClaudeGroup(45, 0.8),
      ),
    ]);

    await expect(
      AutoSwitchService.findBestAccount("current"),
    ).resolves.toMatchObject({
      id: "model-medium-group-healthy",
    });
  });

  it("respects enabled model configuration when checking depletion", async () => {
    // eslint-disable-next-line unused-imports/no-unused-vars
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    const config = {
      "claude-sonnet-4-5": { enabled: false, priority: false },
      "gemini-pro": { enabled: true, priority: false },
    };
    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(config);

    const testAccount = createAccount("test-acc", {
      models: {
        "claude-sonnet-4-5": { percentage: 2, resetTime: "" },
        "gemini-pro": { percentage: 90, resetTime: "" },
      },
    });

    // Depleted should be false because claude-sonnet-4-5 is disabled!
    expect(AutoSwitchService.isAccountDepleted(testAccount)).toBe(false);
  });

  it("applies unprefixed model settings to prefixed quota model identifiers", async () => {
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({
      "claude-sonnet-4-5": { enabled: false, priority: false },
      "gemini-pro": { enabled: true, priority: false },
    });

    const testAccount = createAccount("prefixed-models", {
      models: {
        "models/claude-sonnet-4-5": { percentage: 1, resetTime: "" },
        "models/gemini-pro": { percentage: 90, resetTime: "" },
      },
    });

    expect(AutoSwitchService.isAccountDepleted(testAccount)).toBe(false);
  });

  it("uses unprefixed priority settings when quota identifiers are prefixed", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({
      "claude-sonnet-4-5": { enabled: true, priority: true },
      "gemini-pro": { enabled: true, priority: false },
    });

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      createAccount("current", {
        models: {
          "models/claude-sonnet-4-5": { percentage: 50, resetTime: "" },
          "models/gemini-pro": { percentage: 90, resetTime: "" },
        },
      }),
      createAccount("priority-high", {
        models: {
          "models/claude-sonnet-4-5": { percentage: 80, resetTime: "" },
          "models/gemini-pro": { percentage: 60, resetTime: "" },
        },
      }),
      createAccount("priority-low", {
        models: {
          "models/claude-sonnet-4-5": { percentage: 60, resetTime: "" },
          "models/gemini-pro": { percentage: 80, resetTime: "" },
        },
      }),
    ]);

    await expect(
      AutoSwitchService.findBestAccount("current"),
    ).resolves.toMatchObject({
      id: "priority-high",
    });
  });

  it("uses the best quota in an alias group and keeps the threshold comparison strict", async () => {
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    const accountWithHealthySibling = createAccount("healthy-sibling", {
      models: {
        "gemini-3.1-pro-low": { percentage: 0, resetTime: "" },
        "gemini-3.1-pro-high": { percentage: 80, resetTime: "" },
        "gemini-3.1-flash-image": { percentage: 5, resetTime: "" },
      },
    });
    const accountWithDepletedGroup = createAccount("depleted-group", {
      models: {
        "gemini-3.1-pro-low": { percentage: 0, resetTime: "" },
        "gemini-3.1-pro-high": { percentage: 4, resetTime: "" },
      },
    });

    expect({
      healthySibling: AutoSwitchService.isAccountDepleted(
        accountWithHealthySibling,
      ),
      depletedGroup: AutoSwitchService.isAccountDepleted(
        accountWithDepletedGroup,
      ),
    }).toEqual({
      healthySibling: false,
      depletedGroup: true,
    });
  });

  it("matches depleted quota groups for models-prefixed identifiers", async () => {
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    const prefixedModelAccount = createAccount("prefixed-model", {
      models: {
        "models/gemini-flash": { percentage: 90, resetTime: "" },
      },
      quota_groups: [
        {
          display_name: "Gemini models",
          buckets: [
            {
              bucket_id: "gemini-group",
              window: "5h",
              remaining_fraction: 0.01,
              reset_time: "",
            },
          ],
        },
      ],
    });

    expect(AutoSwitchService.isAccountDepleted(prefixedModelAccount)).toBe(
      true,
    );
  });

  it("prioritizes priority models during best account selection", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    const config = {
      "claude-sonnet-4-5": { enabled: true, priority: true },
      "gemini-pro": { enabled: true, priority: false },
    };
    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(config);

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      createAccount("current", {
        models: {
          "claude-sonnet-4-5": { percentage: 50, resetTime: "" },
          "gemini-pro": { percentage: 90, resetTime: "" },
        },
      }),
      // When 5h rolling window quota is tied (both 60% bottleneck, 70% average),
      // Acc A has HIGHER priority model percentage (80% vs 60%)
      createAccount("acc-a", {
        models: {
          "claude-sonnet-4-5": { percentage: 80, resetTime: "" },
          "gemini-pro": { percentage: 60, resetTime: "" },
        },
      }),
      createAccount("acc-b", {
        models: {
          "claude-sonnet-4-5": { percentage: 60, resetTime: "" },
          "gemini-pro": { percentage: 80, resetTime: "" },
        },
      }),
    ]);

    await expect(
      AutoSwitchService.findBestAccount("current"),
    ).resolves.toMatchObject({
      id: "acc-a",
    });
  });

  it("prefers an account that exposes a configured priority model over a higher fallback score", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({
      "claude-sonnet-4-5": { enabled: true, priority: true },
      "gemini-pro": { enabled: true, priority: false },
    });

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      createAccount("current", {
        models: {
          "claude-sonnet-4-5": { percentage: 50, resetTime: "" },
        },
      }),
      createAccount("priority-present", {
        models: {
          "claude-sonnet-4-5": { percentage: 60, resetTime: "" },
          "gemini-pro": { percentage: 60, resetTime: "" },
        },
      }),
      createAccount("priority-missing", {
        models: {
          "gemini-pro": { percentage: 60, resetTime: "" },
        },
      }),
    ]);

    await expect(
      AutoSwitchService.findBestAccount("current"),
    ).resolves.toMatchObject({
      id: "priority-present",
    });
  });

  it("selects the account with the highest 5h quota remaining among active candidates", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      createAccount("current", quotaWithClaudeGroup(10, 0.05)),
      createAccount("acc-40pct-5h", quotaWithClaudeGroup(40, 0.4)),
      createAccount("acc-85pct-5h", quotaWithClaudeGroup(85, 0.85)),
      createAccount("acc-60pct-5h", quotaWithClaudeGroup(60, 0.6)),
      createAccount("acc-rate-limited", quotaWithClaudeGroup(95, 0.95), {
        status: "rate_limited",
      }),
      createAccount("acc-expired", quotaWithClaudeGroup(99, 0.99), {
        status: "expired",
      }),
    ]);

    const best = await AutoSwitchService.findBestAccount("current");
    expect(best?.id).toBe("acc-85pct-5h");
  });

  it("ranks an account by its weekly limit when that is lower than a fresh 5h window", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");
    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

    const bucket = (window: string, remaining_fraction: number) => ({
      bucket_id: window,
      window,
      remaining_fraction,
      reset_time: "",
    });
    // Paid accounts report weekly limits; trial accounts only per-model 5h percentages.
    const paidAlmostUsedUp = createAccount("paid-week-6pct", {
      models: { "gemini-helium-high": { percentage: 100, resetTime: "" } },
      quota_groups: [
        {
          display_name: "Gemini Models",
          buckets: [bucket("weekly", 0.06), bucket("5h", 1)],
        },
        {
          display_name: "Claude and GPT models",
          buckets: [bucket("weekly", 1), bucket("5h", 1)],
        },
      ],
    });
    const trial = createAccount("trial-65pct", {
      models: { "gemini-helium-high": { percentage: 65, resetTime: "" } },
    });
    const current = createAccount("current", {
      models: { "gemini-helium-high": { percentage: 2, resetTime: "" } },
    });

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      current,
      paidAlmostUsedUp,
      trial,
    ]);
    for (const activeModel of [undefined, "gemini-4-helium"]) {
      expect(
        (await AutoSwitchService.findBestAccount("current", activeModel))?.id,
      ).toBe("trial-65pct");
    }

    // Also when only the last known weekly limit survives a failed summary.
    const weeklyOnly = createAccount("paid-week-6pct", {
      models: { "gemini-helium-high": { percentage: 100, resetTime: "" } },
      quota_groups: [
        { display_name: "Gemini Models", buckets: [bucket("weekly", 0.06)] },
      ],
    });
    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      current,
      weeklyOnly,
      trial,
    ]);
    expect((await AutoSwitchService.findBestAccount("current"))?.id).toBe(
      "trial-65pct",
    );

    // A drained Claude pool does not hold back a Gemini chat.
    const geminiFresh = createAccount("paid-gemini-90pct", {
      models: {
        "gemini-helium-high": { percentage: 90, resetTime: "" },
        "claude-opus-5-5-high": { percentage: 10, resetTime: "" },
      },
      quota_groups: [
        {
          display_name: "Gemini Models",
          buckets: [bucket("weekly", 0.9), bucket("5h", 0.9)],
        },
        {
          display_name: "Claude and GPT models",
          buckets: [bucket("weekly", 0.1), bucket("5h", 0.1)],
        },
      ],
    });
    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      current,
      geminiFresh,
      trial,
    ]);
    expect(
      (await AutoSwitchService.findBestAccount("current", "gemini-4-helium"))
        ?.id,
    ).toBe("paid-gemini-90pct");

    // Still used when nothing better is left.
    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      current,
      paidAlmostUsedUp,
    ]);
    expect((await AutoSwitchService.findBestAccount("current"))?.id).toBe(
      "paid-week-6pct",
    );
  });

  describe("preferred accounts", () => {
    async function setup(preferredIds: string[], accounts: CloudAccount[]) {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});
      vi.mocked(
        CloudAccountSettingsStore.getPreferredAccountIds,
      ).mockReturnValue(preferredIds);
      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue(accounts);
      return AutoSwitchService;
    }

    it("picks a usable preferred account over a regular one with more quota", async () => {
      const service = await setup(
        ["pref-a", "pref-b"],
        [
          createAccount("current", quotaWithClaudeGroup(2, 0.02)),
          createAccount("regular", quotaWithClaudeGroup(95, 0.95)),
          createAccount("pref-a", quotaWithClaudeGroup(30, 0.3)),
          createAccount("pref-b", quotaWithClaudeGroup(60, 0.6)),
        ],
      );
      expect((await service.findBestAccount("current"))?.id).toBe("pref-b");
    });

    it("falls back to regular accounts when every preferred one is depleted or unusable", async () => {
      const service = await setup(
        ["pref-dry", "pref-limited", "current"],
        [
          createAccount("current", quotaWithClaudeGroup(2, 0.02)),
          createAccount("pref-dry", quotaWithClaudeGroup(1, 0.01)),
          createAccount("pref-limited", quotaWithClaudeGroup(90, 0.9), {
            status: "rate_limited",
          }),
          createAccount("regular-low", quotaWithClaudeGroup(40, 0.4)),
          createAccount("regular-high", quotaWithClaudeGroup(70, 0.7)),
        ],
      );
      expect((await service.findBestAccount("current"))?.id).toBe(
        "regular-high",
      );
    });

    it("returns to a refreshed preferred account when leaving a regular one", async () => {
      const service = await setup(
        ["pref-refreshed"],
        [
          createAccount("current-regular", quotaWithClaudeGroup(3, 0.03)),
          createAccount("regular-high", quotaWithClaudeGroup(99, 0.99)),
          createAccount("pref-refreshed", quotaWithClaudeGroup(100, 1)),
        ],
      );
      expect((await service.findBestAccount("current-regular"))?.id).toBe(
        "pref-refreshed",
      );
    });

    it("ignores preferred ids for accounts that no longer exist", async () => {
      const service = await setup(
        ["deleted-account"],
        [
          createAccount("current", quotaWithClaudeGroup(2, 0.02)),
          createAccount("regular", quotaWithClaudeGroup(80, 0.8)),
        ],
      );
      expect((await service.findBestAccount("current"))?.id).toBe("regular");
    });
  });

  it("prefers an account with balanced multi-group 5h quota over an account with one depleted group", async () => {
    const { CloudAccountRepo } =
      await import("@/modules/cloud-account/persistence/cloudHandler");
    const { CloudAccountSettingsStore } =
      await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
    const { AutoSwitchService } =
      await import("@/modules/cloud-account/services/AutoSwitchService");

    vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

    const quotaSkewed: CloudQuotaData = {
      models: {
        "gemini-pro": { percentage: 90, resetTime: "" },
        "claude-3-5": { percentage: 10, resetTime: "" },
      },
      quota_groups: [
        {
          display_name: "Gemini models",
          buckets: [
            {
              bucket_id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.9,
              reset_time: "",
            },
          ],
        },
        {
          display_name: "Claude models",
          buckets: [
            {
              bucket_id: "claude-5h",
              window: "5h",
              remaining_fraction: 0.1,
              reset_time: "",
            },
          ],
        },
      ],
    };

    const quotaBalanced: CloudQuotaData = {
      models: {
        "gemini-pro": { percentage: 70, resetTime: "" },
        "claude-3-5": { percentage: 70, resetTime: "" },
      },
      quota_groups: [
        {
          display_name: "Gemini models",
          buckets: [
            {
              bucket_id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.7,
              reset_time: "",
            },
          ],
        },
        {
          display_name: "Claude models",
          buckets: [
            {
              bucket_id: "claude-5h",
              window: "5h",
              remaining_fraction: 0.7,
              reset_time: "",
            },
          ],
        },
      ],
    };

    vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
      createAccount("current", quotaWithClaudeGroup(10, 0.05)),
      createAccount("skewed-acc", quotaSkewed),
      createAccount("balanced-acc", quotaBalanced),
    ]);

    const best = await AutoSwitchService.findBestAccount("current");
    expect(best?.id).toBe("balanced-acc");
  });

  describe("isRateLimitError utility", () => {
    it("correctly identifies rate limit errors vs other errors", async () => {
      const { isRateLimitError } =
        await import("@/modules/cloud-account/utils/account-status");

      expect(isRateLimitError(new Error("HTTP 429: Too Many Requests"))).toBe(
        true,
      );
      expect(isRateLimitError({ status: 429 })).toBe(true);
      expect(isRateLimitError({ statusCode: 429 })).toBe(true);
      expect(isRateLimitError({ httpStatus: 429 })).toBe(true);
      expect(
        isRateLimitError(
          new Error("Resource has been exhausted (e.g. check quota)"),
        ),
      ).toBe(true);
      expect(isRateLimitError(new Error("rate limit exceeded"))).toBe(true);
      expect(isRateLimitError(new Error("risk control triggered"))).toBe(true);

      // Non-rate-limit errors MUST return false
      expect(isRateLimitError(new Error("HTTP 401: Unauthorized"))).toBe(false);
      expect(isRateLimitError(new Error('{"error":"invalid_grant"}'))).toBe(
        false,
      );
      expect(
        isRateLimitError(new Error("HTTP 500: Internal Server Error")),
      ).toBe(false);
      expect(isRateLimitError(new Error("HTTP 503: Service Unavailable"))).toBe(
        false,
      );
      expect(
        isRateLimitError(new Error("ETIMEDOUT: Connection timed out")),
      ).toBe(false);
      expect(isRateLimitError(null)).toBe(false);
      expect(isRateLimitError(undefined)).toBe(false);
    });
  });

  describe("triggerRateLimitSwitch", () => {
    it("ignores non-rate-limit errors and does NOT trigger switch", async () => {
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);

      const result = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 401: Unauthorized invalid_grant"),
        reason: "invalid_grant",
      });

      expect(result).toEqual({ switched: false, ignored: true });
      expect(switchCloudAccount).not.toHaveBeenCalled();
    });

    it("respects auto_switch_enabled setting when disabled", async () => {
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(false);

      const result = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429: Too many requests"),
      });

      expect(result).toEqual({
        switched: false,
        ignored: true,
        reason: "disabled",
      });
      expect(switchCloudAccount).not.toHaveBeenCalled();
    });

    it("immediately marks current account rate_limited and switches to highest 5h candidate", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);
      vi.mocked(
        CloudAccountSettingsStore.getActiveAccountIdForTarget,
      ).mockReturnValue("active-acc");

      const current = createAccount(
        "active-acc",
        quotaWithClaudeGroup(10, 0.02),
        {
          is_active: true,
        },
      );
      const candidate1 = createAccount(
        "cand-50",
        quotaWithClaudeGroup(50, 0.5),
      );
      const candidate2 = createAccount(
        "cand-80",
        quotaWithClaudeGroup(80, 0.8),
      );

      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
        current,
        candidate1,
        candidate2,
      ]);

      const result = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429: resource_exhausted"),
        source: "relay",
      });

      expect(CloudAccountRepo.setAccountStatus).toHaveBeenCalledWith(
        "active-acc",
        "rate_limited",
        expect.stringContaining("429"),
      );
      expect(switchCloudAccount).toHaveBeenCalledWith("cand-80", undefined, {
        source: "auto_switch",
        reason: "rate_limit",
      });
      expect(result.switched).toBe(true);
      expect(result.nextAccount?.id).toBe("cand-80");
    });

    it("handles exhaustion gracefully when no healthy accounts remain", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);
      vi.mocked(
        CloudAccountSettingsStore.getActiveAccountIdForTarget,
      ).mockReturnValue("only-acc");

      const current = createAccount("only-acc", quotaWithClaudeGroup(5, 0.01), {
        is_active: true,
      });

      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([current]);

      const result = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429: Rate limit reached"),
        source: "relay",
      });

      expect(result).toEqual({
        switched: false,
        noAccountLeft: true,
        reason: "all_accounts_exhausted",
      });
      expect(switchCloudAccount).not.toHaveBeenCalled();
    });

    it("prioritizes 5h rolling quota bottleneck ahead of priority model score when bottlenecks differ", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      const config = {
        "claude-sonnet-4-5": { enabled: true, priority: true },
        "gemini-pro": { enabled: true, priority: false },
      };
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(config);

      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
        createAccount("current", {
          models: {
            "claude-sonnet-4-5": { percentage: 10, resetTime: "" },
            "gemini-pro": { percentage: 10, resetTime: "" },
          },
        }),
        // Account Alpha has 80% on priority model but 10% on gemini (bottleneck 10%)
        createAccount("acc-low-bottleneck-high-priority", {
          models: {
            "claude-sonnet-4-5": { percentage: 80, resetTime: "" },
            "gemini-pro": { percentage: 10, resetTime: "" },
          },
        }),
        // Account Beta has 60% on priority model and 90% on gemini (bottleneck 60%)
        createAccount("acc-high-bottleneck", {
          models: {
            "claude-sonnet-4-5": { percentage: 60, resetTime: "" },
            "gemini-pro": { percentage: 90, resetTime: "" },
          },
        }),
      ]);

      const best = await AutoSwitchService.findBestAccount("current");
      expect(best?.id).toBe("acc-high-bottleneck");
    });

    it("caps rapid automated switches with switch loop circuit breaker (min(accounts.length, 5) per 30s)", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);
      vi.mocked(
        CloudAccountSettingsStore.getActiveAccountIdForTarget,
      ).mockReturnValue("acc-1");

      const acc1 = createAccount("acc-1", quotaWithClaudeGroup(80, 0.8), {
        is_active: true,
      });
      const acc2 = createAccount("acc-2", quotaWithClaudeGroup(80, 0.8));
      const acc3 = createAccount("acc-3", quotaWithClaudeGroup(80, 0.8));

      // 3 accounts in pool => circuit breaker limit is min(3, 5) = 3 per 30s
      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
        acc1,
        acc2,
        acc3,
      ]);

      // 1st switch
      let res = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429"),
      });
      expect(res.switched).toBe(true);

      // 2nd switch
      res = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429"),
      });
      expect(res.switched).toBe(true);

      // 3rd switch
      res = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429"),
      });
      expect(res.switched).toBe(true);

      // 4th switch in 30s window trips the circuit breaker!
      res = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429"),
      });
      expect(res.switched).toBe(false);
      expect(res.noAccountLeft).toBe(true);
      expect(res.reason).toBe("circuit_breaker_tripped");
      expect(switchCloudAccount).toHaveBeenCalledTimes(3);
    });

    it("enforces 5-minute cooldown on exhaustion notification", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);
      vi.mocked(
        CloudAccountSettingsStore.getActiveAccountIdForTarget,
      ).mockReturnValue("only-acc");

      const current = createAccount("only-acc", quotaWithClaudeGroup(5, 0.01), {
        is_active: true,
      });
      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([current]);

      mockNotificationShow.mockClear();

      // First exhaustion triggers desktop notification
      await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429"),
      });
      expect(mockNotificationShow).toHaveBeenCalledTimes(1);

      // Second exhaustion within 5 minutes is throttled/cooldown
      await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429"),
      });
      expect(mockNotificationShow).toHaveBeenCalledTimes(1);
    });
  });

  describe("Attribution & Single-Emission Integrity (Track B1)", () => {
    it("passes source: 'auto_switch' and reason: 'rate_limit' without secondary cloudAccountEvents emission in triggerRateLimitSwitch", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);
      vi.mocked(
        CloudAccountSettingsStore.getActiveAccountIdForTarget,
      ).mockReturnValue("active-current");

      const current = createAccount(
        "active-current",
        quotaWithClaudeGroup(10, 0.05),
        { is_active: true },
      );
      const healthyCandidate = createAccount(
        "healthy-cand",
        quotaWithClaudeGroup(90, 0.9),
      );

      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
        current,
        healthyCandidate,
      ]);

      const emitSpy = vi.spyOn(cloudAccountEvents, "emit");
      emitSpy.mockClear();

      const result = await AutoSwitchService.triggerRateLimitSwitch({
        error: new Error("HTTP 429: Rate limited"),
        source: "relay",
        appTarget: "ide",
      });

      expect(result.switched).toBe(true);
      expect(switchCloudAccount).toHaveBeenCalledWith("healthy-cand", "ide", {
        source: "auto_switch",
        reason: "rate_limit",
      });

      // Assert that AutoSwitchService did NOT emit secondary redundant account:switched
      const switchedEmissions = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === "account:switched" || call[0] === "account-switched",
      );
      expect(switchedEmissions).toHaveLength(0);
    });

    it("passes source: 'auto_switch' and reason: 'quota_exhausted' without secondary cloudAccountEvents emission in checkAndSwitchIfNeeded", async () => {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");

      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue(true);
      vi.mocked(CloudAccountSettingsStore.isUnifiedMode).mockReturnValue(true);

      const depletedCurrent = createAccount(
        "depleted-current",
        quotaWithClaudeGroup(0, 0),
        { is_active: true },
      );
      const healthyCandidate = createAccount(
        "healthy-cand",
        quotaWithClaudeGroup(85, 0.85),
      );

      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue([
        depletedCurrent,
        healthyCandidate,
      ]);

      const emitSpy = vi.spyOn(cloudAccountEvents, "emit");
      emitSpy.mockClear();

      const switched = await AutoSwitchService.checkAndSwitchIfNeeded();

      expect(switched).toBe(true);
      // Under unified mode, effective target is "all"
      expect(switchCloudAccount).toHaveBeenCalledWith("healthy-cand", "all", {
        source: "auto_switch",
        reason: "quota_exhausted",
      });

      // Assert that AutoSwitchService did NOT emit secondary redundant account:switched
      const switchedEmissions = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === "account:switched" || call[0] === "account-switched",
      );
      expect(switchedEmissions).toHaveLength(0);
    });
  });

  describe("image-exhausted accounts", () => {
    function chatAndImage(chat: number, image: number): CloudQuotaData {
      return {
        models: {
          "gemini-3.5-flash": { percentage: chat, resetTime: "" },
          "gemini-3.1-flash-image": { percentage: image, resetTime: "" },
        },
      };
    }

    async function load(accounts: CloudAccount[], preferredIds: string[] = []) {
      const { CloudAccountRepo } =
        await import("@/modules/cloud-account/persistence/cloudHandler");
      const { CloudAccountSettingsStore } =
        await import("@/modules/cloud-account/persistence/cloud-account-settings-store");
      const { AutoSwitchService } =
        await import("@/modules/cloud-account/services/AutoSwitchService");
      vi.mocked(CloudAccountRepo.getAccounts).mockResolvedValue(accounts);
      vi.mocked(
        CloudAccountSettingsStore.getPreferredAccountIds,
      ).mockReturnValue(preferredIds);
      return { AutoSwitchService, CloudAccountSettingsStore };
    }

    it("does not count an image-dry account as depleted for chat", async () => {
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([]);
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});
      const account = createAccount("a", chatAndImage(100, 0));

      expect(AutoSwitchService.isAccountDepleted(account)).toBe(false);
      expect(AutoSwitchService.isImageDepleted(account)).toBe(true);
      expect(
        AutoSwitchService.isAccountDepleted(account, "gemini-3.1-flash-image"),
      ).toBe(true);
    });

    it("still uses image-dry accounts for chat but ranks them last in their group", async () => {
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(1, 100)),
        createAccount("image-dry-more-chat", chatAndImage(100, 0)),
        createAccount("image-fresh-less-chat", chatAndImage(40, 100)),
      ]);
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

      expect((await AutoSwitchService.findBestAccount("current"))?.id).toBe(
        "image-fresh-less-chat",
      );
    });

    it("falls back to an image-dry account for chat when it is the only option", async () => {
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(1, 100)),
        createAccount("image-dry", chatAndImage(100, 0)),
      ]);
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

      expect((await AutoSwitchService.findBestAccount("current"))?.id).toBe(
        "image-dry",
      );
    });

    it("keeps preferred accounts ahead of regular ones even when image-dry", async () => {
      const { AutoSwitchService, CloudAccountSettingsStore } = await load(
        [
          createAccount("current", chatAndImage(1, 100)),
          createAccount("regular-fresh", chatAndImage(90, 100)),
          createAccount("preferred-image-dry", chatAndImage(60, 0)),
        ],
        ["preferred-image-dry"],
      );
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

      expect((await AutoSwitchService.findBestAccount("current"))?.id).toBe(
        "preferred-image-dry",
      );
    });

    it("never picks an image-dry account for an image switch", async () => {
      const { AutoSwitchService, CloudAccountSettingsStore } = await load(
        [
          createAccount("current", chatAndImage(100, 0)),
          createAccount("preferred-image-dry", chatAndImage(100, 0)),
          createAccount("regular-image-fresh", chatAndImage(30, 100)),
        ],
        ["preferred-image-dry"],
      );
      vi.mocked(CloudAccountSettingsStore.getSetting).mockReturnValue({});

      expect(
        (await AutoSwitchService.findBestAccount("current", undefined, true))
          ?.id,
      ).toBe("regular-image-fresh");
      expect(
        (
          await AutoSwitchService.findBestAccount(
            "current",
            "gemini-3.1-flash-image",
          )
        )?.id,
      ).toBe("regular-image-fresh");
    });

    function enableAutoSwitch(store: {
      getSetting: unknown;
      isUnifiedMode: unknown;
      getActiveAccountIdForTarget: unknown;
    }) {
      vi.mocked(
        store.getSetting as never as (k: string, f: unknown) => unknown,
      ).mockImplementation(((key: string, fallback: unknown) =>
        key === "auto_switch_enabled" ? true : fallback) as never);
      vi.mocked(store.isUnifiedMode as () => boolean).mockReturnValue(true);
      vi.mocked(
        store.getActiveAccountIdForTarget as (t?: string) => string,
      ).mockReturnValue("current");
    }

    it("does not bounce off an image-dry account on a routine check", async () => {
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(100, 0), { is_active: true }),
        createAccount("image-fresh", chatAndImage(50, 100)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);

      expect(await AutoSwitchService.checkAndSwitchIfNeeded()).toBe(false);
      expect(switchCloudAccount).not.toHaveBeenCalled();
    });

    it("switches to an image-fresh account on a new image 429", async () => {
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(100, 0), { is_active: true }),
        createAccount("other-image-dry", chatAndImage(100, 0)),
        createAccount("image-fresh", chatAndImage(50, 100)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);

      expect(await AutoSwitchService.switchForImageExhaustion("current")).toBe(
        true,
      );
      expect(switchCloudAccount).toHaveBeenCalledWith("image-fresh", "all", {
        source: "auto_switch",
        reason: "quota_exhausted",
      });
    });

    it("stays quietly when no account has image quota left", async () => {
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(100, 0), { is_active: true }),
        createAccount("also-image-dry", chatAndImage(100, 0)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);

      expect(await AutoSwitchService.switchForImageExhaustion("current")).toBe(
        false,
      );
      expect(switchCloudAccount).not.toHaveBeenCalled();
      expect(mockNotificationShow).not.toHaveBeenCalled();
    });

    it("skips a marked account whose cached quota lacks the image model", async () => {
      const chatOnly: CloudQuotaData = {
        models: { "gemini-3.5-flash": { percentage: 100, resetTime: "" } },
      };
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("marked", chatOnly),
        createAccount("image-fresh", chatAndImage(50, 100)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);
      vi.mocked(CloudAccountSettingsStore.getImageQuotaMarks).mockReturnValue({
        marked: { "gemini-3.1-flash-image": Date.now() + 60_000 },
        "image-fresh": { "gemini-3.1-flash-image": Date.now() - 1 },
      });
      const best = await AutoSwitchService.findBestAccount(
        "current",
        undefined,
        true,
      );
      vi.mocked(CloudAccountSettingsStore.getImageQuotaMarks).mockReturnValue(
        {},
      );
      expect(best?.id).toBe("image-fresh");
    });

    it("treats a failed switch as failed, waits, then tries another account", async () => {
      vi.useFakeTimers();
      try {
        const { switchCloudAccount } =
          await import("@/modules/cloud-account/ipc/handler");
        const { AutoSwitchService, CloudAccountSettingsStore } = await load([
          createAccount("current", chatAndImage(100, 0), { is_active: true }),
          createAccount("broken", chatAndImage(90, 100)),
          createAccount("working", chatAndImage(50, 100)),
        ]);
        enableAutoSwitch(CloudAccountSettingsStore);
        vi.mocked(switchCloudAccount).mockResolvedValueOnce({
          overall: "failed",
          failedTargets: [{ target: "app", error: "boom" }],
        } as never);

        const attempt = () =>
          AutoSwitchService.switchForImageExhaustion("current", "app");
        await expect(attempt()).rejects.toThrow("boom");
        expect(mockNotificationShow).not.toHaveBeenCalled();
        await expect(attempt()).rejects.toThrow("waiting");
        expect(switchCloudAccount).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(15_000);
        expect(await attempt()).toBe(true);
        expect(vi.mocked(switchCloudAccount).mock.calls[1][0]).toBe("working");
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not make a newly active account wait out the previous one's backoff", async () => {
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(100, 0), { is_active: true }),
        createAccount("other", chatAndImage(100, 0)),
        createAccount("broken", chatAndImage(90, 100)),
        createAccount("working", chatAndImage(50, 100)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);
      vi.mocked(switchCloudAccount).mockRejectedValueOnce(new Error("boom"));
      await expect(
        AutoSwitchService.switchForImageExhaustion("current", "app"),
      ).rejects.toThrow("boom");

      vi.mocked(
        CloudAccountSettingsStore.getActiveAccountIdForTarget,
      ).mockReturnValue("other");
      expect(
        await AutoSwitchService.switchForImageExhaustion("other", "app"),
      ).toBe(true);
    });

    it("keeps retrying later instead of giving up when every candidate failed", async () => {
      vi.useFakeTimers();
      try {
        const { switchCloudAccount } =
          await import("@/modules/cloud-account/ipc/handler");
        const { AutoSwitchService, CloudAccountSettingsStore } = await load([
          createAccount("current", chatAndImage(100, 0), { is_active: true }),
          createAccount("only", chatAndImage(90, 100)),
        ]);
        enableAutoSwitch(CloudAccountSettingsStore);
        vi.mocked(switchCloudAccount).mockRejectedValueOnce(new Error("boom"));
        const attempt = () =>
          AutoSwitchService.switchForImageExhaustion("current", "app");
        await expect(attempt()).rejects.toThrow("boom");
        vi.advanceTimersByTime(60_000);
        await expect(attempt()).rejects.toThrow("retrying later");
        vi.advanceTimersByTime(10 * 60_000);
        expect(await attempt()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("chains through accounts as each runs dry, and asks to retry when looping too fast", async () => {
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(100, 0), { is_active: true }),
        createAccount("b", chatAndImage(90, 100)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);
      const attempt = () =>
        AutoSwitchService.switchForImageExhaustion("current", "app");
      expect(await attempt()).toBe(true);
      expect(await attempt()).toBe(true);
      await expect(attempt()).rejects.toThrow("circuit breaker");
    });

    it("ignores a 429 for an account that is no longer active", async () => {
      const { switchCloudAccount } =
        await import("@/modules/cloud-account/ipc/handler");
      const { AutoSwitchService, CloudAccountSettingsStore } = await load([
        createAccount("current", chatAndImage(100, 100), { is_active: true }),
        createAccount("image-fresh", chatAndImage(50, 100)),
      ]);
      enableAutoSwitch(CloudAccountSettingsStore);

      expect(
        await AutoSwitchService.switchForImageExhaustion("previous-account"),
      ).toBe(false);
      expect(switchCloudAccount).not.toHaveBeenCalled();
    });
  });
});
