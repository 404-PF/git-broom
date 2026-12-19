import type { BroomConfig } from "../types/index.js";
import {
  getBranchNamingWarnings,
  HookInstallError,
  installHooks,
  isHookName,
  type HookCheckResult,
  type HookName,
} from "../core/hooks.js";
import { getCurrentBranch } from "../core/git.js";
import {
  confirmAction,
  dryRunWarning,
  requireYesForJsonMutation,
} from "../core/safety.js";
import { logger, humanLog } from "../utils/logger.js";
import { errorMessage } from "../utils/errors.js";

export async function hooksInstallCommand(
  config: BroomConfig,
  cwd?: string,
): Promise<void> {
  try {
    await runHooksInstall(config, cwd);
  } catch (error: unknown) {
    const message = errorMessage(error);
    if (config.json) {
      const partial = error instanceof HookInstallError && !error.rolledBack;
      logger.json(
        partial
          ? { error: message, partial: true }
          : { error: message, applied: false },
      );
    } else {
      logger.error(message);
    }
    process.exitCode = 1;
  }
}

async function runHooksInstall(config: BroomConfig, cwd?: string): Promise<void> {
  const plan = await installHooks(cwd, { dryRun: true });

  if (config.json) {
    if (plan.installed.length === 0 || config.dryRun) {
      logger.json({ ...plan, applied: false });
      return;
    }
    if (!requireYesForJsonMutation(config, "hook installation", plan)) return;
    logger.json({ ...(await installHooks(cwd)), applied: true });
    return;
  }

  if (plan.installed.length === 0) {
    logger.success(`Git hooks already installed in ${plan.hooksDirectory}`);
    return;
  }

  const summary = `Will install ${plan.installed.join(", ")} in ${plan.hooksDirectory}`;
  if (config.dryRun) {
    logger.info(summary);
    dryRunWarning();
    return;
  }

  if (!(await confirmAction(summary, config.skipConfirmation))) {
    logger.info("Hook installation cancelled.");
    return;
  }

  const result = await installHooks(cwd);
  logger.success(`Git hooks installed in ${result.hooksDirectory}`);
  logger.info(`Installed: ${result.installed.join(", ")}`);
  if (result.alreadyInstalled.length > 0) {
    logger.info(`Already installed: ${result.alreadyInstalled.join(", ")}`);
  }
}

// Git passes "1" as the last post-checkout argument for branch checkouts (0 for file checkouts).
function isBranchCheckoutEvent(hook: HookName, hookArgs?: string[]): boolean {
  return (
    hook !== "post-checkout" ||
    !hookArgs ||
    hookArgs.length === 0 ||
    hookArgs.at(-1) === "1"
  );
}

export async function hooksCheckCommand(
  config: BroomConfig,
  options: { hook: string; force?: boolean; hookArgs?: string[] },
  cwd?: string,
): Promise<HookCheckResult> {
  let hook: HookName;
  if (isHookName(options.hook)) {
    hook = options.hook;
  } else {
    humanLog(config).warn(`Unknown hook name "${options.hook}", falling back to "pre-commit"`);
    hook = "pre-commit";
  }
  let branch: string | null;
  try {
    branch = await getCurrentBranch(cwd);
  } catch (error) {
    humanLog(config).warn(
      `Could not read the current branch: ${error instanceof Error ? error.message : String(error)}`,
    );
    branch = null;
  }
  const warnings =
    options.force || !isBranchCheckoutEvent(hook, options.hookArgs)
      ? []
      : getBranchNamingWarnings(branch, config);
  const result: HookCheckResult = {
    hook,
    branch,
    warnings,
    bypassed: Boolean(options.force),
  };

  if (config.json) {
    logger.json(result);
    return result;
  }

  for (const warning of warnings) {
    logger.warn(
      `Branch "${warning.branch}" may become stale: ${warning.reasons.join("; ")}. ` +
        "Use --force or Git --no-verify to bypass this warning.",
    );
  }

  return result;
}
