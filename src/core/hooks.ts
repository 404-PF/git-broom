import { createHash, randomUUID } from "crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import type { BranchNamingConfig, BroomConfig } from "../types/index.js";
import { isSafeTicketPattern } from "./ticket-pattern.js";
import { getGitPath } from "./git.js";
import { escapeControlChars } from "../utils/text.js";
import { isProtectedBranch } from "./safety.js";
import { pathEntryExists } from "../utils/fs.js";
import { errorMessage } from "../utils/errors.js";
import { matchesGlob } from "../utils/glob.js";

export const HOOK_MARKER = "# git-broom managed hook";
const MANAGED_HOOK_LINES = ["#!/bin/sh", HOOK_MARKER];
const MANAGED_HOOK_HEADER = `${MANAGED_HOOK_LINES.join("\n")}\n`;
const BACKUP_SUFFIX = ".git-broom-backup";
export const HOOK_NAMES = ["post-checkout", "pre-commit", "pre-push"] as const;
export type HookName = (typeof HOOK_NAMES)[number];

export interface BranchNamingWarning {
  branch: string;
  reasons: string[];
}

export interface HookInstallResult {
  hooksDirectory: string;
  installed: HookName[];
  alreadyInstalled: HookName[];
}

// rolledBack is false when hooks may still be partially changed after a failed install.
export class HookInstallError extends Error {
  constructor(
    message: string,
    readonly rolledBack: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "HookInstallError";
  }
}

export interface HookCheckResult {
  hook: HookName;
  branch: string | null;
  warnings: BranchNamingWarning[];
  bypassed: boolean;
}

function compileTicketPattern(pattern: string): RegExp | null {
  return isSafeTicketPattern(pattern) ? new RegExp(pattern) : null;
}

function getBranchNamingReasons(
  branch: string,
  rules: BranchNamingConfig,
): string[] {
  const reasons: string[] = [];

  if (rules.requirePrefix) {
    const slash = branch.indexOf("/");
    const prefix = slash === -1 ? undefined : branch.slice(0, slash);
    if (prefix === undefined || !rules.allowedPrefixes.includes(prefix)) {
      const prefixes = rules.allowedPrefixes.map(escapeControlChars).join(", ");
      reasons.push(`missing a recognized prefix (${prefixes})`);
    }
  }

  if (rules.requireTicket) {
    const ticketRegex = compileTicketPattern(rules.ticketPattern);
    if (!ticketRegex) {
      reasons.push("uses an invalid or unsafe ticket pattern in .gitbroomrc");
    } else if (!ticketRegex.test(branch)) {
      reasons.push(
        `missing a ticket number matching ${escapeControlChars(rules.ticketPattern)}`,
      );
    }
  }

  return reasons;
}

export function getBranchNamingWarnings(
  branch: string | null,
  config: BroomConfig,
): BranchNamingWarning[] {
  if (!branch || isProtectedBranch(branch, config)) return [];
  const rules = config.branchNaming;
  if (rules.ignorePatterns.some((pattern) => matchesGlob(branch, pattern, { singleCharWildcard: true }))) {
    return [];
  }

  const reasons = getBranchNamingReasons(branch, rules);
  return reasons.length > 0 ? [{ branch, reasons }] : [];
}

// Git always invokes hooks via /bin/sh; this is a Git constraint, not a choice.
function renderHookScript(hook: HookName): string {
  // hook is a HOOK_NAMES enum literal — safe to interpolate without shell quoting
  return [
    ...MANAGED_HOOK_LINES,
    `if [ -f "$0${BACKUP_SUFFIX}" ] && [ -x "$0${BACKUP_SUFFIX}" ]; then`,
    `  "$0${BACKUP_SUFFIX}" "$@"`,
    "  status=$?",
    '  if [ "$status" -ne 0 ]; then exit "$status"; fi',
    "fi",
    'force_flag=""',
    'if [ "${GIT_BROOM_FORCE:-}" = "1" ]; then force_flag=" --force"; fi',
    `git-broom hooks check --hook ${hook}$force_flag "$@"`,
    "status=$?",
    'if [ "$status" -ne 0 ]; then',
    `  echo "Warning: git-broom hooks check failed for ${hook}; continuing." >&2`,
    "  exit 0",
    "fi",
    "",
  ].join("\n");
}

function hookPathFor(hooksDirectory: string, hook: HookName): string {
  return join(hooksDirectory, hook);
}

function backupPathFor(hookPath: string): string {
  return `${hookPath}${BACKUP_SUFFIX}`;
}

interface HookEntryInspection {
  state: "missing" | "managed" | "foreign";
  fingerprint: string;
}

// Uses lstat so dangling symlinks count as existing entries and are never followed or treated as managed.
// Each entry is stat'd and (for regular files) read exactly once. The fingerprint identifies the
// contents (or symlink target) so a swapped foreign hook is detected as a change.
function inspectHookEntry(hookPath: string): HookEntryInspection {
  let stats;
  try {
    stats = lstatSync(hookPath);
  } catch {
    return { state: "missing", fingerprint: "none" };
  }
  if (stats.isSymbolicLink()) {
    return { state: "foreign", fingerprint: `link:${readlinkSync(hookPath)}` };
  }
  if (stats.isFile()) {
    const content = readFileSync(hookPath);
    const text = content.toString("utf8").replace(/\r\n/g, "\n");
    const state = text.startsWith(MANAGED_HOOK_HEADER) ? "managed" : "foreign";
    return {
      state,
      fingerprint: `file:${createHash("sha256").update(content).digest("hex")}`,
    };
  }
  return { state: "foreign", fingerprint: "other" };
}

// Preflight every hook before touching the filesystem so a conflict cannot leave a partial install.
// The signature captures each hook's state so a plan can detect changes made after it was shown.
function inspectHooks(hooksDirectory: string): { plan: HookInstallResult; signature: string } {
  const installed: HookName[] = [];
  const alreadyInstalled: HookName[] = [];
  const conflicts: string[] = [];
  const states: string[] = [];

  for (const hook of HOOK_NAMES) {
    const hookPath = hookPathFor(hooksDirectory, hook);
    const backupPath = backupPathFor(hookPath);
    const hasBackup = pathEntryExists(backupPath);
    const { state, fingerprint } = inspectHookEntry(hookPath);
    const fingerprintDigest = createHash("sha256").update(fingerprint).digest("hex");
    states.push(`${hook}:${state}:${fingerprintDigest}:${hasBackup ? "backup" : "no-backup"}`);

    if (state === "managed") {
      alreadyInstalled.push(hook);
      continue;
    }
    // A leftover backup would be executed by the new wrapper, so it must be refused even when the hook is missing.
    if (hasBackup) {
      conflicts.push(`${hookPath} (backup already exists at ${backupPath})`);
    }
    installed.push(hook);
  }

  if (conflicts.length > 0) {
    throw new Error(
      `Refusing to overwrite existing hooks; no hooks were changed:\n  ${conflicts.join("\n  ")}`,
    );
  }

  return {
    plan: { hooksDirectory, installed, alreadyInstalled },
    signature: states.join("|"),
  };
}

const planSignatures = new WeakMap<HookInstallResult, string>();

// Returns false only when the file exists but cannot be removed (e.g. it is a directory).
function removeIfPresent(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

// Portable no-clobber rename without hard links (unsupported on some volumes, e.g. FAT/exFAT).
// An exclusive create claims `to` atomically, failing with EEXIST if it is taken; the rename then replaces our own placeholder.
function renameNoClobber(from: string, to: string): void {
  writeFileSync(to, "", { flag: "wx" });
  try {
    renameSync(from, to);
  } catch (error: unknown) {
    rmSync(to, { force: true });
    throw error;
  }
}

// Writes the hook via an operation-owned temp file so hookPath never holds a partial script.
function writeHookNoClobber(hookPath: string, content: string): void {
  const tempPath = `${hookPath}.git-broom-tmp-${randomUUID()}`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o755, flag: "wx" });
    renameNoClobber(tempPath, hookPath);
  } finally {
    // Removes the temp file only if the rename did not move it; git never runs a leftover temp file.
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignored: see above.
    }
  }
}

function applyHookInstall(hooksDirectory: string, installed: HookName[]): void {
  mkdirSync(hooksDirectory, { recursive: true });
  const applied: { hookPath: string; backedUp: boolean }[] = [];
  // Set only while an original hook has been moved aside and must be restored on failure.
  let pendingPath: string | undefined;
  try {
    for (const hook of installed) {
      const hookPath = hookPathFor(hooksDirectory, hook);
      const backedUp = pathEntryExists(hookPath);
      if (backedUp) {
        // renameNoClobber fails with EEXIST if a backup appeared after preflight.
        renameNoClobber(hookPath, backupPathFor(hookPath));
        // Recorded right after the move so any later failure is reported with the backup.
        pendingPath = hookPath;
      }
      writeHookNoClobber(hookPath, renderHookScript(hook));
      applied.push({ hookPath, backedUp });
      pendingPath = undefined;
    }
  } catch (error: unknown) {
    const pendingRestored = pendingPath === undefined || restoreBackupNoClobber(pendingPath);
    const rolledBack = rollbackHookInstall(applied) && pendingRestored;
    const backups = [
      ...(pendingPath !== undefined && !pendingRestored ? [backupPathFor(pendingPath)] : []),
      ...applied
        .filter((entry) => entry.backedUp)
        .reverse()
        .map((entry) => backupPathFor(entry.hookPath)),
    ];
    throw buildInstallFailure(error, rolledBack, backups);
  }
}

function buildInstallFailure(
  error: unknown,
  rolledBack: boolean,
  backups: string[],
): HookInstallError {
  const message = rolledBack
    ? errorMessage(error)
    : `${errorMessage(error)}; hooks may be partially installed. Restore manually from backups if needed:\n  ${backups.join("\n  ")}`;
  return new HookInstallError(message, rolledBack, { cause: error });
}

// Re-runs the preflight and aborts before any write if hooks changed since the confirmed plan was made.
export function applyHookPlan(plan: HookInstallResult): HookInstallResult {
  const { plan: fresh, signature } = inspectHooks(plan.hooksDirectory);
  if (planSignatures.get(plan) !== signature) {
    throw new Error(
      "Hooks changed since they were planned; no hooks were changed. Re-run hook installation to review the current plan.",
    );
  }
  applyHookInstall(fresh.hooksDirectory, fresh.installed);
  return fresh;
}

export async function planHookInstall(cwd?: string): Promise<HookInstallResult> {
  const hooksDirectory = await getGitPath("hooks", cwd);
  const { plan, signature } = inspectHooks(hooksDirectory);
  planSignatures.set(plan, signature);
  return plan;
}

// Restores a moved-aside hook without overwriting whatever now occupies its path. Returns false if it could not.
function restoreBackupNoClobber(hookPath: string): boolean {
  try {
    renameNoClobber(backupPathFor(hookPath), hookPath);
  } catch {
    return false;
  }
  return true;
}

// Best-effort: restores hooks changed before a failed install. Returns false if any step failed.
function rollbackHookInstall(applied: { hookPath: string; backedUp: boolean }[]): boolean {
  let restored = true;
  for (const { hookPath, backedUp } of [...applied].reverse()) {
    if (!removeIfPresent(hookPath)) restored = false;
    if (backedUp) {
      try {
        renameSync(backupPathFor(hookPath), hookPath);
      } catch {
        // Leave the backup in place so the user can restore it manually.
        restored = false;
      }
    }
  }
  return restored;
}

export function isHookName(value: string): value is HookName {
  return (HOOK_NAMES as readonly string[]).includes(value);
}
