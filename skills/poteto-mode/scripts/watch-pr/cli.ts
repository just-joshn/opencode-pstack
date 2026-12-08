import { setTimeout as delay } from "node:timers/promises";
import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from "commander";
import { GhGitHubReader, discoverStack, resolveContext } from "./github.ts";
import {
  queryUntilAnswered,
  runQueued,
  runSimple,
  verdictFactory,
  type WatchClock,
} from "./policy.ts";
import { renderJson, renderPretty } from "./render.ts";
import type * as T from "./types.ts";
import { nonEmpty, parsePrNumber } from "./types.ts";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface CliOptions {
  readonly owner: string | null;
  readonly repo: string | null;
  readonly pr: T.PrNumber | null;
  readonly mode: T.WatchMode;
  readonly stackPrs: readonly T.PrNumber[];
  readonly statusOnly: boolean;
  readonly pretty: boolean;
  readonly polling: T.PollingOptions;
}
function positiveNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0)
    throw new InvalidArgumentError("must be greater than zero");
  return parsed;
}
function nonNegativeNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0)
    throw new InvalidArgumentError("must be zero or greater");
  return parsed;
}
function positiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0)
    throw new InvalidArgumentError("must be a positive integer");
  return parsed;
}
function prNumber(value: string): T.PrNumber {
  try {
    return parsePrNumber(Number(value.replace(/^#/, "")));
  } catch {
    throw new InvalidArgumentError("must be a positive integer");
  }
}
function stackPrList(value: string): T.NonEmpty<T.PrNumber> {
  const numbers = value.split(",").map((part) => prNumber(part.trim()));
  if (new Set(numbers).size !== numbers.length)
    throw new InvalidArgumentError("contains a duplicate PR");
  const parsed = nonEmpty(numbers);
  if (parsed === null) throw new InvalidArgumentError("cannot be empty");
  return parsed;
}
interface RawOptions {
  readonly owner?: string;
  readonly repo?: string;
  readonly pr?: T.PrNumber;
  readonly stack: boolean;
  readonly queuedStack: boolean;
  readonly stackPrs?: T.NonEmpty<T.PrNumber>;
  readonly interval: number;
  readonly sweepInterval: number;
  readonly timeout: number;
  readonly maxQueryErrors: number;
  readonly statusOnly: boolean;
  readonly allowDraft: boolean;
  readonly pretty: boolean;
}
export function parseArgs(
  argv: readonly string[],
  io: Pick<CliRuntime, "stdout" | "stderr">
): CliOptions {
  const program = new Command("watch-pr")
    .description(
      "Watch one pull request, a connected stack, or an immutable queued stack.\nJSON (NDJSON while polling) is the default; --pretty renders human text."
    )
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .exitOverride()
    .option("--owner <owner>", "GitHub repository owner")
    .option("--repo <repo>", "GitHub repository name")
    .option("--pr <number>", "pull request number", prNumber)
    .addOption(
      new Option("--stack", "watch the connected open stack")
        .default(false)
        .conflicts("queuedStack")
    )
    .option(
      "--queued-stack",
      "watch the captured stack until all PRs merge",
      false
    )
    .option(
      "--stack-prs <n,...>",
      "frozen bottom-to-top queue (queued mode only)",
      stackPrList
    )
    .option("--interval <seconds>", "poll interval", positiveNumber, 60)
    .option(
      "--sweep-interval <seconds>",
      "whole-stack sweep interval",
      positiveNumber,
      300
    )
    .option(
      "--timeout <seconds>",
      "deadline; 0 disables it",
      nonNegativeNumber,
      0
    )
    .option(
      "--max-query-errors <count>",
      "consecutive query-error budget",
      positiveInteger,
      5
    )
    .option(
      "--status-only",
      "print one status table and exit 0; exit 7 at the first failed query",
      false
    )
    .option("--allow-draft", "do not treat a draft as a merge gate", false)
    .option("--pretty", "render human text instead of JSON", false);
  program.parse(argv, { from: "user" });
  const raw = program.opts<RawOptions>();
  if (raw.stackPrs !== undefined && !raw.queuedStack)
    program.error("error: --stack-prs requires --queued-stack");
  return {
    owner: raw.owner ?? null,
    repo: raw.repo ?? null,
    pr: raw.pr ?? null,
    mode: raw.queuedStack ? "queued-stack" : raw.stack ? "stack" : "single",
    stackPrs: raw.stackPrs ?? [],
    statusOnly: raw.statusOnly,
    pretty: raw.pretty,
    polling: {
      interval: raw.interval,
      sweepInterval: raw.sweepInterval,
      timeout: raw.timeout,
      maxQueryErrors: raw.maxQueryErrors,
      allowDraft: raw.allowDraft,
    },
  };
}
export interface CliRuntime {
  readonly reader: T.GitHubReader;
  readonly clock: WatchClock;
  readonly stdout: (value: string) => void;
  readonly stderr: (value: string) => void;
  readonly cancel?: () => void;
}
function realRuntime(): CliRuntime {
  const controller = new AbortController();
  return {
    reader: new GhGitHubReader(controller.signal),
    cancel: () => controller.abort(new Error("watch-pr deadline passed")),
    clock: {
      now: () => performance.now() / 1_000,
      observedAt: () => new Date().toISOString(),
      sleep: async (seconds) => {
        await delay(seconds * 1_000);
      },
    },
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
  };
}
export async function main(
  argv: readonly string[],
  runtime: CliRuntime = realRuntime()
): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv, runtime);
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    return error.exitCode === 0 ? 0 : 64;
  }
  const render = options.pretty ? renderPretty : renderJson;
  const timeout = options.polling.timeout;
  const startedAt = runtime.clock.now();
  const progress = progressTracker(options.mode);
  let done = false;
  const emit = (verdict: T.ProgressVerdict): void => {
    if (done) return;
    progress.observe(verdict);
    runtime.stdout(render(verdict));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    if (timeout === 0) return;
    const expiresAt = performance.now() + timeout * 1_000;
    const schedule = (): void => {
      const remaining = expiresAt - performance.now();
      if (remaining <= 0) resolve("deadline");
      else timer = setTimeout(schedule, Math.min(Math.ceil(remaining), MAX_TIMER_DELAY_MS));
    };
    schedule();
  });
  const work = watch(options, runtime, emit, startedAt);
  const outcome = await Promise.race([work, deadline]).finally(() => {
    done = true;
    clearTimeout(timer);
  });
  if (outcome === "deadline") runtime.cancel?.();
  const verdict: T.TerminalVerdict =
    outcome === "deadline" ||
    (timeout > 0 &&
      outcome.kind !== "TIMEOUT" &&
      runtime.clock.now() - startedAt >= timeout)
      ? {
          ...verdictFactory(runtime.clock, options.mode)({
            kind: "TIMEOUT",
            terminal: true,
            exitCode: 5,
            reason: progress.timeoutReason(),
          }),
          sequence: progress.lastSequence() + 1,
        }
      : outcome;
  runtime.stdout(render(verdict));
  return verdict.exitCode;
}
async function watch(
  options: CliOptions,
  runtime: CliRuntime,
  emit: (verdict: T.ProgressVerdict) => void,
  startedAt: number
): Promise<T.TerminalVerdict> {
  const dependencies = { reader: runtime.reader, clock: runtime.clock, emit };
  const sequence = { value: 0 };
  const resolved = await queryUntilAnswered({
    dependencies,
    mode: options.mode,
    sequence,
    statusOnly: options.statusOnly,
    options: options.polling,
    startedAt,
    query: async (): Promise<T.NonEmpty<T.PrContext>> => {
      const seed = await resolveContext({
        reader: runtime.reader,
        owner: options.owner,
        repo: options.repo,
        pr: options.pr ?? options.stackPrs[0] ?? null,
      });
      return (
        nonEmpty(options.stackPrs.map((number) => ({ ...seed, number }))) ??
        (options.mode === "single"
          ? [seed]
          : await discoverStack(runtime.reader, seed))
      );
    },
  });
  if (resolved.kind !== "answered") return resolved;
  const contexts = resolved.value;
  return options.mode === "queued-stack" && !options.statusOnly
    ? runQueued({ dependencies, contexts, options: options.polling, startedAt, sequence })
    : runSimple({
        dependencies,
        contexts,
        mode: options.mode,
        statusOnly: options.statusOnly,
        options: options.polling,
        startedAt,
        sequence,
      });
}
function progressTracker(mode: T.WatchMode) {
  let sequence = 0;
  let reason: T.TimeoutVerdict["reason"] = { kind: "no-status" };
  let frontier: T.PrContext | null = null;
  let unmerged: number | null = null;
  return {
    lastSequence: () => sequence,
    timeoutReason: () => reason,
    observe(verdict: T.ProgressVerdict): void {
      sequence = verdict.sequence;
      if (verdict.kind === "RETRY") {
        reason = { kind: "status-unavailable", failure: verdict.failure };
        return;
      }
      if (verdict.kind === "STATUS" && verdict.reason === "whole-stack-sweep")
        unmerged = verdict.rows.filter((row) => row.kind !== "merged").length;
      if (verdict.kind === "ADVANCE") {
        frontier = verdict.frontier;
        unmerged = verdict.remaining;
      }
      if (verdict.kind === "WAITING") {
        frontier = verdict.frontier;
        if (verdict.reason.kind === "merge-queue")
          unmerged = verdict.reason.unmergedCount;
        else if (verdict.reason.kind === "no-checks-yet")
          reason = { kind: "no-checks-yet" };
        else if (mode !== "queued-stack")
          reason = { kind: "pending-checks", pending: verdict.reason.pending };
      }
      if (mode === "queued-stack" && frontier !== null && unmerged !== null)
        reason = { kind: "queued-stack", frontier, unmergedCount: unmerged };
    },
  };
}
