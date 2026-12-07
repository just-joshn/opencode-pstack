import { isRecord, nonEmptyString } from "./values.ts";

export interface Approval {
  readonly sessionID: string;
  readonly kind: "permission" | "form";
  readonly title: string;
  readonly detail: string;
}

export type Approvals =
  | { readonly ok: true; readonly items: readonly Approval[] }
  | { readonly ok: false; readonly reason: string };

/** One selectable line of the status dialog. `detail` is the full text shown on Enter. */
export interface StatusRow {
  readonly value: string;
  readonly category: string;
  readonly title: string;
  readonly description?: string;
  readonly footer?: string;
  readonly detail: string;
}

const DESCRIPTION_LIMIT = 90;

function field(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return nonEmptyString(value) ? value : undefined;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function oneLine(text: string, limit = DESCRIPTION_LIMIT) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function age(now: number, then: unknown) {
  if (typeof then !== "number") return undefined;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${String(seconds)}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48
    ? `${String(hours)}h ago`
    : `${String(Math.round(hours / 24))}d ago`;
}

function joined(parts: readonly (string | undefined)[], separator = " · ") {
  return parts.filter(nonEmptyString).join(separator);
}

function lines(entries: readonly (readonly [string, string | undefined])[]) {
  return entries
    .filter((entry): entry is readonly [string, string] =>
      nonEmptyString(entry[1]),
    )
    .map(([label, value]) => `${label}: ${value}`)
    .join("\n");
}

function row(
  category: string,
  index: number,
  fields: Omit<StatusRow, "value" | "category">,
): StatusRow {
  return { value: `${category}:${String(index)}`, category, ...fields };
}

function locationRow(location: string) {
  return row("Run", 9, {
    title: "Location",
    description: location,
    detail: `This status was read at ${location}.`,
  });
}

function runRows(
  status: Record<string, unknown>,
  now: number,
  location: string,
): readonly StatusRow[] {
  const mode = isRecord(status["mode"]) ? status["mode"] : undefined;
  const run = isRecord(status["run"]) ? status["run"] : undefined;
  const category = "Run";
  const modeName =
    mode?.["mode"] === null ? undefined : field(mode ?? {}, "mode");
  const queued = records(status["queued"]).length;
  const rows: StatusRow[] = [
    row(category, 0, {
      title: `Mode: ${modeName ?? "off"}`,
      ...(queued > 0 ? { description: `${String(queued)} queued` } : {}),
      detail: lines([
        ["Mode", modeName ?? "off"],
        ["Run", mode === undefined ? undefined : field(mode, "runID")],
        ["Queued", queued > 0 ? String(queued) : undefined],
      ]),
    }),
  ];
  if (run === undefined) {
    rows.push(
      row(category, 1, {
        title: "No pstack run in this session",
        description: "Start one with /poteto-mode",
        detail: "This session has no recorded pstack run.",
      }),
    );
    rows.push(locationRow(location));
    return rows;
  }
  const wake = isRecord(run["wake"]) ? run["wake"] : undefined;
  const updated = age(now, run["updated"]);
  const goal = field(run, "goal");
  rows.push(
    row(category, 1, {
      title: `Run · ${field(run, "status") ?? "unknown"}`,
      ...(goal === undefined ? {} : { description: oneLine(goal) }),
      ...(updated === undefined ? {} : { footer: updated }),
      detail: lines([
        ["Run", field(run, "id")],
        ["Status", field(run, "status")],
        ["Reason", field(run, "reason")],
        ["Goal", goal],
        ["Playbook", field(run, "playbook")],
        ["Predicate", field(run, "predicate")],
        ["Scope", field(run, "scope")],
        ["Phase", field(run, "phase")],
        ["Checkpoint", field(run, "checkpoint")],
        ["Trail", field(run, "trail")],
        [
          "Wake",
          wake === undefined
            ? undefined
            : `${wake["idle"] === true ? "idle continuation armed" : "off"}, round ${String(typeof wake["round"] === "number" ? wake["round"] : 0)}`,
        ],
        ["Updated", updated],
      ]),
    }),
  );
  const predicate = field(run, "predicate");
  if (predicate !== undefined)
    rows.push(
      row(category, 2, {
        title: "Done when",
        description: oneLine(predicate),
        detail: predicate,
      }),
    );
  const progress = joined(
    [field(run, "phase"), field(run, "checkpoint")],
    " — ",
  );
  if (progress !== "")
    rows.push(
      row(category, 3, {
        title: "Progress",
        description: oneLine(progress),
        detail: progress,
      }),
    );
  rows.push(locationRow(location));
  return rows;
}

function workerRows(status: Record<string, unknown>, now: number) {
  const workers = records(status["workers"]);
  const category = `Workers (${String(workers.length)})`;
  if (workers.length === 0)
    return isRecord(status["run"])
      ? [
          row(category, 0, {
            title: "No workers recorded",
            detail: "The run has not spawned a worker.",
          }),
        ]
      : [];
  return workers.map((worker, index) => {
    const state = field(worker, "state") ?? "unknown";
    const description = field(worker, "description") ?? field(worker, "id");
    const updated = age(now, worker["updated"]);
    const branch = field(worker, "branch");
    return row(category, index, {
      title: `${state} · ${oneLine(description ?? "worker", 36)}`,
      description: joined([field(worker, "agent"), branch]),
      ...(updated === undefined ? {} : { footer: updated }),
      detail: lines([
        ["Worker", field(worker, "id")],
        ["State", state],
        ["Reason", field(worker, "reason")],
        ["Task", field(worker, "description")],
        ["Agent", field(worker, "agent")],
        ["Role", field(worker, "role")],
        ["Model", field(worker, "model")],
        ["Placement", field(worker, "placement")],
        ["Directory", field(worker, "directory")],
        [
          "Host",
          isRecord(worker["host"]) ? field(worker["host"], "name") : undefined,
        ],
        ["Branch", field(worker, "branch")],
        ["Commit", field(worker, "sha")],
        ["Phase", field(worker, "phase")],
        ["Checkpoint", field(worker, "checkpoint")],
        ["Trail", field(worker, "trail")],
        ["Updated", updated],
      ]),
    });
  });
}

function remoteWorkerCount(status: Record<string, unknown>) {
  return records(status["workers"]).filter((worker) => isRecord(worker["host"]))
    .length;
}

function approvalRows(approvals: Approvals, remote: number) {
  if (!approvals.ok)
    return [
      row("Pending approvals", 0, {
        title: "Approvals unavailable",
        description: oneLine(approvals.reason),
        detail: approvals.reason,
      }),
    ];
  const category = `Pending approvals (${String(approvals.items.length)})`;
  const scope =
    remote === 0
      ? []
      : [
          row(category, approvals.items.length + 1, {
            title: "Remote workers not checked",
            description: `${String(remote)} on other hosts`,
            detail: `Approvals cover this session and its local workers. The ${String(remote)} remote worker${remote === 1 ? "" : "s"} ask for permission on their own host, so a request there does not show here.`,
          }),
        ];
  return [
    ...(approvals.items.length === 0
      ? [
          row(category, 0, {
            title: "None",
            detail: "No pending permission or form requests.",
          }),
        ]
      : approvals.items.map((item, index) =>
          row(category, index, {
            title: `${item.kind} · ${oneLine(item.title, 44)}`,
            detail: item.detail,
          }),
        )),
    ...scope,
  ];
}

function queuedRows(status: Record<string, unknown>, now: number) {
  const tasks = records(status["queued"]);
  const category = `Queued (${String(tasks.length)})`;
  return tasks.map((task, index) => {
    const goal = field(task, "goal");
    const created = age(now, task["created"]);
    return row(category, index, {
      title: `queued · ${field(task, "runID") ?? "task"}`,
      ...(goal === undefined ? {} : { description: oneLine(goal) }),
      ...(created === undefined ? {} : { footer: created }),
      detail: lines([
        ["Run", field(task, "runID")],
        ["Status", field(task, "status")],
        ["Inbox", field(task, "inboxID")],
        ["Goal", goal],
        ["Queued", created],
      ]),
    });
  });
}

function verdictRows(status: Record<string, unknown>, now: number) {
  const verdicts = records(status["verdicts"]);
  const category = `Verdicts (${String(verdicts.length)})`;
  return verdicts.map((verdict, index) => {
    const head = field(verdict, "head");
    const evidence = field(verdict, "evidence");
    const created = age(now, verdict["created"]);
    const verified = verdict["origin"] === "verifier";
    return row(category, index, {
      title: joined([
        field(verdict, "result") ?? "?",
        head?.slice(0, 7),
        verified ? undefined : "manual",
      ]),
      ...(evidence === undefined ? {} : { description: oneLine(evidence) }),
      ...(created === undefined ? {} : { footer: created }),
      detail: lines([
        ["Result", field(verdict, "result")],
        ["Head", head],
        ["Patch", field(verdict, "patch")],
        ["Check", field(verdict, "check")],
        ["Verifier", field(verdict, "verifier")],
        [
          "Origin",
          verified
            ? "recorded by the verifier session"
            : "recorded manually by the run owner",
        ],
        [
          "Gate",
          verified
            ? "counts when it matches the pinned head and check"
            : "does not count toward a pinned verification",
        ],
        ["Recorded", created],
        ["Evidence", evidence],
      ]),
    });
  });
}

function verifierFailureRows(status: Record<string, unknown>) {
  const failures = Array.isArray(status["verifierFailures"])
    ? status["verifierFailures"].filter(nonEmptyString)
    : [];
  const category = `Verifier receipts unavailable (${String(failures.length)})`;
  return failures.map((failure, index) =>
    row(category, index, {
      title: "no current receipt",
      description: oneLine(failure),
      detail: `${failure}\nCompletion and merge wait for every hosted verifier on the pinned head to answer. A verifier whose placement is removed no longer blocks.`,
    }),
  );
}

function automationRows(status: Record<string, unknown>) {
  const automations = records(status["automations"]);
  const category = `Automations (${String(automations.length)})`;
  return automations.map((automation, index) => {
    const trigger = field(automation, "trigger");
    return row(category, index, {
      title: `${field(automation, "state") ?? "unknown"} · ${oneLine(field(automation, "purpose") ?? "automation", 36)}`,
      ...(trigger === undefined ? {} : { footer: trigger }),
      detail: lines([
        ["Automation", field(automation, "id")],
        ["State", field(automation, "state")],
        ["Trigger", field(automation, "trigger")],
        ["Purpose", field(automation, "purpose")],
        ["Reason", field(automation, "reason")],
      ]),
    });
  });
}

export function workerSessionIDs(status: unknown): string[] {
  return isRecord(status)
    ? records(status["workers"]).flatMap((worker) =>
        isRecord(worker["host"]) ? [] : (field(worker, "id") ?? []),
      )
    : [];
}

export function statusRows(
  status: unknown,
  approvals: Approvals,
  now: number,
  location: string,
): readonly StatusRow[] {
  if (!isRecord(status))
    return [
      row("Status", 0, {
        title: "Unreadable pstack status",
        detail: "The server returned an unexpected status result.",
      }),
    ];
  const pending = approvals.ok ? approvals.items.length > 0 : true;
  const approval = approvalRows(approvals, remoteWorkerCount(status));
  return [
    ...runRows(status, now, location),
    ...(pending ? approval : []),
    ...queuedRows(status, now),
    ...workerRows(status, now),
    ...verdictRows(status, now),
    ...verifierFailureRows(status),
    ...automationRows(status),
    ...(pending ? [] : approval),
  ];
}

export function failureRow(reason: string): StatusRow {
  return row("Status", 0, {
    title: "pstack status unavailable",
    description: oneLine(reason),
    detail: reason,
  });
}
