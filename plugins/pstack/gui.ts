import {
  Command,
  createKeyed,
  createLatest,
  MenuItem,
  Panel,
  Plugin,
  type MountedSession,
  type PanelTab,
} from "@opencode/plugin/gui";
import { createEffect, createSignal, onCleanup } from "solid-js";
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

const TAB = "status";

/** Events that can change what the panel shows. Session events refresh it only for the watched sessions. */
const REFRESH_EVENTS = [
  "server.connected",
  "session.deleted",
  "session.moved",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.tool.success",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
] as const;

const REFRESH_DELAY_MS = 400;

type Data = MountedSession["server"]["data"];
type Location = NonNullable<MountedSession["location"]>;

async function readApprovals(
  data: Data,
  sessionIDs: readonly string[],
  location: Location,
): Promise<Approvals> {
  const locationOf = (sessionID: string) =>
    data.session.missing(sessionID)
      ? location
      : data.session.get(sessionID).location;
  try {
    await Promise.all(
      sessionIDs.map((sessionID) =>
        Promise.all([
          data.session.permission.sync(sessionID),
          data.session.form.sync(sessionID, locationOf(sessionID)),
        ]),
      ),
    );
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
  const items: Approval[] = sessionIDs.flatMap((sessionID) => [
    ...data.session.permission.list(sessionID).map((request) => ({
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
    })),
    ...(data.session.form.list(sessionID, locationOf(sessionID)) ?? []).map(
      (form) => ({
        sessionID,
        kind: "form" as const,
        title: form.title,
        detail: `Session: ${sessionID}\nForm: ${form.title}`,
      }),
    ),
  ]);
  return { ok: true, items };
}

function element(tag: string, style: string, text?: string) {
  const node = document.createElement(tag);
  node.setAttribute("style", style);
  if (text !== undefined) node.textContent = text;
  return node;
}

const MUTED = "opacity:0.7;";

function renderRows(rows: readonly StatusRow[], mono: string) {
  const nodes: HTMLElement[] = [];
  let category: string | undefined;
  for (const row of rows) {
    if (row.category !== category) {
      category = row.category;
      nodes.push(
        element(
          "h3",
          "margin:16px 0 6px;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;" +
            MUTED,
          category,
        ),
      );
    }
    const item = element("div", "margin:0 0 10px;");
    const head = element("div", "display:flex;gap:8px;align-items:baseline;");
    head.append(
      element("span", "font-weight:600;word-break:break-word;", row.title),
    );
    if (row.footer !== undefined)
      head.append(element("span", `${MUTED}margin-left:auto;`, row.footer));
    item.append(head);
    if (row.description !== undefined)
      item.append(
        element("div", `${MUTED}word-break:break-word;`, row.description),
      );
    item.append(
      element(
        "pre",
        `margin:4px 0 0;white-space:pre-wrap;word-break:break-word;font-size:12px;font-family:${mono};` +
          MUTED,
        row.detail,
      ),
    );
    nodes.push(item);
  }
  return nodes;
}

export default Plugin.define({
  i18n: {
    en: {
      title: "pstack",
      "command.open": "Show pstack status",
      loading: "Reading pstack status…",
      unavailable: "This session has no location on its server yet.",
    },
  },
  setup(ctx) {
    function statusView(props: { readonly session: MountedSession }) {
      const [stamp, setStamp] = createSignal(0);
      let watched: ReadonlySet<string> = new Set();
      let timer: ReturnType<typeof setTimeout> | undefined;
      onCleanup(() => {
        clearTimeout(timer);
      });

      createKeyed(
        () => props.session.server.data,
        (data) => {
          const refresh = (event: { readonly data?: unknown }) => {
            const sessionID = isRecord(event.data)
              ? event.data["sessionID"]
              : undefined;
            if (
              typeof sessionID === "string" &&
              sessionID !== props.session.id &&
              !watched.has(sessionID)
            )
              return;
            clearTimeout(timer);
            timer = setTimeout(() => {
              setStamp((value) => value + 1);
            }, REFRESH_DELAY_MS);
          };
          for (const type of REFRESH_EVENTS) onCleanup(data.on(type, refresh));
        },
      );

      const status = createLatest(
        () => {
          const session = props.session;
          const { location } = session;
          return location === undefined
            ? undefined
            : {
                session,
                location,
                client: session.server.client,
                read: stamp(),
              };
        },
        async ({ session, location, client }, signal) => {
          const sessionID = session.id;
          const { data } = session.server;
          const result = await client
            .rpc(PstackRpc)
            .status({ sessionID }, { location, signal });
          signal.throwIfAborted();
          watched = new Set([
            sessionID,
            ...data.session.family(sessionID),
            ...workerSessionIDs(result),
          ]);
          const approvals = await readApprovals(data, [...watched], location);
          return {
            client,
            sessionID,
            location,
            rows: statusRows(
              result,
              approvals,
              Date.now(),
              `${session.server.name} · ${location.directory}`,
            ),
          };
        },
      );

      const root = element(
        "div",
        "padding:12px 16px;overflow:auto;height:100%;",
      );
      createEffect(() => {
        const mono = ctx.appearance.font("mono");
        const { latest, error, loading } = status;
        const session = props.session;
        const { location } = session;
        if (location === undefined) {
          root.replaceChildren(element("div", MUTED, ctx.t("unavailable")));
          return;
        }
        const current =
          latest?.client === session.server.client &&
          latest.sessionID === session.id &&
          latest.location.directory === location.directory &&
          latest.location.workspaceID === location.workspaceID;
        const rows =
          error !== undefined && !loading
            ? [failureRow(errorText(error))]
            : current
              ? latest.rows
              : undefined;
        root.replaceChildren(
          ...(rows === undefined
            ? [element("div", MUTED, ctx.t("loading"))]
            : renderRows(rows, mono)),
        );
        root.setAttribute("aria-busy", loading ? "true" : "false");
      });
      return root;
    }

    const tab: PanelTab = {
      id: TAB,
      get title() {
        return ctx.t("title");
      },
      closable: "compact",
    };

    ctx.add(Panel, {
      id: TAB,
      region: "side",
      list: (input) => (input.open.includes(TAB) ? [tab] : []),
      render: (props) => statusView(props),
    });

    const open = () => {
      const session = ctx.sessions.current();
      if (session) ctx.layout.open(`${ctx.id}:${TAB}`, session);
    };

    ctx.add(Command, (): Command => ({
      id: TAB,
      title: ctx.t("command.open"),
      keywords: "pstack poteto run workers approvals",
      enabled: ctx.sessions.current() !== undefined,
      run: open,
    }));

    ctx.add(MenuItem, (): MenuItem => ({
      menu: "session.panel",
      id: TAB,
      title: ctx.t("command.open"),
      icon: "status",
      run: open,
    }));
  },
});
