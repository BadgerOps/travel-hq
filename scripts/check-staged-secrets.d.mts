export interface SecretViolation {
  file: string;
  line: number;
  rule: string;
}

export interface GitCheckOptions {
  cwd?: string;
}

export interface ParsedRangeSpec {
  base: string;
  head: string;
  separator: ".." | "...";
}

export interface ResolvedRange {
  range: string;
  base: string;
  head: string;
  fallback: "head-parent" | "empty-tree" | null;
}

export interface ParsedCliArgs {
  mode: "staged" | "range";
  range: string | null;
}

export function isAllowlistedEmail(email: string): boolean;
export function isEmailAllowlistedPath(filePath: string): boolean;
export function checkForbiddenPaths(stagedPaths: string[]): SecretViolation[];
export function scanStagedDiff(diffText: string): SecretViolation[];
export function parseRangeSpec(rangeSpec: string): ParsedRangeSpec;
export function resolveEffectiveRange(
  rangeSpec: string,
  options?: GitCheckOptions,
): ResolvedRange;
export function runRangeSecretCheck(
  rangeSpec: string,
  options?: GitCheckOptions,
): SecretViolation[];
export function runStagedSecretCheck(
  options?: GitCheckOptions,
): SecretViolation[];
export function parseCliArgs(
  argv: string[],
  env?: NodeJS.ProcessEnv,
): ParsedCliArgs;
