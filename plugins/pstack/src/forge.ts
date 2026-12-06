import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Schema } from "effect";
import { isRecord } from "./values.ts";

export const MergeTarget = Schema.Struct({
  forge: Schema.Literals(["github", "origin"]),
  repository: Schema.String,
  pullRequest: Schema.Int,
  baseRef: Schema.String,
  baseHead: Schema.String,
});
export type MergeTarget = typeof MergeTarget.Type;

export interface MergeApproval {
  readonly id: string;
  readonly head: string;
  readonly reviewID: number;
  readonly result: "PASS" | "PASS+NOTES";
}

type GitHub = (endpoint: string, expectedHead?: string) => Promise<unknown>;
const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const repository = /^[a-z\d-]+\/[a-z\d._-]+$/i;

async function request(
  signal: AbortSignal,
  method: "GET" | "POST" | "PUT",
  endpoint: string,
  fields: readonly string[] = [],
): Promise<unknown> {
  const { stdout } = await exec(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      "--method",
      method,
      endpoint,
      ...fields,
    ],
    {
      signal,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    },
  );
  const response: unknown = JSON.parse(stdout);
  return response;
}

export function gitHub(
  signal: AbortSignal,
  beforeWrite: () => Promise<void>,
): GitHub {
  return async (endpoint, expectedHead) => {
    if (expectedHead !== undefined) await beforeWrite();
    try {
      return expectedHead === undefined
        ? await request(signal, "GET", endpoint)
        : await request(signal, "PUT", endpoint, [
            "-f",
            `sha=${expectedHead}`,
            "-f",
            "merge_method=squash",
          ]);
    } catch {
      if (expectedHead !== undefined)
        throw new Error(
          "GitHub did not confirm the merge. Read the PR before retrying.",
        );
      throw new Error("GitHub did not return the required PR evidence.");
    }
  };
}

function field(record: unknown, ...keys: string[]): unknown {
  for (const key of keys) record = isRecord(record) ? record[key] : undefined;
  return record;
}

function pullEndpoint(target: MergeTarget, head: string) {
  if (target.forge !== "github")
    throw new Error(
      "Origin does not expose an exact-head merge through this plugin.",
    );
  const ref = target.baseRef.split("/");
  if (
    !repository.test(target.repository) ||
    target.repository.includes("..") ||
    !Number.isSafeInteger(target.pullRequest) ||
    target.pullRequest < 1 ||
    !sha.test(head) ||
    !sha.test(target.baseHead) ||
    ref.some(
      (segment) =>
        !/^[a-z\d._-]+$/i.test(segment) ||
        segment.includes("..") ||
        segment === ".",
    )
  )
    throw new Error(
      "A guarded GitHub action needs an exact repository, PR, verified head, base ref and head.",
    );
  return `repos/${target.repository}/pulls/${String(target.pullRequest)}`;
}

type ReviewVerdict = Pick<MergeApproval, "id" | "head"> & {
  readonly result: MergeApproval["result"] | "FAIL";
};

function reviewHeader(
  target: MergeTarget,
  receipt: Pick<ReviewVerdict, "id" | "result">,
) {
  return `${receipt.result}\npstack receipt: ${receipt.id}\nBase: ${target.baseRef} at ${target.baseHead}`;
}

export async function publishReview(
  target: MergeTarget,
  verdict: ReviewVerdict,
  summary: string,
  signal: AbortSignal,
) {
  const endpoint = pullEndpoint(target, verdict.head);
  const body = `${reviewHeader(target, verdict)}\n\n${summary}`;
  let review: unknown;
  try {
    review = await request(signal, "POST", `${endpoint}/reviews`, [
      "-f",
      `body=${body}`,
      "-f",
      "event=COMMENT",
      "-f",
      `commit_id=${verdict.head}`,
    ]);
  } catch {
    throw new Error(
      "GitHub did not confirm the verifier's review. Read the PR before retrying.",
    );
  }
  const id = field(review, "id");
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    field(review, "commit_id") !== verdict.head ||
    field(review, "body") !== body
  )
    throw new Error(
      "GitHub did not return the verifier's posted review for this head.",
    );
  return id;
}

export async function mergeVerified(
  github: GitHub,
  target: MergeTarget,
  receipt: MergeApproval,
) {
  const root = `repos/${target.repository}`;
  const endpoint = pullEndpoint(target, receipt.head);
  if (!Number.isSafeInteger(receipt.reviewID) || receipt.reviewID < 1)
    throw new Error("A merge needs the verifier's posted review ID.");
  const pull = await github(endpoint);
  const author = field(pull, "user", "id");
  if (
    typeof author !== "number" ||
    field(pull, "number") !== target.pullRequest ||
    String(field(pull, "base", "repo", "full_name")).toLowerCase() !==
      target.repository.toLowerCase() ||
    field(pull, "state") !== "open" ||
    field(pull, "draft") !== false ||
    field(pull, "merged") !== false
  )
    throw new Error("GitHub did not return the requested open, ready PR.");
  if (field(pull, "head", "sha") !== receipt.head)
    throw new Error("The PR head moved since verification.");
  if (field(pull, "base", "ref") !== target.baseRef)
    throw new Error("The PR targets a different base.");
  if (
    field(pull, "mergeable") !== true ||
    field(pull, "mergeable_state") !== "clean"
  )
    throw new Error(
      "GitHub does not consider the current head ready to merge.",
    );

  const review = await github(
    `${endpoint}/reviews/${String(receipt.reviewID)}`,
  );
  const reviewer = field(review, "user", "id");
  const status = field(review, "state");
  const body = field(review, "body");
  if (
    field(review, "id") !== receipt.reviewID ||
    typeof reviewer !== "number" ||
    reviewer === author ||
    (status !== "APPROVED" && status !== "COMMENTED") ||
    field(review, "commit_id") !== receipt.head ||
    typeof body !== "string" ||
    !body.startsWith(`${reviewHeader(target, receipt)}\n\n`)
  )
    throw new Error(
      "GitHub did not confirm an independent passing review for the verified head.",
    );

  const base = await github(`${root}/git/ref/heads/${target.baseRef}`);
  if (field(base, "object", "sha") !== target.baseHead)
    throw new Error("The base branch moved since verification.");

  const result = await github(`${endpoint}/merge`, receipt.head);
  const commit = field(result, "sha");
  if (
    field(result, "merged") !== true ||
    typeof commit !== "string" ||
    !sha.test(commit)
  )
    throw new Error("GitHub did not confirm the merge.");
  const merged = await github(endpoint);
  if (
    field(merged, "merged") !== true ||
    field(merged, "merge_commit_sha") !== commit ||
    field(merged, "head", "sha") !== receipt.head ||
    field(merged, "base", "ref") !== target.baseRef
  )
    throw new Error(
      "GitHub could not confirm the expected merge in PR readback.",
    );
  return commit;
}
