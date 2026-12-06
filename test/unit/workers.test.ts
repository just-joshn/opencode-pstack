import { test } from "node:test";
import { expect } from "expect";
import {
  newSessionID,
  messageID as relayMessageID,
} from "../../plugins/pstack/src/host-session.ts";
import {
  lastReply,
  parseWorkerOptions,
} from "../../plugins/pstack/src/workers.ts";

await test("a pre-recorded session ID has OpenCode's descending layout, so a retry adopts the same session", () => {
  const first = newSessionID();
  expect(first).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  expect(newSessionID()).not.toBe(first);
});

await test("a relayed report's message ID is derived from its event, so every observer computes the same one", () => {
  const id = relayMessageID(1_796_000_000_000, "run_a:ses_w:evt_1");
  expect(id).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  expect(relayMessageID(1_796_000_000_000, "run_a:ses_w:evt_1")).toBe(id);
  expect(relayMessageID(1_796_000_000_000, "run_a:ses_w:evt_2")).not.toBe(id);
  expect(relayMessageID(1_796_000_000_001, "run_a:ses_w:evt_1") > id).toBe(
    true,
  );
});

await test("options keep only well-formed hosts, and the depth defaults to OpenCode's own default of one", () => {
  expect(parseWorkerOptions({})).toEqual({ hosts: [], subagentDepth: 1 });
  expect(
    parseWorkerOptions({
      subagent_depth: 3,
      hosts: [
        {
          name: "box",
          url: "https://box",
          directory: "/srv/repo",
          headers: { authorization: "Bearer x", ignored: 1 },
        },
        { name: "no-url", directory: "/srv" },
        { name: "file", url: "file:///srv", directory: "/srv" },
        { name: "userinfo", url: "https://user:pass@box", directory: "/srv" },
        { name: "query", url: "https://box/?token=example", directory: "/srv" },
        "nonsense",
      ],
    }),
  ).toEqual({
    hosts: [
      {
        name: "box",
        url: "https://box",
        directory: "/srv/repo",
        headers: { authorization: "Bearer x" },
      },
    ],
    subagentDepth: 3,
  });
  for (const depth of [0, -1, 1.5, "2"])
    expect(parseWorkerOptions({ subagent_depth: depth }).subagentDepth).toBe(1);
});

await test("a worker's report is its last assistant text", () => {
  expect(
    lastReply([
      { type: "assistant", content: [{ type: "text", text: "first" }] },
      { type: "user", content: "follow-up" },
      {
        type: "assistant",
        content: [
          { type: "tool" },
          { type: "text", text: "final " },
          { type: "text", text: "report" },
        ],
      },
      { type: "assistant", content: [{ type: "tool" }] },
    ]),
  ).toBe("final \nreport");
  expect(lastReply([{ type: "user", content: "only" }])).toBe("");
});
