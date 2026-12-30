import type { BroomConfig } from "../types/index.js";
import {
  applyHookPlan,
  getBranchNamingWarnings,
  HookInstallError,
  isHookName,
  planHookInstall,
  type HookCheckResult,
  type HookName,
} from "../core/hooks.js";
import { getCurrentBranch } from "../core/git.js";
import {
  confirmAction,
  dryRunWarning,
  requireYesForJsonMutation,
} from "../core/safety.js";
import { logger, humanLog, reportCommandFailure } from "../utils/logger.js";
import { errorMessage } from "../utils/errors.js";

export async function hooksInstallCommand(
  config: BroomConfig,
  cwd?: string,
): Promise<void> {
  try {
    await runHooksInstall(config, cwd);
  } catch (error: unknown) {
    const message = errorMessage(error);
    const partial = error instanceof HookInstallError && !error.rolledBack;
    reportCommandFailure(
      config.json,
      message,
      partial ? { partial: true } : { applied: false },
    );
  }
}

async function runHooksInstall(config: BroomConfig, cwd?: string): Promise<void> {
  const plan = await planHookInstall(cwd);

  if (config.json) {
    if (plan.installed.length === 0 || config.dryRun) {
      logger.json({ ...plan, applied: false });
      return;
    }
    if (!requireYesForJsonMutation(config, "hook installation", plan)) return;
    logger.json({ ...applyHookPlan(plan), applied: true });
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

  const result = applyHookPlan(plan);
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

function resolveHookName(value: string, config: BroomConfig): HookName {
  if (isHookName(value)) {
    return value;
  }
  humanLog(config).warn(`Unknown hook name "${value}", falling back to "pre-commit"`);
  return "pre-commit";
}

async function readHookBranch(config: BroomConfig, cwd?: string): Promise<string | null> {
  try {
    return await getCurrentBranch(cwd);
  } catch (error) {
    humanLog(config).warn(
      `Could not read the current branch: ${errorMessage(error)}`,
    );
    return null;
  }
}

export async function hooksCheckCommand(
  config: BroomConfig,
  options: { hook: string; force?: boolean; hookArgs?: string[] },
  cwd?: string,
): Promise<HookCheckResult> {
  const hook = resolveHookName(options.hook, config);
  const branch = await readHookBranch(config, cwd);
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
