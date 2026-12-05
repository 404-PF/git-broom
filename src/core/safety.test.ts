import { describe, expect, it } from "vitest";
import type { BroomConfig } from "../types/index.js";
import { isProtectedBranch } from "./safety.js";

function configWithProtectedPattern(pattern: string): BroomConfig {
  return { protectedBranches: [pattern] } as BroomConfig;
}

describe("isProtectedBranch", () => {
  it("escapes every regex metacharacter except the wildcard", () => {
    const metacharacters = [
      ".",
      "+",
      "?",
      "[",
      "]",
      "(",
      ")",
      "{",
      "}",
      "|",
      "^",
      "$",
      "\\",
    ];

    for (const character of metacharacters) {
      const pattern = `release${character}suffix*`;
      const literalBranch = `release${character}suffix/hotfix`;
      const lookalike = "releaseXsuffix/hotfix";
      const config = configWithProtectedPattern(pattern);

      expect(
        isProtectedBranch(literalBranch, config),
        `literal ${character}`,
      ).toBe(true);
      expect(
        isProtectedBranch(lookalike, config),
        `lookalike for ${character}`,
      ).toBe(false);
    }
  });

  it("does not let dots in release patterns match arbitrary characters", () => {
    const config = configWithProtectedPattern("release-1.*");

    expect(isProtectedBranch("release-1.0", config)).toBe(true);
    expect(isProtectedBranch("release-1.12", config)).toBe(true);
    expect(isProtectedBranch("release-1X0", config)).toBe(false);
    expect(isProtectedBranch("release-1-0", config)).toBe(false);
  });
});
