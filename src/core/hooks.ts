import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import type { BranchNamingConfig, BroomConfig } from "../types/index.js";
import { DEFAULT_BRANCH_NAMING, isSafeTicketPattern } from "./config.js";
import { getGitPath } from "./git.js";
import { isProtectedBranch } from "./safety.js";
import { pathEntryExists } from "../utils/fs.js";
import { matchesGlob } from "../utils/glob.js";

export const HOOK_MARKER = "# git-broom managed hook";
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

export interface HookCheckResult {
  hook: HookName;
  branch: string | null;
  warnings: BranchNamingWarning[];
  bypassed: boolean;
}

function compileTicketPattern(pattern: string): RegExp | null {
  if (!isSafeTicketPattern(pattern)) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function getBranchNamingReasons(
  branch: string,
  rules: BranchNamingConfig,
): string[] {
  const reasons: string[] = [];

  if (rules.requirePrefix) {
    const prefix = branch.split("/")[0];
    if (!rules.allowedPrefixes.includes(prefix)) {
      reasons.push(
        `missing a recognized prefix (${rules.allowedPrefixes.join(", ")})`,
      );
    }
  }

  if (rules.requireTicket) {
    const ticketRegex = compileTicketPattern(rules.ticketPattern);
    if (!ticketRegex) {
      reasons.push("uses an invalid or unsafe ticket pattern in .gitbroomrc");
    } else if (!ticketRegex.test(branch)) {
      reasons.push(`missing a ticket number matching ${rules.ticketPattern}`);
    }
  }

  return reasons;
}

export function getBranchNamingWarnings(
  branch: string | null,
  config: BroomConfig,
): BranchNamingWarning[] {
  if (!branch || isProtectedBranch(branch, config)) return [];
  const rules = config.branchNaming ?? DEFAULT_BRANCH_NAMING;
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
    "#!/bin/sh",
    HOOK_MARKER,
    `if [ -f "$0${BACKUP_SUFFIX}" ] && [ -x "$0${BACKUP_SUFFIX}" ]; then`,
    `  "$0${BACKUP_SUFFIX}" "$@"`,
    "  status=$?",
    '  if [ "$status" -ne 0 ]; then exit "$status"; fi',
    "fi",
    'if [ "${GIT_BROOM_FORCE:-}" = "1" ]; then',
    `  git-broom hooks check --hook ${hook} --force "$@"`,
    "else",
    `  git-broom hooks check --hook ${hook} "$@"`,
    "fi",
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

// Uses lstat so dangling symlinks count as existing entries and are backed up, not followed.
function isManagedHook(hookPath: string): boolean {
  const stats = lstatSync(hookPath);
  return stats.isFile() && readFileSync(hookPath, "utf8").includes(HOOK_MARKER);
}

export async function installHooks(
  cwd?: string,
  options: { dryRun?: boolean } = {},
): Promise<HookInstallResult> {
  const hooksDirectory = await getGitPath("hooks", cwd);

  const installed: HookName[] = [];
  const alreadyInstalled: HookName[] = [];
  const conflicts: string[] = [];

  // Preflight every hook before touching the filesystem so a conflict cannot leave a partial install.
  for (const hook of HOOK_NAMES) {
    const hookPath = hookPathFor(hooksDirectory, hook);
    if (!pathEntryExists(hookPath)) {
      installed.push(hook);
    } else if (isManagedHook(hookPath)) {
      alreadyInstalled.push(hook);
    } else {
      const backupPath = `${hookPath}${BACKUP_SUFFIX}`;
      if (pathEntryExists(backupPath)) {
        conflicts.push(`${hookPath} (backup already exists at ${backupPath})`);
      }
      installed.push(hook);
    }
  }

  if (conflicts.length > 0) {
    throw new Error(
      `Refusing to overwrite existing hooks; no hooks were changed:\n  ${conflicts.join("\n  ")}`,
    );
  }

  if (options.dryRun) {
    return { hooksDirectory, installed, alreadyInstalled };
  }

  mkdirSync(hooksDirectory, { recursive: true });
  const applied: { hookPath: string; backedUp: boolean }[] = [];
  try {
    for (const hook of installed) {
      const hookPath = hookPathFor(hooksDirectory, hook);
      const backedUp = pathEntryExists(hookPath);
      if (backedUp) {
        renameSync(hookPath, `${hookPath}${BACKUP_SUFFIX}`);
      }
      applied.push({ hookPath, backedUp });
      writeFileSync(hookPath, renderHookScript(hook), {
        encoding: "utf8",
        mode: 0o755,
      });
    }
  } catch (error: unknown) {
    rollbackHookInstall(applied);
    throw error;
  }

  return { hooksDirectory, installed, alreadyInstalled };
}

// Best-effort: restores hooks changed before a failed install so no partial state is left behind.
function rollbackHookInstall(applied: { hookPath: string; backedUp: boolean }[]): void {
  for (const { hookPath, backedUp } of applied.reverse()) {
    try {
      unlinkSync(hookPath);
    } catch {
      // The hook was never written; nothing to remove.
    }
    if (backedUp) {
      try {
        renameSync(`${hookPath}${BACKUP_SUFFIX}`, hookPath);
      } catch {
        // Leave the backup in place so the user can restore it manually.
      }
    }
  }
}

export function isHookName(value: string): value is HookName {
  return (HOOK_NAMES as readonly string[]).includes(value);
}
