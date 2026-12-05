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
			loader: { ".css": "empty" },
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
				models: [
					{
						id: "default",
						name: "Codex Default",
						thinkingLevels: ["low", "medium", "high"],
						contextWindow: 200000,
					},
				],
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
				else if (path === "/api/settings")
					await route.fulfill({
						json: {
							translation: { language: "日本語" },
							search: { defaultProvider: "brave", configured: {}, rustxngUrl: "" },
							teams: { maxConcurrentAgents: 4, maxDepth: 3 },
							jev: { configured: false },
						},
					});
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
					config = { ...config, codex: { ...config.codex, ...patch } };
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
										id: "default",
										name: "Codex Default",
										contextWindow: 200000,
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

			// Codex subtab enables Codex App Server cleanly
			await page.getByRole("tab", { name: /Codex App Server/ }).click();
			await page.getByLabel("Codex App Server を有効化").check();
			await page.getByRole("button", { name: "保存" }).click();
			await page.getByText("Codex App Server の設定を保存しました。").waitFor();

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
			loader: { ".css": "empty" },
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
});
