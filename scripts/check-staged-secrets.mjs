#!/usr/bin/env node
/**
 * Staged-diff secret and sensitive-file checker for Travel HQ.
 *
 * Inspects git staged files and added diff lines to block accidental commits
 * of local secret files, private keys, encryption keys, Cloudflare tokens,
 * Access AUDs, and real (non-example) email addresses in this public repo.
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FORBIDDEN_PATH_RULES = [
  {
    name: "forbidden local secrets file (.dev.vars)",
    pattern: /(^|\/)\.dev\.vars($|\.)/,
  },
  {
    name: "forbidden secrets directory (.dev-secrets/)",
    pattern: /(^|\/)\.dev-secrets(\/|$)/,
  },
];

const SKIP_CONTENT_FILES = new Set(["package-lock.json", "flake.lock"]);

const ALLOWLISTED_EMAIL_PATH_PREFIXES = ["tests/fixtures/"];

const ALLOWLISTED_EMAIL_EXACT = new Set([
  "hello@thetravelhq.app",
  "invites@thetravelhq.app",
  "noreply@anthropic.com",
  "noreply@github.com",
]);

const ALLOWLISTED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.edu",
  "example.test",
  "example.foo",
  "example.invalid",
  "local",
  "localhost",
  "test",
  "invalid",
]);

const ALLOWLISTED_EMAIL_DOMAIN_SUFFIXES = [
  ".example",
  ".example.com",
  ".example.org",
  ".example.net",
  ".example.test",
  ".example.foo",
  ".invalid",
  ".test",
  ".local",
  ".localhost",
  ".lan",
  ".noreply.github.com",
];

// Construct patterns without embedding literal secret headers/tokens in source.
const SECRET_LINE_RULES = [
  {
    name: "private key header",
    pattern: new RegExp(
      "-----BEGIN " +
        "(?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?" +
        "PRIVATE KEY-----",
    ),
  },
  {
    name: "ENCRYPTION_KEY assignment",
    pattern: new RegExp("\\bENCRYPTION_KEY\\s*=(?!\\s*[$<])"),
  },
  {
    name: "Cloudflare API token or key assignment",
    pattern: new RegExp(
      "\\bCLOUDFLARE_API_(?:TOKEN|KEY)\\s*[:=]\\s*[\"']?(?!\\$\\{\\{)(?!\\$\\{)(?!<)[A-Za-z0-9_.-]{8,}",
    ),
  },
  {
    name: "Cloudflare API token literal",
    pattern: new RegExp(
      "\\b(?:(?:cfut|cfat)_[A-Za-z0-9_-]{20,}|v1\\.0-[A-Za-z0-9_-]{20,})\\b",
    ),
  },
  {
    name: "Cloudflare Access AUD assignment",
    pattern: new RegExp(
      "\\bCF_ACCESS_AUD\\s*[:=]\\s*[\"']?(?!\\$\\{\\{)(?!\\$\\{)(?!<)(?!your[-_])(?!example)[A-Za-z0-9_-]{16,}",
      "i",
    ),
  },
];

const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-/])([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

export function isAllowlistedEmail(email) {
  const normalized = email.toLowerCase();
  if (ALLOWLISTED_EMAIL_EXACT.has(normalized)) return true;
  const atIndex = normalized.lastIndexOf("@");
  if (atIndex === -1) return true;
  const domain = normalized.slice(atIndex + 1);
  if (ALLOWLISTED_EMAIL_DOMAINS.has(domain)) return true;
  return ALLOWLISTED_EMAIL_DOMAIN_SUFFIXES.some((suffix) =>
    domain.endsWith(suffix),
  );
}

export function isEmailAllowlistedPath(filePath) {
  return ALLOWLISTED_EMAIL_PATH_PREFIXES.some((prefix) =>
    filePath.startsWith(prefix),
  );
}

export function checkForbiddenPaths(stagedPaths) {
  const violations = [];
  for (const filePath of stagedPaths) {
    for (const rule of FORBIDDEN_PATH_RULES) {
      if (rule.pattern.test(filePath)) {
        violations.push({
          file: filePath,
          line: 0,
          rule: rule.name,
        });
      }
    }
  }
  return violations;
}

export function scanStagedDiff(diffText) {
  const violations = [];
  let currentFile = null;
  let currentLine = 0;

  for (const rawLine of diffText.split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice("+++ b/".length);
      currentLine = 0;
      continue;
    }
    if (rawLine.startsWith("+++ /dev/null")) {
      currentFile = null;
      currentLine = 0;
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const match = /\+(\d+)/.exec(rawLine);
      currentLine = match ? Number.parseInt(match[1], 10) : 0;
      continue;
    }
    if (!currentFile || SKIP_CONTENT_FILES.has(currentFile)) {
      continue;
    }
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++")) {
      continue;
    }

    const lineNumber = currentLine;
    currentLine += 1;
    const content = rawLine.slice(1);

    for (const rule of SECRET_LINE_RULES) {
      if (rule.pattern.test(content)) {
        violations.push({
          file: currentFile,
          line: lineNumber,
          rule: rule.name,
        });
      }
    }

    if (!isEmailAllowlistedPath(currentFile)) {
      EMAIL_PATTERN.lastIndex = 0;
      let match;
      while ((match = EMAIL_PATTERN.exec(content)) !== null) {
        const email = match[1];
        if (!isAllowlistedEmail(email)) {
          violations.push({
            file: currentFile,
            line: lineNumber,
            rule: `non-example email address (${email})`,
          });
        }
      }
    }
  }

  return violations;
}

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DEFAULT_CI_RANGE = "origin/master...HEAD";
const ALL_ZERO_SHA = /^0+$/;

function runGit(args, options = {}) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: options.cwd,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
}

function canResolveCommit(ref, options = {}) {
  if (!ref) return false;
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", `${ref}^{commit}`], {
      cwd: options.cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function hasMergeHead(options = {}) {
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
      cwd: options.cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function getStagedPaths(baseRef, options = {}) {
  const args = ["diff", "--cached", "--name-only", "--diff-filter=ACMR"];
  if (baseRef) {
    args.push(baseRef);
  }
  return runGit(args, options)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function getTrackedPaths(options = {}) {
  return runGit(["ls-files"], options)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function getRangePaths(effectiveRange, options = {}) {
  return runGit(
    ["diff", "--name-only", "--diff-filter=ACMR", effectiveRange],
    options,
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseRangeSpec(rangeSpec) {
  if (typeof rangeSpec !== "string" || rangeSpec.trim().length === 0) {
    throw new Error(
      'Missing or empty --range value. Expected "<base>..<head>" or "<base>...<head>".',
    );
  }
  const trimmed = rangeSpec.trim();
  const separator = trimmed.includes("...")
    ? "..."
    : trimmed.includes("..")
      ? ".."
      : null;
  if (!separator) {
    throw new Error(
      `Invalid --range value "${rangeSpec}". Expected "<base>..<head>" or "<base>...<head>".`,
    );
  }
  const sepIndex = trimmed.indexOf(separator);
  const base = trimmed.slice(0, sepIndex).trim();
  const head = trimmed.slice(sepIndex + separator.length).trim() || "HEAD";
  return { base, head, separator };
}

export function resolveEffectiveRange(rangeSpec, options = {}) {
  const { base, head, separator } = parseRangeSpec(rangeSpec);
  if (!canResolveCommit(head, options)) {
    throw new Error(`Cannot resolve head commit "${head}".`);
  }

  const needsFallback =
    base.length === 0 ||
    ALL_ZERO_SHA.test(base) ||
    !canResolveCommit(base, options);

  if (needsFallback) {
    const parentRef = `${head}^`;
    if (canResolveCommit(parentRef, options)) {
      return {
        range: `${parentRef}..${head}`,
        base: parentRef,
        head,
        fallback: "head-parent",
      };
    }
    return {
      range: `${EMPTY_TREE_SHA}..${head}`,
      base: EMPTY_TREE_SHA,
      head,
      fallback: "empty-tree",
    };
  }

  return {
    range: `${base}${separator}${head}`,
    base,
    head,
    fallback: null,
  };
}

export function runRangeSecretCheck(rangeSpec, options = {}) {
  const resolved = resolveEffectiveRange(rangeSpec, options);
  const trackedPaths = getTrackedPaths(options);
  const rangePaths = getRangePaths(resolved.range, options);

  const uniquePaths = Array.from(new Set([...rangePaths, ...trackedPaths]));
  const violations = checkForbiddenPaths(uniquePaths);

  if (rangePaths.length > 0) {
    const diffOutput = runGit(
      [
        "diff",
        "--unified=0",
        "--no-color",
        "--diff-filter=ACMR",
        resolved.range,
      ],
      options,
    );
    violations.push(...scanStagedDiff(diffOutput));
  }

  return violations;
}

export function runStagedSecretCheck(options = {}) {
  const headPaths = getStagedPaths(undefined, options);
  if (headPaths.length === 0) {
    return [];
  }

  if (hasMergeHead(options)) {
    const mergeHeadPathSet = new Set(getStagedPaths("MERGE_HEAD", options));
    const mergePaths = headPaths.filter((p) => mergeHeadPathSet.has(p));
    if (mergePaths.length === 0) {
      return [];
    }

    const violations = checkForbiddenPaths(mergePaths);
    const diffVsHead = runGit(
      [
        "diff",
        "--cached",
        "--unified=0",
        "--no-color",
        "--diff-filter=ACMR",
        "--",
        ...mergePaths,
      ],
      options,
    );
    const diffVsMergeHead = runGit(
      [
        "diff",
        "--cached",
        "--unified=0",
        "--no-color",
        "--diff-filter=ACMR",
        "MERGE_HEAD",
        "--",
        ...mergePaths,
      ],
      options,
    );
    const mergeHeadViolationKeys = new Set(
      scanStagedDiff(diffVsMergeHead).map(
        (v) => `${v.file}:${v.line}:${v.rule}`,
      ),
    );
    for (const v of scanStagedDiff(diffVsHead)) {
      if (mergeHeadViolationKeys.has(`${v.file}:${v.line}:${v.rule}`)) {
        violations.push(v);
      }
    }
    return violations;
  }

  const violations = checkForbiddenPaths(headPaths);
  const diffOutput = runGit(
    ["diff", "--cached", "--unified=0", "--no-color", "--diff-filter=ACMR"],
    options,
  );
  violations.push(...scanStagedDiff(diffOutput));
  return violations;
}

export function parseCliArgs(argv, env = process.env) {
  let mode = "staged";
  let range = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--ci") {
      mode = "range";
      if (!range) {
        range = env.SECRET_SCAN_RANGE?.trim() || DEFAULT_CI_RANGE;
      }
    } else if (arg === "--range") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(
          'Option "--range" requires a commit range argument (e.g. "--range origin/master..HEAD").',
        );
      }
      mode = "range";
      range = next;
      i += 1;
    } else if (arg.startsWith("--range=")) {
      const value = arg.slice("--range=".length);
      if (!value.trim()) {
        throw new Error(
          'Option "--range=" requires a non-empty commit range argument.',
        );
      }
      mode = "range";
      range = value;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: check-staged-secrets.mjs [--ci] [--range <base>..<head>]`,
      );
    }
  }

  return { mode, range };
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const violations =
      cli.mode === "range"
        ? runRangeSecretCheck(cli.range)
        : runStagedSecretCheck();

    if (violations.length > 0) {
      const scope =
        cli.mode === "range"
          ? `commit range (${cli.range}) or tracked files`
          : "staged changes";
      console.error(
        `[check:secrets] Blocked — potential secret or sensitive data detected in ${scope}:\n`,
      );
      for (const v of violations) {
        const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file;
        console.error(`  - ${loc}: ${v.rule}`);
      }
      console.error(
        "\nThis repository is public. Remove the sensitive file or value (or use a synthetic @example.com / *.example address) before committing or pushing.",
      );
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[check:secrets] Error: ${message}`);
    process.exit(1);
  }
}
