import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  ACTION_PARITY,
  DELIBERATE_ADDITIONS,
  parityEntries,
  parityStatus,
  pendingParity,
  SURFACE_PARITY,
} from "@/lib/mcp/parity";
import { ALL_TOOL_META, TOOL_AREAS } from "@/lib/mcp/tools/meta";

// The parity guard. It reads the source tree itself, so a new Server Action,
// page, route or browser-side call fails here until src/lib/mcp/parity.ts says
// which tool covers it or why none does.

const root = process.cwd();

function filesUnder(directory: string): string[] {
  return readdirSync(path.join(root, directory), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) return filesUnder(relative);
      return /\.tsx?$/.test(entry.name) ? [relative] : [];
    })
    .sort();
}

function parse(file: string) {
  return ts.createSourceFile(
    file,
    readFileSync(path.join(root, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function isExported(node: ts.Node) {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  );
}

/** Exported functions, however they are written. Types are not actions. */
function exportedFunctionsOf(source: ts.SourceFile): string[] {
  const file = source.fileName;
  const local = new Map<string, boolean>();
  const names: string[] = [];
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      local.set(statement.name.text, true);
      if (isExported(statement)) names.push(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const callable =
          declaration.initializer !== undefined &&
          (ts.isArrowFunction(declaration.initializer) ||
            ts.isFunctionExpression(declaration.initializer));
        local.set(declaration.name.text, callable);
        if (callable && isExported(statement))
          names.push(declaration.name.text);
      }
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      // `export { a, b as c }`, with or without `from`. A re-export from another
      // module is counted: it is still callable from the browser.
      const clause = statement.exportClause;
      if (!clause || !ts.isNamedExports(clause)) {
        throw new Error(
          `${file}: "export *" hides what the file exports. Name the exports.`,
        );
      }
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const original = (element.propertyName ?? element.name).text;
        if (statement.moduleSpecifier || local.get(original))
          names.push(element.name.text);
      }
    } else if (ts.isExportAssignment(statement)) {
      names.push("default");
    }
  }
  return names;
}

/** True when the file imports the browser database client or calls fetch(). */
function reachesOutFromBrowser(file: string): boolean {
  const source = parse(file);
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "@/lib/supabase/browser"
    ) {
      found = true;
    } else if (
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === "fetch") ||
        (ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "fetch" &&
          ts.isIdentifier(node.expression.expression) &&
          ["window", "globalThis", "self"].includes(
            node.expression.expression.text,
          )))
    ) {
      found = true;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === "@/lib/supabase/browser"
    ) {
      found = true;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function isUseServer(statement: ts.Statement | undefined) {
  return (
    statement !== undefined &&
    ts.isExpressionStatement(statement) &&
    ts.isStringLiteral(statement.expression) &&
    statement.expression.text === "use server"
  );
}

/** True when the file's first statement is the "use server" directive. */
function isServerActionFile(source: ts.SourceFile): boolean {
  return isUseServer(source.statements[0]);
}

/**
 * Functions marked "use server" in their own body (an action written inside
 * a page or component). Each is a browser-callable endpoint like an exported
 * action, so each needs a parity entry too.
 */
function inlineServerActionsOf(source: ts.SourceFile): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)) &&
      node.body &&
      ts.isBlock(node.body) &&
      isUseServer(node.body.statements[0])
    ) {
      const parent = node.parent;
      const name =
        node.name && ts.isIdentifier(node.name)
          ? node.name.text
          : parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
            ? parent.name.text
            : `inline@${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
      names.push(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

const sourceFiles = filesUnder("src");

// Every Server Action in the tree, wherever its file lives: the exported
// functions of each "use server" file, and any function with its own
// "use server" directive.
const actionKeys = sourceFiles.flatMap((file) => {
  const source = parse(file);
  const names = isServerActionFile(source)
    ? exportedFunctionsOf(source)
    : inlineServerActionsOf(source);
  return names.map((name) => `${file}#${name}`);
});
const surfaceKeys = sourceFiles.filter(
  (file) =>
    (file.startsWith("src/app/") && /\/(page\.tsx|route\.ts)$/.test(file)) ||
    // The browser client module itself is not a surface.
    (file !== "src/lib/supabase/browser.ts" && reachesOutFromBrowser(file)),
);

const toolNames = new Set(ALL_TOOL_META.map((meta) => meta.name));

describe("parity between the browser and the agent tools", () => {
  it("finds the surfaces it is meant to guard", () => {
    // If these fail the scan is broken, and every other check here is hollow.
    expect(actionKeys).toContain("src/actions/admin.ts#saveBankInstructions");
    expect(actionKeys).toContain(
      "src/actions/investments.ts#renameInvestmentForm",
    );
    expect(actionKeys.length).toBeGreaterThan(60);
    // Actions that live beside their page, outside src/actions, are found too.
    expect(actionKeys).toContain(
      "src/app/(public)/oauth/consent/[authorizationId]/actions.ts#approveAgentAccess",
    );
    // Every file in src/actions is a Server Action file.
    for (const name of readdirSync(path.join(root, "src/actions"))) {
      expect(
        isServerActionFile(parse(`src/actions/${name}`)),
        `src/actions/${name} must start with "use server"`,
      ).toBe(true);
    }
    expect(surfaceKeys).toContain("src/app/(investor)/dashboard/page.tsx");
    expect(surfaceKeys).toContain("src/app/api/mcp/route.ts");
    expect(surfaceKeys).toContain("src/components/DepositSlips.tsx");
    expect(surfaceKeys).toContain(
      "src/components/PartnerPortalCampaignControls.tsx",
    );
    expect(surfaceKeys).not.toContain("src/lib/supabase/browser.ts");
  });

  it("recognises every way a function can be exported", () => {
    const source = ts.createSourceFile(
      "sample.ts",
      [
        "export async function one() {}",
        "export const two = async () => {};",
        "export const three = function () {};",
        "async function four() {}",
        "const five = () => {};",
        "export { four, five as six };",
        "export { seven } from './other';",
        "export type Eight = string;",
        "export const NINE = 9;",
        "function hidden() {}",
      ].join("\n"),
      ts.ScriptTarget.Latest,
    );
    expect(exportedFunctionsOf(source)).toStrictEqual([
      "one",
      "two",
      "three",
      "four",
      "six",
      "seven",
    ]);
  });

  it("recognises a Server Action file and an action written inside a component", () => {
    const sample = (text: string, name = "sample.tsx") =>
      ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    expect(
      isServerActionFile(
        sample('// A comment first.\n"use server";\nexport async function a() {}'),
      ),
    ).toBe(true);
    expect(isServerActionFile(sample("'use server'\nexport async function a() {}"))).toBe(true);
    expect(
      isServerActionFile(sample('import x from "y";\n"use server";\nexport async function a() {}')),
    ).toBe(false);
    expect(
      inlineServerActionsOf(
        sample(
          [
            "export default function Page() {",
            '  async function save() { "use server"; }',
            "  const remove = async () => { 'use server'; };",
            '  return <form action={async () => { "use server"; }} />;',
            "}",
            "function plain() { return 'use server'; }",
          ].join("\n"),
        ),
      ),
    ).toStrictEqual(["save", "remove", "inline@4"]);
  });

  it("maps every Server Action to a tool or a stated reason", () => {
    expect(Object.keys(ACTION_PARITY).sort()).toStrictEqual(
      [...actionKeys].sort(),
    );
  });

  it("maps every page, route and browser-side call to a tool or a stated reason", () => {
    expect(Object.keys(SURFACE_PARITY).sort()).toStrictEqual(
      [...surfaceKeys].sort(),
    );
  });

  it("gives a real reason for everything it leaves out", () => {
    for (const [key, entry] of parityEntries()) {
      if (entry.kind !== "excluded") continue;
      expect(entry.reason.trim().length, key).toBeGreaterThanOrEqual(40);
    }
  });

  it("names well-formed tools in a known area, with the right role prefix", () => {
    for (const [key, entry] of parityEntries()) {
      if (entry.kind !== "tools") continue;
      expect(TOOL_AREAS, key).toContain(entry.area);
      expect(entry.tools.length, key).toBeGreaterThan(0);
      expect(new Set(entry.tools).size, key).toBe(entry.tools.length);
      for (const name of entry.tools) {
        expect(name, key).toMatch(/^(partner|admin)_[a-z0-9_]+$/);
        expect(name.length, key).toBeLessThanOrEqual(64);
      }
    }
  });

  it("accounts for every registered tool", () => {
    const mapped = new Set(
      parityEntries().flatMap(([, entry]) =>
        entry.kind === "tools" ? entry.tools : [],
      ),
    );
    for (const name of toolNames) {
      expect(
        mapped.has(name) || name in DELIBERATE_ADDITIONS,
        `${name} is in no parity entry: map it to what it covers, or add it to DELIBERATE_ADDITIONS with a reason`,
      ).toBe(true);
    }
    for (const [name, reason] of Object.entries(DELIBERATE_ADDITIONS)) {
      expect(
        toolNames.has(name),
        `${name} is listed as an addition but is not a tool`,
      ).toBe(true);
      expect(reason.trim().length, name).toBeGreaterThanOrEqual(40);
    }
  });

  it("covers the surfaces that are already built", () => {
    const done = (key: string) =>
      parityStatus(ACTION_PARITY[key] ?? SURFACE_PARITY[key]);
    for (const key of [
      "src/actions/admin.ts#saveBankInstructions",
      "src/actions/admin.ts#resolveClosure",
      "src/actions/bank-deposits.ts#allocateBankDeposit",
      "src/actions/investment-accounts.ts#saveInvestmentAccount",
      "src/actions/investments.ts#renameInvestment",
      "src/actions/maturity.ts#acceptStandingTerms",
      "src/actions/maturity.ts#revokeStandingTerms",
      "src/actions/agent-access.ts#revokeOwnAgentAccess",
      "src/app/(admin)/admin/(console)/settings/page.tsx",
      "src/app/(investor)/accounts/page.tsx",
      "src/app/(public)/terms/page.tsx",
    ]) {
      expect(done(key), key).toBe("done");
    }
  });

  it("works out what is pending from the tools that exist", () => {
    const entry = ACTION_PARITY["src/actions/deposit-slips.ts#viewDepositSlip"];
    expect(parityStatus(entry, new Set())).toBe("pending");
    expect(parityStatus(entry, new Set(["partner_view_deposit_slip"]))).toBe(
      "pending",
    );
    expect(
      parityStatus(
        entry,
        new Set(["partner_view_deposit_slip", "admin_view_deposit_slip"]),
      ),
    ).toBe("done");
    expect(
      parityStatus(ACTION_PARITY["src/actions/auth.ts#signOut"], new Set()),
    ).toBe("excluded");
    const everything = new Set(
      parityEntries().flatMap(([, item]) =>
        item.kind === "tools" ? item.tools : [],
      ),
    );
    expect(pendingParity(everything)).toStrictEqual([]);
    expect(pendingParity(new Set()).length).toBeGreaterThan(80);
  });

  it("maps every supported surface to registered tools", () => {
    const pending = pendingParity();
    expect(
      pending.map((item) => `${item.key}: ${item.missing.join(", ")}`),
    ).toStrictEqual([]);
  });
});
