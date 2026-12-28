import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hookState = vi.hoisted(() => ({
	states: [] as unknown[],
	stateIndex: 0,
	refs: [] as { current: unknown }[],
	refIndex: 0,
	effects: [] as (() => void | (() => void))[],
	layoutEffects: [] as (() => void | (() => void))[],
	ids: [] as string[],
	idIndex: 0,
	rerender: () => {},
}));

vi.mock("react", async () => {
	const actual = await vi.importActual<typeof React>("react");
	return {
		...actual,
		useState: <T,>(initial: T | (() => T)) => {
			const idx = hookState.stateIndex++;
			if (!(idx in hookState.states)) {
				hookState.states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
			}
			const setState = (next: T | ((prev: T) => T)) => {
				const value = typeof next === "function" ? (next as (prev: T) => T)(hookState.states[idx] as T) : next;
				hookState.states[idx] = value;
				hookState.rerender();
			};
			return [hookState.states[idx] as T, setState] as const;
		},
		useRef: <T,>(initial: T) => {
			const idx = hookState.refIndex++;
			hookState.refs[idx] ??= { current: initial };
			return hookState.refs[idx] as { current: T };
		},
		useCallback: <T,>(fn: T) => fn,
		useId: () => {
			const idx = hookState.idIndex++;
			hookState.ids[idx] ??= `test-id-${idx}`;
			return hookState.ids[idx];
		},
		useEffect: (fn: () => void | (() => void)) => {
			hookState.effects.push(fn);
		},
		useLayoutEffect: (fn: () => void | (() => void)) => {
			hookState.layoutEffects.push(fn);
		},
		useSyncExternalStore: <T,>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T) => {
			hookState.effects.push(() => subscribe(() => hookState.rerender()));
			return getSnapshot();
		},
	};
});

import { AppDialogHost, appAlert, appConfirm, appPrompt } from "../src/client/AppDialog.tsx";
import { CustomContextMenu, type CustomContextMenuProps } from "../src/client/CustomContextMenu.tsx";

function resetHooks() {
	hookState.states = [];
	hookState.stateIndex = 0;
	hookState.refs = [];
	hookState.refIndex = 0;
	hookState.effects = [];
	hookState.layoutEffects = [];
	hookState.ids = [];
	hookState.idIndex = 0;
}

function renderComponent<T>(renderFn: () => T): { tree: T; cleanups: (() => void)[] } {
	hookState.stateIndex = 0;
	hookState.refIndex = 0;
	hookState.idIndex = 0;
	hookState.effects = [];
	hookState.layoutEffects = [];
	const tree = renderFn();
	const cleanups: (() => void)[] = [];
	for (const fn of [...hookState.layoutEffects, ...hookState.effects]) {
		const cleanup = fn();
		if (typeof cleanup === "function") cleanups.push(cleanup);
	}
	return { tree, cleanups };
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
	const results: ReactElement<Record<string, unknown>>[] = [];
	const visit = (current: ReactNode) => {
		if (Array.isArray(current)) {
			for (const child of current) visit(child);
			return;
		}
		if (!isValidElement(current)) return;
		const el = current as ReactElement<Record<string, unknown>>;
		if (predicate(el)) results.push(el);
		visit(el.props.children as ReactNode);
	};
	visit(node);
	return results;
}

function textOf(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (isValidElement(node)) return textOf((node as ReactElement<Record<string, unknown>>).props.children as ReactNode);
	return "";
}

class FakeElement {
	tagName: string;
	type = "";
	value = "";
	disabled = false;
	readOnly = false;
	selectionStart: number | null = null;
	selectionEnd: number | null = null;
	href = "";
	isConnected = true;
	style: Record<string, string> = {};
	private attrs = new Map<string, string>();
	private listeners = new Map<string, ((event: unknown) => void)[]>();
	closestImpl: (selector: string) => FakeElement | null = () => null;

	constructor(tagName: string) {
		this.tagName = tagName.toUpperCase();
	}
	getAttribute(name: string): string | null {
		return this.attrs.get(name) ?? null;
	}
	setAttribute(name: string, value: string): void {
		this.attrs.set(name, value);
	}
	removeAttribute(name: string): void {
		this.attrs.delete(name);
	}
	focus(): void {}
	select(): void {}
	setSelectionRange(start: number, end: number): void {
		this.selectionStart = start;
		this.selectionEnd = end;
	}
	dispatchEvent(event: { type: string }): boolean {
		for (const fn of this.listeners.get(event.type) ?? []) fn(event);
		return true;
	}
	addEventListener(type: string, fn: (event: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}
	closest(selector: string): FakeElement | null {
		return this.closestImpl(selector);
	}
	contains(node: unknown): boolean {
		return node === this;
	}
	getBoundingClientRect() {
		return { width: 200, height: 140, left: 0, top: 0, right: 200, bottom: 140 };
	}
	querySelector() {
		return null;
	}
}

class FakeInputElement extends FakeElement {
	constructor(type = "text", value = "") {
		super("input");
		this.type = type;
		this.value = value;
	}
}

class FakeTextAreaElement extends FakeElement {
	constructor(value = "") {
		super("textarea");
		this.value = value;
	}
}

class FakeAnchorElement extends FakeElement {
	constructor(href: string) {
		super("a");
		this.href = href;
	}
}

const savedGlobals: Record<string, unknown> = {};
const docListeners = new Map<string, ((event: unknown) => void)[]>();
const winListeners = new Map<string, ((event: unknown) => void)[]>();
let fakeBody: FakeElement;

function installFakeDom() {
	docListeners.clear();
	winListeners.clear();
	fakeBody = new FakeElement("body");
	for (const key of ["window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLAnchorElement", "Node", "navigator"]) {
		savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
	}
	(globalThis as Record<string, unknown>).Element = FakeElement;
	(globalThis as Record<string, unknown>).HTMLElement = FakeElement;
	(globalThis as Record<string, unknown>).HTMLInputElement = FakeInputElement;
	(globalThis as Record<string, unknown>).HTMLTextAreaElement = FakeTextAreaElement;
	(globalThis as Record<string, unknown>).HTMLAnchorElement = FakeAnchorElement;
	(globalThis as Record<string, unknown>).Node = FakeElement;
	(globalThis as Record<string, unknown>).document = {
		body: fakeBody,
		activeElement: null,
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			const list = docListeners.get(type) ?? [];
			list.push(fn);
			docListeners.set(type, list);
		},
		removeEventListener: (type: string, fn: (event: unknown) => void) => {
			docListeners.set(type, (docListeners.get(type) ?? []).filter((entry) => entry !== fn));
		},
		execCommand: vi.fn(() => true),
		createElement: (tag: string) => new FakeElement(tag),
	};
	(globalThis as Record<string, unknown>).window = {
		innerWidth: 1280,
		innerHeight: 800,
		getSelection: () => null,
		open: vi.fn(),
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			const list = winListeners.get(type) ?? [];
			list.push(fn);
			winListeners.set(type, list);
		},
		removeEventListener: (type: string, fn: (event: unknown) => void) => {
			winListeners.set(type, (winListeners.get(type) ?? []).filter((entry) => entry !== fn));
		},
	};
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			clipboard: {
				writeText: vi.fn(async () => {}),
				readText: vi.fn(async () => "pasted"),
			},
		},
	});
}

function restoreFakeDom() {
	for (const [key, value] of Object.entries(savedGlobals)) {
		if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
		else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
}

describe("AppDialogHost", () => {
	beforeEach(() => {
		resetHooks();
		installFakeDom();
	});

	afterEach(() => {
		// Drain any pending dialog left open by a failed test.
		for (let i = 0; i < 10; i++) {
			const { tree } = renderComponent(() => AppDialogHost());
			if (!tree) break;
			const dialogs = findElements(tree, (el) => el.type === "dialog");
			const onCancel = dialogs[0]?.props.onCancel as ((e: { preventDefault: () => void }) => void) | undefined;
			onCancel?.({ preventDefault: () => {} });
		}
		restoreFakeDom();
	});

	it("resolves appConfirm true on submit and false on cancel", async () => {
		const confirmedPromise = appConfirm({ title: "確認", message: "実行しますか？" });
		const { tree: tree1 } = renderComponent(() => AppDialogHost());
		const forms = findElements(tree1, (el) => el.type === "form");
		expect(forms).toHaveLength(1);
		expect(textOf(tree1)).toContain("確認");
		expect(textOf(tree1)).toContain("実行しますか？");
		(forms[0].props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
		await expect(confirmedPromise).resolves.toBe(true);

		const cancelledPromise = appConfirm({ title: "削除", message: "削除しますか？", confirmLabel: "削除", tone: "danger" });
		const { tree: tree2 } = renderComponent(() => AppDialogHost());
		const buttons = findElements(tree2, (el) => el.type === "button");
		const submitBtn = buttons.find((btn) => btn.props.type === "submit");
		expect(String(submitBtn?.props.className)).toContain("danger");
		const cancelBtn = buttons.find((btn) => btn.props.type === "button");
		(cancelBtn?.props.onClick as () => void)();
		await expect(cancelledPromise).resolves.toBe(false);
	});

	it("cancels appConfirm on Escape key", async () => {
		const promise = appConfirm({ title: "破棄", message: "破棄しますか？", tone: "danger" });
		const { tree } = renderComponent(() => AppDialogHost());
		const dialog = findElements(tree, (el) => el.type === "dialog")[0];
		const preventDefault = vi.fn();
		const stopPropagation = vi.fn();
		(dialog.props.onKeyDown as (e: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)({
			key: "Escape",
			preventDefault,
			stopPropagation,
		});
		expect(preventDefault).toHaveBeenCalled();
		expect(stopPropagation).toHaveBeenCalled();
		await expect(promise).resolves.toBe(false);
	});

	it("supports appPrompt defaultValue, submit, and Escape cancel", async () => {
		const submitPromise = appPrompt({
			title: "ワークスペースを追加",
			label: "絶対パス",
			defaultValue: "/tmp/project",
		});
		const first = renderComponent(() => AppDialogHost());
		const input = findElements(first.tree, (el) => el.type === "input")[0];
		expect(input.props.value).toBe("/tmp/project");
		(input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "/home/dev/app" } });
		const afterChange = renderComponent(() => AppDialogHost());
		const form = findElements(afterChange.tree, (el) => el.type === "form")[0];
		(form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
		await expect(submitPromise).resolves.toBe("/home/dev/app");

		const cancelPromise = appPrompt({ title: "入力", defaultValue: "abc" });
		const second = renderComponent(() => AppDialogHost());
		const dialog = findElements(second.tree, (el) => el.type === "dialog")[0];
		(dialog.props.onKeyDown as (e: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)({
			key: "Escape",
			preventDefault: () => {},
			stopPropagation: () => {},
		});
		await expect(cancelPromise).resolves.toBeNull();
	});

	it("queues concurrent dialogs without clobbering earlier calls", async () => {
		const p1 = appConfirm({ title: "1件目", message: "最初" });
		const p2 = appAlert({ title: "2件目", message: "次" });
		const first = renderComponent(() => AppDialogHost());
		expect(textOf(first.tree)).toContain("1件目");
		const form1 = findElements(first.tree, (el) => el.type === "form")[0];
		(form1.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
		await expect(p1).resolves.toBe(true);

		const second = renderComponent(() => AppDialogHost());
		expect(textOf(second.tree)).toContain("2件目");
		const form2 = findElements(second.tree, (el) => el.type === "form")[0];
		(form2.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
		await expect(p2).resolves.toBeUndefined();
	});

	it("captures active element before opening and restores focus when closed", async () => {
		const trigger = new FakeElement("button");
		const focusSpy = vi.spyOn(trigger, "focus");
		(globalThis.document as unknown as { activeElement: FakeElement | null }).activeElement = trigger;

		const promise = appConfirm({ title: "フォーカス確認", message: "復元されますか？" });
		// Simulate dialog stealing focus before React flushes useLayoutEffect/useEffect.
		(globalThis.document as unknown as { activeElement: FakeElement | null }).activeElement = new FakeElement("button");
		const opened = renderComponent(() => AppDialogHost());
		const form = findElements(opened.tree, (el) => el.type === "form")[0];
		(form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
		await expect(promise).resolves.toBe(true);

		renderComponent(() => AppDialogHost());
		expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
	});
});

describe("CustomContextMenu", () => {
	const baseProps: CustomContextMenuProps = {
		onNewConversation: vi.fn(),
		onOpenSettings: vi.fn(),
		onFindInConversation: vi.fn(),
		canFindInConversation: true,
	};

	beforeEach(() => {
		resetHooks();
		installFakeDom();
	});

	afterEach(() => {
		restoreFakeDom();
	});

	function emitContextMenu(target: FakeElement, defaultPrevented = false) {
		const event = {
			target,
			clientX: 120,
			clientY: 80,
			defaultPrevented,
			preventDefault: vi.fn(),
		};
		for (const fn of docListeners.get("contextmenu") ?? []) fn(event);
		return event;
	}

	it("ignores contextmenu events that are already defaultPrevented", () => {
		const props = { ...baseProps };
		renderComponent(() => CustomContextMenu(props));
		const target = new FakeElement("div");
		const event = emitContextMenu(target, true);
		expect(event.preventDefault).not.toHaveBeenCalled();
		const next = renderComponent(() => CustomContextMenu(props));
		expect(next.tree).toBeNull();
	});

	it("shows edit actions for selected text inside an editable input", () => {
		renderComponent(() => CustomContextMenu(baseProps));
		const input = new FakeInputElement("text", "hello world");
		input.selectionStart = 0;
		input.selectionEnd = 5;
		const event = emitContextMenu(input);
		expect(event.preventDefault).toHaveBeenCalled();
		const { tree } = renderComponent(() => CustomContextMenu(baseProps));
		const labels = findElements(tree, (el) => el.props.role === "menuitem").map((el) => textOf(el));
		expect(labels).toEqual([
			"切り取り",
			"コピー",
			"貼り付け",
			"すべて選択",
			"新しい会話",
			"会話内を検索",
			"設定",
		]);
	});

	it("shows link items for safe http(s) links and hides open-in-new-tab for unsafe protocols", () => {
		renderComponent(() => CustomContextMenu({ ...baseProps, canFindInConversation: false }));
		const safeAnchor = new FakeAnchorElement("https://example.com/docs");
		const span = new FakeElement("span");
		span.closestImpl = (selector) => (selector === "a[href]" ? safeAnchor : null);
		emitContextMenu(span);
		const safeRender = renderComponent(() => CustomContextMenu({ ...baseProps, canFindInConversation: false }));
		const safeLabels = findElements(safeRender.tree, (el) => el.props.role === "menuitem").map((el) => textOf(el));
		expect(safeLabels).toContain("リンクをコピー");
		expect(safeLabels).toContain("新しいタブで開く");
		expect(safeLabels).not.toContain("会話内を検索");

		const unsafeAnchor = new FakeAnchorElement("javascript:alert(1)");
		const span2 = new FakeElement("span");
		span2.closestImpl = (selector) => (selector === "a[href]" ? unsafeAnchor : null);
		emitContextMenu(span2);
		const unsafeRender = renderComponent(() => CustomContextMenu({ ...baseProps, canFindInConversation: false }));
		const unsafeLabels = findElements(unsafeRender.tree, (el) => el.props.role === "menuitem").map((el) => textOf(el));
		expect(unsafeLabels).toContain("リンクをコピー");
		expect(unsafeLabels).not.toContain("新しいタブで開く");
	});

	it("dismisses on Escape and outside pointerdown", () => {
		renderComponent(() => CustomContextMenu(baseProps));
		emitContextMenu(new FakeElement("div"));
		const opened = renderComponent(() => CustomContextMenu(baseProps));
		const menu = findElements(opened.tree, (el) => el.props.role === "menu")[0];
		expect(menu).toBeDefined();
		const preventDefault = vi.fn();
		const stopPropagation = vi.fn();
		(menu.props.onKeyDown as (e: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)({
			key: "Escape",
			preventDefault,
			stopPropagation,
		});
		expect(preventDefault).toHaveBeenCalled();
		expect(stopPropagation).toHaveBeenCalled();
		expect(renderComponent(() => CustomContextMenu(baseProps)).tree).toBeNull();

		emitContextMenu(new FakeElement("div"));
		renderComponent(() => CustomContextMenu(baseProps));
		for (const fn of docListeners.get("pointerdown") ?? []) fn({ target: new FakeElement("div") });
		expect(renderComponent(() => CustomContextMenu(baseProps)).tree).toBeNull();

		emitContextMenu(new FakeElement("div"));
		renderComponent(() => CustomContextMenu(baseProps));
		const winPrevent = vi.fn();
		const winStop = vi.fn();
		for (const fn of winListeners.get("keydown") ?? []) {
			fn({ key: "Escape", preventDefault: winPrevent, stopPropagation: winStop });
		}
		expect(winPrevent).toHaveBeenCalled();
		expect(winStop).toHaveBeenCalled();
		expect(renderComponent(() => CustomContextMenu(baseProps)).tree).toBeNull();
	});
});

describe("Reload shortcut blocking and Electron chrome", () => {
	it("blocks Ctrl+R, Ctrl+Shift+R, Cmd+R, and Cmd+Shift+R in App.tsx", () => {
		const appSource = readFileSync(resolve(import.meta.dirname, "../src/client/App.tsx"), "utf8");
		expect(appSource).toContain('window.addEventListener("keydown", blockReload, { capture: true })');
		expect(appSource).toContain("if (event.isComposing) return;");
		expect(appSource).toContain("(event.ctrlKey || event.metaKey) && !event.altKey");
		expect(appSource).toContain('event.key.toLowerCase() === "r" || event.code === "KeyR"');
		expect(appSource).toContain("<CustomContextMenu");
		expect(appSource).toContain("<AppDialogHost />");
		expect(appSource).toContain('usePluginSlot("sessionOverviewBelow", pluginSlotContext)');
		expect(appSource).toContain("chatHarnessModeControl={chatHarnessModeControl}");
		expect(appSource).toContain('variant="compact"');
	});

	it("removes native main-window context menu and reload accelerator while keeping guest webview menu", () => {
		const mainSource = readFileSync(resolve(import.meta.dirname, "../../../apps/desktop/src/main.ts"), "utf8");
		expect(mainSource).not.toContain("installContextMenu(window.webContents, false)");
		expect(mainSource).toContain("installContextMenu(contents, true)");
		expect(mainSource).not.toContain('accelerator: "CmdOrCtrl+R"');
		expect(mainSource).toContain('window.webContents.on("before-input-event"');
		expect(mainSource).toContain('input.key.toLowerCase() === "r" || input.code === "KeyR"');
		expect(mainSource).toContain('permission === "clipboard-read"');
	});
});
