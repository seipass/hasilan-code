import type * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hookState = vi.hoisted(() => ({
	states: [] as unknown[],
	stateIndex: 0,
	refs: [] as { current: unknown }[],
	refIndex: 0,
	memos: [] as { deps: readonly unknown[] | undefined; value: unknown }[],
	memoIndex: 0,
	effects: [] as { index: number; deps: readonly unknown[] | undefined; fn: () => void | (() => void) }[],
	prevEffectDeps: [] as (readonly unknown[] | undefined)[],
	effectCleanups: [] as ((() => void) | undefined)[],
	effectIndex: 0,
	ids: [] as string[],
	idIndex: 0,
}));

function depsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!Object.is(a[i], b[i])) return false;
	}
	return true;
}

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
			};
			return [hookState.states[idx] as T, setState] as const;
		},
		useRef: <T,>(initial: T) => {
			const idx = hookState.refIndex++;
			hookState.refs[idx] ??= { current: initial };
			return hookState.refs[idx] as { current: T };
		},
		useCallback: <T,>(fn: T, deps?: readonly unknown[]) => {
			const idx = hookState.memoIndex++;
			const existing = hookState.memos[idx];
			if (existing && depsEqual(existing.deps, deps)) {
				return existing.value as T;
			}
			hookState.memos[idx] = { deps, value: fn };
			return fn;
		},
		useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
			const idx = hookState.memoIndex++;
			const existing = hookState.memos[idx];
			if (existing && depsEqual(existing.deps, deps)) {
				return existing.value as T;
			}
			const value = factory();
			hookState.memos[idx] = { deps, value };
			return value;
		},
		useId: () => {
			const idx = hookState.idIndex++;
			hookState.ids[idx] ??= `test-id-${idx}`;
			return hookState.ids[idx];
		},
		useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
			const idx = hookState.effectIndex++;
			const prev = hookState.prevEffectDeps[idx];
			if (!deps || !depsEqual(prev, deps)) {
				hookState.effects.push({ index: idx, deps, fn });
			}
		},
		useLayoutEffect: () => {},
	};
});

vi.mock("qrcode", () => ({
	toDataURL: vi.fn(async (url: string) => `data:image/png;base64,${Buffer.from(url).toString("base64")}`),
}));

import { DeviceTokensSettings } from "../src/client/DeviceTokensSettings.tsx";
import { McpSettings } from "../src/client/McpSettings.tsx";
import { MemorySettings } from "../src/client/MemorySettings.tsx";
import { ProjectPolicySettings } from "../src/client/ProjectPolicySettings.tsx";
import { Select } from "../src/client/Select.tsx";

function resetHooks() {
	for (const cleanup of hookState.effectCleanups) cleanup?.();
	hookState.states = [];
	hookState.stateIndex = 0;
	hookState.refs = [];
	hookState.refIndex = 0;
	hookState.memos = [];
	hookState.memoIndex = 0;
	hookState.effects = [];
	hookState.prevEffectDeps = [];
	hookState.effectCleanups = [];
	hookState.effectIndex = 0;
	hookState.ids = [];
	hookState.idIndex = 0;
}

function createHarness(renderFn: () => ReactNode) {
	let tree: ReactNode = null;
	const renderOnce = () => {
		hookState.stateIndex = 0;
		hookState.refIndex = 0;
		hookState.memoIndex = 0;
		hookState.effectIndex = 0;
		hookState.idIndex = 0;
		hookState.effects = [];
		const root = renderFn();
		tree = expandComponent(root);
		const toRun = [...hookState.effects];
		hookState.effects = [];
		for (const item of toRun) {
			hookState.effectCleanups[item.index]?.();
			hookState.prevEffectDeps[item.index] = item.deps;
			const cleanup = item.fn();
			hookState.effectCleanups[item.index] = typeof cleanup === "function" ? cleanup : undefined;
		}
		return tree;
	};
	const flush = async (passes = 6) => {
		for (let i = 0; i < passes; i++) {
			await Promise.resolve();
			renderOnce();
		}
	};
	return { renderOnce, flush, getTree: () => tree };
}

function expandComponent(node: ReactNode): ReactNode {
	if (isValidElement<Record<string, unknown>>(node) && typeof node.type === "function" && node.type !== Select) {
		const rendered = (node.type as (props: Record<string, unknown>) => ReactNode)(node.props);
		return expandComponent(rendered);
	}
	if (Array.isArray(node)) {
		return node.map(expandComponent);
	}
	if (isValidElement<Record<string, unknown>>(node) && node.props.children !== undefined) {
		const nextChildren = expandComponent(node.props.children as ReactNode);
		if (nextChildren !== node.props.children) {
			return { ...node, props: { ...node.props, children: nextChildren } };
		}
	}
	return node;
}

type AnyElement = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, out: AnyElement[] = []): AnyElement[] {
	if (node === null || node === undefined || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
		return out;
	}
	if (Array.isArray(node)) {
		for (const child of node) collectElements(child, out);
		return out;
	}
	if (isValidElement<Record<string, unknown>>(node)) {
		out.push(node);
		const props = node.props;
		if (props.children !== undefined) {
			collectElements(props.children as ReactNode, out);
		}
	}
	return out;
}

function textContent(node: ReactNode): string {
	if (node === null || node === undefined || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textContent).join("");
	if (isValidElement<Record<string, unknown>>(node)) {
		return textContent(node.props.children as ReactNode);
	}
	return "";
}

function findButton(tree: ReactNode, predicate: (el: AnyElement, text: string) => boolean): AnyElement | undefined {
	return collectElements(tree).find((el) => el.type === "button" && predicate(el, textContent(el)));
}

function findElement(tree: ReactNode, predicate: (el: AnyElement) => boolean): AnyElement | undefined {
	return collectElements(tree).find(predicate);
}

function findAllSelects(tree: ReactNode): AnyElement[] {
	return collectElements(tree).filter((el) => el.type === Select);
}

function findAllNativeSelects(tree: ReactNode): AnyElement[] {
	return collectElements(tree).filter((el) => el.type === "select");
}

function mockResponse(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

interface RecordedFetch {
	url: string;
	method: string;
	body: unknown;
}

let fetchLog: RecordedFetch[] = [];
let mockFetchImpl: (url: string, method: string, body: unknown) => Promise<Response> | Response;

beforeEach(() => {
	resetHooks();
	fetchLog = [];
	mockFetchImpl = () => mockResponse({});
	vi.stubGlobal("window", {
		setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
		clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
	});
	vi.stubGlobal("navigator", {
		clipboard: {
			writeText: vi.fn(async () => {}),
		},
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			const rawBody = typeof init?.body === "string" ? init.body : undefined;
			const body = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
			fetchLog.push({ url, method, body });
			return mockFetchImpl(url, method, body);
		}),
	);
});

afterEach(() => {
	resetHooks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("McpSettings UX & API contract", () => {
	const sampleResponse = {
		servers: [
			{
				name: "docs",
				scope: "global" as const,
				source: "/home/u/.hasilan-code/mcp.json",
				enabled: true,
				exposure: "codemode" as const,
				transport: "stdio" as const,
				target: "npx -y @modelcontextprotocol/server-docs",
				args: ["-y", "@modelcontextprotocol/server-docs"],
				description: "Docs MCP",
			},
		],
		errors: [],
		globalConfigPath: "/home/u/.hasilan-code/mcp.json",
		projectConfigPath: "/repo/.hasilan-code/mcp.json",
		projectConfigPaths: ["/repo/.hasilan-code/mcp.json"],
	};

	it("uses Fragment root, zero native <select>, collapsed form, and sends PATCH/DELETE/POST properly", async () => {
		const onNotice = vi.fn();
		const onError = vi.fn();
		mockFetchImpl = (url, method) => {
			if (url === "/api/mcp/servers" && method === "GET") return mockResponse(sampleResponse);
			if (url === "/api/mcp/servers/docs" && method === "PATCH") {
				return mockResponse({
					...sampleResponse,
					servers: [{ ...sampleResponse.servers[0], enabled: false }],
				});
			}
			if (url === "/api/mcp/servers/docs" && method === "DELETE") {
				return mockResponse({ ...sampleResponse, servers: [] });
			}
			if (url === "/api/mcp/servers" && method === "POST") {
				return mockResponse({ ...sampleResponse, replaced: false });
			}
			return mockResponse({ error: `unexpected ${method} ${url}` }, 404);
		};

		const harness = createHarness(() => (
			<McpSettings busy={false} onNotice={onNotice} onError={onError} />
		));
		await harness.flush();

		const tree = harness.getTree();
		expect(findAllNativeSelects(tree)).toHaveLength(0);
		expect(findAllSelects(tree).length).toBeGreaterThanOrEqual(1);
		// Form starts collapsed
		expect(findElement(tree, (el) => el.type === "form")).toBeUndefined();
		// Summary state shows enabled count
		expect(textContent(tree)).toContain("有効 1 / 1 件");

		// Toggle enabled sends proper PATCH with raw { enabled: false }
		const toggle = findElement(tree, (el) => el.type === "input" && el.props.type === "checkbox");
		expect(toggle).toBeDefined();
		(toggle!.props.onChange as (event: { currentTarget: { checked: boolean } }) => void)({
			currentTarget: { checked: false },
		});
		await harness.flush();
		expect(fetchLog).toContainEqual({
			url: "/api/mcp/servers/docs",
			method: "PATCH",
			body: { enabled: false },
		});

		// Change exposure via <Select> sends proper PATCH
		const exposureSelect = findAllSelects(harness.getTree())[0];
		(exposureSelect.props.onChange as (value: string) => void)("deferred");
		await harness.flush();
		expect(fetchLog).toContainEqual({
			url: "/api/mcp/servers/docs",
			method: "PATCH",
			body: { exposure: "deferred" },
		});

		// Edit populates the form with existing server values
		const editBtn = findButton(harness.getTree(), (el) => el.props["aria-label"] === "docs を編集");
		expect(editBtn).toBeDefined();
		(editBtn!.props.onClick as () => void)();
		await harness.flush();
		const editForm = findElement(harness.getTree(), (el) => el.type === "form");
		expect(editForm).toBeDefined();
		expect(textContent(editForm)).toContain("サーバーを編集: docs");

		// Submit sends proper POST with direct payload (not wrapped in { method, body })
		await (editForm!.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({
			preventDefault: () => {},
		});
		await harness.flush();
		const postCall = fetchLog.find((item) => item.url === "/api/mcp/servers" && item.method === "POST");
		expect(postCall).toBeDefined();
		expect(postCall!.body).toMatchObject({
			name: "docs",
			transport: "stdio",
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-docs"],
		});

		// Re-load with server to test 2-step delete confirmation
		mockFetchImpl = (url, method) => {
			if (url === "/api/mcp/servers" && method === "GET") return mockResponse(sampleResponse);
			if (url === "/api/mcp/servers/docs" && method === "DELETE") {
				return mockResponse({ ...sampleResponse, servers: [] });
			}
			return mockResponse({});
		};
		const refreshBtn = findButton(harness.getTree(), (el) => el.props["aria-label"] === "MCP サーバー一覧を再読み込み");
		(refreshBtn!.props.onClick as () => void)();
		await harness.flush();

		// First click asks for confirmation without calling DELETE
		const deleteBtn = findButton(harness.getTree(), (el) => el.props["aria-label"] === "docs を削除");
		expect(deleteBtn).toBeDefined();
		(deleteBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(fetchLog.some((item) => item.method === "DELETE")).toBe(false);

		// Second click sends DELETE
		const confirmDeleteBtn = findButton(harness.getTree(), (el) => el.props["aria-label"] === "docs を本当に削除");
		expect(confirmDeleteBtn).toBeDefined();
		(confirmDeleteBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(fetchLog).toContainEqual({
			url: "/api/mcp/servers/docs",
			method: "DELETE",
			body: undefined,
		});
	});

	it("preserves enabled: false and timeout when editing an existing server, and resets them for new servers", async () => {
		const disabledWithTimeout = {
			...sampleResponse,
			servers: [
				{
					...sampleResponse.servers[0],
					enabled: false,
					timeout: 45,
				},
			],
		};
		mockFetchImpl = (url, method) => {
			if (url === "/api/mcp/servers" && method === "GET") return mockResponse(disabledWithTimeout);
			if (url === "/api/mcp/servers" && method === "POST") {
				return mockResponse({ ...disabledWithTimeout, replaced: true });
			}
			return mockResponse({ error: `unexpected ${method} ${url}` }, 404);
		};

		const harness = createHarness(() => (
			<McpSettings busy={false} onNotice={vi.fn()} onError={vi.fn()} />
		));
		await harness.flush();

		const editBtn = findButton(harness.getTree(), (el) => el.props["aria-label"] === "docs を編集");
		expect(editBtn).toBeDefined();
		(editBtn!.props.onClick as () => void)();
		await harness.flush();

		const editForm = findElement(harness.getTree(), (el) => el.type === "form");
		await (editForm!.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({
			preventDefault: () => {},
		});
		await harness.flush();

		const editPost = fetchLog.find((item) => item.url === "/api/mcp/servers" && item.method === "POST");
		expect(editPost).toBeDefined();
		expect(editPost!.body).toMatchObject({
			name: "docs",
			enabled: false,
			timeout: 45,
		});

		// Opening the add form afterwards must NOT retain enabled: false or timeout from the edited server
		const addBtn = findButton(harness.getTree(), (_el, text) => text.includes("サーバーを追加"));
		(addBtn!.props.onClick as () => void)();
		await harness.flush();
		const inputs = collectElements(harness.getTree()).filter((el) => el.type === "input" && el.props.type === "text");
		(inputs[0].props.onChange as (event: { currentTarget: { value: string } }) => void)({
			currentTarget: { value: "fresh" },
		});
		(inputs[1].props.onChange as (event: { currentTarget: { value: string } }) => void)({
			currentTarget: { value: "npx" },
		});
		await harness.flush();
		const addForm = findElement(harness.getTree(), (el) => el.type === "form");
		await (addForm!.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({
			preventDefault: () => {},
		});
		await harness.flush();

		const postCalls = fetchLog.filter((item) => item.url === "/api/mcp/servers" && item.method === "POST");
		expect(postCalls).toHaveLength(2);
		const freshBody = postCalls[1].body as Record<string, unknown>;
		expect(freshBody.name).toBe("fresh");
		expect(freshBody.enabled).toBeUndefined();
		expect(freshBody.timeout).toBeUndefined();
	});

	it("shows a 2-tab switcher when both server and client sections are enabled and updates exposure mode in 1 click", async () => {
		const serverStatus = {
			httpEnabled: true,
			oauth: {
				enabled: true,
				allowDynamicRegistration: true,
				clientCount: 0,
				activeGrantCount: 0,
				clients: [],
				pendingRequests: [],
			},
			stdio: { command: "hsc", args: ["mcp"], displayCommand: "hsc mcp", usesPathBinary: true },
			httpEndpoints: { local: "http://127.0.0.1:3080/api/mcp", tailscale: [] },
			tailscale: {
				cliInstalled: true,
				detected: true,
				running: true,
				ips: ["100.64.0.10"],
				dnsName: "desktop.tailce7734.ts.net",
				enabled: false,
				listening: false,
				port: 3081,
				serveHttps: false,
				funnel: false,
				httpsPort: 8443 as const,
				serveActive: false,
				funnelActive: false,
				serveOAuthReady: false,
				serveMountPaths: [],
				urls: [],
			},
			toolCount: 14,
			activeTools: ["hcode_workspace"],
			clients: [
				{
					id: "claude-code",
					label: "Claude Code",
					description: "Claude Code",
					configPath: "/home/u/.claude.json",
					format: "json",
					detected: true,
					installed: false,
				},
			],
			genericStdioJson: '{"mcpServers":{"hasilan-code":{"command":"hsc","args":["mcp"]}}}',
			genericCliCommand: "hsc mcp",
		};

		mockFetchImpl = (url, method, body) => {
			if (url === "/api/mcp/servers" && method === "GET") return mockResponse(sampleResponse);
			if (url === "/api/mcp-server/status" && method === "GET") return mockResponse(serverStatus);
			if (url === "/api/mcp-server/tailscale" && method === "POST") {
				const input = (body ?? {}) as Record<string, unknown>;
				return mockResponse({
					status: {
						...serverStatus,
						tailscale: {
							...serverStatus.tailscale,
							enabled: Boolean(input.enabled),
							serveHttps: Boolean(input.serveHttps),
							funnel: Boolean(input.funnel),
							httpsPort: (input.httpsPort as 443 | 8443 | 10000) ?? 443,
							serveActive: Boolean(input.serveHttps),
							funnelActive: Boolean(input.funnel),
							serveOAuthReady: Boolean(input.funnel),
							urls: input.funnel
								? [
										{
											label: "Tailscale Funnel HTTPS（インターネット公開）",
											url: "https://desktop.tailce7734.ts.net/api/mcp",
											protocol: "https",
										},
									]
								: [],
						},
					},
				});
			}
			return mockResponse({ error: `unexpected ${method} ${url}` }, 404);
		};

		const harness = createHarness(() => (
			<McpSettings busy={false} showServerSection showClientSection onNotice={vi.fn()} onError={vi.fn()} />
		));
		await harness.flush();

		// Starts on "hCode を公開" tab with 3 exposure mode radio cards
		const funnelRadio = findButton(
			harness.getTree(),
			(el, text) => el.props.role === "radio" && text.includes("インターネット公開"),
		);
		expect(funnelRadio).toBeDefined();
		(funnelRadio!.props.onClick as () => void)();
		await harness.flush();

		expect(fetchLog).toContainEqual({
			url: "/api/mcp-server/tailscale",
			method: "POST",
			body: { enabled: true, serveHttps: true, funnel: true, httpsPort: 443 },
		});
		expect(textContent(harness.getTree())).toContain("https://desktop.tailce7734.ts.net/api/mcp");

		// Switch to "外部 MCP ツール" tab shows mcp.json servers
		const clientTab = findButton(
			harness.getTree(),
			(el, text) => el.props.role === "tab" && text.includes("外部 MCP ツール"),
		);
		expect(clientTab).toBeDefined();
		(clientTab!.props.onClick as () => void)();
		await harness.flush();
		expect(textContent(harness.getTree())).toContain("有効 1 / 1 件");
	});
});

describe("MemorySettings UX", () => {
	const longBody = "あ".repeat(180);
	const sampleMemories = {
		memories: [
			{
				id: "mem-1",
				title: "長いメモリ",
				body: longBody,
				kind: "architecture" as const,
				scope: "workspace" as const,
				workspacePath: "/repo/app",
				createdAt: "2026-12-01T00:00:00Z",
				updatedAt: "2026-12-02T00:00:00Z",
			},
		],
	};

	it("renders native toggle, Select filters, long-body expand, inline delete confirm, and workspace Select", async () => {
		const workspaces = [
			{ workspaceId: "ws-1", path: "/repo/app" },
			{ workspaceId: "ws-2", path: "/repo/docs" },
		];
		mockFetchImpl = (url, method) => {
			if (url === "/api/plugin-config/memory" && method === "GET") return mockResponse({ autoRecall: true });
			if (url.startsWith("/api/memories") && method === "GET") return mockResponse(sampleMemories);
			if (url === "/api/memories/mem-1" && method === "DELETE") return mockResponse({ deleted: true });
			return mockResponse({});
		};

		const harness = createHarness(() => (
			<MemorySettings
				busy={false}
				workspaceId="ws-1"
				workspaces={workspaces}
				onNotice={vi.fn()}
				onError={vi.fn()}
			/>
		));
		await harness.flush();

		const tree = harness.getTree();
		expect(findAllNativeSelects(tree)).toHaveLength(0);
		expect(textContent(tree)).toContain("自動想起: 有効 · 保存済み 1 件");
		expect(findElement(tree, (el) => el.type === "form")).toBeUndefined();

		// Long body toggle
		const expandBtn = findButton(tree, (_el, text) => text.includes("全文を表示"));
		expect(expandBtn).toBeDefined();
		(expandBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(findButton(harness.getTree(), (_el, text) => text.includes("折りたたむ"))).toBeDefined();

		// Scope filter uses <Select> and triggers filtered GET
		const scopeSelect = findAllSelects(harness.getTree()).find(
			(el) => el.props["aria-label"] === "スコープで絞り込み",
		);
		expect(scopeSelect).toBeDefined();
		(scopeSelect!.props.onChange as (value: string) => void)("workspace");
		await harness.flush();
		expect(fetchLog.some((item) => item.url === "/api/memories?scope=workspace")).toBe(true);

		// Open add form, switch scope to workspace, verify workspace <Select> defaults to active workspaceId
		const addBtn = findButton(harness.getTree(), (_el, text) => text.includes("メモリを追加"));
		(addBtn!.props.onClick as () => void)();
		await harness.flush();
		const formScopeSelect = findAllSelects(harness.getTree()).find(
			(el) => el.props["aria-label"] === "保存スコープ",
		);
		(formScopeSelect!.props.onChange as (value: string) => void)("workspace");
		await harness.flush();
		const wsSelect = findAllSelects(harness.getTree()).find(
			(el) => el.props["aria-label"] === "対象ワークスペース",
		);
		expect(wsSelect).toBeDefined();
		expect(wsSelect!.props.value).toBe("ws-1");

		// 2-step delete confirmation
		const deleteBtn = findButton(
			harness.getTree(),
			(el) => el.props["aria-label"] === "メモリ「長いメモリ」を削除",
		);
		(deleteBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(fetchLog.some((item) => item.method === "DELETE")).toBe(false);
		const confirmDeleteBtn = findButton(
			harness.getTree(),
			(el) => el.props["aria-label"] === "メモリ「長いメモリ」を本当に削除",
		);
		(confirmDeleteBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(fetchLog).toContainEqual({
			url: "/api/memories/mem-1",
			method: "DELETE",
			body: undefined,
		});
	});
});

describe("ProjectPolicySettings UX", () => {
	const workspaces = [{ workspaceId: "ws-1", path: "/repo/app" }];
	const initialPolicy = {
		workspaceId: "ws-1",
		path: "/repo/app/.hasilan-code/policy.json",
		exists: true,
		policy: {
			denyCommands: ["rm -rf /*"],
			denyPaths: [".env"],
			readOnlyPaths: [],
			allowCommands: ["git status"],
		},
	};

	it("tracks dirty state, supports preset chips and revert, and disables save when clean", async () => {
		mockFetchImpl = (url, method) => {
			if (url === "/api/workspaces/ws-1/policy" && method === "GET") return mockResponse(initialPolicy);
			if (url === "/api/workspaces/ws-1/policy" && method === "PUT") return mockResponse(initialPolicy);
			return mockResponse({});
		};

		const harness = createHarness(() => (
			<ProjectPolicySettings
				busy={false}
				workspaceId="ws-1"
				workspaces={workspaces}
				onNotice={vi.fn()}
				onError={vi.fn()}
			/>
		));
		await harness.flush();

		const tree = harness.getTree();
		expect(findAllNativeSelects(tree)).toHaveLength(0);
		expect(textContent(tree)).toContain("設定済み · ルール合計 3 件");
		expect(textContent(tree)).toContain("保存済み");
		const saveBtnClean = findButton(tree, (el) => el.props.type === "submit");
		expect(saveBtnClean!.props.disabled).toBe(true);

		// Click preset chip to append rule
		const presetBtn = findButton(tree, (_el, text) => text.includes("git push --force*"));
		expect(presetBtn).toBeDefined();
		(presetBtn!.props.onClick as () => void)();
		await harness.flush();

		expect(textContent(harness.getTree())).toContain("未保存の変更があります");
		expect(textContent(harness.getTree())).toContain("ルール合計 4 件");
		const saveBtnDirty = findButton(harness.getTree(), (el) => el.props.type === "submit");
		expect(saveBtnDirty!.props.disabled).toBe(false);

		// Revert restores clean state
		const revertBtn = findButton(harness.getTree(), (_el, text) => text.includes("変更を戻す"));
		expect(revertBtn).toBeDefined();
		(revertBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(textContent(harness.getTree())).toContain("保存済み");
		expect(textContent(harness.getTree())).toContain("ルール合計 3 件");
		expect(findButton(harness.getTree(), (el) => el.props.type === "submit")!.props.disabled).toBe(true);
	});
});

describe("DeviceTokensSettings UX", () => {
	it("shows scope radio cards, LAN-first pairing switcher, and 2-step revoke confirmation", async () => {
		const tokenRecord = {
			id: "tok-1",
			name: "iPhone",
			scope: "approve-only" as const,
			createdAt: "2026-12-01T00:00:00Z",
		};
		mockFetchImpl = (url, method) => {
			if (url === "/api/device-tokens" && method === "GET") {
				return mockResponse({ tokens: [tokenRecord] });
			}
			if (url === "/api/device-tokens" && method === "POST") {
				return mockResponse({
					token: "secret-tok-value",
					record: { id: "tok-2", name: "iPad", scope: "read-only", createdAt: "2026-12-02T00:00:00Z" },
					pairingUrls: ["http://127.0.0.1:4321/?pair=abc", "http://192.168.1.50:4321/?pair=abc"],
				});
			}
			if (url === "/api/device-tokens/tok-1" && method === "DELETE") {
				return mockResponse({ revoked: true });
			}
			return mockResponse({});
		};

		const harness = createHarness(() => (
			<DeviceTokensSettings busy={false} onNotice={vi.fn()} onError={vi.fn()} />
		));
		await harness.flush();

		const tree = harness.getTree();
		expect(findAllNativeSelects(tree)).toHaveLength(0);
		expect(textContent(tree)).toContain("発行済み 1 台");
		expect(findElement(tree, (el) => el.type === "form")).toBeUndefined();

		// Open form -> 3 visual scope radio cards
		const addBtn = findButton(tree, (_el, text) => text.includes("新しい端末を追加"));
		(addBtn!.props.onClick as () => void)();
		await harness.flush();

		const radios = collectElements(harness.getTree()).filter((el) => el.props.role === "radio");
		expect(radios).toHaveLength(3);
		expect(radios[1].props["aria-checked"]).toBe(true); // approve-only recommended default

		// Select read-only, enter device name, issue token
		(radios[0].props.onClick as () => void)();
		const nameInput = findElement(
			harness.getTree(),
			(el) => el.type === "input" && el.props.type === "text",
		);
		(nameInput!.props.onChange as (event: { currentTarget: { value: string } }) => void)({
			currentTarget: { value: "iPad" },
		});
		await harness.flush();
		const form = findElement(harness.getTree(), (el) => el.type === "form");
		await (form!.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({
			preventDefault: () => {},
		});
		await harness.flush();

		// Defaults to LAN URL even though loopback came first in API response
		const tabs = collectElements(harness.getTree()).filter((el) => el.props.role === "tab");
		expect(tabs).toHaveLength(2);
		expect(textContent(tabs[0])).toContain("LAN");
		expect(tabs[0].props["aria-selected"]).toBe(true);
		expect(textContent(harness.getTree())).toContain("http://192.168.1.50:4321/?pair=abc");

		// 2-step revoke confirmation
		const revokeBtn = findButton(harness.getTree(), (el) => el.props["aria-label"] === "iPhone を無効化");
		(revokeBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(fetchLog.some((item) => item.method === "DELETE")).toBe(false);
		const confirmRevokeBtn = findButton(
			harness.getTree(),
			(el) => el.props["aria-label"] === "iPhone を本当に無効化",
		);
		(confirmRevokeBtn!.props.onClick as () => void)();
		await harness.flush();
		expect(fetchLog).toContainEqual({
			url: "/api/device-tokens/tok-1",
			method: "DELETE",
			body: undefined,
		});
	});
});
