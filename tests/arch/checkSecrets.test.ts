import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  parseCliArgs,
  parseRangeSpec,
  resolveEffectiveRange,
  runRangeSecretCheck,
  runStagedSecretCheck,
} from "../../scripts/check-staged-secrets.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts", "check-staged-secrets.mjs");
const ALL_ZERO_SHA = "0".repeat(40);
const MISSING_SHA = "deadbeef".repeat(5);

// Dynamically constructed test payloads so this test file never trips the scanner itself.
const SAMPLE_PRIVATE_KEY = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");
const SAMPLE_ENCRYPTION_KEY = ["ENCRYPTION", "_KEY=0123456789abcdef0123456789abcdef"].join("");
const SAMPLE_CF_TOKEN = ["cfat_", "a".repeat(24)].join("");
const SAMPLE_CF_AUD = ["CF_ACCESS", "_AUD=", "b".repeat(24)].join("");
const SAMPLE_REAL_EMAIL = ["real.person", "gmail.com"].join("@");

// Git hooks export GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE and friends, and this
// suite runs from the pre-commit (lint-staged) and pre-push hooks. Inherited by
// the git commands below — and by the scanner's own git calls, which use
// process.env — those variables point the scratch repos back at the real
// repository: `git init` there sets core.bare=true, `git config` writes the
// Test Bot identity into its config, and the fixture commits land on the
// checked-out branch. Strip them for the whole file and restore afterwards.
const inheritedGitEnv = Object.entries(process.env).filter(([key]) => key.startsWith("GIT_"));
for (const [key] of inheritedGitEnv) delete process.env[key];
afterAll(() => {
  for (const [key, value] of inheritedGitEnv) process.env[key] = value;
});

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "travel-hq-secrets-test-"));
  tempDirs.push(dir);
  git(dir, ["init", "-b", "master"]);
  git(dir, ["config", "user.name", "Test Bot"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
  }).trim();
}

function writeRepoFile(cwd: string, relPath: string, content: string): void {
  const fullPath = join(cwd, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function commitFile(cwd: string, relPath: string, content: string, message: string): string {
  writeRepoFile(cwd, relPath, content);
  git(cwd, ["add", relPath]);
  git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-staged-secrets", () => {
  describe("parseCliArgs & parseRangeSpec", () => {
    it("defaults to staged mode with no arguments", () => {
      expect(parseCliArgs([])).toEqual({ mode: "staged", range: null });
    });

    it("parses --range <spec> and --range=<spec>", () => {
      expect(parseCliArgs(["--range", "origin/master..HEAD"])).toEqual({
        mode: "range",
        range: "origin/master..HEAD",
      });
      expect(parseCliArgs(["--range=abc..def"])).toEqual({
        mode: "range",
        range: "abc..def",
      });
    });

    it("parses --ci with default range, env override, and explicit --range override", () => {
      expect(parseCliArgs(["--ci"], {})).toEqual({
        mode: "range",
        range: "origin/master...HEAD",
      });
      expect(parseCliArgs(["--ci"], { SECRET_SCAN_RANGE: "main..HEAD" })).toEqual({
        mode: "range",
        range: "main..HEAD",
      });
      expect(parseCliArgs(["--ci", "--range", "base..HEAD"], {})).toEqual({
        mode: "range",
        range: "base..HEAD",
      });
    });

    it("throws on missing --range value or unknown flags", () => {
      expect(() => parseCliArgs(["--range"])).toThrow(/requires a commit range/i);
      expect(() => parseCliArgs(["--range="])).toThrow(/non-empty commit range/i);
      expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown argument/i);
    });

    it("parses two-dot and three-dot range specs and rejects invalid specs", () => {
      expect(parseRangeSpec("a..b")).toEqual({ base: "a", head: "b", separator: ".." });
      expect(parseRangeSpec("origin/master...HEAD")).toEqual({
        base: "origin/master",
        head: "HEAD",
        separator: "...",
      });
      expect(parseRangeSpec("..HEAD")).toEqual({ base: "", head: "HEAD", separator: ".." });
      expect(() => parseRangeSpec("not-a-range")).toThrow(/Invalid --range value/i);
    });
  });

  describe("staged mode", () => {
    it("returns no violations when nothing is staged or staged changes are clean", () => {
      const repo = createTempRepo();
      commitFile(repo, "README.md", "# Clean\n", "initial");

      expect(runStagedSecretCheck({ cwd: repo })).toEqual([]);

      writeRepoFile(repo, "notes.txt", "Contact support@example.com\n");
      git(repo, ["add", "notes.txt"]);
      expect(runStagedSecretCheck({ cwd: repo })).toEqual([]);
    });

    it("detects staged secrets, real emails, and forbidden files while ignoring unstaged files", () => {
      const repo = createTempRepo();
      commitFile(repo, "README.md", "# Clean\n", "initial");

      // Unstaged secret should not trigger staged mode.
      writeRepoFile(repo, "unstaged.txt", `${SAMPLE_ENCRYPTION_KEY}\n`);
      expect(runStagedSecretCheck({ cwd: repo })).toEqual([]);

      // Staged violations should be caught.
      writeRepoFile(repo, ".dev.vars", "FOO=bar\n");
      writeRepoFile(
        repo,
        "leak.txt",
        [SAMPLE_PRIVATE_KEY, SAMPLE_CF_TOKEN, SAMPLE_CF_AUD, `owner: ${SAMPLE_REAL_EMAIL}`].join(
          "\n",
        ),
      );
      git(repo, ["add", ".dev.vars", "leak.txt"]);

      const violations = runStagedSecretCheck({ cwd: repo });
      expect(violations.map((v) => v.rule)).toEqual(
        expect.arrayContaining([
          "forbidden local secrets file (.dev.vars)",
          "private key header",
          "Cloudflare API token literal",
          "Cloudflare Access AUD assignment",
          `non-example email address (${SAMPLE_REAL_EMAIL})`,
        ]),
      );
    });
  });

  describe("commit-range mode", () => {
    it("scans added lines in range without flagging pre-existing historical matches", () => {
      const repo = createTempRepo();
      // Historical commit outside the scanned range contains a secret and real email.
      const baseSha = commitFile(
        repo,
        "legacy.txt",
        `${SAMPLE_ENCRYPTION_KEY}\n${SAMPLE_REAL_EMAIL}\n`,
        "legacy commit",
      );
      commitFile(repo, "clean.txt", "hello@example.com\n", "clean commit");

      expect(runRangeSecretCheck(`${baseSha}..HEAD`, { cwd: repo })).toEqual([]);

      // New commit inside the range adds a secret.
      commitFile(repo, "added.txt", `token = "${SAMPLE_CF_TOKEN}"\n`, "leak token");
      const violations = runRangeSecretCheck(`${baseSha}..HEAD`, { cwd: repo });
      expect(violations).toEqual([
        {
          file: "added.txt",
          line: 1,
          rule: "Cloudflare API token literal",
        },
      ]);
    });

    it("flags forbidden tracked paths in git ls-files even when untouched by the commit range", () => {
      const repo = createTempRepo();
      // Track a forbidden file in an earlier commit outside the range.
      const baseSha = commitFile(repo, ".dev-secrets/local.key", "placeholder\n", "track secret");
      commitFile(repo, "README.md", "updated docs\n", "docs update");

      const violations = runRangeSecretCheck(`${baseSha}..HEAD`, { cwd: repo });
      expect(violations).toEqual([
        {
          file: ".dev-secrets/local.key",
          line: 0,
          rule: "forbidden secrets directory (.dev-secrets/)",
        },
      ]);
    });

    it("deduplicates forbidden path violations when a forbidden file is added in the scanned range", () => {
      const repo = createTempRepo();
      const baseSha = commitFile(repo, "README.md", "# Clean\n", "initial");
      commitFile(repo, ".dev.vars", "SAFE=1\n", "add forbidden file");

      const violations = runRangeSecretCheck(`${baseSha}..HEAD`, { cwd: repo });
      expect(violations).toEqual([
        {
          file: ".dev.vars",
          line: 0,
          rule: "forbidden local secrets file (.dev.vars)",
        },
      ]);
    });
  });

  describe("fallback range handling", () => {
    it("falls back to HEAD^..HEAD on all-zero, empty, or unreachable base SHAs", () => {
      const repo = createTempRepo();
      // Older commit has a historical secret that should not be flagged on HEAD^..HEAD fallback.
      commitFile(repo, "legacy.txt", `${SAMPLE_ENCRYPTION_KEY}\n`, "legacy");
      commitFile(repo, "latest.txt", `contact: ${SAMPLE_REAL_EMAIL}\n`, "latest leak");

      for (const spec of [`${ALL_ZERO_SHA}..HEAD`, "..HEAD", `${MISSING_SHA}..HEAD`]) {
        const resolved = resolveEffectiveRange(spec, { cwd: repo });
        expect(resolved.fallback).toBe("head-parent");
        expect(resolved.range).toBe("HEAD^..HEAD");

        const violations = runRangeSecretCheck(spec, { cwd: repo });
        expect(violations).toEqual([
          {
            file: "latest.txt",
            line: 1,
            rule: `non-example email address (${SAMPLE_REAL_EMAIL})`,
          },
        ]);
      }
    });

    it("falls back to EMPTY_TREE..HEAD on a root commit with no parent", () => {
      const repo = createTempRepo();
      commitFile(repo, "root.txt", `${SAMPLE_PRIVATE_KEY}\n`, "root commit");

      const resolved = resolveEffectiveRange(`${ALL_ZERO_SHA}..HEAD`, { cwd: repo });
      expect(resolved.fallback).toBe("empty-tree");

      const violations = runRangeSecretCheck(`${ALL_ZERO_SHA}..HEAD`, { cwd: repo });
      expect(violations).toEqual([
        {
          file: "root.txt",
          line: 1,
          rule: "private key header",
        },
      ]);
    });

    it("throws when head ref cannot be resolved", () => {
      const repo = createTempRepo();
      commitFile(repo, "README.md", "# Clean\n", "initial");

      expect(() => resolveEffectiveRange("HEAD..nonexistent-ref", { cwd: repo })).toThrow(
        /Cannot resolve head commit/i,
      );
    });
  });

  describe("CLI exit codes", () => {
    it("exits 0 for clean ranges and exits 1 for violations or invalid arguments", () => {
      const repo = createTempRepo();
      const baseSha = commitFile(repo, "README.md", "# Clean\n", "initial");
      commitFile(repo, "ok.txt", "safe@example.com\n", "clean");

      const cleanRun = spawnSync(process.execPath, [SCRIPT_PATH, "--range", `${baseSha}..HEAD`], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(cleanRun.status).toBe(0);

      const badArgsRun = spawnSync(process.execPath, [SCRIPT_PATH, "--range"], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(badArgsRun.status).toBe(1);
      expect(badArgsRun.stderr).toMatch(/requires a commit range/i);

      commitFile(repo, "bad.txt", `${SAMPLE_ENCRYPTION_KEY}\n`, "add secret");
      const leakRun = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "--ci", "--range", `${baseSha}..HEAD`],
        { cwd: repo, encoding: "utf8" },
      );
      expect(leakRun.status).toBe(1);
      expect(leakRun.stderr).toContain("bad.txt:1: ENCRYPTION_KEY assignment");
    });
  });
});
