import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CustomProviders } from "../src/server/custom-providers.ts";
import { SettingsService } from "../src/server/settings.ts";

const definition = {
	id: "my-provider",
	name: "My provider",
	baseUrl: "http://127.0.0.1:1234/v1/",
	api: "openai-completions",
	models: ["first", "other/model"],
	contextWindow: 32000,
	maxTokens: 4096,
	reasoning: false,
	images: true,
	noKey: false,
};

describe("custom providers", () => {
	const directories: string[] = [];
	async function setup() {
		const root = await mkdtemp(join(tmpdir(), "custom-providers-"));
		directories.push(root);
		const modelsPath = join(root, "models.json");
		const original = '{\n  // Preserve manually maintained configuration.\n  "providers": {}\n}\n';
		await writeFile(modelsPath, original);
		const runtime = await ModelRuntime.create({
			authPath: join(root, "auth.json"),
			modelsPath,
			includeBuiltinProviders: false,
			allowModelNetwork: false,
		});
		const providers = await CustomProviders.open(root, runtime);
		return { root, runtime, providers, modelsPath, original };
	}
	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
	});

	it("registers multiple models, stores the key separately, and restores both after restart", async () => {
		const { root, runtime, providers, modelsPath, original } = await setup();
		await providers.add({ ...definition, key: "private-test-key" });
		const settings = await SettingsService.open(root, runtime);
		expect(settings.getModels().providers).toContainEqual(
			expect.objectContaining({ id: definition.id, configured: true }),
		);
		expect(
			settings
				.getModels()
				.models.filter((item) => item.provider === definition.id)
				.map((item) => item.id),
		).toEqual(definition.models);
		expect(await readFile(modelsPath, "utf8")).toBe(original);
		const path = join(root, "web-harness", "providers", `${definition.id}.json`);
		expect(await readFile(path, "utf8")).not.toContain("private-test-key");
		expect(JSON.stringify(settings.getModels())).not.toContain("private-test-key");
		if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
		const restarted = await ModelRuntime.create({
			authPath: join(root, "auth.json"),
			modelsPath,
			includeBuiltinProviders: false,
			allowModelNetwork: false,
		});
		await CustomProviders.open(root, restarted);
		const model = restarted.getModel(definition.id, "other/model");
		expect(model).toMatchObject({
			baseUrl: "http://127.0.0.1:1234/v1",
			contextWindow: 32000,
			maxTokens: 4096,
			input: ["text", "image"],
		});
		expect((await restarted.getAuth(definition.id))?.auth.apiKey).toBe("private-test-key");
		expect(restarted.hasConfiguredAuth(definition.id)).toBe(true);
	});

	it("sends a request through the selected compatible model using the saved credential", async () => {
		const { runtime, providers } = await setup();
		await providers.add({ ...definition, key: "fake-token" });
		const model = runtime.getModel(definition.id, "first");
		if (!model) throw new Error("Missing model");
		const requests: Request[] = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			requests.push(new Request(input, init));
			const chunk = {
				id: "test",
				object: "chat.completion.chunk",
				created: 0,
				model: "first",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		};
		const result = await runtime.completeSimple(model, { messages: [] }, { fetch });
		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe("http://127.0.0.1:1234/v1/chat/completions");
		expect(requests[0].headers.get("authorization")).toBe("Bearer fake-token");
	});

	it("supports keyless local providers and leaves other providers unconfigured until a key is saved", async () => {
		const { root, runtime, providers } = await setup();
		await providers.add({ ...definition, id: "local", noKey: true });
		await providers.add({ ...definition, id: "later" });
		expect(runtime.hasConfiguredAuth("local")).toBe(true);
		expect((await runtime.getAuth("local"))?.auth.apiKey).toBe("no-key");
		expect(runtime.hasConfiguredAuth("later")).toBe(false);
		await (await SettingsService.open(root, runtime)).saveApiKey("later", "later-key");
		expect(runtime.hasConfiguredAuth("later")).toBe(true);
	});

	it("rejects duplicates and malformed definitions without changing existing providers", async () => {
		const { runtime, providers, root } = await setup();
		await providers.add({ ...definition, noKey: true });
		await expect(providers.add({ ...definition })).rejects.toThrow("すでに");
		await expect(providers.add({ ...definition, id: "invalid", baseUrl: "file:///tmp/model" })).rejects.toThrow(
			"HTTP",
		);
		await expect(providers.add({ ...definition, id: "invalid", models: ["x", "x"] })).rejects.toThrow("重複");
		await expect(providers.add({ ...definition, id: "invalid", maxTokens: 40000 })).rejects.toThrow("トークン");
		expect(runtime.getModel(definition.id, "first")).toBeDefined();
		expect(await readFile(join(root, "web-harness", "providers", `${definition.id}.json`), "utf8")).toContain(
			"My provider",
		);
	});

	it("rolls back registration when credential storage fails without exposing the key", async () => {
		const { root, runtime, providers } = await setup();
		vi.spyOn(runtime, "saveApiKey").mockRejectedValue(new Error("secret-value"));
		await expect(providers.add({ ...definition, key: "secret-value" })).rejects.toThrow(
			"API キーを保存できませんでした",
		);
		expect(runtime.getModel(definition.id, "first")).toBeUndefined();
		await expect(readFile(join(root, "web-harness", "providers", `${definition.id}.json`))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("does not attach an orphaned credential to a newly added endpoint", async () => {
		const { root, modelsPath } = await setup();
		const authPath = join(root, "auth.json");
		await writeFile(authPath, JSON.stringify({ [definition.id]: { type: "api_key", key: "existing-secret" } }));
		const runtime = await ModelRuntime.create({
			authPath,
			modelsPath,
			includeBuiltinProviders: false,
			allowModelNetwork: false,
		});
		const providers = await CustomProviders.open(root, runtime);
		await expect(providers.add({ ...definition, noKey: true })).rejects.toThrow("既存の認証情報");
		expect(runtime.getModel(definition.id, "first")).toBeUndefined();
		expect(JSON.parse(await readFile(authPath, "utf8"))[definition.id].key).toBe("existing-secret");
	});
});
