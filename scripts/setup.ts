#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const MODULES = path.join(ROOT, "node_modules");

const BINARIES = [
  { packageName: "@opencode/cli", binary: "opencode" },
  { packageName: "bun", binary: "bun" },
];

function works(binary: string) {
  try {
    execFileSync(path.join(MODULES, ".bin", binary), ["--version"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

interface DeclarationFix {
  readonly packageName: string;
  readonly version: string;
  readonly file: string;
  readonly find: string;
  readonly replace: string;
}

/**
 * `@opencode/ai` declares `WithUsage<Event extends { readonly usage?: Usage }>` and then passes events whose `usage` is
 * `Usage | undefined`. Under `exactOptionalPropertyTypes` that constraint fails, so the constraint gains `| undefined`.
 */
const FIXES: readonly DeclarationFix[] = [
  {
    packageName: "@opencode/ai",
    version: "2.4.3",
    file: "dist/schema/events.d.ts",
    find: "type WithUsage<Event extends {\n    readonly usage?: Usage;\n}>",
    replace:
      "type WithUsage<Event extends {\n    readonly usage?: Usage | undefined;\n}>",
  },
];

function installedVersion(packageName: string) {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(MODULES, packageName, "package.json"), "utf8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  )
    throw new Error(`${packageName}/package.json has no version`);
  return manifest.version;
}

function apply(fix: DeclarationFix) {
  const version = installedVersion(fix.packageName);
  if (version !== fix.version)
    throw new Error(
      `${fix.packageName} is ${version}, but its declaration fix was reviewed for ${fix.version}. Check whether the fix is still needed, then update or remove it in scripts/setup.ts.`,
    );
  const target = path.join(MODULES, fix.packageName, fix.file);
  const text = readFileSync(target, "utf8");
  if (text.includes(fix.replace)) return;
  const found = text.split(fix.find).length - 1;
  if (found !== 1)
    throw new Error(
      `${fix.packageName}/${fix.file}: expected the reviewed text once, found it ${String(found)} times`,
    );
  writeFileSync(
    target,
    text.replace(fix.find, () => fix.replace),
  );
}

for (const { packageName, binary } of BINARIES) {
  if (works(binary)) continue;
  execFileSync(
    "npm",
    [
      "--prefix",
      path.join(MODULES, packageName),
      "run",
      "postinstall",
      "--ignore-scripts",
    ],
    { cwd: ROOT, stdio: "inherit" },
  );
  if (!works(binary))
    throw new Error(
      `${packageName} postinstall did not make ${binary} available.`,
    );
}
for (const fix of FIXES) apply(fix);
