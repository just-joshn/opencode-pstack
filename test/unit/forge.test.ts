import { test } from "node:test";
import { expect } from "expect";
import { checkMergeReadiness } from "../../plugins/pstack/src/forge.ts";

const head = "a".repeat(40);
const baseHead = "b".repeat(40);
const commit = "c".repeat(40);
const target = {
  forge: "github" as const,
  repository: "example/project",
  pullRequest: 8,
  baseRef: "main",
  baseHead,
};
const receipt = {
  id: "receipt-123",
  head,
  reviewID: 123,
  result: "PASS" as const,
};
const pull = {
  number: 8,
  state: "open",
  draft: false,
  merged: false,
  mergeable: true,
  mergeable_state: "clean",
  head: { sha: head },
  base: { ref: "main", repo: { full_name: "example/project" } },
  user: { id: 11 },
};
const review = {
  body: `PASS\npstack receipt: ${receipt.id}\nBase: main at ${baseHead}\n\nThe live check passed.`,
  id: 123,
  commit_id: head,
  user: { id: 22 },
  state: "COMMENTED",
};

function forge(
  options: {
    pull?: unknown;
    review?: unknown;
    baseHead?: string;
  } = {},
) {
  const reads: string[] = [];
  const request = (endpoint: string): Promise<unknown> => {
    reads.push(endpoint);
    if (endpoint.endsWith("/reviews/123"))
      return Promise.resolve(options.review ?? review);
    if (endpoint.endsWith("/git/ref/heads/main"))
      return Promise.resolve({ object: { sha: options.baseHead ?? baseHead } });
    return Promise.resolve(options.pull ?? pull);
  };
  return { reads, request };
}

await test("readiness requires the forge to report an independent review of the pinned head", async () => {
  for (const invalid of [
    { ...review, id: 124 },
    { ...review, user: pull.user },
    { ...review, commit_id: baseHead },
    { ...review, body: "Looks fine. PASS." },
    { ...review, body: review.body.replace(receipt.id, "another-receipt") },
    { ...review, state: "DISMISSED" },
  ]) {
    const { request } = forge({ review: invalid });
    await expect(checkMergeReadiness(request, target, receipt)).rejects.toThrow(
      "independent passing review",
    );
  }
});

await test("stale head, stale base, retargeting and unsupported forges are not ready", async () => {
  for (const fixture of [
    { pull: { ...pull, head: { sha: baseHead } } },
    { pull: { ...pull, base: { ...pull.base, ref: "other" } } },
    { baseHead: commit },
    { pull: { ...pull, mergeable_state: "blocked" } },
  ]) {
    const { request } = forge(fixture);
    await expect(checkMergeReadiness(request, target, receipt)).rejects.toThrow(
      /head moved|base branch moved|different base|not consider/,
    );
  }
  const { request, reads } = forge();
  await expect(
    checkMergeReadiness(request, { ...target, forge: "origin" }, receipt),
  ).rejects.toThrow("require a GitHub PR");
  expect(reads).toEqual([]);
});

await test("a ready PR is checked with reads of the PR, review and base", async () => {
  const { reads, request } = forge();
  await checkMergeReadiness(request, target, receipt);
  expect(reads).toEqual([
    "repos/example/project/pulls/8",
    "repos/example/project/pulls/8/reviews/123",
    "repos/example/project/git/ref/heads/main",
  ]);
});
