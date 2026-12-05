import type {
  Authorization,
  PermissionEvaluation,
} from "../../plugins/pstack/src/authorization.ts";
import type {
  RunStatus,
  RunStore,
} from "../../plugins/pstack/src/run-state.ts";
import { workerRecord } from "./fakes.ts";

export async function setupWorkerRun(
  store: RunStore,
  status: RunStatus = "active",
) {
  const run = await store.createRun("ses_owner");
  await store.putMode("ses_owner", { mode: "one-shot", runID: run.id });
  if (status !== "active")
    await store.updateRun(run.id, (current) => ({ ...current, status }));
  await store.putWorker(
    workerRecord(run.id, {
      id: "ses_worker",
      parentID: "ses_owner",
      description: "w",
    }),
  );
  return run;
}

export async function decide(
  authorization: Authorization,
  sessionID: string,
  action: string,
  effect: PermissionEvaluation["effect"] = "allow",
) {
  const event: PermissionEvaluation = {
    sessionID,
    action,
    resources: ["*"],
    effect,
  };
  await authorization.evaluate(event);
  return { effect: event.effect, message: event.message };
}
