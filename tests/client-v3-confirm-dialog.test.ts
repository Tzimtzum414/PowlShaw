import { createRequire } from "node:module";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ConfirmDialog,
  useConfirmIntent,
  type ConfirmDialogAction,
} from "../apps/client/src/components/ConfirmDialog";
import { WarmDrawer } from "../apps/client/src/components/primitives";
import { bindNativeBackBridge, useBackHandler } from "../apps/client/src/ports/client-port";

vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));

const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { act, Activity, createElement, Fragment } = client("react");
const { createRoot } = client("react-dom/client");
const { renderToStaticMarkup } = client("react-dom/server");

// Vitest runs in Node. Keep React's commit order, WarmDialog and the Back stack real.
// Only supply the DOM operations they use and simulate the WebView's initial focus.
function mountHost(initialFocus: "first" | "other" | "opener" | "auto" = "auto") {
  const buttons: HostElement[] = [];
  const document = Object.assign(new EventTarget(), {
    activeElement: null as HostElement | null,
    createElement: (tag: string): HostElement => new HostElement(tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string): HostElement => new HostElement(tag),
  });
  let autofocusAtOpen: HostElement | undefined;
  class HostElement extends EventTarget {
    nodeType = 1;
    ownerDocument = document;
    parentElement: HostElement | null = null;
    style = {};
    attributes = new Map<string, string>();
    open = false;
    textContent = "";

    constructor(readonly tagName: string) {
      super();
      if (tagName === "BUTTON") buttons.push(this);
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }
    hasAttribute(name: string) {
      return this.attributes.has(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    appendChild(child: HostElement) {
      child.parentElement = this;
    }
    removeChild(child: HostElement) {
      child.parentElement = null;
    }
    closest(selector: string): HostElement | null {
      return this.tagName === "DIALOG" && selector.includes("dialog")
        ? this
        : (this.parentElement?.closest(selector) ?? null);
    }
    contains(element: HostElement | null): boolean {
      return !!element && (element === this || this.contains(element.parentElement));
    }
    focus() {
      document.activeElement = this;
    }
    getBoundingClientRect() {
      return { top: 40, left: 20, width: 300, height: 200 };
    }
    showModal() {
      this.open = true;
      const controls = buttons.filter((button) => this.contains(button));
      if (this.hasAttribute("aria-labelledby")) {
        controls.at(-1)?.focus();
        return;
      }
      autofocusAtOpen = controls.find((button) => button.hasAttribute("autofocus"));
      if (initialFocus === "opener") return;
      if (initialFocus === "other") {
        const other = new HostElement("DIALOG");
        other.open = true;
        other.focus();
      } else if (initialFocus === "first") controls[0]?.focus();
      else autofocusAtOpen?.focus();
    }
    close() {
      this.open = false;
    }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", document);
  vi.stubGlobal("Element", HostElement);
  vi.stubGlobal("HTMLDialogElement", HostElement);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document,
      HTMLIFrameElement: class {},
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      requestAnimationFrame: vi.fn(),
    }),
  );
  const container = new HostElement("DIV");
  const root = createRoot(container);
  onTestFinished(async () => {
    try {
      await act(() => root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
  });
  return {
    buttons,
    document,
    autofocusAtOpen: () => autofocusAtOpen,
    render: (element: unknown) => act(() => root.render(element)),
    click(target: HostElement | null | undefined, clientX = 0, clientY = 0) {
      const event = Object.assign(new Event("click", { bubbles: true }), { clientX, clientY });
      container.dispatchEvent(Object.defineProperty(event, "target", { value: target }));
    },
    escape(repeat = false) {
      const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key: "Escape",
        repeat,
      });
      container.dispatchEvent(
        Object.defineProperty(event, "target", { value: document.activeElement }),
      );
      return event;
    },
  };
}

async function mountIntent() {
  const host = mountHost();
  let current!: ReturnType<typeof useConfirmIntent<string>>;
  function Owner() {
    current = useConfirmIntent<string>();
    return null;
  }
  const setMode = (mode: "visible" | "hidden") =>
    host.render(createElement(Activity, { mode }, createElement(Owner)));
  await setMode("visible");
  return { read: () => current, setMode, unmount: () => host.render(null) };
}

describe("useConfirmIntent", () => {
  it("claims synchronously and consumes once even before the next render", async () => {
    const { read } = await mountIntent();
    expect(read().pending).toBeNull();
    await act(() => {
      read().request("first");
      read().request("second");
    });
    const { id, value } = read().pending!;
    expect(value).toBe("first");
    await act(() => {
      expect(read().take(id + 1)).toBeNull();
      expect(read().take(id)).toBe("first");
      expect(read().take(id)).toBeNull();
    });
    expect(read().pending).toBeNull();
  });

  it("dismisses with or without an id and rejects stale callbacks after reopening", async () => {
    const { read } = await mountIntent();
    await act(() => read().request("old"));
    const old = read().pending!.id;
    await act(() => {
      read().dismiss(old);
      read().request("new");
      read().dismiss(old);
      expect(read().take(old)).toBeNull();
    });
    const next = read().pending!;
    expect(next.id).toBeGreaterThan(old);
    expect(next.value).toBe("new");
    await act(() => read().dismiss());
    expect(read().pending).toBeNull();
    expect(read().take(next.id)).toBeNull();
  });

  it("clears a retired intent when Activity restores the owner and accepts fresh decisions", async () => {
    const { read, setMode } = await mountIntent();
    await act(() => read().request("old"));
    const old = read().pending!.id;
    await setMode("hidden");
    await setMode("visible");
    expect(read().pending).toBeNull();

    await act(() => read().request("cancel"));
    const next = read().pending!.id;
    expect(next).toBeGreaterThan(old);
    await act(() => {
      read().dismiss(old);
      expect(read().take(old)).toBeNull();
    });
    expect(read().pending?.id).toBe(next);
    await act(() => read().dismiss(next));
    expect(read().pending).toBeNull();

    await act(() => read().request("confirm"));
    const current = read().pending!.id;
    await act(() => {
      expect(read().take(current)).toBe("confirm");
      expect(read().take(current)).toBeNull();
    });
    expect(read().pending).toBeNull();
  });

  it("invalidates on owner change and retires outstanding callbacks on unmount", async () => {
    const { read, unmount } = await mountIntent();
    await act(() => read().request("old"));
    const { pending, invalidate, take, request } = read();
    await act(() => {
      invalidate();
      expect(take(pending!.id)).toBeNull();
    });
    expect(read().pending).toBeNull();
    await act(() => request("new"));
    const next = read().pending!;
    expect(next.id).toBeGreaterThan(pending!.id);
    await unmount();
    expect(take(next.id)).toBeNull();
    request("late");
    expect(take(next.id + 1)).toBeNull();
  });
});

const actions = [
  { value: "file", label: "仅移除当前字重", hint: "中等 (P)" },
  { value: "family", label: "移除整个字族", hint: "共 6 个文件", tone: "danger" },
] as const satisfies readonly ConfirmDialogAction<"file" | "family">[];

function fontDialog() {
  return {
    title: "移除字体？",
    message: createElement("strong", null, "原文件不会被删除。"),
    actions,
    onChoose: vi.fn(),
    onDismiss: vi.fn(),
  };
}

describe("ConfirmDialog", () => {
  it("requires one or two choices in addition to Cancel", () => {
    for (const invalid of [[], [...actions, { value: "extra", label: "其他" }]]) {
      const props = { ...fontDialog(), actions: invalid };
      expect(() => renderToStaticMarkup(createElement(ConfirmDialog, props))).toThrow(RangeError);
    }
  });

  it("names one native dialog and describes each wrapping, 44px font choice separately", () => {
    const html: string = renderToStaticMarkup(createElement(ConfirmDialog, fontDialog()));
    expect(html.match(/<dialog\b/g)).toHaveLength(1);
    expect(html).toMatch(/<dialog [^>]*aria-label="移除字体？"/);
    expect(html).toMatch(/<h2[^>]*>移除字体？<\/h2>/);
    expect(html).toContain("<strong>原文件不会被删除。</strong>");
    const buttons = [...html.matchAll(/<button ([^>]+)>(.*?)<\/button>/g)];
    expect(buttons).toHaveLength(3);
    for (const [, attrs] of buttons) {
      expect(attrs).toContain('type="button"');
      expect(attrs).toContain("min-h-[44px]");
      expect(attrs).toContain("min-w-[44px]");
      expect(attrs).toContain("whitespace-normal");
      expect(attrs).toContain("[overflow-wrap:anywhere]");
    }
    actions.forEach(({ label, hint }, index) => {
      const [, attrs, content] = buttons[index]!;
      expect(attrs).toContain(`aria-label="${label}"`);
      const id = attrs!.match(/aria-describedby="([^"]+)"/)?.[1];
      expect(content).toContain(label);
      expect(content).toContain(`id="${id}"`);
      expect(content).toContain(hint);
    });
    expect(buttons[1]![1]).toContain('data-tone="accent"');
    expect(buttons[2]![2]).toBe("取消");
    const messageId = buttons[2]![1]!.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(html).toContain(`<div id="${messageId}"`);
  });

  it("preserves multi-line copy and keeps the message and hint descriptions distinct", () => {
    const message = "即将移除字体。\n原始文件不受影响。";
    const hint = "共 6 个文件\n阅读时将改用默认字体。";
    const props = { ...fontDialog(), message, actions: [actions[0], { ...actions[1], hint }] };
    const html: string = renderToStaticMarkup(createElement(ConfirmDialog, props));
    const descriptions = new Map(
      [...html.matchAll(/<(?:div|span) id="([^"]+)" class="([^"]+)">([^<]+)/g)].map(
        ([, id, classes, text]) => [id, { classes, text }] as const,
      ),
    );
    const targets = [...html.matchAll(/<button [^>]*aria-describedby="([^"]+)"/g)].map(([, id]) =>
      descriptions.get(id),
    );
    expect(targets.map((target) => target?.text)).toEqual([actions[0].hint, hint, message]);
    for (const target of targets) expect(target?.classes).toContain("whitespace-pre-wrap");
  });

  it("sets Cancel autofocus before showModal and repairs unsafe initial focus", async () => {
    const host = mountHost("first");
    const props = fontDialog();
    await host.render(createElement(ConfirmDialog, props));
    const cancel = host.buttons.at(-1);
    expect(host.autofocusAtOpen()).toBe(cancel);
    expect(host.document.activeElement).toBe(cancel);
    host.click(host.document.activeElement);
    host.click(host.buttons[0]);
    expect(props.onDismiss).toHaveBeenCalledOnce();
    expect(props.onChoose).not.toHaveBeenCalled();
  });

  it.each(["Escape", "backdrop"])(
    "keeps the drawer open on %s and dismisses once",
    async (source) => {
      const host = mountHost("opener");
      const closeDrawer = vi.fn();
      const drawer = createElement(WarmDrawer, { open: true, title: "排版", onClose: closeDrawer });
      await host.render(createElement(Fragment, null, drawer));
      const parent = host.document.activeElement!.closest("dialog")!;
      const props = fontDialog();
      await host.render(createElement(Fragment, null, drawer, createElement(ConfirmDialog, props)));
      const cancel = host.buttons.at(-1)!;
      const dialog = cancel.closest("dialog")!;
      expect(host.autofocusAtOpen()).toBe(cancel);
      expect(host.document.activeElement).toBe(cancel);
      if (source === "Escape") {
        expect(host.escape(true).defaultPrevented).toBe(true);
        expect(props.onDismiss).not.toHaveBeenCalled();
        expect(host.escape().defaultPrevented).toBe(true);
      } else {
        host.click(dialog, 120, 80);
        expect(props.onDismiss).not.toHaveBeenCalled();
        host.click(dialog, 0, 0);
      }
      expect(props.onDismiss).toHaveBeenCalledOnce();
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      expect(props.onDismiss).toHaveBeenCalledOnce();
      expect(props.onChoose).not.toHaveBeenCalled();
      await host.render(createElement(Fragment, null, drawer));
      expect(parent.open).toBe(true);
      expect(dialog.open).toBe(false);
      expect(closeDrawer).not.toHaveBeenCalled();
    },
  );

  it("does not take focus from a newer modal", async () => {
    const host = mountHost("other");
    await host.render(createElement(ConfirmDialog, fontDialog()));
    expect(host.document.activeElement?.tagName).toBe("DIALOG");
  });

  it("lets WarmDialog handle native cancellation without choosing an action", async () => {
    const host = mountHost();
    const props = fontDialog();
    await host.render(createElement(ConfirmDialog, props));
    const dialog = host.document.activeElement!.closest("dialog")!;
    const cancel = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(props.onDismiss).toHaveBeenCalledOnce();
    expect(props.onChoose).not.toHaveBeenCalled();
  });

  it("accepts bare dismiss and calls onChoose and take once for rapid clicks", async () => {
    const host = mountHost();
    const approved = vi.fn();
    const choose = vi.fn();
    let request!: (value: string) => void;
    function Owner() {
      const intent = useConfirmIntent<string>();
      request = intent.request;
      const { pending, dismiss, take } = intent;
      if (!pending) return null;
      return createElement(ConfirmDialog, {
        ...fontDialog(),
        key: pending.id,
        onDismiss: dismiss,
        onChoose: (choice: string) => {
          choose(choice);
          const value = take(pending.id);
          if (value !== null) approved(value, choice);
        },
      });
    }
    await host.render(createElement(Owner));
    await act(() => request("first"));
    await act(() => host.click(host.document.activeElement));
    expect(host.buttons[0]?.closest("dialog")?.open).toBe(false);
    expect(approved).not.toHaveBeenCalled();
    await act(() => request("second"));
    await act(() => {
      host.click(host.buttons.at(-3));
      host.click(host.buttons.at(-3));
      host.click(host.buttons.at(-2));
    });
    expect(choose.mock.calls).toEqual([["file"]]);
    expect(approved.mock.calls).toEqual([["second", "file"]]);
  });

  it("disables a busy choice while keeping the custom cancel action available", async () => {
    const host = mountHost();
    const props = {
      ...fontDialog(),
      actions: [{ value: "discard", label: "放弃修改" }],
      cancelLabel: "继续编辑",
      busy: true,
    };
    await host.render(createElement(ConfirmDialog, props));
    const [discard, cancel] = host.buttons;
    expect(host.buttons).toHaveLength(2);
    expect(discard?.attributes.has("disabled")).toBe(true);
    expect(cancel?.textContent).toBe("继续编辑");
    expect(host.document.activeElement).toBe(cancel);
    host.click(discard);
    host.click(cancel);
    expect(props.onChoose).not.toHaveBeenCalled();
    expect(props.onDismiss).toHaveBeenCalledOnce();
  });

  it("ignores both busy choices and accepts the first click after unlocking", async () => {
    const host = mountHost();
    const props = fontDialog();
    await host.render(createElement(ConfirmDialog, { ...props, busy: true }));
    const [file, family] = host.buttons;
    host.click(file);
    host.click(family);
    expect(props.onChoose).not.toHaveBeenCalled();
    await host.render(createElement(ConfirmDialog, { ...props, busy: false }));
    host.click(family);
    host.click(file);
    expect(props.onChoose.mock.calls).toEqual([["family"]]);
    expect(props.onDismiss).not.toHaveBeenCalled();
  });

  it("routes Back to the latest dismissal and restores the owner after unmount", async () => {
    const host = mountHost();
    const unbind = bindNativeBackBridge();
    const owner = vi.fn();
    function Parent({ open }: { open: boolean }) {
      useBackHandler(true, owner);
      return open ? createElement(ConfirmDialog, props) : null;
    }
    const props = fontDialog();
    const previous = props.onDismiss;
    try {
      await host.render(createElement(Parent, { open: false }));
      await host.render(createElement(Parent, { open: true }));
      props.onDismiss = vi.fn();
      await host.render(createElement(Parent, { open: true }));
      window.dispatchEvent(new Event("ps-native-back"));
      expect(props.onDismiss).toHaveBeenCalledOnce();
      expect(previous).not.toHaveBeenCalled();
      expect(props.onChoose).not.toHaveBeenCalled();
      expect(owner).not.toHaveBeenCalled();
      await host.render(createElement(Parent, { open: false }));
      window.dispatchEvent(new Event("ps-native-back"));
      expect(owner).toHaveBeenCalledOnce();
    } finally {
      unbind();
    }
  });
});
