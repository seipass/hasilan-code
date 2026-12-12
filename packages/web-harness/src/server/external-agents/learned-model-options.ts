import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface LearnedModelBindingInput {
	readonly source: string;
	readonly agentId: string;
	readonly commandPath: string;
	readonly commandArgs: readonly string[];
	readonly distribution?: string;
}

export interface LearnedModelOptionEntry {
	readonly modelId: string;
	readonly thoughtLevels?: readonly string[];
	readonly configOptions?: Readonly<Record<string, unknown>>;
	readonly updatedAt: number;
}

interface LearnedOptionsDocument {
	readonly version: 1;
	readonly bindings: Record<
		string,
		{
			readonly agentVersion: string;
			readonly models: Record<string, LearnedModelOptionEntry>;
		}
	>;
}

const MAX_BINDINGS = 64;
const MAX_MODELS_PER_BINDING = 256;

export function computeLearnedModelBindingHash(input: LearnedModelBindingInput): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				source: input.source,
				agentId: input.agentId,
				commandPath: input.commandPath,
				commandArgs: [...input.commandArgs],
				distribution: input.distribution ?? null,
			}),
		)
		.digest("hex");
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
	try {
		await rename(tmpPath, filePath);
	} catch (error) {
		await rm(tmpPath, { force: true }).catch(() => {});
		throw error;
	}
}

/**
 * Persists per-model discovered ACP options (e.g. thought_level, model_config) keyed by
 * SHA-256 binding hash and trusted only for the exact agent version they were read from.
 */
export class LearnedModelOptionsCache {
	private readonly filePath: string;
	private doc: LearnedOptionsDocument = { version: 1, bindings: {} };
	private loaded = false;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(agentDir: string) {
		this.filePath = join(agentDir, "web-harness", "learned-model-options.json");
	}

	async load(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const raw = await readFile(this.filePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<LearnedOptionsDocument>;
			if (parsed && parsed.version === 1 && parsed.bindings && typeof parsed.bindings === "object") {
				this.doc = { version: 1, bindings: parsed.bindings };
			}
		} catch {
			// Missing or corrupt cache starts fresh without failing startup.
			this.doc = { version: 1, bindings: {} };
		}
	}

	getForModel(
		binding: LearnedModelBindingInput,
		agentVersion: string,
		modelId: string,
	): LearnedModelOptionEntry | undefined {
		if (!agentVersion) return undefined;
		const hash = computeLearnedModelBindingHash(binding);
		const record = this.doc.bindings[hash];
		if (!record || record.agentVersion !== agentVersion) return undefined;
		return record.models[modelId];
	}

	getAllForBinding(
		binding: LearnedModelBindingInput,
		agentVersion: string,
	): Readonly<Record<string, LearnedModelOptionEntry>> {
		if (!agentVersion) return {};
		const hash = computeLearnedModelBindingHash(binding);
		const record = this.doc.bindings[hash];
		if (!record || record.agentVersion !== agentVersion) return {};
		return record.models;
	}

	async recordModelOptions(
		binding: LearnedModelBindingInput,
		agentVersion: string,
		entry: Omit<LearnedModelOptionEntry, "updatedAt">,
	): Promise<void> {
		if (!agentVersion || !entry.modelId) return;
		await this.load();
		const hash = computeLearnedModelBindingHash(binding);
		const existing = this.doc.bindings[hash];
		const models: Record<string, LearnedModelOptionEntry> =
			existing && existing.agentVersion === agentVersion ? { ...existing.models } : {};
		models[entry.modelId] = {
			...entry,
			updatedAt: Date.now(),
		};
		// Bound models per binding.
		const modelKeys = Object.keys(models);
		if (modelKeys.length > MAX_MODELS_PER_BINDING) {
			modelKeys
				.sort((a, b) => (models[a]?.updatedAt ?? 0) - (models[b]?.updatedAt ?? 0))
				.slice(0, modelKeys.length - MAX_MODELS_PER_BINDING)
				.forEach((key) => {
					delete models[key];
				});
		}
		const nextBindings = {
			...this.doc.bindings,
			[hash]: { agentVersion, models },
		};
		const bindingKeys = Object.keys(nextBindings);
		if (bindingKeys.length > MAX_BINDINGS) {
			for (const key of bindingKeys.slice(0, bindingKeys.length - MAX_BINDINGS)) {
				delete nextBindings[key];
			}
		}
		this.doc = { version: 1, bindings: nextBindings };
		this.writeChain = this.writeChain
			.then(() => writeFileAtomically(this.filePath, JSON.stringify(this.doc, null, 2)))
			.catch(() => {});
		await this.writeChain;
	}
}
