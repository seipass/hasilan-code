import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import type { ExternalApprovalSurface } from "../src/shared/surfaces.ts";

describe("External agents UI components", () => {
	it("browses ACP Store, installs registry agent, configures Codex App Server, and shows badges in ModelPicker", async () => {
		const bundle = await build({
			stdin: {
				resolveDir: fileURLToPath(new URL("../", import.meta.url)),
				loader: "tsx",
				contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { SettingsDialog } from "./src/client/SettingsDialog.tsx";
import { ModelPicker } from "./src/client/ModelPicker.tsx";

function Harness() {
  const [catalog, setCatalog] = useState();
  return <>
    <SettingsDialog initialTab="external" onClose={() => {}} onSaved={() => {}} onHomeBackgroundChange={() => {}} />
    <ModelPicker catalog={catalog} onChange={() => {}} compact />
    <button type="button" onClick={() => setCatalog({
      providers: [
        { id: "codex-app-server", name: "Codex App Server", configured: true, runtime: "codex-app-server" },
        { id: "acp:gemini", name: "Gemini CLI", configured: true, runtime: "acp" }
      ],
      models: [
        { provider: "codex-app-server", id: "gpt-5.3-codex", name: "GPT-5.3 Codex", contextWindow: 200000, thinkingLevels: ["low", "high"], runtime: "codex-app-server" },
        { provider: "acp:gemini", id: "default", name: "Gemini CLI", contextWindow: 200000, thinkingLevels: ["off"], runtime: "acp" }
      ]
    })}>Load Picker</button>
  </>;
}
createRoot(document.getElementById("root")).render(<Harness />);
`,
			},
			bundle: true,
			write: false,
			jsx: "automatic",
			loader: { ".css": "empty", ".module.css": "empty" },
			format: "iife",
			define: { "process.env.NODE_ENV": '"production"' },
		});

		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		let config = {
			version: 1,
			codex: {
				enabled: false,
				command: "codex",
				args: [] as string[],
				sandbox: "workspace-write",
				defaultApprovalMode: "ask",
				models: [] as Array<Record<string, unknown>>,
			},
			acp: [] as Array<Record<string, unknown>>,
		};
		let storeCatalog = {
			sourceUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
			fetchedAt: new Date().toISOString(),
			version: "1.0.0",
			currentPlatform: "linux-x86_64",
			agents: [
				{
					id: "gemini",
					name: "Gemini CLI",
					version: "0.72.0",
					description: "Google Gemini CLI ACP agent",
					authors: ["Google LLC"],
					license: "Apache-2.0",
					hasIcon: false,
					supportedMethods: ["npx"],
					preferredMethod: "npx",
					installed: false,
					updateAvailable: false,
				},
			],
		};
		let catalog = {
			providers: [
				{ id: "codex-app-server", name: "Codex App Server", configured: false, runtime: "codex-app-server" },
			],
			models: [] as unknown[],
			classifiers: [],
		};

		try {
			await page.route("http://fixture.test/**", async (route) => {
				const req = route.request();
				const path = new URL(req.url()).pathname;
				if (path === "/") await route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
				else if (path === "/api/models") await route.fulfill({ json: catalog });
				else if (path === "/api/plugin-config/web-search")
					await route.fulfill({ json: { defaultProvider: "brave", configured: {}, rustxngUrl: "" } });
				else if (path === "/api/plugin-config/text-transform")
					await route.fulfill({ json: { language: "日本語" } });
				else if (path === "/api/plugin-config/workspace-router")
					await route.fulfill({ json: { configured: false } });
				else if (path === "/api/plugin-config/jev-computer") await route.fulfill({ json: {} });
				else if (path === "/api/plugin-config/team-tools")
					await route.fulfill({ json: { maxConcurrentAgents: 4, maxDepth: 3 } });
				else if (path === "/api/plugin-config/native-pi-runtime")
					await route.fulfill({ json: { tools: ["bash"] } });
				else if (path === "/api/environment-status") await route.fulfill({ json: {} });
				else if (path === "/api/external-agents" && req.method() === "GET") {
					await route.fulfill({ json: config });
				} else if (path === "/api/external-agents/acp/store" && req.method() === "GET") {
					await route.fulfill({ json: storeCatalog });
				} else if (path === "/api/external-agents/acp/store/install" && req.method() === "POST") {
					config = {
						...config,
						acp: [
							{
								id: "gemini",
								name: "Gemini CLI",
								version: "0.72.0",
								enabled: true,
								command: "npx",
								args: ["-y", "@google/gemini-cli", "--experimental-acp"],
								defaultApprovalMode: "ask",
								installSource: "registry",
								installMethod: "npx",
								models: [{ id: "default", name: "Gemini CLI" }],
							},
						],
					};
					storeCatalog = {
						...storeCatalog,
						agents: storeCatalog.agents.map((a) =>
							a.id === "gemini"
								? { ...a, installed: true, installedVersion: "0.72.0", installedMethod: "npx", enabled: true }
								: a,
						),
					};
					await route.fulfill({ status: 201, json: { config, catalog, store: storeCatalog } });
				} else if (path === "/api/external-agents/codex" && req.method() === "PATCH") {
					const patch = req.postDataJSON() as Record<string, unknown>;
					const discoveredModels = [
						{
							id: "gpt-6.2-sol",
							name: "GPT-6.2-Sol",
							isDefault: true,
							thinkingLevels: ["low", "medium", "high"],
							defaultThinkingLevel: "low",
							contextWindow: 500000,
						},
					];
					config = { ...config, codex: { ...config.codex, ...patch, models: discoveredModels } };
					catalog = {
						providers: [
							{
								id: "codex-app-server",
								name: "Codex App Server",
								configured: config.codex.enabled,
								runtime: "codex-app-server",
							},
						],
						models: config.codex.enabled
							? [
									{
										provider: "codex-app-server",
										id: "gpt-6.2-sol",
										name: "GPT-6.2-Sol",
										isDefault: true,
										contextWindow: 500000,
										runtime: "codex-app-server",
									},
								]
							: [],
						classifiers: [],
					};
					await route.fulfill({ json: { config, catalog } });
				} else if (path === "/api/external-agents/acp" && req.method() === "POST") {
					const agent = req.postDataJSON() as Record<string, unknown>;
					config = {
						...config,
						acp: [...config.acp, { ...agent, models: [{ id: "default", name: agent.name }] }],
					};
					await route.fulfill({ status: 201, json: { config, catalog } });
				} else {
					await route.abort();
				}
			});

			await page.goto("http://fixture.test/");
			await page.addScriptTag({ content: bundle.outputFiles[0].text });

			// Default tab is ACP Store: verify Gemini CLI shows up and 1-click install works
			await page.getByText("Google Gemini CLI ACP agent").waitFor();
			await page.getByRole("button", { name: "インストール" }).click();
			await page.getByText("Gemini CLI (0.72.0) をインストールしました。").waitFor();
			await page.getByText("導入済み v0.72.0").waitFor();

			// Installed tab shows registered entry & allows custom add
			await page.getByRole("tab", { name: /インストール済み/ }).click();
			await page.getByText("@google/gemini-cli").waitFor();

			// Codex subtab enables Codex App Server and surfaces real discovered model (never Codex Default)
			await page.getByRole("tab", { name: /Codex App Server/ }).click();
			await page.getByLabel("Codex App Server を有効化").check();
			await page.getByRole("button", { name: "保存" }).click();
			await page.getByText("Codex App Server の設定を保存しました (1 モデル利用可能)。").waitFor();
			await page.getByText("GPT-6.2-Sol (デフォルト)").waitFor();

			await page.getByRole("button", { name: "Load Picker" }).click();
			expect(await page.locator(".model-runtime-badge").allTextContents()).toEqual(["ACP", "Codex"]);
		} finally {
			await browser.close();
		}
	}, 20_000);

	it("renders interactive approval and user-input cards and dispatches surface actions", async () => {
		const cmdSurface: ExternalApprovalSurface = {
			kind: "external_approval",
			surfaceId: "ext-1",
			sessionId: "s-1",
			runtime: "codex-app-server",
			requestKind: "command",
			title: "コマンド実行の承認",
			command: "npm test",
			cwd: "/tmp/ws",
			status: "pending",
			choices: [
				{ id: "accept", label: "1回許可", kind: "allow_once" },
				{ id: "decline", label: "拒否", kind: "reject_once" },
			],
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		};

		const inputSurface: ExternalApprovalSurface = {
			kind: "external_approval",
			surfaceId: "ext-2",
			sessionId: "s-1",
			runtime: "codex-app-server",
			requestKind: "user_input",
			title: "追加入力が必要です",
			status: "pending",
			questions: [
				{
					id: "env",
					header: "Environment",
					question: "Choose target",
					options: [{ label: "staging" }, { label: "prod" }],
				},
				{
					id: "secret",
					header: "Secret Key",
					question: "Enter key",
					isSecret: true,
				},
			],
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		};

		const bundle = await build({
			stdin: {
				resolveDir: fileURLToPath(new URL("../", import.meta.url)),
				loader: "tsx",
				contents: `
import { createRoot } from "react-dom/client";
import { ExternalApprovalCard } from "./src/client/ExternalApprovalCard.tsx";
const actions = [];
window.__recordedActions = actions;
createRoot(document.getElementById("root")).render(<>
  <ExternalApprovalCard surface={${JSON.stringify(cmdSurface)}} onAction={async (id, action) => { actions.push({ id, action }); }} />
  <ExternalApprovalCard surface={${JSON.stringify(inputSurface)}} onAction={async (id, action) => { actions.push({ id, action }); }} />
</>);
`,
			},
			bundle: true,
			write: false,
			jsx: "automatic",
			loader: { ".css": "empty", ".module.css": "empty" },
			format: "iife",
			define: { "process.env.NODE_ENV": '"production"' },
		});

		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		try {
			await page.setContent('<div id="root"></div>');
			await page.addScriptTag({ content: bundle.outputFiles[0].text });
			await page.getByRole("button", { name: "1回許可" }).click();
			await page.getByRole("radio", { name: "prod" }).click();
			await page.locator('input[type="password"]').fill("my-secret-value");
			await page.getByRole("button", { name: "回答を送信" }).click();

			const recorded = await page.evaluate(
				() => (window as unknown as { __recordedActions: unknown[] }).__recordedActions,
			);
			expect(recorded).toEqual([
				{ id: "ext-1", action: { type: "respond_external_approval", choiceId: "accept" } },
				{
					id: "ext-2",
					action: { type: "submit_external_input", answers: { env: ["prod"], secret: ["my-secret-value"] } },
				},
			]);
		} finally {
			await browser.close();
		}
	}, 20_000);

	it("renders ACP slash commands in CommandPicker, parses ACP commands cleanly, and displays discovered model/command chips", async () => {
		const bundle = await build({
			stdin: {
				resolveDir: fileURLToPath(new URL("../", import.meta.url)),
				loader: "tsx",
				contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CommandPicker } from "./src/client/CommandPicker.tsx";
import { ExternalAgentSettings } from "./src/client/ExternalAgentSettings.tsx";
import { COMPOSER_COMMANDS, parseComposerCommand } from "./src/client/slash-command.ts";

const acpCommands = [
  { command: "/init", description: "Initialize workspace", badge: "ACP" },
  { command: "/review", syntax: "/review [target]", description: "Review local diff", badge: "ACP" },
  ...COMPOSER_COMMANDS.filter((c) => ["/split", "/pr", "/canvas", "/chat"].includes(c.command)),
];

const mockConfig = {
  codex: { enabled: false, defaultApprovalMode: "ask", models: [] },
  acp: [{
    id: "opencode",
    name: "OpenCode",
    enabled: true,
    command: "/usr/bin/opencode",
    args: ["acp"],
    defaultApprovalMode: "ask",
    models: [
      { id: "kimi-k2", name: "Kimi K2", contextWindow: 200000, thinkingLevels: ["low", "high"], input: ["text"] },
      { id: "gpt-5", name: "GPT-5", contextWindow: 200000, thinkingLevels: ["medium", "high"], input: ["text"] }
    ],
    commands: [
      { name: "init", description: "Initialize workspace" },
      { name: "review", description: "Review local diff", inputHint: "[target]" }
    ]
  }]
};

window.__parseResults = {
  acpSlash: parseComposerCommand("/review src/", { externalRuntime: "acp" }),
  acpSplit: parseComposerCommand("/split fix tests", { externalRuntime: "acp" }),
  nativeRejected: (() => { try { parseComposerCommand("/review src/"); return null; } catch (e) { return e.message; } })(),
  codexPlan: parseComposerCommand("/plan build", { externalRuntime: "codex-app-server" }),
  codexCompact: parseComposerCommand("/compact", { externalRuntime: "codex-app-server" }),
  codexRejectedHyakki: (() => { try { parseComposerCommand("/hyakki build", { externalRuntime: "codex-app-server" }); return null; } catch (e) { return e.message; } })(),
};

function Harness() {
  const [chosen, setChosen] = useState("");
  return <>
    <div data-testid="chosen">{chosen}</div>
    <CommandPicker id="acp-cmd-picker" commands={acpCommands} activeIndex={0} onActive={() => {}} onChoose={setChosen} />
    <ExternalAgentSettings
      busy={false}
      onCatalogUpdated={() => {}}
      onNotice={() => {}}
      onError={() => {}}
    />
  </>;
}
createRoot(document.getElementById("root")).render(<Harness />);
`,
			},
			bundle: true,
			write: false,
			jsx: "automatic",
			loader: { ".css": "empty", ".module.css": "empty" },
			format: "iife",
			define: { "process.env.NODE_ENV": '"production"' },
		});

		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		await page.route("http://fixture.test/**", async (route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/") {
				await route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
			} else if (path === "/api/external-agents") {
				await route.fulfill({
					json: {
						codex: { enabled: false, defaultApprovalMode: "ask", models: [] },
						acp: [
							{
								id: "opencode",
								name: "OpenCode",
								enabled: true,
								command: "/usr/bin/opencode",
								args: ["acp"],
								defaultApprovalMode: "ask",
								models: [
									{
										id: "kimi-k2",
										name: "Kimi K2",
										contextWindow: 200000,
										thinkingLevels: ["low", "high"],
										input: ["text"],
									},
									{
										id: "gpt-5",
										name: "GPT-5",
										contextWindow: 200000,
										thinkingLevels: ["medium", "high"],
										input: ["text"],
									},
								],
								commands: [
									{ name: "init", description: "Initialize workspace" },
									{ name: "review", description: "Review local diff", inputHint: "[target]" },
								],
							},
						],
					},
				});
			} else if (path === "/api/external-agents/acp/store") {
				await route.fulfill({ json: { agents: [] } });
			} else {
				await route.fulfill({ status: 404, body: "not found" });
			}
		});
		try {
			await page.goto("http://fixture.test/");
			await page.addScriptTag({ content: bundle.outputFiles[0].text });

			await page.getByRole("option", { name: /\/review/ }).waitFor({ state: "visible" });
			await page.getByRole("option", { name: /\/init/ }).waitFor({ state: "visible" });
			await page.getByRole("option", { name: /\/split/ }).waitFor({ state: "visible" });
			expect(await page.getByRole("option", { name: /\/plan/ }).count()).toBe(0);

			await page.getByRole("option", { name: /\/review/ }).click();
			expect(await page.getByTestId("chosen").textContent()).toBe("/review");

			await page.getByRole("tab", { name: /インストール済み/ }).click();
			await page.getByText("モデル: 2件").waitFor({ state: "visible" });
			await page.getByText("コマンド: 2件").waitFor({ state: "visible" });

			const parseResults = await page.evaluate(
				() => (window as unknown as { __parseResults: Record<string, unknown> }).__parseResults,
			);
			expect(parseResults.acpSlash).toEqual({ kind: "prompt", text: "/review src/" });
			expect(parseResults.acpSplit).toEqual({ kind: "split", task: "fix tests" });
			expect(String(parseResults.nativeRejected)).toContain("不明なコマンド");
			expect(parseResults.codexPlan).toEqual({ kind: "prompt", text: "/plan build" });
			expect(parseResults.codexCompact).toEqual({ kind: "compact" });
			expect(String(parseResults.codexRejectedHyakki)).toContain("利用できません");
		} finally {
			await browser.close();
		}
	}, 20_000);

	it("renders ModelMenu serviceTier & ACP configOptions and ExternalAgentSettings auth/mode/account controls", async () => {
		const bundle = await build({
			stdin: {
				resolveDir: fileURLToPath(new URL("../", import.meta.url)),
				loader: "tsx",
				contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ModelMenu } from "./src/client/ModelMenu.tsx";
import { ExternalAgentSettings } from "./src/client/ExternalAgentSettings.tsx";

const catalog = {
  providers: [
    { id: "codex-app-server", name: "Codex App Server", configured: true, runtime: "codex-app-server" },
    { id: "acp:opencode", name: "OpenCode", configured: true, runtime: "acp" }
  ],
  models: [
    {
      provider: "codex-app-server",
      id: "gpt-5.3-codex",
      name: "GPT-5.3 Codex",
      contextWindow: 200000,
      thinkingLevels: ["low", "medium", "high"],
      serviceTiers: [{ id: "default", name: "Standard" }, { id: "fast", name: "Fast" }],
      defaultServiceTier: "default",
      runtime: "codex-app-server"
    },
    {
      provider: "acp:opencode",
      id: "claude-sonnet",
      name: "Claude Sonnet",
      contextWindow: 200000,
      thinkingLevels: ["low", "high"],
      runtime: "acp"
    }
  ]
};

window.__menuCalls = [];

function Harness() {
  const [tier, setTier] = useState("default");
  const [acpOpts, setAcpOpts] = useState([
    { id: "web_search", name: "Web Search", type: "boolean", currentValue: false },
    { id: "verbosity", name: "Verbosity", type: "select", currentValue: "normal", options: [{ value: "concise", name: "Concise" }, { value: "normal", name: "Normal" }] }
  ]);
  return <>
    <ModelMenu
      catalog={catalog}
      value={{ provider: "codex-app-server", id: "gpt-5.3-codex" }}
      thinkingLevel="medium"
      serviceTier={tier}
      onChange={async () => {}}
      onThinkingChange={async () => {}}
      onServiceTierChange={async (next) => { window.__menuCalls.push(["tier", next]); setTier(next ?? "default"); }}
      onSettings={() => {}}
      onClose={() => {}}
      disabled={false}
    />
    <ModelMenu
      catalog={catalog}
      value={{ provider: "acp:opencode", id: "claude-sonnet" }}
      thinkingLevel="high"
      externalConfigOptions={acpOpts}
      onChange={async () => {}}
      onThinkingChange={async () => {}}
      onConfigOptionChange={async (id, val) => {
        window.__menuCalls.push(["config", id, val]);
        setAcpOpts((prev) => prev.map((o) => o.id === id ? { ...o, currentValue: val } : o));
      }}
      onSettings={() => {}}
      onClose={() => {}}
      disabled={false}
    />
    <ExternalAgentSettings busy={false} onCatalogUpdated={() => {}} onNotice={() => {}} onError={() => {}} />
  </>;
}
createRoot(document.getElementById("root")).render(<Harness />);
`,
			},
			bundle: true,
			write: false,
			jsx: "automatic",
			loader: { ".css": "empty", ".module.css": "empty" },
			format: "iife",
			define: { "process.env.NODE_ENV": '"production"' },
		});

		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		let authCalls = 0;
		await page.route("http://fixture.test/**", async (route) => {
			const req = route.request();
			const path = new URL(req.url()).pathname;
			if (path === "/") {
				await route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
			} else if (path === "/api/external-agents") {
				await route.fulfill({
					json: {
						version: 1,
						codex: {
							enabled: true,
							command: "codex",
							args: [],
							sandbox: "workspace-write",
							defaultApprovalMode: "auto-edits",
							accountEmail: "dev@example.com",
							skills: [{ name: "security-audit", description: "Audit" }],
							models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", isDefault: true }],
						},
						acp: [
							{
								id: "opencode",
								name: "OpenCode",
								enabled: true,
								command: "opencode",
								args: ["acp"],
								defaultApprovalMode: "auto-edits",
								modes: [
									{ id: "code", name: "Code" },
									{ id: "plan", name: "Plan" },
								],
								authRequired: true,
								authMethods: [{ id: "oauth", name: "OAuth Sign In" }],
								models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
							},
						],
					},
				});
			} else if (path === "/api/external-agents/acp/opencode/authenticate" && req.method() === "POST") {
				authCalls += 1;
				await route.fulfill({
					json: {
						result: { ok: true, runtime: "acp", authRequired: false, modes: [{ id: "code", name: "Code" }] },
						config: {
							version: 1,
							codex: {
								enabled: true,
								command: "codex",
								args: [],
								sandbox: "workspace-write",
								defaultApprovalMode: "auto-edits",
								accountEmail: "dev@example.com",
								skills: [{ name: "security-audit", description: "Audit" }],
								models: [{ id: "gpt-5.3-codex", name: "GPT-5.3 Codex", isDefault: true }],
							},
							acp: [
								{
									id: "opencode",
									name: "OpenCode",
									enabled: true,
									command: "opencode",
									args: ["acp"],
									defaultApprovalMode: "auto-edits",
									modes: [
										{ id: "code", name: "Code" },
										{ id: "plan", name: "Plan" },
									],
									authMethods: [{ id: "oauth", name: "OAuth Sign In" }],
									models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
								},
							],
						},
						catalog: { providers: [], models: [] },
					},
				});
			} else if (path === "/api/external-agents/acp/store") {
				await route.fulfill({ json: { agents: [] } });
			} else {
				await route.fulfill({ status: 404, body: "not found" });
			}
		});
		try {
			await page.goto("http://fixture.test/");
			await page.addScriptTag({ content: bundle.outputFiles[0].text });

			await page.getByRole("button", { name: "Fast" }).click();
			await page.getByLabel("Web Search").check();

			const menuCalls = await page.evaluate(() => (window as unknown as { __menuCalls: unknown[] }).__menuCalls);
			expect(menuCalls).toEqual([
				["tier", "fast"],
				["config", "web_search", true],
			]);

			// Verify Installed ACP card shows modes count, auto-edits label, auth warning & authenticate button
			await page.getByRole("tab", { name: /インストール済み/ }).click();
			await page.getByText("承認: 編集のみ自動").waitFor({ state: "visible" });
			await page.getByText("モード: 2件").waitFor({ state: "visible" });
			await page.getByText("認証が必要", { exact: true }).waitFor({ state: "visible" });
			await page.getByRole("button", { name: "認証: OAuth Sign In" }).click();
			expect(authCalls).toBe(1);

			// Verify Codex tab shows accountEmail and skills count
			await page.getByRole("tab", { name: /Codex App Server/ }).click();
			await page.getByText("アカウント: dev@example.com").waitFor({ state: "visible" });
			await page.getByText("スキル: 1件").waitFor({ state: "visible" });
		} finally {
			await browser.close();
		}
	}, 20_000);

	it("defers composer approval chip to ACP modes when modes exist, supports cancelling user_input cards, and allows clearing serviceTier to standard", async () => {
		const inputSurface: ExternalApprovalSurface = {
			kind: "external_approval",
			surfaceId: "ext-cancel-1",
			sessionId: "s-1",
			runtime: "acp",
			requestKind: "user_input",
			title: "フォーム入力",
			status: "pending",
			questions: [
				{
					id: "optFlag",
					header: "Optional Flag",
					question: "Pick if needed",
					required: false,
					options: [{ label: "true" }, { label: "false" }],
				},
			],
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		};

		const bundle = await build({
			stdin: {
				resolveDir: fileURLToPath(new URL("../", import.meta.url)),
				loader: "tsx",
				contents: `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ComposerModelControl } from "./src/client/ComposerModelControl.tsx";
import { ExternalApprovalCard } from "./src/client/ExternalApprovalCard.tsx";
import { ModelMenu } from "./src/client/ModelMenu.tsx";

const events = [];
window.__events = events;

const catalog = {
  providers: [{ id: "codex-app-server", name: "Codex", configured: true, runtime: "codex-app-server" }],
  models: [
    {
      provider: "codex-app-server",
      id: "gpt-6-luna",
      name: "GPT-6 Luna",
      runtime: "codex-app-server",
      thinkingLevels: ["low", "high", "max"],
      defaultThinkingLevel: "high",
      serviceTiers: [{ id: "fast", name: "Fast" }],
      defaultServiceTier: "fast",
    },
  ],
};

function Harness() {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <div>
      <ComposerModelControl
        selectedModel={{ id: "openai/gpt-6-luna", name: "GPT-6 Luna" }}
        selectedRuntime="acp"
        thinking="high"
        supportsThinkingControl={true}
        modelOpen={menuOpen}
        disabled={false}
        availableExternalModes={[{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }]}
        effectiveExternalMode="build"
        effectiveApprovalMode="ask"
        onToggleModelMenu={() => setMenuOpen((v) => !v)}
        onChangeExternalMode={(m) => events.push(["mode", m])}
        onChangeApprovalMode={(a) => events.push(["approval", a])}
      />
      <ExternalApprovalCard
        surface={${JSON.stringify(inputSurface)}}
        onAction={async (id, action) => { events.push(["surface", id, action]); }}
      />
      {menuOpen && (
        <ModelMenu
          catalog={catalog}
          value={{ provider: "codex-app-server", id: "gpt-6-luna" }}
          thinkingLevel="high"
          serviceTier={undefined}
          onChange={async () => {}}
          onThinkingChange={async () => {}}
          onServiceTierChange={async (tier) => { events.push(["tier", tier]); }}
          onSettings={() => {}}
          onClose={() => setMenuOpen(false)}
          disabled={false}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
			},
			bundle: true,
			write: false,
			jsx: "automatic",
			loader: { ".css": "empty", ".module.css": "empty" },
			format: "iife",
			define: { "process.env.NODE_ENV": '"production"' },
		});

		const browser = await chromium.launch({ headless: true });
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		try {
			await page.setContent('<div id="root"></div>');
			await page.addScriptTag({ content: bundle.outputFiles[0].text });

			// When ACP modes exist, the ACP mode selector handles it and the approval chip stays hidden.
			await page.getByLabel("ACP モード").waitFor({ state: "visible" });
			expect(await page.getByRole("button", { name: "確認あり" }).count()).toBe(0);
			// Optional option must start unchecked, and cancel button must dispatch cancel_external_approval.
			const trueRadio = page.getByRole("radio", { name: "true" });
			expect(await trueRadio.getAttribute("aria-checked")).toBe("false");
			await page.getByRole("button", { name: "キャンセル" }).click();
			// Open ModelMenu and click 標準 when defaultServiceTier is "fast" -> must invoke onServiceTierChange(null).
			await page.locator(".model-trigger").click();
			await page.getByRole("button", { name: "標準" }).click();

			const events = await page.evaluate(() => (window as unknown as { __events: unknown[] }).__events);
			expect(events).toEqual([
				["surface", "ext-cancel-1", { type: "cancel_external_approval" }],
				["tier", null],
			]);
		} finally {
			await browser.close();
		}
	}, 20_000);
});
