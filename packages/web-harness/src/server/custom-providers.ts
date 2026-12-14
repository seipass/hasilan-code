import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelRuntime } from "@hasilan-code/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

const providerDefinitionSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*$" }),
		name: Type.String({ minLength: 1, maxLength: 120 }),
		baseUrl: Type.String({ minLength: 1, maxLength: 2048 }),
		api: Type.Union([
			Type.Literal("openai-completions"),
			Type.Literal("openai-responses"),
			Type.Literal("anthropic-messages"),
			Type.Literal("google-generative-ai"),
		]),
		models: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { minItems: 1, maxItems: 50 }),
		contextWindow: Type.Integer({ minimum: 1, maximum: 100000000 }),
		maxTokens: Type.Integer({ minimum: 1, maximum: 100000000 }),
		reasoning: Type.Boolean(),
		images: Type.Boolean(),
		noKey: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export const customProviderCreateSchema = Type.Object(
	{
		...providerDefinitionSchema.properties,
		key: Type.Optional(Type.String({ maxLength: 4096 })),
	},
	{ additionalProperties: false },
);
type ProviderDefinition = Static<typeof providerDefinitionSchema>;

export class CustomProviderError extends Error {
	readonly statusCode = 400;
}

function validateDefinition(value: unknown): ProviderDefinition {
	if (!Check(providerDefinitionSchema, value)) throw new CustomProviderError("プロバイダーの設定を確認してください。");
	if (
		!value.name.trim() ||
		value.name !== value.name.trim() ||
		value.models.some((id) => !id.trim() || id !== id.trim())
	)
		throw new CustomProviderError("プロバイダー名とモデル ID を入力してください。");
	if (new Set(value.models).size !== value.models.length)
		throw new CustomProviderError("モデル ID が重複しています。");
	let url: URL;
	try {
		url = new URL(value.baseUrl);
	} catch {
		throw new CustomProviderError("接続先には HTTP または HTTPS の URL を指定してください。");
	}
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
		throw new CustomProviderError(
			"接続先には認証情報やクエリを含まない HTTP または HTTPS の URL を指定してください。",
		);
	if (value.maxTokens > value.contextWindow)
		throw new CustomProviderError("最大出力トークン数はコンテキスト長以下にしてください。");
	return { ...value, baseUrl: url.href.replace(/\/$/, "") };
}

/** Custom definitions are separate from models.json and secrets stay in the SDK credential store. */
export class CustomProviders {
	private readonly directory: string;
	private readonly runtime: ModelRuntime;
	private queue: Promise<void> = Promise.resolve();

	private constructor(directory: string, runtime: ModelRuntime) {
		this.directory = directory;
		this.runtime = runtime;
	}

	static async open(agentDir: string, runtime: ModelRuntime): Promise<CustomProviders> {
		const directory = join(agentDir, "web-harness", "providers");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") await chmod(directory, 0o700);
		const service = new CustomProviders(directory, runtime);
		const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
		for (const file of files) {
			let value: unknown;
			try {
				value = JSON.parse(await readFile(join(directory, file), "utf8"));
			} catch {
				throw new Error(`プロバイダー設定 ${file} を読み込めません。`);
			}
			const definition = validateDefinition(value);
			if (file !== `${definition.id}.json` || runtime.getProviders().some((entry) => entry.id === definition.id))
				throw new Error(`プロバイダー ID ${definition.id} が既存の設定と重複しています。`);
			service.register(definition);
		}
		if (files.length) await runtime.refresh({ allowNetwork: false });
		return service;
	}

	private register(definition: ProviderDefinition): void {
		this.runtime.registerProvider(definition.id, {
			name: definition.name,
			baseUrl: definition.baseUrl,
			api: definition.api,
			...(definition.noKey ? { apiKey: "no-key" } : {}),
			models: definition.models.map((id) => ({
				id,
				name: id,
				reasoning: definition.reasoning,
				input: definition.images ? ["text", "image"] : ["text"],
				contextWindow: definition.contextWindow,
				maxTokens: definition.maxTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			})),
		});
	}

	add(input: unknown): Promise<void> {
		const result = this.queue.then(async () => {
			if (!Check(customProviderCreateSchema, input))
				throw new CustomProviderError("プロバイダーの設定を確認してください。");
			const { key, ...rawDefinition } = input;
			const definition = validateDefinition(rawDefinition);
			if (definition.noKey && key?.trim())
				throw new CustomProviderError("API キーなしを選んだ場合はキーを入力しないでください。");
			if (this.runtime.getProviders().some((entry) => entry.id === definition.id))
				throw new CustomProviderError("このプロバイダー ID はすでに使われています。");
			if (
				(await this.runtime.listCredentials()).some((entry) => entry.providerId === definition.id) ||
				this.runtime.getProviderAuthStatus(definition.id).configured
			)
				throw new CustomProviderError(
					"このプロバイダー ID には既存の認証情報があります。別の ID を指定してください。",
				);
			const path = join(this.directory, `${definition.id}.json`);
			// Reserve the ID before touching runtime or credentials; never replace an existing definition.
			const temporary = join(this.directory, `.${randomUUID()}.tmp`);
			try {
				await writeFile(temporary, `${JSON.stringify(definition, null, 2)}\n`, { flag: "wx", mode: 0o600 });
				try {
					await link(temporary, path);
				} catch (error) {
					if (error instanceof Error && "code" in error && error.code === "EEXIST")
						throw new CustomProviderError("このプロバイダー ID はすでに使われています。");
					throw error;
				}
			} finally {
				await rm(temporary, { force: true });
			}
			try {
				this.register(definition);
				if (key?.trim()) {
					try {
						await this.runtime.saveApiKey(definition.id, key.trim());
					} catch {
						throw new CustomProviderError("API キーを保存できませんでした。");
					}
				}
				await this.runtime.refresh({ providers: [definition.id], allowNetwork: false });
			} catch (error) {
				this.runtime.unregisterProvider(definition.id);
				await rm(path, { force: true });
				throw error;
			}
		});
		this.queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}
