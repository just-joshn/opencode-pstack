import { test } from "node:test";
import { expect } from "expect";
import { mergeVerified } from "../../plugins/pstack/src/forge.ts";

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
    merge?: unknown;
    readback?: unknown;
  } = {},
) {
  const writes: { endpoint: string; expectedHead: string }[] = [];
  const request = (
    endpoint: string,
    expectedHead?: string,
  ): Promise<unknown> => {
    if (expectedHead !== undefined) {
      writes.push({ endpoint, expectedHead });
      return Promise.resolve(options.merge ?? { merged: true, sha: commit });
    }
    if (endpoint.endsWith("/reviews/123"))
      return Promise.resolve(options.review ?? review);
    if (endpoint.endsWith("/git/ref/heads/main"))
      return Promise.resolve({ object: { sha: options.baseHead ?? baseHead } });
    return Promise.resolve(
      writes.length === 0
        ? (options.pull ?? pull)
        : (options.readback ?? {
            ...pull,
            merged: true,
            merge_commit_sha: commit,
          }),
    );
  };
  return { writes, request };
}

await test("the forge must report an independent review of the pinned head before any merge", async () => {
  for (const invalid of [
    { ...review, id: 124 },
    { ...review, user: pull.user },
    { ...review, commit_id: baseHead },
    { ...review, body: "Looks fine. PASS." },
    { ...review, body: review.body.replace(receipt.id, "another-receipt") },
    { ...review, state: "DISMISSED" },
  ]) {
    const { writes, request } = forge({ review: invalid });
    await expect(mergeVerified(request, target, receipt)).rejects.toThrow(
      "independent passing review",
    );
    expect(writes).toEqual([]);
  }
});

await test("stale head, stale base, retargeting and unsupported forges never send a merge", async () => {
  for (const fixture of [
    { pull: { ...pull, head: { sha: baseHead } } },
    { pull: { ...pull, base: { ...pull.base, ref: "other" } } },
    { baseHead: commit },
    { pull: { ...pull, mergeable_state: "blocked" } },
  ]) {
    const { request, writes } = forge(fixture);
    await expect(mergeVerified(request, target, receipt)).rejects.toThrow(
      /head moved|base branch moved|different base|not consider/,
    );
    expect(writes).toEqual([]);
  }
  const { request, writes } = forge();
  await expect(
    mergeVerified(request, { ...target, forge: "origin" }, receipt),
  ).rejects.toThrow("Origin");
  expect(writes).toEqual([]);
});

await test("the exact head is a write precondition and readback must confirm the landed commit", async () => {
  const { writes, request } = forge();
  await expect(mergeVerified(request, target, receipt)).resolves.toBe(commit);
  expect(writes).toEqual([
    { endpoint: "repos/example/project/pulls/8/merge", expectedHead: head },
  ]);

  const rejected = forge({ merge: { merged: false } });
  await expect(
    mergeVerified(rejected.request, target, receipt),
  ).rejects.toThrow("did not confirm");
  const unconfirmed = forge({
    readback: { ...pull, merged: true, merge_commit_sha: baseHead },
  });
  await expect(
    mergeVerified(unconfirmed.request, target, receipt),
  ).rejects.toThrow("PR readback");
});
