import type { LocationRef } from "@opencode/client";
import { Plugin } from "@opencode/plugin/tui";
import { PstackRpc } from "./src/rpc.js";
import {
  type Approval,
  type Approvals,
  failureRow,
  type StatusRow,
  statusRows,
  workerSessionIDs,
} from "./src/tui-status.ts";
import { errorText, isRecord } from "./src/values.ts";

const TITLE = "pstack status";

/** Events that can change what the view shows. Session-scoped ones refresh only for the watched sessions. */
const REFRESH_EVENTS: ReadonlySet<string> = new Set([
  "server.connected",
  "session.deleted",
  "session.moved",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
]);

interface View {
  sessionID: string;
  shown: "list" | "detail" | undefined;
  stale: boolean;
  watched: ReadonlySet<string>;
  controller: AbortController;
}

export default Plugin.define({
  id: "pstack.tui",
  setup(context) {
    let view: View | undefined;

    const currentSession = () => {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    };

    const eventSession = (details: unknown) => {
      if (!isRecord(details) || !isRecord(details["data"])) return undefined;
      const sessionID = details["data"]["sessionID"];
      return typeof sessionID === "string" ? sessionID : undefined;
    };

    const onEvent = ({ details }: { details: { type: string } }) => {
      if (view === undefined) return;
      if (details.type === "tui.session.select") {
        const sessionID = eventSession(details);
        if (sessionID !== undefined && sessionID !== view.sessionID) {
          view.sessionID = sessionID;
          invalidate();
        }
        return;
      }
      if (!REFRESH_EVENTS.has(details.type)) return;
      const sessionID = eventSession(details);
      if (sessionID === undefined || view.watched.has(sessionID)) invalidate();
    };

    const invalidate = () => {
      if (view === undefined) return;
      view.stale = true;
      if (view.shown === "list") context.ui.dialog.clear();
    };

    async function readApprovals(
      sessionIDs: readonly string[],
      location: LocationRef,
    ): Promise<Approvals> {
      try {
        await Promise.all(
          sessionIDs.map(async (sessionID) => {
            const own = context.data.session.get(sessionID)?.location;
            await Promise.all([
              context.data.session.permission.sync(sessionID),
              context.data.session.form.sync(sessionID, own ?? location),
            ]);
          }),
        );
      } catch (error) {
        return { ok: false, reason: errorText(error) };
      }
      const items: Approval[] = sessionIDs.flatMap((sessionID) => {
        const own = context.data.session.get(sessionID)?.location;
        return [
          ...(context.data.session.permission.list(sessionID) ?? []).map(
            (request) => ({
              sessionID,
              kind: "permission" as const,
              title: `${request.action} ${request.resources.join(", ")}`,
              detail: [
                `Session: ${sessionID}`,
                `Action: ${request.action}`,
                `Resources: ${request.resources.join(", ")}`,
                ...(request.message === undefined
                  ? []
                  : [`Message: ${request.message}`]),
              ].join("\n"),
            }),
          ),
          ...(
            context.data.session.form.list(sessionID, own ?? location) ?? []
          ).map((form) => ({
            sessionID,
            kind: "form" as const,
            title: form.title,
            detail: `Session: ${sessionID}\nForm: ${form.title}`,
          })),
        ];
      });
      return { ok: true, items };
    }

    async function load(
      current: View,
    ): Promise<readonly StatusRow[] | undefined> {
      const { sessionID, controller } = current;
      try {
        context.data.session.invalidate(sessionID);
        await context.data.session.sync(sessionID);
        const session = context.data.session.get(sessionID);
        if (session === undefined)
          throw new Error(`Session ${sessionID} is not available.`);
        const { directory } = session.location;
        // OpenCode's public session info omits the workspace.
        const own = context.location;
        const location: LocationRef =
          own?.workspaceID !== undefined && own.directory === directory
            ? { directory, workspaceID: own.workspaceID }
            : { directory };
        const status = await context.client
          .rpc(PstackRpc)
          .status({ sessionID }, { location, signal: controller.signal });
        const watched = new Set([
          sessionID,
          ...context.data.session.family(sessionID),
          ...workerSessionIDs(status),
        ]);
        current.watched = watched;
        const approvals = await readApprovals([...watched], location);
        return current.sessionID === sessionID
          ? statusRows(
              status,
              approvals,
              Date.now(),
              context.ui.format.path(location.directory),
            )
          : undefined;
      } catch (error) {
        if (controller.signal.aborted || current.sessionID !== sessionID)
          return undefined;
        return [failureRow(errorText(error))];
      }
    }

    async function open() {
      const sessionID = currentSession();
      if (sessionID === undefined) {
        context.ui.toast.show({
          title: TITLE,
          message: "Open a session to see its pstack run.",
          variant: "info",
        });
        return;
      }
      if (view !== undefined) {
        view.sessionID = sessionID;
        invalidate();
        return;
      }
      const current: View = {
        sessionID,
        shown: undefined,
        stale: false,
        watched: new Set([sessionID]),
        controller: new AbortController(),
      };
      view = current;
      const live = () => view === current;
      const stale = () => current.stale;
      const stop = context.data.listen(onEvent);
      try {
        while (live()) {
          current.stale = false;
          const rows = await load(current);
          if (!live()) break;
          if (rows === undefined || stale()) continue;
          const detail = new Map(rows.map((entry) => [entry.value, entry]));
          current.shown = "list";
          const picked = await context.ui.dialog.select({
            title: `${TITLE} · ${context.data.session.get(current.sessionID)?.title ?? current.sessionID}`,
            options: rows.map((entry) => ({
              title: entry.title,
              value: entry.value,
              category: entry.category,
              ...(entry.description === undefined
                ? {}
                : { description: entry.description }),
              ...(entry.footer === undefined ? {} : { footer: entry.footer }),
            })),
            actions: [
              {
                bind: "ctrl+r",
                title: "Refresh",
                selection: "none",
                onTrigger: invalidate,
              },
            ],
          });
          current.shown = undefined;
          if (!live()) break;
          if (picked === undefined) {
            if (stale()) continue;
            break;
          }
          const chosen = detail.get(picked);
          if (chosen === undefined) continue;
          current.shown = "detail";
          await context.ui.dialog.alert({
            title: chosen.title,
            message: chosen.detail,
          });
          current.shown = undefined;
        }
      } finally {
        stop();
        current.controller.abort();
        if (live()) view = undefined;
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "pstack.status",
          title: "Show pstack status",
          group: "pstack",
          palette: true,
          slash: { name: "pstack-status", aliases: ["pstack"] },
          run: open,
        },
      ],
    }));

    return () => {
      const current = view;
      view = undefined;
      current?.controller.abort();
      if (current?.shown !== undefined) context.ui.dialog.clear();
    };
  },
});
