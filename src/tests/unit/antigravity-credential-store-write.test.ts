import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
  setSecret: vi.fn(),
  deleteCredential: vi.fn(),
  deleteUnifiedCredential: vi.fn(),
  withTarget: vi.fn(),
  writeAgyCliToken: vi.fn(),
  writeGoogleOAuthCredentials: vi.fn(),
}));

vi.mock("@napi-rs/keyring", () => ({
  Entry: {
    withTarget: mocks.withTarget,
  },
}));

// The real writer targets the Antigravity CLI session file under the user's
// home, so leaving it unmocked would sign the live CLI out mid-test-run.
vi.mock("@/modules/cloud-account/persistence/agyCliTokenStore", () => ({
  writeAgyCliToken: mocks.writeAgyCliToken,
}));

vi.mock(
  "@/modules/cloud-account/persistence/googleOAuthCredentialStore",
  () => ({
    writeGoogleOAuthCredentials: mocks.writeGoogleOAuthCredentials,
  }),
);

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    default: {
      ...actual,
      execFileSync: mocks.execFileSync,
      spawnSync: mocks.spawnSync,
    },
    execFileSync: mocks.execFileSync,
    spawnSync: mocks.spawnSync,
  };
});

const originalPlatform = process.platform;
const originalHome = process.env.HOME;
let homeDirectory: string;

function unifiedSessionMarkerPath(): string {
  return path.join(homeDirectory, ".gemini", "antigravity-unified-session");
}

function createUnifiedSessionMarker(): void {
  fs.mkdirSync(path.dirname(unifiedSessionMarkerPath()), { recursive: true });
  fs.writeFileSync(unifiedSessionMarkerPath(), "");
}

const token = {
  access_token: "access-token",
  refresh_token: "refresh-token",
  expiry_timestamp: 1_900_000_000,
};

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform,
  });
}

describe("writeAntigravityCredentialStoreToken", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.execFileSync.mockReset();
    mocks.spawnSync.mockReset();
    // Default: the keychain item does not exist yet, so writes take the create path.
    mocks.spawnSync.mockReturnValue({ status: 1 });
    mocks.setSecret.mockReset();
    mocks.deleteCredential.mockReset();
    mocks.deleteUnifiedCredential.mockReset();
    mocks.withTarget.mockReset();
    mocks.writeAgyCliToken.mockReset();
    mocks.writeGoogleOAuthCredentials.mockReset();
    mocks.withTarget.mockImplementation((target: string) =>
      target === "gemini:antigravity-unified"
        ? { deleteCredential: mocks.deleteUnifiedCredential }
        : { setSecret: mocks.setSecret, deleteCredential: mocks.deleteCredential },
    );
    homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "credential-store-"));
    process.env.HOME = homeDirectory;
    setPlatform("darwin");
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    process.env.HOME = originalHome;
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  });

  it("sets the ACL with -A when first creating the macOS keychain item, without exposing the credential in process arguments", async () => {
    mocks.spawnSync.mockReturnValue({ status: 1 }); // item does not exist yet
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    writeAntigravityCredentialStoreToken({
      access_token: "access-token",
      refresh_token: "refresh-token",
      expiry_timestamp: 1_900_000_000,
    });

    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "security",
      [
        "add-generic-password",
        "-s",
        "gemini",
        "-a",
        "antigravity",
        "-A",
        "-U",
        "-w",
        expect.stringMatching(/^go-keyring-base64:/),
      ],
      expect.objectContaining({
        stdio: "ignore",
      }),
    );

    const args = mocks.execFileSync.mock.calls[0][1] as string[];
    expect(args.join(" ")).not.toContain("access-token");
    expect(args.join(" ")).not.toContain("refresh-token");
    expect(args).not.toContain("delete-generic-password");
    expect(mocks.writeGoogleOAuthCredentials).not.toHaveBeenCalled();
  });

  it("updates an existing macOS keychain item without -A so it does not reprompt for ACL changes", async () => {
    mocks.spawnSync.mockReturnValue({ status: 0 }); // item already exists
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    writeAntigravityCredentialStoreToken({
      access_token: "access-token",
      refresh_token: "refresh-token",
      expiry_timestamp: 1_900_000_000,
    });

    // Existence is probed with a non-prompting attribute read.
    expect(mocks.spawnSync).toHaveBeenCalledWith(
      "security",
      ["find-generic-password", "-s", "gemini", "-a", "antigravity"],
      expect.objectContaining({ stdio: "ignore" }),
    );
    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
    const args = mocks.execFileSync.mock.calls[0][1] as string[];
    expect(args).toEqual([
      "add-generic-password",
      "-s",
      "gemini",
      "-a",
      "antigravity",
      "-U",
      "-w",
      expect.stringMatching(/^go-keyring-base64:/),
    ]);
    expect(args).not.toContain("-A");
  });

  it("syncs generic Google OAuth files only when the caller marks an explicit Agy switch", async () => {
    setPlatform("win32");
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");
    const token = {
      access_token: "access-token",
      refresh_token: "refresh-token",
      expiry_timestamp: 1_900_000_000,
      id_token: "id-token",
    };

    writeAntigravityCredentialStoreToken(token, {
      email: "active@example.com",
      syncGoogleOAuthFiles: true,
    });

    expect(mocks.writeGoogleOAuthCredentials).toHaveBeenCalledWith({
      ...token,
      email: "active@example.com",
    });
  });

  it("keeps a successful credential-store switch when generic OAuth file sync fails", async () => {
    setPlatform("win32");
    mocks.writeGoogleOAuthCredentials.mockImplementationOnce(() => {
      throw new Error("file sync failed");
    });
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    expect(() =>
      writeAntigravityCredentialStoreToken(
        {
          access_token: "access-token",
          refresh_token: "refresh-token",
          expiry_timestamp: 1_900_000_000,
        },
        {
          email: "active@example.com",
          syncGoogleOAuthFiles: true,
        },
      ),
    ).not.toThrow();
    expect(mocks.setSecret).toHaveBeenCalledTimes(1);
  });

  it("propagates update failures without issuing a destructive delete command", async () => {
    mocks.execFileSync.mockImplementation(() => {
      throw new Error("keychain update failed");
    });
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    expect(() =>
      writeAntigravityCredentialStoreToken({
        access_token: "access-token",
        refresh_token: "refresh-token",
        expiry_timestamp: 1_900_000_000,
      }),
    ).toThrow("keychain update failed");

    expect(mocks.execFileSync).toHaveBeenCalledTimes(1);
    expect(mocks.execFileSync.mock.calls[0][1]).not.toContain(
      "delete-generic-password",
    );
  });
  it("updates native keyring credentials without deleting the existing entry first", async () => {
    setPlatform("win32");
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    writeAntigravityCredentialStoreToken({
      access_token: "access-token",
      refresh_token: "refresh-token",
      expiry_timestamp: 1_900_000_000,
    });

    expect(mocks.withTarget).toHaveBeenCalledWith(
      "gemini:antigravity",
      "gemini",
      "antigravity",
    );
    expect(mocks.setSecret).toHaveBeenCalledTimes(1);
    expect(mocks.deleteCredential).not.toHaveBeenCalled();
  });

  it("preserves the existing native keyring entry when an update fails", async () => {
    setPlatform("win32");
    mocks.setSecret.mockImplementation(() => {
      throw new Error("native keyring update failed");
    });
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    expect(() =>
      writeAntigravityCredentialStoreToken({
        access_token: "access-token",
        refresh_token: "refresh-token",
        expiry_timestamp: 1_900_000_000,
      }),
    ).toThrow("native keyring update failed");

    expect(mocks.setSecret).toHaveBeenCalledTimes(1);
    expect(mocks.deleteCredential).not.toHaveBeenCalled();
  });

  it("hands Antigravity back to the switched account when an in-app sign-in pinned the unified slot", async () => {
    createUnifiedSessionMarker();
    mocks.spawnSync.mockReturnValue({ status: 0 });
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    writeAntigravityCredentialStoreToken(token);

    expect(fs.existsSync(unifiedSessionMarkerPath())).toBe(false);
    expect(mocks.spawnSync).toHaveBeenCalledWith(
      "security",
      ["delete-generic-password", "-s", "gemini", "-a", "antigravity-unified"],
      expect.objectContaining({ stdio: "ignore" }),
    );
    const writeOrder = mocks.execFileSync.mock.invocationCallOrder[0];
    const deleteCall = mocks.spawnSync.mock.calls.findIndex(
      ([, args]) => (args as string[])[0] === "delete-generic-password",
    );
    expect(mocks.spawnSync.mock.invocationCallOrder[deleteCall]).toBeGreaterThan(
      writeOrder,
    );
  });

  it("still switches when the stale unified keychain item cannot be removed", async () => {
    createUnifiedSessionMarker();
    mocks.spawnSync.mockImplementation((_command: string, args: string[]) =>
      args[0] === "delete-generic-password" ? { status: 51 } : { status: 0 },
    );
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    expect(() => writeAntigravityCredentialStoreToken(token)).not.toThrow();
    expect(fs.existsSync(unifiedSessionMarkerPath())).toBe(false);
    expect(mocks.writeAgyCliToken).toHaveBeenCalledTimes(1);
  });

  it("leaves the unified session alone when writing the new account fails", async () => {
    createUnifiedSessionMarker();
    mocks.execFileSync.mockImplementation(() => {
      throw new Error("keychain update failed");
    });
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    expect(() => writeAntigravityCredentialStoreToken(token)).toThrow(
      "keychain update failed",
    );
    expect(fs.existsSync(unifiedSessionMarkerPath())).toBe(true);
    expect(mocks.spawnSync).not.toHaveBeenCalledWith(
      "security",
      expect.arrayContaining(["delete-generic-password"]),
      expect.anything(),
    );
  });

  it("removes the unified native keyring entry, not the one it just wrote", async () => {
    setPlatform("win32");
    createUnifiedSessionMarker();
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    writeAntigravityCredentialStoreToken(token);

    expect(mocks.setSecret).toHaveBeenCalledTimes(1);
    expect(mocks.deleteCredential).not.toHaveBeenCalled();
    expect(mocks.deleteUnifiedCredential).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(unifiedSessionMarkerPath())).toBe(false);
  });

  it("treats a missing unified native keyring entry as already cleared", async () => {
    setPlatform("win32");
    mocks.deleteUnifiedCredential.mockImplementation(() => {
      throw new Error("No matching entry found in secure storage");
    });
    const { writeAntigravityCredentialStoreToken } =
      await import("@/modules/cloud-account/persistence/antigravityCredentialStore");

    expect(() => writeAntigravityCredentialStoreToken(token)).not.toThrow();
    expect(mocks.setSecret).toHaveBeenCalledTimes(1);
  });
});
