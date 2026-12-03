import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Simulated machine: what the OS does with each launch command. */
const os = vi.hoisted(() => ({
  platform: "darwin",
  wsl: false,
  running: false,
  executablePath: "",
  args: [] as string[],
  /** Which launch (1-based) makes the app appear; 0 never does. */
  startsOnLaunch: 1,
  startDelayMs: 500,
  spawnError: null as Error | null,
  exitCode: 0 as number | null,
  hang: false,
  execError: null as Error | null,
  launches: [] as {
    command: string;
    args: string[];
    options: Record<string, unknown>;
  }[],
  execs: [] as string[],
}));

function appears(): void {
  if (os.launches.length + os.execs.length === os.startsOnLaunch) {
    setTimeout(() => {
      os.running = true;
    }, os.startDelayMs);
  }
}

vi.mock("child_process", () => {
  const spawn = vi.fn(
    (command: string, args: string[], options: Record<string, unknown>) => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      os.launches.push({ command, args, options });
      if (os.spawnError) {
        const error = os.spawnError;
        queueMicrotask(() => child.emit("error", error));
        return child;
      }
      if (!os.exitCode) appears();
      if (os.hang) return child;
      queueMicrotask(() => {
        child.emit("spawn");
        child.emit("exit", os.exitCode);
      });
      return child;
    },
  );
  const exec = vi.fn(
    (
      command: string,
      callback: (error: Error | null, result: { stdout: string }) => void,
    ) => {
      os.execs.push(command);
      if (!os.execError) appears();
      callback(os.execError, { stdout: "" });
    },
  );
  const mocks = { spawn, exec, execFile: vi.fn(), execSync: vi.fn() };
  return { default: mocks, ...mocks };
});

vi.mock("find-process", () => ({
  default: vi.fn(async () =>
    os.running ? [{ pid: 4242, name: "antigravity", cmd: "antigravity" }] : [],
  ),
}));

vi.mock("@/shared/platform/windowsProcess", () => ({
  getRunningWindowsImageProcesses: vi.fn(async () =>
    os.running ? [{ pid: 4242, name: "Antigravity.exe" }] : [],
  ),
  isSafeWindowsImageName: () => true,
  isWindowsImageRunning: vi.fn(async () => os.running),
  killWindowsImageTree: vi.fn(),
  queryWindowsProcessesByImageName: vi.fn(async () => []),
}));

vi.mock("@/shared/platform/paths", () => ({
  getAntigravityExecutablePath: vi.fn(() => os.executablePath),
  getAntigravityTargetInstallationStatus: vi.fn(),
  getConfiguredAntigravityArgs: vi.fn(() => os.args),
  isAgyProcessCandidate: () => false,
  isConfiguredTargetExecutableProcessCandidate: () => false,
  isTargetAntigravityExecutableProcessCandidate: () => true,
  isTargetAntigravityProcessCandidate: () => true,
  isWsl: () => os.wsl,
  rememberRunningExecutablePath: vi.fn(),
}));

vi.mock("@/shared/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { startAntigravity } from "@/modules/antigravity-runtime/ipc/handler";
import { getAntigravityExecutablePath } from "@/shared/platform/paths";

const realPlatform = process.platform;

const MACHINES = {
  mac: {
    platform: "darwin",
    wsl: false,
    app: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
    ide: "/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE",
  },
  windows: {
    platform: "win32",
    wsl: false,
    app: "C:\\Users\\Ali Ce\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
    ide: "D:\\Apps\\Antigravity IDE\\Antigravity IDE.exe",
  },
  linux: {
    platform: "linux",
    wsl: false,
    app: "/opt/Antigravity/antigravity",
    ide: "/opt/Antigravity IDE/antigravity-ide",
  },
  wsl: {
    platform: "linux",
    wsl: true,
    app: "/mnt/c/Users/Ali Ce/AppData/Local/Programs/Antigravity/Antigravity.exe",
    ide: "/mnt/d/Apps/Antigravity IDE/Antigravity IDE.exe",
  },
} as const;

type Machine = keyof typeof MACHINES;
const ALL = Object.keys(MACHINES) as Machine[];
const GPU_SAFE = ["--disable-gpu", "--disable-gpu-compositing"];

function boot(machine: Machine, target: "app" | "ide" = "app"): void {
  const { platform, wsl } = MACHINES[machine];
  os.platform = platform;
  os.wsl = wsl;
  os.executablePath = MACHINES[machine][target];
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
}

/** Runs the launch to completion on fake time, returning the error if it failed. */
async function launch(
  target?: "app" | "ide",
  useUri?: boolean,
): Promise<Error | null> {
  const outcome = startAntigravity(target, useUri).then(
    () => null,
    (error: Error) => error,
  );
  await vi.advanceTimersByTimeAsync(60_000);
  return outcome;
}

const usedUri = () => os.execs.some((command) => command.includes("://"));
const launchCount = () => os.launches.length + os.execs.length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("ANTIGRAVITY_RELAY_ENABLE_LINUX_GPU", "");
  Object.assign(os, {
    running: false,
    args: [],
    startsOnLaunch: 1,
    startDelayMs: 500,
    spawnError: null,
    exitCode: 0,
    hang: false,
    execError: null,
    launches: [],
    execs: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", {
    value: realPlatform,
    configurable: true,
  });
});

describe("launching Antigravity on every platform", () => {
  describe.each(ALL)("%s", (machine) => {
    it.each(["app", "ide"] as const)(
      "starts %s exactly once and never sends a URI",
      async (target) => {
        boot(machine, target);
        expect(await launch(target)).toBeNull();
        expect(launchCount()).toBe(1);
        expect(usedUri()).toBe(false);
      },
    );

    it("does nothing when it is already running", async () => {
      boot(machine);
      os.running = true;
      expect(await launch("app")).toBeNull();
      expect(launchCount()).toBe(0);
    });

    it("shares one launch between simultaneous calls, then allows a new one", async () => {
      boot(machine);
      const calls = [1, 2, 3].map(() => startAntigravity("app"));
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all(calls);
      expect(launchCount()).toBe(1);

      os.running = false;
      os.startsOnLaunch = 2;
      expect(await launch("app")).toBeNull();
      expect(launchCount()).toBe(2);
    });

    it("can launch again after a failed launch", async () => {
      boot(machine);
      os.spawnError = new Error("EACCES");
      os.execError = new Error("blocked");
      expect(await launch("app")).not.toBeNull();

      os.spawnError = null;
      os.execError = null;
      os.launches = [];
      os.execs = [];
      expect(await launch("app")).toBeNull();
      expect(os.running).toBe(true);
    });

    it("does not send a URI to an app that is merely slow to appear", async () => {
      boot(machine);
      os.startDelayMs = 30_000;
      expect(await launch("app")).toBeNull();
      expect(usedUri()).toBe(false);
    });

    it("passes the configured arguments", async () => {
      boot(machine);
      os.args = ["--profile", "My Work"];
      expect(await launch("app")).toBeNull();
      const sent = [
        ...os.launches.flatMap((entry) => entry.args),
        ...os.execs,
      ].join(" ");
      expect(sent).toContain("--profile");
      expect(sent).toContain("My Work");
    });

    it("never sends a URI when arguments are configured, even if the launch fails", async () => {
      boot(machine);
      os.args = ["--profile"];
      os.spawnError = new Error("EACCES");
      os.execError = new Error("blocked");
      expect(await launch("app")).not.toBeNull();
      expect(usedUri()).toBe(false);
    });

    it("never sends a URI for the IDE or when the caller forbids it", async () => {
      boot(machine, "ide");
      os.spawnError = new Error("EACCES");
      os.execError = new Error("blocked");
      expect(await launch("ide")).not.toBeNull();
      boot(machine, "app");
      expect(await launch("app", false)).not.toBeNull();
      expect(usedUri()).toBe(false);
    });

    it("reports the failure when nothing can start it", async () => {
      boot(machine);
      os.spawnError = new Error("EACCES: permission denied");
      os.execError = new Error("no handler");
      expect(await launch("app")).toBeInstanceOf(Error);
    });
  });

  it.each(["mac", "windows", "linux"] as const)(
    "%s falls back to one URI when the executable cannot run",
    async (machine) => {
      boot(machine);
      os.spawnError = new Error("ENOENT");
      os.startsOnLaunch = 2;
      expect(await launch("app")).toBeNull();
      expect(os.execs).toHaveLength(1);
      expect(os.execs[0]).toContain("antigravity://oauth-success");
      expect(os.running).toBe(true);
    },
  );

  it.each(["windows", "linux", "wsl"] as const)(
    "%s falls back to one URI when no executable is found",
    async (machine) => {
      boot(machine);
      os.executablePath = "";
      expect(await launch("app")).toBeNull();
      expect(os.launches).toHaveLength(0);
      expect(os.execs).toHaveLength(1);
      expect(usedUri()).toBe(true);
    },
  );

  it.each(ALL)(
    "%s survives an error while looking up the executable",
    async (machine) => {
      boot(machine);
      vi.mocked(getAntigravityExecutablePath).mockImplementation(() => {
        throw new Error("registry unavailable");
      });
      const error = await launch("app");
      vi.mocked(getAntigravityExecutablePath).mockImplementation(
        () => os.executablePath,
      );
      expect(error).toBeNull();
      expect(os.execs).toHaveLength(1);
    },
  );

  it.each(ALL)(
    "%s does not leak the Switcher's environment",
    async (machine) => {
      vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
      vi.stubEnv("NODE_OPTIONS", "--inspect");
      vi.stubEnv("CFFIXED_USER_HOME", "/somewhere/else");
      vi.stubEnv("KEEP_ME", "yes");
      boot(machine);
      await launch("app");
      for (const { options } of os.launches) {
        const env = options.env as Record<string, string>;
        expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(env.NODE_OPTIONS).toBeUndefined();
        expect(env.CFFIXED_USER_HOME).toBeUndefined();
        expect(env.KEEP_ME).toBe("yes");
      }
      expect(process.env.NODE_OPTIONS).toBe("--inspect");
    },
  );

  it("rejects the CLI, which is not a desktop app", async () => {
    boot("mac");
    await expect(startAntigravity("cli")).rejects.toThrow("CLI_TERMINAL_ONLY");
    expect(launchCount()).toBe(0);
  });

  it("launches app and IDE independently when both are requested at once", async () => {
    boot("windows");
    const calls = [startAntigravity("app"), startAntigravity("ide")];
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(calls);
    expect(launchCount()).toBe(2);
  });
});

describe("macOS details", () => {
  it.each([
    ["app bundle", MACHINES.mac.app, ["/Applications/Antigravity.app"]],
    [
      "custom bundle with spaces",
      "/Users/a b/My Apps/Antigravity.APP/Contents/MacOS/Antigravity",
      ["/Users/a b/My Apps/Antigravity.APP"],
    ],
    ["unknown path", "", ["-a", "Antigravity"]],
  ])("opens a %s", async (_name, executablePath, args) => {
    boot("mac");
    os.executablePath = executablePath;
    expect(await launch("app")).toBeNull();
    expect(os.launches[0]).toMatchObject({ command: "open", args });
  });

  it("finds the IDE by its own name when its path is unknown", async () => {
    boot("mac", "ide");
    os.executablePath = "";
    expect(await launch("ide")).toBeNull();
    expect(os.launches[0].args).toEqual(["-a", "Antigravity IDE"]);
  });

  it("runs a bare binary directly", async () => {
    boot("mac");
    os.executablePath = "/usr/local/bin/antigravity";
    expect(await launch("app")).toBeNull();
    expect(os.launches[0].command).toBe("/usr/local/bin/antigravity");
  });

  it("uses the URI when `open` exits with an error", async () => {
    boot("mac");
    os.exitCode = 1;
    expect(await launch("app")).toBeNull();
    expect(usedUri()).toBe(true);
  });

  it("does not hang forever when `open` never returns", async () => {
    boot("mac");
    os.hang = true;
    expect(await launch("app")).toBeNull();
    expect(usedUri()).toBe(false);
  });
});

describe("Windows details", () => {
  it("starts in the executable's folder with a visible window", async () => {
    boot("windows");
    await launch("app");
    const { command, args, options } = os.launches[0];
    expect(command).toBe(MACHINES.windows.app);
    expect(args).toEqual([]);
    expect(options).toMatchObject({
      detached: true,
      stdio: "ignore",
      cwd: "C:\\Users\\Ali Ce\\AppData\\Local\\Programs\\Antigravity",
    });
    expect(options).not.toHaveProperty("windowsHide");
  });

  it("uses the Windows protocol launcher for the fallback", async () => {
    boot("windows");
    os.executablePath = "";
    await launch("app");
    expect(os.execs).toEqual(['start "" "antigravity://oauth-success"']);
  });
});

describe("WSL details", () => {
  it.each([
    [
      "app",
      "C:\\Users\\Ali Ce\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
    ],
    ["ide", "D:\\Apps\\Antigravity IDE\\Antigravity IDE.exe"],
  ] as const)("converts the %s path for Windows", async (target, expected) => {
    boot("wsl", target);
    await launch(target);
    expect(os.execs[0]).toContain(`start "" "${expected}"`);
  });

  it("escapes quotes in arguments", async () => {
    boot("wsl");
    os.args = ['a"b'];
    await launch("app");
    expect(os.execs[0]).toContain('"a\\"b"');
  });
});

describe("Linux details", () => {
  it("keeps normal graphics on the app's first launch", async () => {
    boot("linux");
    await launch("app");
    expect(os.launches.map((entry) => entry.args)).toEqual([[]]);
  });

  it("retries once with GPU-safe flags when the app never appears", async () => {
    boot("linux");
    os.startsOnLaunch = 2;
    expect(await launch("app")).toBeNull();
    expect(os.launches.map((entry) => entry.args)).toEqual([[], GPU_SAFE]);
    expect(os.running).toBe(true);
    expect(usedUri()).toBe(false);
  });

  it("stops after that one retry", async () => {
    boot("linux");
    os.startsOnLaunch = 0;
    expect(await launch("app")).toBeNull();
    expect(os.launches).toHaveLength(2);
  });

  it("respects the opt-out from GPU-safe flags", async () => {
    vi.stubEnv("ANTIGRAVITY_RELAY_ENABLE_LINUX_GPU", "1");
    boot("linux");
    os.startsOnLaunch = 0;
    await launch("app");
    expect(os.launches.map((entry) => entry.args)).toEqual([[]]);
  });

  it("respects the opt-out for the IDE too", async () => {
    vi.stubEnv("ANTIGRAVITY_RELAY_ENABLE_LINUX_GPU", "true");
    boot("linux", "ide");
    await launch("ide");
    expect(os.launches.map((entry) => entry.args)).toEqual([[]]);
  });

  it("uses GPU-safe flags for the IDE straight away", async () => {
    boot("linux", "ide");
    await launch("ide");
    expect(os.launches.map((entry) => entry.args)).toEqual([GPU_SAFE]);
  });
});
