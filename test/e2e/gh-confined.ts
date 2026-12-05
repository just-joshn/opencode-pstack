#!/usr/bin/env node
/**
 * A `gh` that only reaches one disposable repository, for model-driven end-to-end runs. It sits first on the test
 * server's PATH. The real `gh` runs with the operator's keyring login, so no token is ever in the model's environment.
 *
 *   OC_PSTACK_E2E_REPO       owner/name, the only repository allowed
 *   OC_PSTACK_E2E_REAL_GH    the real gh binary
 *   OC_PSTACK_E2E_GH_CONFIG  the real gh config folder (holds no token; the token is in the keyring)
 *   OC_PSTACK_E2E_REAL_HOME  the operator's HOME, which the keyring lookup needs; only the real gh runs with it
 *
 * Allowed: pr, issue, run, workflow and label, which always run with a trailing `--repo <that repository>` (the last
 * --repo wins, whatever form an earlier one took); `repo view` of that repository; REST calls under
 * repos/<that repository>/ that stay inside it; and GraphQL queries whose only root field is that repository.
 * Everything else, `gh auth` included, is refused.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const repo = (process.env["OC_PSTACK_E2E_REPO"] ?? "").toLowerCase();
const realGh = process.env["OC_PSTACK_E2E_REAL_GH"] ?? "";
const config = process.env["OC_PSTACK_E2E_GH_CONFIG"] ?? "";
const args = process.argv.slice(2);

function refuse(reason: string): never {
  process.stderr.write(
    `gh (e2e): refused: ${reason}. This environment only reaches ${repo}.\n`,
  );
  process.exit(4);
}

function allFlags(names: readonly string[]) {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    for (const name of names) {
      if (arg === name) {
        if (index + 1 >= args.length) refuse(`flag ${name} requires a value`);
        index++;
        const value = args[index];
        if (value === undefined) refuse(`flag ${name} requires a value`);
        values.push(value);
      } else if (arg.startsWith(`${name}=`)) {
        values.push(arg.slice(name.length + 1));
      }
    }
  }
  return values;
}

function normalizeRepoSpec(value: string) {
  return value
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

function checkRepoArgs() {
  if (allFlags(["--hostname"]).length > 0) refuse("--hostname is not allowed");
  for (const arg of args) {
    const urlMatch = /github\.com[/:]([^/\s]+\/[^/\s?#]+)/i.exec(arg);
    const spec = urlMatch?.[1];
    if (spec !== undefined && normalizeRepoSpec(spec) !== repo)
      refuse("GitHub URLs must target the disposable repository");
  }
  if (
    allFlags(["--repo", "-R", "--branch-repo"]).some(
      (value) => normalizeRepoSpec(value) !== repo,
    )
  )
    refuse("--repo must name the disposable repository");
}

/** Pins the repository with a trailing flag, before any `--`, so it overrides every earlier form. */
function withRepoFlag() {
  const end = args.indexOf("--");
  return end === -1
    ? [...args, "--repo", repo]
    : [...args.slice(0, end), "--repo", repo, ...args.slice(end)];
}

const API_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--cache",
  "-p",
  "--preview",
  "--input",
  "--hostname",
]);

/** A short value flag, alone or with its value attached, after any `-i` booleans it is clustered with. */
const SHORT_API_FLAG = /^-i*([XHfFqtp])(.*)$/s;

function parseApiArgs(apiArgs: readonly string[]) {
  const positionals: string[] = [];
  const fields: { readonly raw: boolean; readonly spec: string }[] = [];
  let method = "GET";
  for (let index = 0; index < apiArgs.length; index++) {
    const arg = apiArgs[index];
    if (arg === undefined) continue;
    if (arg === "--") {
      positionals.push(...apiArgs.slice(index + 1));
      break;
    }
    const short = arg.startsWith("--") ? null : SHORT_API_FLAG.exec(arg);
    const shortFlag = short?.[1];
    const eq = arg.indexOf("=");
    const flagBeforeEquals = eq === -1 ? arg : arg.slice(0, eq);
    const flagName =
      shortFlag === undefined ? flagBeforeEquals : `-${shortFlag}`;
    if (flagName === "--hostname" || flagName === "--input")
      refuse(`${flagName} is not allowed with gh api`);
    if (!API_VALUE_FLAGS.has(flagName)) {
      if (!arg.startsWith("-")) positionals.push(arg);
      continue;
    }
    const shortValue = short?.[2];
    const valueAfterEquals = eq === -1 ? undefined : arg.slice(eq + 1);
    const attachedShort =
      shortValue === "" ? undefined : shortValue?.replace(/^=/, "");
    const inline = short === null ? valueAfterEquals : attachedShort;
    const value = inline ?? apiArgs[++index];
    if (value === undefined) refuse(`flag ${flagName} requires a value`);
    switch (flagName) {
      case "-X":
      case "--method":
        method = value.toUpperCase();
        break;
      case "-f":
      case "--raw-field":
        fields.push({ raw: true, spec: value });
        break;
      case "-F":
      case "--field":
        fields.push({ raw: false, spec: value });
        break;
    }
  }
  if (positionals.length !== 1)
    refuse("gh api requires exactly one endpoint argument");
  const endpoint = positionals[0];
  if (endpoint === undefined)
    refuse("gh api requires exactly one endpoint argument");
  return { endpoint, method, fields };
}

const GRAPHQL_ROOT_FIELDS = new Set(["repository", "rateLimit", "__typename"]);
const GRAPHQL_ESCAPING_FIELDS = new Set([
  "repositories",
  "repositoriesContributedTo",
  "topRepositories",
  "starredRepositories",
  "watching",
  "pinnedItems",
  "pinnableItems",
  "itemShowcase",
  "gist",
  "gists",
  "organization",
  "organizations",
  "forks",
  "parent",
  "templateRepository",
  "contributionsCollection",
  "sponsoring",
  "sponsorshipsAsSponsor",
  "sponsorshipsAsMaintainer",
  "project",
  "projects",
  "projectV2",
  "projectsV2",
]);
const GRAPHQL_TOKEN =
  /[\s,\uFEFF]+|#[^\n\r]*|("(?:\\.|[^"\\\n\r])*"|\.\.\.|\$?[_A-Za-z][_0-9A-Za-z]*|-?\d[\d.eE+-]*|[{}()[\]:=!@|&])/y;

function graphqlTokens(query: string) {
  if (query.includes('"""')) refuse("GraphQL block strings are not allowed");
  const tokens: string[] = [];
  GRAPHQL_TOKEN.lastIndex = 0;
  while (GRAPHQL_TOKEN.lastIndex < query.length) {
    const at = GRAPHQL_TOKEN.lastIndex;
    const match = GRAPHQL_TOKEN.exec(query);
    if (match?.index !== at) refuse("GraphQL query has unsupported syntax");
    const token = match[1];
    if (token !== undefined && token !== "") tokens.push(token);
  }
  return tokens;
}

function checkRepositoryCall(
  tokens: readonly string[],
  at: number,
  variables: ReadonlyMap<string, string>,
) {
  if (tokens[at] !== "(")
    refuse("GraphQL repository() must name owner and name");
  const named = new Map<string, string>();
  let index = at + 1;
  while (tokens[index] !== ")") {
    const [key, colon, value] = [
      tokens[index],
      tokens[index + 1],
      tokens[index + 2],
    ];
    if (
      key === undefined ||
      key === "" ||
      colon !== ":" ||
      value === undefined ||
      value === ""
    )
      refuse("GraphQL repository() arguments must be owner and name");
    let resolved: string | undefined;
    if (value.startsWith("$")) resolved = variables.get(value.slice(1));
    else if (value.startsWith('"')) {
      const parsed: unknown = JSON.parse(value);
      resolved = typeof parsed === "string" ? parsed : undefined;
    } else resolved = undefined;
    if (resolved === undefined)
      refuse(
        "GraphQL repository() arguments must be strings or supplied variables",
      );
    named.set(key, resolved.toLowerCase());
    index += 3;
  }
  const owner = named.get("owner");
  const name = named.get("name");
  if (
    named.size !== 2 ||
    owner === undefined ||
    name === undefined ||
    `${owner}/${name}` !== repo
  )
    refuse(
      "GraphQL repository() must name the disposable repository as owner and name",
    );
}

function checkGraphql(
  fields: readonly { readonly raw: boolean; readonly spec: string }[],
) {
  const variables = new Map<string, string>();
  for (const field of fields) {
    const eq = field.spec.indexOf("=");
    if (eq <= 0) refuse("invalid GraphQL field");
    const value = field.spec.slice(eq + 1);
    if (!field.raw && value.startsWith("@"))
      refuse("reading GraphQL fields from files or stdin is not allowed");
    variables.set(field.spec.slice(0, eq), value);
  }
  const query = variables.get("query") ?? "";
  if (!query) refuse("GraphQL calls require an inline query");
  const tokens = graphqlTokens(query);
  let braces = 0;
  let parens = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === "{") braces++;
    else if (token === "}") braces--;
    else if (token === "(") parens++;
    else if (token === ")") parens--;
    if (parens > 0) continue;
    if (braces === 1 && token === "...")
      refuse("GraphQL fragments are not allowed at the query root");
    if (!/^[_A-Za-z]/.test(token)) continue;
    if (token === "mutation" || token === "subscription")
      refuse("GraphQL mutations are not allowed; use gh pr or gh issue");
    if (token === "fragment")
      refuse(
        "GraphQL fragment definitions are not allowed; use inline fragments",
      );
    if (GRAPHQL_ESCAPING_FIELDS.has(token))
      refuse(`GraphQL field ${token} reaches beyond the disposable repository`);
    const aliased = tokens[index + 1] === ":";
    if (braces === 1 && !aliased && !GRAPHQL_ROOT_FIELDS.has(token))
      refuse(
        "GraphQL queries must be scoped to repository(owner: $owner, name: $repo)",
      );
    if (token === "repository")
      checkRepositoryCall(tokens, index + 1, variables);
  }
}

const ESCAPING_REST_PATH =
  /^repos\/[^/]+\/[^/]+\/(?:forks|generate|transfer)(?:\/|$)/;

function normalizeRestPath(endpoint: string) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(endpoint) || endpoint.includes("\\"))
    refuse("REST endpoint must be a relative API path");
  const bare = endpoint.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    refuse("malformed percent-encoding in REST endpoint");
  }
  const segments = decoded.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === ".."))
    refuse("path traversal segments are not allowed in REST endpoints");
  return path.posix.normalize(segments.join("/")).toLowerCase();
}

if (!repo || !realGh) refuse("the e2e wrapper is not configured");
const [command, sub] = args;
let forwarded = args;

switch (command) {
  case "pr":
  case "issue":
  case "run":
  case "workflow":
  case "label":
    if (
      (command === "issue" && sub === "transfer") ||
      (command === "label" && sub === "clone")
    )
      refuse(`gh ${command} ${sub} reaches another repository`);
    checkRepoArgs();
    forwarded = withRepoFlag();
    break;
  case "repo":
    if (sub !== "view")
      refuse("only `gh repo view` of the disposable repository is allowed");
    checkRepoArgs();
    // `repo view` takes at most one repository argument: with the disposable one first, any other makes gh fail.
    forwarded = [
      "repo",
      "view",
      repo,
      ...args.slice(2).filter((arg) => normalizeRepoSpec(arg) !== repo),
    ];
    break;
  case "api": {
    const { endpoint, method, fields } = parseApiArgs(args.slice(1));
    if (endpoint === "graphql") {
      checkGraphql(fields);
      break;
    }
    const restPath = normalizeRestPath(endpoint);
    if (restPath === "user" && method === "GET") break;
    if (!restPath.startsWith(`repos/${repo}/`))
      refuse("REST calls must stay under the disposable repository");
    if (ESCAPING_REST_PATH.test(restPath))
      refuse(
        "forking, generating or transferring the repository is not allowed",
      );
    break;
  }
  case undefined:
  default:
    refuse(`gh ${command ?? ""} is not available here`);
}

// The keyring item is found only under the operator's real HOME; git that gh runs still reads GIT_CONFIG_GLOBAL.
const env = {
  ...process.env,
  GH_CONFIG_DIR: config,
  GH_PROMPT_DISABLED: "1",
  HOME: process.env["OC_PSTACK_E2E_REAL_HOME"] ?? process.env["HOME"],
};
for (const name of [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_REPO",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
])
  Reflect.deleteProperty(env, name);
const result = spawnSync(realGh, forwarded, { stdio: "inherit", env });
process.exit(result.status ?? 1);
