import { Entry } from "@napi-rs/keyring";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { z } from "zod";
import { logger } from "@/shared/logging/logger";
import type { CredentialStoreTokenInput } from "@/shared/auth/credentialStoreToken";
import { writeAgyCliToken } from "./agyCliTokenStore";
import { writeGoogleOAuthCredentials } from "./googleOAuthCredentialStore";

const CREDENTIAL_SERVICE = "gemini";
const LEGACY_SESSION_ACCOUNT = "antigravity";
// Antigravity 2.40+ saves an in-app sign-in to this second slot and drops a marker
// file beside its data dir. While the marker exists it reads only this slot and
// ignores the legacy one, so a switch that leaves both behind keeps the old account.
const UNIFIED_SESSION_ACCOUNT = "antigravity-unified";
const KEYCHAIN_ITEM_NOT_FOUND_STATUS = 44;

type SessionAccount =
  | typeof LEGACY_SESSION_ACCOUNT
  | typeof UNIFIED_SESSION_ACCOUNT;

function getUnifiedSessionMarkerPath(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-unified-session");
}

export interface CredentialStoreToken {
  accessToken?: string;
  refreshToken: string;
  idToken?: string;
  projectId?: string;
  expiryTimestamp?: number;
}

export type CredentialStoreReadErrorCode =
  "permission-denied" | "locked" | "malformed" | "timed-out" | "unavailable";

const CREDENTIAL_STORE_READ_ERROR_MESSAGES: Record<
  CredentialStoreReadErrorCode,
  string
> = {
  "permission-denied":
    "Permission was denied while reading the Antigravity credential store.",
  locked: "The Antigravity credential store is locked.",
  malformed: "The Antigravity credential payload is malformed.",
  "timed-out": "Timed out while reading the Antigravity credential store.",
  unavailable: "The Antigravity credential store is unavailable.",
};

export class CredentialStoreReadError extends Error {
  constructor(readonly code: CredentialStoreReadErrorCode) {
    super(CREDENTIAL_STORE_READ_ERROR_MESSAGES[code]);
    this.name = "CredentialStoreReadError";
  }
}

const CredentialTokenPayloadSchema = z
  .object({
    access_token: z.string().optional(),
    refresh_token: z.string().trim().min(1),
    id_token: z.string().trim().min(1).optional(),
    project_id: z.string().trim().min(1).optional(),
    expiry_timestamp: z.number().finite().optional(),
    expiry: z.string().trim().min(1).optional(),
  })
  .passthrough();

const NestedCredentialPayloadSchema = z
  .object({
    token: CredentialTokenPayloadSchema,
  })
  .passthrough();

function buildCredentialStorePayload(token: CredentialStoreTokenInput): string {
  const expiry = new Date(token.expiry_timestamp * 1000)
    .toISOString()
    .replace(/\.(\d{3})Z$/, ".$1000Z");
  return JSON.stringify({
    token: {
      access_token: token.access_token,
      token_type: "Bearer",
      refresh_token: token.refresh_token,
      expiry,
    },
    auth_method: "consumer",
  });
}

function decodeCredentialStoreText(secret: Uint8Array): string {
  let payload: string;
  try {
    payload = new TextDecoder("utf-8", { fatal: true }).decode(secret).trim();
  } catch {
    throw new CredentialStoreReadError("malformed");
  }

  if (!payload.startsWith("go-keyring-base64:")) {
    return payload;
  }

  try {
    const encodedPayload = payload.slice("go-keyring-base64:".length);
    return new TextDecoder("utf-8", { fatal: true })
      .decode(Buffer.from(encodedPayload, "base64"))
      .trim();
  } catch {
    throw new CredentialStoreReadError("malformed");
  }
}

export function parseCredentialStorePayload(
  payload: string,
): CredentialStoreToken {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(payload);
  } catch {
    throw new CredentialStoreReadError("malformed");
  }

  const nestedPayload = NestedCredentialPayloadSchema.safeParse(parsedJson);
  let token: z.infer<typeof CredentialTokenPayloadSchema>;
  if (nestedPayload.success) {
    token = nestedPayload.data.token;
  } else {
    const topLevelPayload = CredentialTokenPayloadSchema.safeParse(parsedJson);
    if (!topLevelPayload.success) {
      throw new CredentialStoreReadError("malformed");
    }
    token = topLevelPayload.data;
  }

  let expiryTimestamp = token.expiry_timestamp;
  if (expiryTimestamp === undefined && token.expiry) {
    const parsedExpiry = Date.parse(token.expiry);
    if (Number.isFinite(parsedExpiry)) {
      expiryTimestamp = Math.floor(parsedExpiry / 1000);
    }
  }

  const accessToken = token.access_token?.trim();
  return {
    refreshToken: token.refresh_token.trim(),
    ...(accessToken ? { accessToken } : {}),
    ...(token.id_token?.trim() ? { idToken: token.id_token.trim() } : {}),
    ...(token.project_id?.trim() ? { projectId: token.project_id.trim() } : {}),
    ...(expiryTimestamp !== undefined ? { expiryTimestamp } : {}),
  };
}

function classifyCredentialStoreReadError(
  error: unknown,
): CredentialStoreReadError {
  if (error instanceof CredentialStoreReadError) {
    return error;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code.toLowerCase()
      : "";

  if (code === "etimedout" || message.includes("timed out")) {
    return new CredentialStoreReadError("timed-out");
  }
  if (
    code === "eacces" ||
    code === "eperm" ||
    message.includes("permission denied") ||
    message.includes("user interaction is not allowed") ||
    message.includes("access denied")
  ) {
    return new CredentialStoreReadError("permission-denied");
  }
  if (message.includes("locked")) {
    return new CredentialStoreReadError("locked");
  }
  return new CredentialStoreReadError("unavailable");
}

function getNativeKeyringEntry(account: SessionAccount): Entry {
  return Entry.withTarget(
    `${CREDENTIAL_SERVICE}:${account}`,
    CREDENTIAL_SERVICE,
    account,
  );
}

function readViaNativeKeyring(account: SessionAccount): Uint8Array | null {
  const secret = getNativeKeyringEntry(account).getSecret();
  return secret ? Uint8Array.from(secret) : null;
}

function readViaSecurityTool(account: SessionAccount): Uint8Array | null {
  const lookupResult = spawnSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", CREDENTIAL_SERVICE, "-a", account, "-w"],
    {
      encoding: "utf-8",
      shell: false,
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    },
  );

  if (!lookupResult) {
    throw new CredentialStoreReadError("unavailable");
  }

  if (lookupResult.error) {
    throw classifyCredentialStoreReadError(lookupResult.error);
  }

  if (lookupResult.status === 0) {
    const payload = lookupResult.stdout?.trim();
    return payload ? Buffer.from(payload, "utf-8") : null;
  }

  if (lookupResult.status === KEYCHAIN_ITEM_NOT_FOUND_STATUS) {
    return null;
  }

  const stderr = lookupResult.stderr?.toLowerCase() ?? "";
  if (
    lookupResult.status === 128 ||
    stderr.includes("permission denied") ||
    stderr.includes("user interaction is not allowed") ||
    stderr.includes("access denied")
  ) {
    throw new CredentialStoreReadError("permission-denied");
  }

  if (stderr.includes("locked")) {
    throw new CredentialStoreReadError("locked");
  }

  throw new CredentialStoreReadError("unavailable");
}

function readViaSecretTool(account: SessionAccount): Uint8Array | null {
  const lookupResult = spawnSync(
    "secret-tool",
    ["lookup", "service", CREDENTIAL_SERVICE, "username", account],
    {
      encoding: "utf-8",
      timeout: 10_000,
    },
  );
  if (lookupResult.error) {
    throw classifyCredentialStoreReadError(lookupResult.error);
  }
  if (lookupResult.status !== 0) {
    const stderr = lookupResult.stderr?.toLowerCase() ?? "";
    if (
      stderr.includes("permission denied") ||
      stderr.includes("access denied")
    ) {
      throw new CredentialStoreReadError("permission-denied");
    }
    if (stderr.includes("locked")) {
      throw new CredentialStoreReadError("locked");
    }
    return null;
  }

  const payload = lookupResult.stdout?.trim();
  return payload ? Buffer.from(payload, "utf-8") : null;
}

/**
 * Reads the session Antigravity itself will load: the unified slot while its
 * marker file exists, otherwise the legacy slot.
 */
export function readAntigravityCredentialStoreToken(): CredentialStoreToken | null {
  if (fs.existsSync(getUnifiedSessionMarkerPath())) {
    const unifiedToken = readCredentialStoreAccount(UNIFIED_SESSION_ACCOUNT);
    if (unifiedToken) {
      return unifiedToken;
    }
  }
  return readCredentialStoreAccount(LEGACY_SESSION_ACCOUNT);
}

function readCredentialStoreAccount(
  account: SessionAccount,
): CredentialStoreToken | null {
  if (process.platform === "darwin") {
    try {
      const secret = readViaSecurityTool(account);
      if (secret) {
        return parseCredentialStorePayload(decodeCredentialStoreText(secret));
      }
      return null;
    } catch (error) {
      const securityToolError = classifyCredentialStoreReadError(error);
      if (securityToolError.code !== "unavailable") {
        throw securityToolError;
      }
    }

    try {
      const secret = readViaNativeKeyring(account);
      return secret
        ? parseCredentialStorePayload(decodeCredentialStoreText(secret))
        : null;
    } catch (error) {
      throw classifyCredentialStoreReadError(error);
    }
  }

  if (process.platform === "linux") {
    try {
      const secret = readViaSecretTool(account);
      if (secret) {
        return parseCredentialStorePayload(decodeCredentialStoreText(secret));
      }
    } catch (error) {
      const secretToolError = classifyCredentialStoreReadError(error);
      if (secretToolError.code !== "unavailable") {
        throw secretToolError;
      }
    }

    try {
      const secret = readViaNativeKeyring(account);
      return secret
        ? parseCredentialStorePayload(decodeCredentialStoreText(secret))
        : null;
    } catch (error) {
      throw classifyCredentialStoreReadError(error);
    }
  }

  try {
    const secret = readViaNativeKeyring(account);
    return secret
      ? parseCredentialStorePayload(decodeCredentialStoreText(secret))
      : null;
  } catch (error) {
    throw classifyCredentialStoreReadError(error);
  }
}

function isSecretToolAvailable(): boolean {
  const probeResult = spawnSync("secret-tool", [], {
    stdio: "ignore",
    timeout: 3000,
  });
  return !probeResult.error;
}

function writeViaNativeKeyring(payload: string): void {
  getNativeKeyringEntry(LEGACY_SESSION_ACCOUNT).setSecret(
    Buffer.from(payload, "utf-8"),
  );
}

function writeViaSecretTool(payload: string): void {
  const storeResult = spawnSync(
    "secret-tool",
    [
      "store",
      `--label=${CREDENTIAL_SERVICE}`,
      "service",
      CREDENTIAL_SERVICE,
      "username",
      LEGACY_SESSION_ACCOUNT,
    ],
    { input: payload, encoding: "utf-8", timeout: 10000 },
  );
  if (!storeResult.error && storeResult.status === 0) {
    return;
  }

  throw new Error(
    `Linux secret-tool failed: ${storeResult.stderr || storeResult.error?.message || "unknown error"}`,
  );
}

export type CredentialStoreWriteOptions =
  | {
      syncGoogleOAuthFiles: true;
      email: string;
    }
  | {
      syncGoogleOAuthFiles?: false;
    };

export function writeAntigravityCredentialStoreToken(
  token: CredentialStoreTokenInput,
  options: CredentialStoreWriteOptions = {},
): void {
  const payload = buildCredentialStorePayload(token);
  logger.info("Writing Antigravity token to system credential store");

  writeToSystemCredentialStore(payload);
  clearUnifiedSession();

  // The CLI keeps the same payload in a file rather than the credential store,
  // so it has to be updated here or it stays on the previous account.
  writeAgyCliToken(payload);

  if (options.syncGoogleOAuthFiles) {
    try {
      writeGoogleOAuthCredentials({ ...token, email: options.email });
    } catch (error) {
      logger.warn(
        "Failed to synchronize generic Google OAuth credential files",
        error,
      );
    }
  }
}

/**
 * Hands Antigravity back to the legacy slot just written. The marker goes first
 * and must go: without it Antigravity reads the legacy slot even when the stale
 * unified item survives, which is only removed so no other account lingers there.
 */
function clearUnifiedSession(): void {
  fs.rmSync(getUnifiedSessionMarkerPath(), { force: true });

  try {
    deleteFromSystemCredentialStore(UNIFIED_SESSION_ACCOUNT);
  } catch (error) {
    logger.warn("Failed to remove the stale unified Antigravity session", error);
  }
}

function deleteFromSystemCredentialStore(account: SessionAccount): void {
  if (process.platform === "darwin") {
    const result = spawnSync(
      "security",
      ["delete-generic-password", "-s", CREDENTIAL_SERVICE, "-a", account],
      { stdio: "ignore", timeout: 5000, killSignal: "SIGKILL" },
    );
    if (
      result.error ||
      (result.status !== 0 && result.status !== KEYCHAIN_ITEM_NOT_FOUND_STATUS)
    ) {
      throw (
        result.error ??
        new Error(`security delete-generic-password exited ${result.status}`)
      );
    }
    return;
  }

  if (process.platform === "linux" && isSecretToolAvailable()) {
    const result = spawnSync(
      "secret-tool",
      ["clear", "service", CREDENTIAL_SERVICE, "username", account],
      { stdio: "ignore", timeout: 10000 },
    );
    if (!result.error && result.status === 0) {
      return;
    }
  }

  try {
    getNativeKeyringEntry(account).deleteCredential();
  } catch (error) {
    if (!/no matching entry/i.test(String(error))) {
      throw error;
    }
  }
}

function credentialStoreItemExists(): boolean {
  // `find-generic-password` reads only the item's attributes, not its secret, so it does not prompt
  // even when the ACL is restrictive. Exit status 0 means the item is present.
  const result = spawnSync(
    "security",
    [
      "find-generic-password",
      "-s",
      CREDENTIAL_SERVICE,
      "-a",
      LEGACY_SESSION_ACCOUNT,
    ],
    { stdio: "ignore" },
  );
  return result?.status === 0;
}

function writeToSystemCredentialStore(payload: string): void {
  if (process.platform === "darwin") {
    const value = `go-keyring-base64:${Buffer.from(payload, "utf-8").toString("base64")}`;
    // `-A` sets the item's access-control list to "all applications". macOS treats writing the ACL
    // as a change that needs the login-keychain password, and `-U` reapplies it on every update, so
    // each account switch pops a password prompt. Only pass `-A` when the item does not exist yet;
    // afterwards update the stored value without touching the ACL, which does not prompt.
    const alreadyExists = credentialStoreItemExists();
    const args = [
      "add-generic-password",
      "-s",
      CREDENTIAL_SERVICE,
      "-a",
      LEGACY_SESSION_ACCOUNT,
      ...(alreadyExists ? [] : ["-A"]),
      "-U",
      "-w",
      value,
    ];
    execFileSync("security", args, {
      stdio: "ignore",
    });
    return;
  }

  if (process.platform === "linux" && isSecretToolAvailable()) {
    try {
      writeViaSecretTool(payload);
      return;
    } catch (error) {
      logger.warn(
        "Linux secret-tool failed; falling back to native keyring",
        error,
      );
    }
  }

  writeViaNativeKeyring(payload);
}
