import { copyFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { defineConfig } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";

// The one place the running version comes from. Settings displays
// __APP_VERSION__ so a bug report can name its build; reading package.json
// here means that number cannot disagree with the package or with the release
// CHANGELOG.md records (tests/server/architecture.test.ts asserts the pair).
// The same define is repeated in vitest.client.config.ts -- without it the
// constant is undefined under the jsdom suite.
const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };

/**
 * Tesseract normally downloads executable worker/core code and trained data
 * from jsDelivr at scan time. Passport images would still be processed in a
 * Web Worker, but executing remotely hosted code in the privacy boundary is
 * an unnecessary dependency and also breaks the PWA offline. Serve the npm-
 * locked assets from our own origin without putting 15 MB of generated binary
 * files in git. Nothing here is part of index.html or a module preload; the
 * browser requests it only after a person chooses a passport photo.
 */
function localOcrAssets(): Plugin {
  const root = new URL("./node_modules/", import.meta.url);
  const coreDir = new URL("tesseract.js-core/", root);
  const sources = [
    new URL("tesseract.js/dist/worker.min.js", root),
    new URL("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", root),
    ...readdirSync(coreDir)
      // OEM 1 below is LSTM-only, so the worker can select among baseline,
      // SIMD and relaxed-SIMD without shipping the three legacy-core builds.
      .filter((name) => /^tesseract-core(?:-simd|-relaxedsimd)?-lstm\.wasm\.js$/.test(name))
      .map((name) => new URL(name, coreDir)),
  ];
  const byPath = new Map(
    sources.map((source) => [`/assets/ocr/${basename(source.pathname)}`, source]),
  );

  return {
    name: "local-ocr-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const source = byPath.get(request.url?.split("?", 1)[0] ?? "");
        if (!source) return next();
        const name = basename(source.pathname);
        response.setHeader(
          "content-type",
          name.endsWith(".wasm")
            ? "application/wasm"
            : name.endsWith(".gz")
              ? "application/gzip"
              : "text/javascript",
        );
        response.end(readFileSync(source));
      });
    },
    writeBundle(options) {
      if (!options.dir) return;
      const target = resolve(options.dir, "assets/ocr");
      mkdirSync(target, { recursive: true });
      for (const source of sources) {
        copyFileSync(source, resolve(target, basename(source.pathname)));
      }
    },
  };
}

const ALLOWED_PHOSPHOR_WEIGHTS = new Set(["regular", "bold", "fill"]);
const PHOSPHOR_DEF_RE = /\/@phosphor-icons\/react\/dist\/defs\/[^/]+\.es\.js$/;
const CLIENT_SOURCE_RE = /\/src\/client\/.*\.(?:ts|tsx|js|jsx)$/;
const UNSUPPORTED_WEIGHT_PROP_RE =
  /\bweight\s*=\s*(?:["'](duotone|light|thin)["']|\{[^}]*["'](duotone|light|thin)["'][^}]*\})|\bweight\s*:\s*["'](duotone|light|thin)["']/;

interface EstreeNode {
  type: string;
  start?: number;
  end?: number;
  body?: EstreeNode[];
  declarations?: EstreeNode[];
  init?: EstreeNode | null;
  callee?: EstreeNode;
  name?: string;
  arguments?: EstreeNode[];
  elements?: Array<EstreeNode | null>;
  value?: unknown;
}

/**
 * Each `@phosphor-icons/react` icon def ships all 6 weights (`bold`, `duotone`,
 * `fill`, `light`, `regular`, `thin`) in a `new Map([...])`. The client only
 * uses `regular`, `bold`, and `fill`, so the other 3 weights are dead SVG bytes.
 *
 * Prune unused weights at build time while keeping the standard
 * `@phosphor-icons/react` import API intact, and fail loudly if a pruned weight
 * is ever referenced in `src/client/`.
 */
function prunePhosphorWeights(): Plugin {
  return {
    name: "prune-phosphor-weights",
    transform(code, id) {
      const normalizedId = id.split("?", 1)[0].replace(/\\/g, "/");

      if (CLIENT_SOURCE_RE.test(normalizedId) && code.includes("@phosphor-icons/react")) {
        const match = UNSUPPORTED_WEIGHT_PROP_RE.exec(code);
        if (match) {
          const weight = match[1] ?? match[2] ?? match[3];
          this.error(
            `Unsupported Phosphor icon weight "${weight}" in ${normalizedId}. ` +
              `Only ${[...ALLOWED_PHOSPHOR_WEIGHTS].join(", ")} are retained by prunePhosphorWeights() in vite.config.ts. ` +
              `Add "${weight}" to ALLOWED_PHOSPHOR_WEIGHTS if this weight is intentionally needed.`,
          );
        }
        return null;
      }

      if (!PHOSPHOR_DEF_RE.test(normalizedId)) return null;

      const ast = this.parse(code) as unknown as EstreeNode;
      for (const stmt of ast.body ?? []) {
        if (stmt.type !== "VariableDeclaration") continue;
        for (const decl of stmt.declarations ?? []) {
          const init = decl.init;
          if (
            init?.type !== "NewExpression" ||
            init.callee?.type !== "Identifier" ||
            init.callee.name !== "Map"
          ) {
            continue;
          }
          const entries = init.arguments?.[0];
          if (
            entries?.type !== "ArrayExpression" ||
            typeof entries.start !== "number" ||
            typeof entries.end !== "number"
          ) {
            continue;
          }

          const kept: string[] = [];
          for (const entry of entries.elements ?? []) {
            if (
              entry?.type !== "ArrayExpression" ||
              typeof entry.start !== "number" ||
              typeof entry.end !== "number"
            ) {
              continue;
            }
            const key = entry.elements?.[0];
            if (
              key?.type === "Literal" &&
              typeof key.value === "string" &&
              ALLOWED_PHOSPHOR_WEIGHTS.has(key.value)
            ) {
              kept.push(code.slice(entry.start, entry.end));
            }
          }

          const pruned =
            code.slice(0, entries.start) +
            "[\n  " +
            kept.join(",\n  ") +
            "\n]" +
            code.slice(entries.end);
          return { code: pruned, map: null };
        }
      }

      return null;
    },
  };
}

export default defineConfig({
  plugins: [react(), localOcrAssets(), prunePhosphorWeights()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /\/node_modules\/(react|react-dom|scheduler|wouter)\//,
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      // Same-origin in production (one tunnel, one hostname), so the client
      // only ever writes relative /api paths. This makes dev match that.
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
    },
  },
});
