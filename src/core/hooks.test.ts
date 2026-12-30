import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { spawnSync } from "child_process";
import { join } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BroomConfig } from "../types/index.js";

const gitMocks = vi.hoisted(() => ({
  getGitPath: vi.fn(),
}));

const fsFaults = vi.hoisted(() => ({
  failWriteTo: null as string | null,
  failBackupRestore: false,
  createBackupBeforeLink: null as string | null,
}));

vi.mock("./git.js", () => gitMocks);

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    // Simulates a volume without hard-link support; installs must not depend on linkSync.
    linkSync: () => {
      throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    },
    writeFileSync: (path: Parameters<typeof actual.writeFileSync>[0], ...rest: unknown[]) => {
      if (fsFaults.createBackupBeforeLink && String(path) === fsFaults.createBackupBeforeLink) {
        actual.writeFileSync(path, "# racing backup\n");
      }
      if (fsFaults.failWriteTo && String(path).startsWith(`${fsFaults.failWriteTo}.git-broom-tmp-`)) {
        throw new Error("simulated write failure");
      }
      return (actual.writeFileSync as (...args: unknown[]) => void)(path, ...rest);
    },
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      if (fsFaults.failBackupRestore && String(from).endsWith(".git-broom-backup")) {
        throw new Error("simulated rename failure");
      }
      return actual.renameSync(from, to);
    },
  };
});

import { applyHookPlan, getBranchNamingWarnings, HOOK_MARKER, planHookInstall } from "./hooks.js";
import { makeTempDir as makeSharedTempDir } from "../test-utils/temp-dir.js";
import { makeConfig } from "../test-utils/config.js";

const baseConfig: BroomConfig = makeConfig({
  protectedBranches: ["main"],
  dryRun: true,
  branchNaming: {
    requireTicket: true,
    requirePrefix: true,
    ticketPattern: "[A-Z]+-\\d+",
    allowedPrefixes: ["feature", "fix"],
    ignorePatterns: [],
  },
});

function makeTempDir() {
  return makeSharedTempDir("hooks");
}

function mockEmptyHooksDirectory() {
  const cwd = makeTempDir();
  const hooksDirectory = join(cwd, "hooks");
  mkdirSync(hooksDirectory);
  vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);
  return { cwd, hooksDirectory };
}

describe("branch naming hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsFaults.failWriteTo = null;
    fsFaults.failBackupRestore = false;
    fsFaults.createBackupBeforeLink = null;
  });

  it("warns when a branch has no recognized prefix or ticket", () => {
    const warnings = getBranchNamingWarnings("work-in-progress", baseConfig);

    expect(warnings).toEqual([
      {
        branch: "work-in-progress",
        reasons: [
          "missing a recognized prefix (feature, fix)",
          "missing a ticket number matching [A-Z]+-\\d+",
        ],
      },
    ]);
  });

  it("escapes terminal control characters in config-derived warning text", () => {
    const warnings = getBranchNamingWarnings("work-in-progress", {
      ...baseConfig,
      branchNaming: {
        ...baseConfig.branchNaming,
        allowedPrefixes: ["fe\u001b]0;pwned\u0007ature"],
        ticketPattern: "\u001b[A-Z]+-\\d+\u0007",
      },
    });

    const reasons = warnings[0].reasons.join("; ");
    expect(reasons).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(reasons).toContain("(fe\\u001b]0;pwned\\u0007ature)");
    expect(reasons).toContain("matching \\u001b[A-Z]+-\\d+\\u0007");
  });

  it("rejects a bare branch name equal to an allowed prefix", () => {
    expect(
      getBranchNamingWarnings("fix", {
        ...baseConfig,
        branchNaming: {
          ...baseConfig.branchNaming,
          requireTicket: false,
        },
      }),
    ).toEqual([
      {
        branch: "fix",
        reasons: ["missing a recognized prefix (feature, fix)"],
      },
    ]);
  });

  it("accepts a branch with a configured prefix and ticket", () => {
    expect(
      getBranchNamingWarnings("feature/PROJ-42-cleanup", baseConfig),
    ).toEqual([]);
  });

  it("rejects unsafe ticket patterns without evaluating them", () => {
    expect(
      getBranchNamingWarnings("feature/" + "a".repeat(100) + "!", {
        ...baseConfig,
        branchNaming: {
          ...baseConfig.branchNaming,
          ticketPattern: "(a+)+$",
        },
      }),
    ).toEqual([
      {
        branch: "feature/" + "a".repeat(100) + "!",
        reasons: ["uses an invalid or unsafe ticket pattern in .gitbroomrc"],
      },
    ]);
  });

  it("does not warn for protected branches", () => {
    expect(getBranchNamingWarnings("main", baseConfig)).toEqual([]);
  });

  it("respects * glob in ignorePatterns", () => {
    expect(
      getBranchNamingWarnings("dependabot/npm", {
        ...baseConfig,
        branchNaming: {
          ...baseConfig.branchNaming,
          ignorePatterns: ["dependabot/*"],
        },
      }),
    ).toEqual([]);
  });

  it("respects ? single-character glob in ignorePatterns", () => {
    expect(
      getBranchNamingWarnings("release/1", {
        ...baseConfig,
        branchNaming: {
          ...baseConfig.branchNaming,
          ignorePatterns: ["release/?"],
        },
      }),
    ).toEqual([]);
    expect(
      getBranchNamingWarnings("release/99", {
        ...baseConfig,
        branchNaming: {
          ...baseConfig.branchNaming,
          ignorePatterns: ["release/?"],
        },
      }),
    ).not.toEqual([]);
  });

  it("installs all hooks and preserves an existing hook", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    await expect(planHookInstall(cwd).then(applyHookPlan)).resolves.toEqual({
      hooksDirectory,
      installed: ["post-checkout", "pre-commit", "pre-push"],
      alreadyInstalled: [],
    });

    const existingHook = join(hooksDirectory, "pre-commit");
    expect(existsSync(existingHook)).toBe(true);
    expect(readFileSync(existingHook, "utf8")).toContain(HOOK_MARKER);

    await expect(planHookInstall(cwd).then(applyHookPlan)).resolves.toEqual({
      hooksDirectory,
      installed: [],
      alreadyInstalled: ["post-checkout", "pre-commit", "pre-push"],
    });

    const existingCwd = makeTempDir();
    const existingHooksDirectory = join(existingCwd, "hooks");
    const existingPreCommit = join(existingHooksDirectory, "pre-commit");
    mkdirSync(existingHooksDirectory);
    writeFileSync(existingPreCommit, "# existing hook\n");
    if (process.platform !== "win32") chmodSync(existingPreCommit, 0o755);
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(existingHooksDirectory);

    applyHookPlan(await planHookInstall(existingCwd));
    expect(
      readFileSync(`${existingPreCommit}.git-broom-backup`, "utf8"),
    ).toContain("# existing hook");
    if (process.platform !== "win32") {
      expect(statSync(`${existingPreCommit}.git-broom-backup`).mode & 0o111).not.toBe(0);
    }
  });

  it("treats a foreign hook that only mentions the marker mid-file as foreign", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    const foreignHook = join(hooksDirectory, "pre-commit");
    const foreignContent = `#!/bin/sh\necho "${HOOK_MARKER}"\nexit 0\n`;
    mkdirSync(hooksDirectory);
    writeFileSync(foreignHook, foreignContent);
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    const plan = await planHookInstall(cwd);
    expect(plan.installed).toContain("pre-commit");
    expect(plan.alreadyInstalled).not.toContain("pre-commit");

    applyHookPlan(plan);
    expect(readFileSync(`${foreignHook}.git-broom-backup`, "utf8")).toBe(foreignContent);
    expect(readFileSync(foreignHook, "utf8").startsWith(`#!/bin/sh\n${HOOK_MARKER}\n`)).toBe(true);
  });

  it("recognizes a managed hook with CRLF line endings as managed", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    const hook = join(hooksDirectory, "pre-commit");
    mkdirSync(hooksDirectory);
    writeFileSync(hook, `#!/bin/sh\r\n${HOOK_MARKER}\r\nexit 0\r\n`);
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    const plan = await planHookInstall(cwd);
    expect(plan.alreadyInstalled).toContain("pre-commit");
    expect(plan.installed).not.toContain("pre-commit");
  });

  it.skipIf(process.platform === "win32")(
    "does not run a non-executable backed-up hook from the wrapper",
    async () => {
      const cwd = makeTempDir();
      const hooksDirectory = join(cwd, "hooks");
      const existingPreCommit = join(hooksDirectory, "pre-commit");
      mkdirSync(hooksDirectory);
      writeFileSync(existingPreCommit, "#!/bin/sh\nexit 1\n");
      chmodSync(existingPreCommit, 0o644);
      vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

      applyHookPlan(await planHookInstall(cwd));

      const result = spawnSync("/bin/sh", [existingPreCommit], {
        env: { PATH: "" },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain("Permission denied");
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves a dangling symlinked hook by backing up the link itself",
    async () => {
      const cwd = makeTempDir();
      const hooksDirectory = join(cwd, "hooks");
      const danglingTarget = join(cwd, "missing-target");
      mkdirSync(hooksDirectory);
      symlinkSync(danglingTarget, join(hooksDirectory, "pre-commit"));
      vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

      applyHookPlan(await planHookInstall(cwd));

      expect(lstatSync(join(hooksDirectory, "pre-commit.git-broom-backup")).isSymbolicLink()).toBe(true);
      expect(existsSync(danglingTarget)).toBe(false);
    },
  );

  it("rolls back earlier hooks and backups when a mid-install write fails", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    mkdirSync(hooksDirectory);
    writeFileSync(join(hooksDirectory, "pre-commit"), "# existing hook\n");
    writeFileSync(join(hooksDirectory, "pre-push"), "# other hook\n");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);
    fsFaults.failWriteTo = join(hooksDirectory, "pre-push");

    const error = await planHookInstall(cwd).then(applyHookPlan).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "HookInstallError", rolledBack: true });
    expect(existsSync(join(hooksDirectory, "post-checkout"))).toBe(false);
    expect(readFileSync(join(hooksDirectory, "pre-commit"), "utf8")).toBe("# existing hook\n");
    expect(readFileSync(join(hooksDirectory, "pre-push"), "utf8")).toBe("# other hook\n");
    expect(existsSync(join(hooksDirectory, "pre-commit.git-broom-backup"))).toBe(false);
    expect(existsSync(join(hooksDirectory, "pre-push.git-broom-backup"))).toBe(false);
  });

  it("tells the user where backups are when rollback fails", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    mkdirSync(hooksDirectory);
    writeFileSync(join(hooksDirectory, "pre-commit"), "# existing hook\n");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);
    fsFaults.failWriteTo = join(hooksDirectory, "pre-push");
    fsFaults.failBackupRestore = true;

    const error = await planHookInstall(cwd).then(applyHookPlan).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "HookInstallError", rolledBack: false });
    expect((error as Error).message).toContain("hooks may be partially installed");
    expect((error as Error).message).toContain(
      join(hooksDirectory, "pre-commit.git-broom-backup"),
    );
    expect(existsSync(join(hooksDirectory, "pre-commit.git-broom-backup"))).toBe(true);
  });

  it("refuses all installs without writing when any backup path conflicts", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    mkdirSync(hooksDirectory);
    writeFileSync(join(hooksDirectory, "pre-push"), "# existing\n");
    writeFileSync(join(hooksDirectory, "pre-push.git-broom-backup"), "# old\n");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    await expect(planHookInstall(cwd).then(applyHookPlan)).rejects.toThrow("no hooks were changed");
    expect(existsSync(join(hooksDirectory, "pre-commit"))).toBe(false);
    expect(readFileSync(join(hooksDirectory, "pre-push"), "utf8")).toBe("# existing\n");
  });

  it("refuses installs when a backup remains for a missing hook", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    mkdirSync(hooksDirectory);
    writeFileSync(join(hooksDirectory, "pre-commit.git-broom-backup"), "#!/bin/sh\necho old\n", { mode: 0o755 });
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    await expect(planHookInstall(cwd).then(applyHookPlan)).rejects.toThrow("no hooks were changed");
    expect(existsSync(join(hooksDirectory, "pre-commit"))).toBe(false);
    expect(existsSync(join(hooksDirectory, "pre-push"))).toBe(false);
  });

  it("re-checks conflicts when applying a plan made earlier", async () => {
    const { cwd, hooksDirectory } = mockEmptyHooksDirectory();

    const plan = await planHookInstall(cwd);
    writeFileSync(join(hooksDirectory, "pre-push.git-broom-backup"), "# old\n");

    expect(() => applyHookPlan(plan)).toThrow("no hooks were changed");
    expect(existsSync(join(hooksDirectory, "pre-commit"))).toBe(false);
  });

  it("aborts without writes when hooks changed after the plan was made", async () => {
    const { cwd, hooksDirectory } = mockEmptyHooksDirectory();

    const plan = await planHookInstall(cwd);
    writeFileSync(join(hooksDirectory, "pre-commit"), "#!/bin/sh\necho other tool\n");

    expect(() => applyHookPlan(plan)).toThrow("no hooks were changed");
    expect(readFileSync(join(hooksDirectory, "pre-commit"), "utf8")).toBe(
      "#!/bin/sh\necho other tool\n",
    );
    expect(existsSync(join(hooksDirectory, "pre-commit.git-broom-backup"))).toBe(false);
    expect(existsSync(join(hooksDirectory, "post-checkout"))).toBe(false);
    expect(existsSync(join(hooksDirectory, "pre-push"))).toBe(false);
  });

  it("aborts without writes when a foreign hook's contents change after the plan was made", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    mkdirSync(hooksDirectory);
    writeFileSync(join(hooksDirectory, "pre-commit"), "#!/bin/sh\necho reviewed tool\n");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    const plan = await planHookInstall(cwd);
    writeFileSync(join(hooksDirectory, "pre-commit"), "#!/bin/sh\necho swapped tool\n");

    expect(() => applyHookPlan(plan)).toThrow("no hooks were changed");
    expect(readFileSync(join(hooksDirectory, "pre-commit"), "utf8")).toBe(
      "#!/bin/sh\necho swapped tool\n",
    );
    expect(existsSync(join(hooksDirectory, "pre-commit.git-broom-backup"))).toBe(false);
  });

  it("never replaces an existing backup when one appears after preflight", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    mkdirSync(hooksDirectory);
    writeFileSync(join(hooksDirectory, "pre-commit"), "# existing hook\n");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);
    fsFaults.createBackupBeforeLink = join(hooksDirectory, "pre-commit.git-broom-backup");

    const error = await planHookInstall(cwd).then(applyHookPlan).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "HookInstallError", rolledBack: true });
    expect((error as Error).message).toContain("EEXIST");
  });

  it("reports planned installs without writing in dry-run mode", async () => {
    const cwd = makeTempDir();
    const hooksDirectory = join(cwd, "hooks");
    vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

    await expect(planHookInstall(cwd)).resolves.toMatchObject({
      installed: ["post-checkout", "pre-commit", "pre-push"],
    });
    expect(existsSync(join(hooksDirectory, "pre-commit"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "preserves symlinked hooks without overwriting their targets",
    async () => {
      const cwd = makeTempDir();
      const hooksDirectory = join(cwd, "hooks");
      const sharedHook = join(cwd, "shared-pre-commit");
      const existingPreCommit = join(hooksDirectory, "pre-commit");
      mkdirSync(hooksDirectory);
      writeFileSync(sharedHook, "# shared hook\n");
      symlinkSync(sharedHook, existingPreCommit);
      vi.mocked(gitMocks.getGitPath).mockResolvedValue(hooksDirectory);

      applyHookPlan(await planHookInstall(cwd));

      expect(lstatSync(`${existingPreCommit}.git-broom-backup`).isSymbolicLink()).toBe(true);
      expect(readFileSync(sharedHook, "utf8")).toBe("# shared hook\n");
      expect(lstatSync(existingPreCommit).isSymbolicLink()).toBe(false);
    },
  );
});
