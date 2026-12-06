/**
 * A stand-in for the desktop app's window: the modules it provides to a GUI bundle, and a DOM reduced to what the view
 * builds, so a built bundle runs in a test.
 */
import vm from "node:vm";
import { asRecord } from "./strict.ts";

/** A DOM element that keeps what the view builds, enough to read it back as text. */
export class FakeElement {
  readonly children: FakeElement[] = [];
  textContent = "";
  setAttribute() {
    // Styles and ARIA state are not part of what the test reads.
  }
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeElement[]) {
    this.children.splice(0, this.children.length, ...nodes);
  }
  text(): string {
    return [this.textContent, ...this.children.map((child) => child.text())]
      .filter(Boolean)
      .join("\n");
  }
}

/**
 * The modules the desktop app provides to a window, reduced to what the bundle uses. `createLatest` runs its fetch at
 * once and re-runs every effect when it settles, so the test can wait on `settled`.
 */
export function host() {
  const effects: (() => void)[] = [];
  const settled: Promise<void>[] = [];
  const latest: { latest?: unknown; error?: unknown; loading: boolean } = {
    loading: false,
  };
  const rerun = () => {
    latest.loading = false;
    for (const effect of effects) effect();
  };
  const modules: Record<string, unknown> = {
    "@opencode/plugin/gui": {
      Plugin: { define: (definition: unknown) => definition },
      Command: "command",
      Panel: "panel",
      MenuItem: "menu",
      createKeyed: (source: () => unknown, fn: (value: unknown) => void) => {
        fn(source());
      },
      createLatest: (
        source: () => unknown,
        fetch: (value: unknown, signal: AbortSignal) => Promise<unknown>,
      ) => {
        const value = source();
        if (value === undefined) return latest;
        latest.loading = true;
        settled.push(
          fetch(value, new AbortController().signal).then(
            (result) => {
              latest.latest = result;
              rerun();
            },
            (error: unknown) => {
              latest.error = error;
              rerun();
            },
          ),
        );
        return latest;
      },
    },
    "@opencode/plugin/rpc": {
      Rpc: { define: (definition: unknown) => definition },
    },
    "solid-js": {
      createEffect: (fn: () => void) => {
        effects.push(fn);
        fn();
      },
      createSignal: (initial: unknown) => [() => initial, () => undefined],
      onCleanup: () => undefined,
    },
  };
  return {
    modules,
    settled,
    redraw: () => {
      for (const effect of effects) effect();
    },
  };
}

export function load(bundle: string, modules: Record<string, unknown>) {
  const wrapper: unknown = vm.runInNewContext(
    `(function (exports, require) {\n${bundle}\n})`,
    {
      document: { createElement: () => new FakeElement() },
      clearTimeout: () => undefined,
      setTimeout: () => 0,
    },
  );
  if (!isCallable(wrapper)) throw new Error("bundle did not compile");
  const exported: Record<string, unknown> = {};
  wrapper(exported, (name: string) => {
    if (name in modules) return modules[name];
    throw new Error(`the app does not provide ${name}`);
  });
  return asRecord(exported["default"]);
}

export type Callable = (...args: unknown[]) => unknown;

export function method(value: Record<string, unknown>, name: string): Callable {
  const fn = value[name];
  if (!isCallable(fn)) throw new Error(`${name} is not a function`);
  return fn;
}

export function isCallable(value: unknown): value is Callable {
  return typeof value === "function";
}
