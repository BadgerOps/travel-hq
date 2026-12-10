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

function runGit(args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });
}

function hasMergeHead() {
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function getStagedPaths(baseRef) {
  const args = ["diff", "--cached", "--name-only", "--diff-filter=ACMR"];
  if (baseRef) {
    args.push(baseRef);
  }
  return runGit(args)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function runStagedSecretCheck() {
  const headPaths = getStagedPaths();
  if (headPaths.length === 0) {
    return [];
  }

  if (hasMergeHead()) {
    const mergeHeadPathSet = new Set(getStagedPaths("MERGE_HEAD"));
    const mergePaths = headPaths.filter((p) => mergeHeadPathSet.has(p));
    if (mergePaths.length === 0) {
      return [];
    }

    const violations = checkForbiddenPaths(mergePaths);
    const diffVsHead = runGit([
      "diff",
      "--cached",
      "--unified=0",
      "--no-color",
      "--diff-filter=ACMR",
      "--",
      ...mergePaths,
    ]);
    const diffVsMergeHead = runGit([
      "diff",
      "--cached",
      "--unified=0",
      "--no-color",
      "--diff-filter=ACMR",
      "MERGE_HEAD",
      "--",
      ...mergePaths,
    ]);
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
  const diffOutput = runGit([
    "diff",
    "--cached",
    "--unified=0",
    "--no-color",
    "--diff-filter=ACMR",
  ]);
  violations.push(...scanStagedDiff(diffOutput));
  return violations;
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const violations = runStagedSecretCheck();
  if (violations.length > 0) {
    console.error(
      "[check:secrets] Commit blocked — potential secret or sensitive data detected in staged changes:\n",
    );
    for (const v of violations) {
      const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file;
      console.error(`  - ${loc}: ${v.rule}`);
    }
    console.error(
      "\nThis repository is public. Remove the sensitive file or value (or use a synthetic @example.com / *.example address) and re-stage before committing.",
    );
    process.exit(1);
  }
}
