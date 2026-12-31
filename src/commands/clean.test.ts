import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BroomConfig } from "../types/index.js";

const gitMocks = await vi.hoisted(async () => {
  const { loadBranchStateAdapter } = await import("../test-utils/git-mocks.js");
  const getLocalBranches = vi.fn();
  const getMergedBranches = vi.fn();
  return {
    getCurrentBranch: vi.fn(),
    getLocalBranches,
    getMergedBranches,
    getUpstreamSyncedBranches: vi.fn(),
    loadBranchState: vi.fn(loadBranchStateAdapter({ getLocalBranches, getMergedBranches })),
    getWorktreeBranches: vi.fn(),
    getRemotes: vi.fn(),
    getGitDirSize: vi.fn(),
    deleteBranch: vi.fn(),
    pruneRemote: vi.fn(),
    garbageCollect: vi.fn(),
  };
});

const safetyMocks = vi.hoisted(() => ({
  filterSafeToDelete: vi.fn(),
  confirmAction: vi.fn(),
  dryRunWarning: vi.fn(),
}));

vi.mock("../core/git.js", () => gitMocks);
vi.mock("../core/safety.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/safety.js")>()),
  ...safetyMocks,
}));

import { cleanCommand } from "./clean.js";
import { makeConfig } from "../test-utils/config.js";
import { makeGitBranch } from "../test-utils/git-branch.js";

const baseConfig: BroomConfig = makeConfig({
  protectedBranches: ["main"],
  skipConfirmation: true,
  json: true,
});

describe("cleanCommand remote prune failures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gitMocks.getCurrentBranch.mockResolvedValue("main");
    gitMocks.getLocalBranches.mockResolvedValue([]);
    gitMocks.getMergedBranches.mockResolvedValue([]);
    gitMocks.getUpstreamSyncedBranches.mockResolvedValue({ synced: new Set(), unverified: new Set() });
    gitMocks.getWorktreeBranches.mockResolvedValue([]);
    gitMocks.getRemotes.mockResolvedValue(["origin", "backup"]);
    gitMocks.getGitDirSize.mockResolvedValue(1000);
    gitMocks.garbageCollect.mockResolvedValue(undefined);
    safetyMocks.filterSafeToDelete.mockReturnValue({ safe: [], skipped: [] });
    safetyMocks.confirmAction.mockResolvedValue(true);
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it("records the failed remote, still runs GC, and returns the result", async () => {
    gitMocks.pruneRemote.mockImplementation(async (remote: string) => {
      if (remote === "origin") throw new Error("network unreachable");
    });

    const result = await cleanCommand(baseConfig, "/repo");

    expect(result.failedRemotes).toEqual([
      { remote: "origin", error: "network unreachable" },
    ]);
    expect(result.prunedRemotes).toEqual(["backup"]);
    expect(gitMocks.garbageCollect).toHaveBeenCalledTimes(1);
    expect(result.garbageCollectionRun).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("records a GC failure without marking GC as run and sets a failing exit code", async () => {
    gitMocks.pruneRemote.mockResolvedValue(undefined);
    gitMocks.garbageCollect.mockRejectedValue(new Error("gc exploded"));

    const result = await cleanCommand(baseConfig, "/repo");

    expect(gitMocks.garbageCollect).toHaveBeenCalledTimes(1);
    expect(result.gcError).toBe("gc exploded");
    expect(result.garbageCollectionRun).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("does not prune or run GC when the user declines with zero candidates", async () => {
    safetyMocks.confirmAction.mockResolvedValue(false);

    const result = await cleanCommand(
      { ...baseConfig, json: false, skipConfirmation: false },
      "/repo",
    );

    expect(safetyMocks.confirmAction).toHaveBeenCalledTimes(1);
    expect(gitMocks.pruneRemote).not.toHaveBeenCalled();
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled();
    expect(result.garbageCollectionRun).toBe(false);
  });
});

describe("cleanCommand control characters in remote names", () => {
  const remoteName = "-bad\u001b[31mname";

  beforeEach(() => {
    vi.clearAllMocks();
    gitMocks.getCurrentBranch.mockResolvedValue("main");
    gitMocks.getLocalBranches.mockResolvedValue([]);
    gitMocks.getMergedBranches.mockResolvedValue([]);
    gitMocks.getUpstreamSyncedBranches.mockResolvedValue({ synced: new Set(), unverified: new Set() });
    gitMocks.getWorktreeBranches.mockResolvedValue([]);
    gitMocks.getRemotes.mockResolvedValue([remoteName]);
    gitMocks.getGitDirSize.mockResolvedValue(1000);
    gitMocks.garbageCollect.mockResolvedValue(undefined);
    gitMocks.pruneRemote.mockImplementation(async (remote: string) => {
      throw new Error(`unsafe remote name "${remote}"`);
    });
    safetyMocks.filterSafeToDelete.mockReturnValue({ safe: [], skipped: [] });
    safetyMocks.confirmAction.mockResolvedValue(true);
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it("keeps the raw remote name and error in JSON results", async () => {
    const result = await cleanCommand(baseConfig, "/repo");

    expect(result.failedRemotes).toEqual([
      { remote: remoteName, error: `unsafe remote name "${remoteName}"` },
    ]);
  });

  it("escapes control characters in human-readable prune failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cleanCommand({ ...baseConfig, json: false }, "/repo");
      const output = [...errorSpy.mock.calls, ...logSpy.mock.calls]
        .map((args) => args.join(" "))
        .join("\n");
      expect(output).toContain("Failed to prune remote -bad\\u001b[31mname");
      expect(output).not.toContain("\u001b");
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("escapes control characters in the dry-run prune message", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cleanCommand({ ...baseConfig, json: false, dryRun: true }, "/repo");
      const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(output).toContain("[dry-run] Would prune remote: -bad\\u001b[31mname");
      expect(output).not.toContain("\u001b");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("escapes control characters in the successful prune message", async () => {
    gitMocks.pruneRemote.mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cleanCommand({ ...baseConfig, json: false }, "/repo");
      const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(output).toContain("Pruned remote: -bad\\u001b[31mname");
      expect(output).not.toContain("\u001b");
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("cleanCommand dry-run human output", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gitMocks.getCurrentBranch.mockResolvedValue("main");
    gitMocks.getLocalBranches.mockResolvedValue([]);
    gitMocks.getMergedBranches.mockResolvedValue([]);
    gitMocks.getUpstreamSyncedBranches.mockResolvedValue({ synced: new Set(), unverified: new Set() });
    gitMocks.getWorktreeBranches.mockResolvedValue([]);
    gitMocks.getRemotes.mockResolvedValue(["origin"]);
    gitMocks.getGitDirSize.mockResolvedValue(1000);
    safetyMocks.filterSafeToDelete.mockReturnValue({ safe: [], skipped: [] });
    process.exitCode = undefined;
  });

  it("does not print a success summary when nothing was changed", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await cleanCommand({ ...baseConfig, json: false, dryRun: true }, "/repo");
      const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(output).not.toContain("Cleaned");
      expect(output).toContain("[dry-run] Would clean 0 branches, prune 1 remote (no changes made)");
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("cleanCommand unmerged stale branches", () => {
  const branch = (name: string) =>
    makeGitBranch({
      name,
      lastCommitDate: new Date(0),
      lastCommitSubject: "work",
      tipSha: `${name}-sha`,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    gitMocks.getCurrentBranch.mockResolvedValue("main");
    gitMocks.getMergedBranches.mockResolvedValue(["feature/merged"]);
    gitMocks.getLocalBranches.mockResolvedValue([
      branch("main"),
      branch("feature/merged"),
      branch("feature/unmerged"),
      branch("feature/pushed"),
    ]);
    gitMocks.getUpstreamSyncedBranches.mockResolvedValue({ synced: new Set(["feature/pushed"]), unverified: new Set() });
    gitMocks.getWorktreeBranches.mockResolvedValue([]);
    gitMocks.getRemotes.mockResolvedValue([]);
    gitMocks.getGitDirSize.mockResolvedValue(1000);
    gitMocks.deleteBranch.mockResolvedValue(undefined);
    gitMocks.garbageCollect.mockResolvedValue(undefined);
    safetyMocks.filterSafeToDelete.mockImplementation((branches: { name: string }[]) => ({
      safe: branches,
      skipped: [],
    }));
    safetyMocks.confirmAction.mockResolvedValue(true);
    process.exitCode = undefined;
  });

  it("never deletes stale branches with unique unpushed commits and skips GC pruning", async () => {
    const result = await cleanCommand(baseConfig, "/repo");

    expect(gitMocks.deleteBranch.mock.calls.map(([name]) => name)).toEqual([
      "feature/merged",
      "feature/pushed",
    ]);
    expect(result.skippedBranches).toContain("feature/unmerged (unmerged)");
    expect(gitMocks.garbageCollect).toHaveBeenCalledWith(false, "/repo", { pruneNow: false });
  });

  it("reports dry-run branches whose remote tip could not be verified locally", async () => {
    gitMocks.getUpstreamSyncedBranches.mockResolvedValue({
      synced: new Set(["feature/pushed"]),
      unverified: new Set(["feature/unmerged"]),
    });

    const result = await cleanCommand({ ...baseConfig, dryRun: true }, "/repo");

    expect(result.skippedBranches).toContain("feature/unmerged (unverified remote tip)");
    expect(result.skippedBranches).not.toContain("feature/unmerged (unmerged)");
    expect(gitMocks.deleteBranch).not.toHaveBeenCalled();
  });

  it("deletes each branch against its planned tip SHA", async () => {
    await cleanCommand(baseConfig, "/repo");

    expect(gitMocks.deleteBranch.mock.calls).toEqual([
      ["feature/merged", "feature/merged-sha", "/repo"],
      ["feature/pushed", "feature/pushed-sha", "/repo"],
    ]);
  });

  const fetchingCalls = () =>
    gitMocks.getUpstreamSyncedBranches.mock.calls.filter(([, opts]) => opts?.allowFetch !== false);

  it("does not fetch when the user declines the confirmation", async () => {
    safetyMocks.confirmAction.mockResolvedValue(false);

    await cleanCommand({ ...baseConfig, json: false, skipConfirmation: false }, "/repo");

    expect(fetchingCalls()).toHaveLength(0);
    expect(gitMocks.deleteBranch).not.toHaveBeenCalled();
  });

  it("does not fetch when JSON output refuses a mutating run without --yes", async () => {
    await cleanCommand({ ...baseConfig, json: true, skipConfirmation: false }, "/repo");

    expect(fetchingCalls()).toHaveLength(0);
    expect(gitMocks.deleteBranch).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("fetches only after confirmation and before deleting", async () => {
    await cleanCommand({ ...baseConfig, json: false, skipConfirmation: false }, "/repo");

    expect(fetchingCalls()).toHaveLength(1);
    const fetchIndex = gitMocks.getUpstreamSyncedBranches.mock.calls.findIndex(
      ([, opts]) => opts?.allowFetch === true,
    );
    const fetchOrder = gitMocks.getUpstreamSyncedBranches.mock.invocationCallOrder[fetchIndex];
    expect(safetyMocks.confirmAction.mock.invocationCallOrder[0]).toBeLessThan(fetchOrder);
    expect(fetchOrder).toBeLessThan(gitMocks.deleteBranch.mock.invocationCallOrder[0]);
  });

  it("does not delete branches that become synced only after the post-confirmation fetch", async () => {
    gitMocks.getUpstreamSyncedBranches.mockImplementation(async (_cwd, opts) =>
      opts?.allowFetch === true
        ? { synced: new Set(["feature/pushed", "feature/unmerged"]), unverified: new Set() }
        : { synced: new Set(["feature/pushed"]), unverified: new Set() },
    );

    const result = await cleanCommand({ ...baseConfig, json: false, skipConfirmation: false }, "/repo");

    expect(gitMocks.deleteBranch.mock.calls.map(([name]) => name)).toEqual([
      "feature/merged",
      "feature/pushed",
    ]);
    expect(result.skippedBranches).toContain("feature/unmerged (not in confirmed plan)");
  });
});
