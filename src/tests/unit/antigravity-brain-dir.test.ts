import os from "os";
import { describe, expect, it, vi } from "vitest";

vi.mock("child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("child_process")>();
  const execSync = vi.fn(() => "alice\r\n");
  return { ...original, execSync, default: { ...original, execSync } };
});

import { getAntigravityBrainDir } from "@/shared/platform/paths";

describe("where Antigravity keeps its chat logs", () => {
  it.each([
    ["darwin", false, "app", `${os.homedir()}/.gemini/antigravity/brain`],
    ["darwin", false, "ide", `${os.homedir()}/.gemini/antigravity-ide/brain`],
    ["linux", false, "app", `${os.homedir()}/.gemini/antigravity/brain`],
    ["linux", false, "ide", `${os.homedir()}/.gemini/antigravity-ide/brain`],
    ["linux", true, "app", "/mnt/c/Users/alice/.gemini/antigravity/brain"],
    ["linux", true, "ide", "/mnt/c/Users/alice/.gemini/antigravity-ide/brain"],
  ] as const)("%s (wsl: %s) %s", (platform, isWsl, target, expected) => {
    expect(
      getAntigravityBrainDir(target, { platform, isWsl }).replaceAll("\\", "/"),
    ).toBe(expected.replaceAll("\\", "/"));
  });

  it("uses Windows separators on Windows", () => {
    expect(
      getAntigravityBrainDir("app", { platform: "win32", isWsl: false }),
    ).toMatch(/\\\.gemini\\antigravity\\brain$/);
  });

  it("has none for the CLI", () => {
    expect(getAntigravityBrainDir("cli")).toBe("");
  });
});
