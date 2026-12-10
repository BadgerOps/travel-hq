import { describe, it, expect } from "vitest";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { API, type Project } from "typescript/unstable/sync";
import type { FileSystem } from "typescript/unstable/fs";
import {
  type JsxAttribute,
  type JsxChild,
  type JsxElement,
  type Node,
  type SourceFile,
  isConditionalExpression,
  isJsxAttribute,
  isJsxElement,
  isJsxExpression,
  isJsxFragment,
  isJsxSelfClosingElement,
  isJsxText,
} from "typescript/unstable/ast";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLIENT_ROOT = join(REPO_ROOT, "src", "client");
const APP_TSCONFIG = join(REPO_ROOT, "tsconfig.app.json");

const INTERACTIVE_TAGS = new Set(["button", "input", "select", "a"]);

/**
 * Frozen allowlist of pre-existing SC 2.5.3-compliant controls outside the
 * scope of the Label-in-Name migration (each either already includes its
 * visible label text in `aria-label` or uses a single-character glyph/initial).
 *
 * Do NOT add new entries here: new interactive controls with visible text or a
 * wrapping `<label>` must use native DOM labels, `<SrOnly>`, or
 * `aria-describedby` instead of a raw `aria-label`.
 *
 * Key format: `<relative path from src/client>:<tag>:<aria-label attribute text>`
 */
const LEGACY_COMPLIANT_ALLOWLIST = new Set<string>([
  'components/BookingDetailDialog.tsx:button:aria-label={`Edit ${booking.title}`}',
  'components/BookingDetailDialog.tsx:button:aria-label={`Delete ${booking.title}`}',
  'components/BookingDetailDialog.tsx:button:aria-label={`Confirm delete ${booking.title}`}',
  'components/MaskedValue.tsx:button:aria-label={label ? `Reveal ${label}` : undefined}',
  'components/PersonFields.tsx:button:aria-label={`Clear stored ${label.toLowerCase()}`}',
  'components/SharingSlider.tsx:button:aria-label={`Visibility: ${label}`}',
  'components/Shell.tsx:button:aria-label="Account menu"',
  'dayview/SharedAgenda.tsx:button:aria-label={`View details for ${b.title}`}',
  'home/CancellationRadar.tsx:button:aria-label={`Add 48h checklist reminder for ${booking.title}`}',
  'household/HouseholdMembers.tsx:button:aria-label={`Remove ${name} from the household`}',
  'household/HouseholdMembers.tsx:button:aria-label={`Revoke invite for ${invite.email}`}',
  'household/HouseholdMembers.tsx:input:aria-label="Invite link email"',
  'household/HouseholdMembers.tsx:select:aria-label="Invite link role"',
  'household/InstanceInvitesCard.tsx:button:aria-label={`Revoke household invite for ${invite.email}`}',
  'household/InstanceInvitesCard.tsx:input:aria-label="New household invite email"',
  'imports/ImportReviewQueue.tsx:button:aria-label={`Edit ${draft.title}`}',
  'imports/ImportReviewQueue.tsx:button:aria-label={label}',
  'imports/ImportReviewQueue.tsx:select:aria-label="Existing trip for selected imports"',
  'imports/PendingImportCard.tsx:input:aria-label={`Select pending import ${draft.title}`}',
  'imports/PendingImportCard.tsx:select:aria-label="Existing trip for selected imports"',
  'pages/Cards.tsx:input:aria-label={`Mark ${perk.name} used`}',
  'pages/Checklist.tsx:button:aria-label="dismiss"',
  'settings/NotificationsCard.tsx:button:aria-label={`Remove ${device.host}`}',
  'trip/ChecklistTab.tsx:button:aria-label="dismiss"',
  'trip/OverviewTab.tsx:button:aria-label={`Book ${b.title}`}',
  'trip/OverviewTab.tsx:button:aria-label={`View details for ${b.title}`}',
  'trip/TripAccessDialog.tsx:button:aria-label={`Revoke ${COLLABORATOR_LABELS[invite.role]} invite`}',
  'trip/TripAccessDialog.tsx:input:aria-label="Household invite link"',
  'trip/TripAccessDialog.tsx:input:aria-label="Trip link"',
  'trip/TripAccessDialog.tsx:select:aria-label="Household access"',
  'trip/TripWarnings.tsx:button:aria-label={`Dismiss: ${f.message}`}',
  'trip/TripWarnings.tsx:button:aria-label={`Restore: ${f.message}`}',
]);

function withProject<T>(
  configPath: string,
  fs: FileSystem | undefined,
  fn: (project: Project) => T,
): T {
  const api = new API({ cwd: REPO_ROOT, fs });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [configPath] });
    const project = snapshot.getProject(configPath);
    if (!project) throw new Error(`TypeScript did not load a project for ${configPath}`);
    return fn(project);
  } finally {
    api.close();
  }
}

function isSelfClosingComponent(node: Node, sf: SourceFile): boolean {
  return isJsxSelfClosingElement(node) && /^[A-Z]/.test(node.tagName.getText(sf));
}

function hasVisibleText(
  children: readonly JsxChild[],
  sf: SourceFile,
  skipTag: string | null,
): boolean {
  for (const child of children) {
    if (isJsxText(child) && child.text.trim().length > 0) return true;
    if (isJsxExpression(child) && child.expression) {
      const expr = child.expression;
      if (isSelfClosingComponent(expr, sf)) continue;
      if (
        isConditionalExpression(expr) &&
        isSelfClosingComponent(expr.whenTrue, sf) &&
        isSelfClosingComponent(expr.whenFalse, sf)
      ) {
        continue;
      }
      return true;
    }
    if (isJsxElement(child)) {
      const tag = child.openingElement.tagName.getText(sf);
      if (tag === skipTag || tag === "option" || tag === "optgroup" || tag === "SrOnly") {
        continue;
      }
      if (hasVisibleText(child.children, sf, skipTag)) return true;
    }
    if (isJsxFragment(child) && hasVisibleText(child.children, sf, skipTag)) {
      return true;
    }
  }
  return false;
}

interface AriaLabelHit {
  key: string;
  line: number;
  tag: string;
  attrText: string;
}

function findRawAriaLabelOverrides(sf: SourceFile, relPath: string): AriaLabelHit[] {
  const normalizedRel = relPath.split(sep).join("/");
  const hits: AriaLabelHit[] = [];

  const visit = (node: Node, wrappingLabel: JsxElement | null): void => {
    let tag: string | null = null;
    let attrs: readonly Node[] | null = null;
    let children: readonly JsxChild[] | null = null;

    if (isJsxElement(node)) {
      tag = node.openingElement.tagName.getText(sf);
      attrs = node.openingElement.attributes.properties;
      children = node.children;
    } else if (isJsxSelfClosingElement(node)) {
      tag = node.tagName.getText(sf);
      attrs = node.attributes.properties;
    }

    const nextLabel = tag === "label" && isJsxElement(node) ? node : wrappingLabel;

    if (tag && INTERACTIVE_TAGS.has(tag) && attrs) {
      const ariaAttr = attrs.find(
        (prop): prop is JsxAttribute =>
          isJsxAttribute(prop) && prop.name.getText(sf) === "aria-label",
      );
      if (ariaAttr) {
        const hasLabelText =
          wrappingLabel !== null && hasVisibleText(wrappingLabel.children, sf, tag);
        const hasOwnText =
          (tag === "button" || tag === "a") &&
          children !== null &&
          hasVisibleText(children, sf, null);

        if (hasLabelText || hasOwnText) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          const attrText = ariaAttr.getText(sf);
          hits.push({
            key: `${normalizedRel}:${tag}:${attrText}`,
            line: line + 1,
            tag,
            attrText,
          });
        }
      }
    }

    node.forEachChild((child) => visit(child, nextLabel));
  };

  visit(sf, null);
  return hits;
}

function fixtureHits(fixtures: Record<string, string>): Record<string, AriaLabelHit[]> {
  const dir = join(CLIENT_ROOT, "__a11y_arch_fixtures__");
  const pathOf = (name: string) => join(dir, `${name}.tsx`);
  const configPath = join(dir, "tsconfig.json");
  const virtual = new Map<string, string>([
    [
      configPath,
      JSON.stringify({
        extends: relative(dir, APP_TSCONFIG),
        include: ["*.tsx"],
      }),
    ],
    ...Object.entries(fixtures).map(([name, src]): [string, string] => [pathOf(name), src]),
  ]);

  const fs: FileSystem = {
    readFile: (f) => virtual.get(f),
    fileExists: (f) => (virtual.has(f) ? true : undefined),
    directoryExists: (d) => (d === dir ? true : undefined),
    getAccessibleEntries: (d) =>
      d === dir
        ? { files: [...virtual.keys()].map((f) => relative(dir, f)), directories: [] }
        : undefined,
  };

  return withProject(configPath, fs, (project) => {
    const out: Record<string, AriaLabelHit[]> = {};
    for (const name of Object.keys(fixtures)) {
      const file = pathOf(name);
      const sf = project.program.getSourceFile(file);
      if (!sf) throw new Error(`fixture "${name}" was not loaded`);
      out[name] = findRawAriaLabelOverrides(sf, `${name}.tsx`);
    }
    return out;
  });
}

describe("client a11y architecture: WCAG 2.2 SC 2.5.3 Label in Name", () => {
  it("bans new raw aria-label props on text-labeled interactive controls in src/client", () => {
    const allHits = withProject(APP_TSCONFIG, undefined, (project) => {
      const tsxFiles = project.program.getSourceFileNames().filter((fileName) => {
        const rel = relative(CLIENT_ROOT, fileName);
        return !rel.startsWith("..") && fileName.endsWith(".tsx");
      });
      expect(tsxFiles.length, "src/client TSX files loaded").toBeGreaterThan(20);
      return tsxFiles.flatMap((fileName) => {
        const sf = project.program.getSourceFile(fileName);
        if (!sf) throw new Error(`TypeScript listed but did not return ${fileName}`);
        return findRawAriaLabelOverrides(sf, relative(CLIENT_ROOT, fileName));
      });
    });

    const unallowlisted = allHits.filter((hit) => !LEGACY_COMPLIANT_ALLOWLIST.has(hit.key));
    if (unallowlisted.length > 0) {
      const formatted = unallowlisted
        .map((hit) => `${hit.key} (line ${hit.line})`)
        .join("\n  ");
      throw new Error(
        `Raw aria-label on text-labeled interactive control(s):\n  ${formatted}\n` +
          `Use native DOM labels, <SrOnly>, or aria-describedby instead so WCAG 2.2 SC 2.5.3 (Label in Name) holds.`,
      );
    }
    expect(unallowlisted).toEqual([]);

    const seenKeys = new Set(allHits.map((hit) => hit.key));
    const staleAllowlist = [...LEGACY_COMPLIANT_ALLOWLIST].filter((key) => !seenKeys.has(key));
    expect(
      staleAllowlist,
      "Remove migrated entries from LEGACY_COMPLIANT_ALLOWLIST so the guardrail stays tight",
    ).toEqual([]);
  }, 60_000);

  it("flags raw aria-label on text-labeled button/input/select/a and allows compliant patterns", () => {
    const header =
      "import type { ReactNode } from 'react';\n" +
      "declare function Icon(): JSX.Element;\n" +
      "declare function SrOnly(props: { children: ReactNode }): JSX.Element;\n";

    const bad: Record<string, string> = {
      buttonWithText: `${header}export const C = () => <button type="button" aria-label="Other">Click me</button>;`,
      linkWithText: `${header}export const C = () => <a href="/x" aria-label="Other">View details</a>;`,
      labeledInput: `${header}export const C = () => <label><span>Name</span><input aria-label="Other" /></label>;`,
      labeledSelect: `${header}export const C = () => <label><span>Day</span><select aria-label="Cost day"><option>1</option></select></label>;`,
    };

    const good: Record<string, string> = {
      iconOnlyButton: `${header}export const C = () => <button type="button" aria-label="Close"><Icon /></button>;`,
      buttonWithSrOnly: `${header}export const C = () => <button type="button">View details <SrOnly>for trip</SrOnly></button>;`,
      nativeLabeledInput: `${header}export const C = () => <label><span>Name</span><input /></label>;`,
      ariaLabelledByInput: `${header}export const C = () => <label><input type="file" aria-labelledby="t" aria-describedby="h" /><strong id="t">Drop</strong><span id="h">PDF</span></label>;`,
      unwrappedSelect: `${header}export const C = () => <select aria-label="Role"><option>Owner</option></select>;`,
    };

    const results = fixtureHits({ ...bad, ...good });
    for (const name of Object.keys(bad)) {
      expect(results[name], `fixture "${name}" should be flagged`).not.toEqual([]);
    }
    for (const name of Object.keys(good)) {
      expect(results[name], `fixture "${name}" should pass`).toEqual([]);
    }
  }, 60_000);
});
