import path from "node:path";
import type { PermissionEffect, PermissionRule } from "./profiles.ts";

export interface CompiledRule {
  readonly action: RegExp;
  readonly resource: RegExp;
  readonly bareCommand?: RegExp;
  readonly effect: PermissionEffect;
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, process.platform === "win32" ? "si" : "s");
}

export function compilePermissionRule(rule: PermissionRule): CompiledRule {
  return {
    action: wildcardToRegExp(rule.action),
    resource: wildcardToRegExp(rule.resource),
    bareCommand: rule.resource.endsWith(" *")
      ? wildcardToRegExp(rule.resource.slice(0, -2))
      : undefined,
    effect: rule.effect,
  };
}

export function ruleMatches(rule: CompiledRule, action: string, resource: string): boolean {
  if (!rule.action.test(action)) return false;
  if (rule.resource.test(resource)) return true;
  return action === "shell" && rule.bareCommand?.test(resource) === true;
}

export function evaluatePermissionRules(
  rules: readonly CompiledRule[],
  action: string,
  resource: string,
): PermissionEffect | undefined {
  for (let i = rules.length - 1; i >= 0; i--) {
    if (ruleMatches(rules[i], action, resource)) return rules[i].effect;
  }
  return undefined;
}

export function deniedTools(rules: readonly CompiledRule[], names: readonly string[]): string[] {
  return names.filter((name) =>
    evaluatePermissionRules(rules, name, "*") === "deny" &&
    !rules.some((rule) => rule.effect !== "deny" && rule.action.test(name)));
}

export function isPathOutsideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}
