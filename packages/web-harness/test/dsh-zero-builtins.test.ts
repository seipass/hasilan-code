import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@hasilan-code/pi-ai";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { type Browser, chromium } from "playwright";
import { build, type Manifest } from "vite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AuthStorage } from "../../coding-agent/src/core/auth-storage.ts";
import { startHarness } from "../src/server/main.ts";

const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const ALL_BUILTIN_IDS = [
	"native-pi-runtime",
	"hashline",
	"shell-process",
	"browser-tools",
	"computer-tools",
	"jev-computer",
	"web-search",
	"mcp-tools",
	"mcp-server",
	"codemode-tools",
	"tool-search",
	"lsp-tools",
	"ast-tools",
	"team-tools",
	"action-plan",
	"pr-lifecycle",
	"session-split",
	"usage-analytics",
	"compaction",
	"auth-providers",
	"attachments",
	"model-providers",
	"theme-default",
	"hyakki",
	"goal",
	"plugin-manager",
	"recovery-mode",
	"plugin-creator",
	"workspace-ui",
	"runtime-context",
	"session-storage",
	"session-search",
	"session-import",
	"session-archive",
	"storage-usage",
	"workspace-files",
	"terminal",
	"git-review",
	"text-transform",
	"browser-adjustments",
	"workspace-router",
	"github-dashboard",
	"account-usage",
	"canvas",
	"external-agents",
	"work-overview",
	"plan-execution",
	"layout-switcher",
	"multi-session-tray",
	"updates",
	"ttsr",
	"session-checkpoints",
	"python-kernel",
	"memory",
	"session-todo",
	"sandbox",
	"telemetry",
	"workspace-policy",
	"remote-access-ui",
	"freehand",
	"sudo-askpass",
] as const;

let browser: Browser;
let distDir: string;
let appJsAssets: Set<string>;
let appCssAssets: Set<string>;

beforeAll(async () => {
	distDir = await mkdtemp(join(tmpdir(), "hcode-dsh-zero-dist-"));
	await build({
		configFile: resolve(PACKAGE_ROOT, "vite.config.ts"),
		logLevel: "silent",
		build: { outDir: distDir, emptyOutDir: true, manifest: true },
	});
	const manifest = JSON.parse(await readFile(join(distDir, ".vite/manifest.json"), "utf8")) as Manifest;
	const appChunk = manifest["src/client/App.tsx"];
	appJsAssets = new Set(appChunk?.file ? [`/${appChunk.file}`] : []);
	appCssAssets = new Set((appChunk?.css ?? []).map((file) => `/${file}`));
	browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
	await browser?.close();
	if (distDir) await rm(distDir, { recursive: true, force: true });
});

it("boots with zero built-in plugins, serves sample-application without App JS/CSS chunks, blocks disabled feature APIs, and executes sample-tool through Pi", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "hcode-dsh-zero-agent-"));
	const workspaceDir = await mkdtemp(join(tmpdir(), "hcode-dsh-zero-ws-"));
	const faux = fauxProvider();
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("workspace_info", {})], { stopReason: "toolUse" }),
		(context) => {
			const hasWorkspaceInfo = context.messages.some(
				(message) =>
					message.role === "toolResult" &&
					message.toolName === "workspace_info" &&
					message.content.some((item) => item.type === "text" && item.text.includes("workspace=")),
			);
			return fauxAssistantMessage(hasWorkspaceInfo ? "Verified DSH zero-builtins" : "workspace_info missing");
		},
	]);

	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);

	const sampleAppPath = resolve(PACKAGE_ROOT, "examples/plugins/sample-application/plugin.mjs");
	const sampleToolPath = resolve(PACKAGE_ROOT, "examples/plugins/sample-tool/plugin.cjs");

	await writeFile(
		join(agentDir, "plugins.json"),
		JSON.stringify(
			{
				...Object.fromEntries(ALL_BUILTIN_IDS.map((id) => [id, false])),
				"sample-application": sampleAppPath,
				"sample-tool": sampleToolPath,
			},
			null,
			2,
		),
	);

	vi.stubEnv("HASILAN_CODE_AGENT_DIR", agentDir);
	const harness = await startHarness(
		{ cwd: workspaceDir, port: 0, noOpen: true, help: false, lan: false, development: false },
		{ modelRuntime, staticDir: distDir },
	);
	const page = await browser.newPage();
	const requestedPaths: string[] = [];
	page.on("request", (request) => {
		requestedPaths.push(new URL(request.url()).pathname);
	});
	try {
		await page.goto(harness.launch.launchUrl);
		const profile = (await page.evaluate(async () => (await fetch("/api/plugin-profile")).json())) as {
			activeIds: string[];
			application: { kind: string; panel?: { id: string } } | null;
		};
		expect(profile.activeIds).toEqual(["recovery-mode", "sample-application", "sample-tool"]);
		expect(profile.application?.kind).toBe("external");

		// Disabled built-in feature endpoints must genuinely return 404.
		const disabledStatuses = await page.evaluate(async () => {
			const paths = [
				"/api/updates",
				"/api/usage/daily",
				"/api/work",
				"/api/sessions/search?q=test",
				"/api/providers",
			];
			return Promise.all(paths.map(async (path) => [path, (await fetch(path)).status] as const));
		});
		for (const [_path, status] of disabledStatuses) {
			expect(status).toBe(404);
		}

		// Standard App JS and CSS chunks must NEVER be fetched when running a custom application plugin.
		expect(appJsAssets.size).toBeGreaterThan(0);
		expect(appCssAssets.size).toBeGreaterThan(0);
		for (const requested of requestedPaths) {
			expect(appJsAssets.has(requested)).toBe(false);
			expect(appCssAssets.has(requested)).toBe(false);
		}

		// Execute Pi prompt via sample-application UI and confirm sample-tool runs end-to-end.
		await page.getByRole("button", { name: "Send to Pi" }).click();
		await expect
			.poll(() => page.getByLabel("Pi Response").textContent(), { timeout: 10_000 })
			.toBe("Verified DSH zero-builtins");
		expect(faux.state.callCount).toBe(2);
	} finally {
		await page.close();
		await harness.shutdown();
		vi.unstubAllEnvs();
		await rm(agentDir, { recursive: true, force: true });
		await rm(workspaceDir, { recursive: true, force: true });
	}
}, 45_000);
