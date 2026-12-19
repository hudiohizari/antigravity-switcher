import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  diffFingerprints,
  scanBinaryForMarkers,
  type AntigravityFingerprint,
} from "@/modules/antigravity-runtime/update-tracker/antigravityUpdateTracker";

const v241: AntigravityFingerprint = {
  version: "2.41.3",
  changelist: "1040000000",
  languageServerScheme: "http",
  languageServerMarkers: ["go-keyring-base64:", "GetUserStatus"],
  dataEntries: ["brain", "conversations"],
  summaryDbSchema: ["summaries.id"],
  stateKeyPrefixes: ["telemetry"],
};

describe("diffFingerprints", () => {
  it("reports only what moved between two Antigravity versions", () => {
    const v242: AntigravityFingerprint = {
      ...v241,
      version: "2.42.0",
      changelist: "1047352452",
      languageServerMarkers: ["go-keyring-base64:", "antigravity-unified"],
      dataEntries: ["brain", "conversations", "daemon"],
    };

    expect(diffFingerprints(v241, v242)).toEqual({
      version: { from: "2.41.3", to: "2.42.0" },
      changelist: { from: "1040000000", to: "1047352452" },
      languageServerMarkers: {
        added: ["antigravity-unified"],
        removed: ["GetUserStatus"],
      },
      dataEntries: { added: ["daemon"], removed: [] },
    });
  });

  it("is empty when nothing the switcher depends on changed", () => {
    expect(diffFingerprints(v241, { ...v241 })).toEqual({});
  });
});

describe("scanBinaryForMarkers", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "marker-scan-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("lists the markers a binary contains, in marker order", async () => {
    const binaryPath = path.join(tempDir, "language_server");
    fs.writeFileSync(
      binaryPath,
      Buffer.concat([
        Buffer.alloc(1024, 0),
        Buffer.from("GetUserStatus\0antigravity-unified\0"),
        Buffer.alloc(1024, 0),
      ]),
    );

    await expect(
      scanBinaryForMarkers(binaryPath, [
        "antigravity-unified",
        "SendUserCascadeMessage",
        "GetUserStatus",
      ]),
    ).resolves.toEqual(["antigravity-unified", "GetUserStatus"]);
  });
});
