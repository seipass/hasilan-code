import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { SessionManager } from "@hasilan-code/pi-coding-agent";
import {
	type ImportedTranscript,
	SESSION_IMPORT_RECORD_TYPE,
	type SessionImportExisting,
	type SessionImportSource,
} from "../../shared/session-import.ts";
import {
	HarnessError,
	type ModelSelection,
	type SessionDescriptor,
	type SessionRegistry,
} from "../session-registry.ts";
import { sameWorkspace } from "./common.ts";
import { importedRecord, storeImport } from "./persistence.ts";
import type { ImportAsset } from "./projection.ts";

export interface ImportSessionOptions {
	allowWorkspaceMismatch?: boolean;
	forceReimport?: boolean;
}

export interface ImportSessionOutcome {
	descriptor: SessionDescriptor;
	deduplicated: boolean;
	warnings: string[];
}

export function findExistingImport(
	registry: SessionRegistry,
	source: SessionImportSource,
	sourceSessionId: string,
	workspaceId: string,
	revision?: string,
): SessionImportExisting | undefined {
	let best: SessionDescriptor | undefined;
	let bestSameWorkspace = false;
	let bestSameRevision = false;
	for (const entry of registry.state.sessions) {
		const imported = entry.importedFrom;
		if (!imported || imported.source !== source || imported.sourceSessionId !== sourceSessionId) continue;
		const sameWs = entry.workspaceId === workspaceId;
		const sameRev = revision !== undefined && imported.revision === revision && imported.fidelityVersion === 1;
		if (
			!best ||
			(sameWs && !bestSameWorkspace) ||
			(sameWs === bestSameWorkspace && sameRev && !bestSameRevision) ||
			(sameWs === bestSameWorkspace &&
				sameRev === bestSameRevision &&
				imported.importedAt.localeCompare(best.importedFrom?.importedAt ?? "") > 0)
		) {
			best = entry;
			bestSameWorkspace = sameWs;
			bestSameRevision = sameRev;
		}
	}
	if (!best?.importedFrom) return undefined;
	return {
		sessionId: best.sessionId,
		workspaceId: best.workspaceId,
		title: best.title ?? best.importedFrom.sourceSessionId,
		importedAt: best.importedFrom.importedAt,
		...(revision !== undefined ? { sameRevision: bestSameRevision } : {}),
	};
}

export async function importSessionDetailed(
	registry: SessionRegistry,
	workspaceId: string,
	source: ImportedTranscript,
	revision: string,
	model?: ModelSelection,
	thinkingLevel?: ThinkingLevel,
	options?: ImportSessionOptions,
): Promise<ImportSessionOutcome> {
	const storage = registry.sessionStorage;
	if (!storage) throw new HarnessError("Session storage is disabled", 409);
	if (!registry.isAccepting) throw new HarnessError("Host is shutting down", 503);
	const cwd = registry.getWorkspaceRoot(workspaceId);
	if (!options?.allowWorkspaceMismatch && !(await sameWorkspace(source.cwd, cwd))) {
		throw new HarnessError("このセッションは現在のワークスペースの履歴ではありません。", 409);
	}
	const findDuplicate = () =>
		registry.state.sessions.find(
			(entry) =>
				entry.workspaceId === workspaceId &&
				entry.importedFrom?.source === source.source &&
				entry.importedFrom.sourceSessionId === source.sourceSessionId &&
				entry.importedFrom.revision === revision &&
				entry.importedFrom.fidelityVersion === 1,
		);
	if (!options?.forceReimport) {
		const existing = findDuplicate();
		if (existing) {
			return {
				descriptor: structuredClone(existing),
				deduplicated: true,
				warnings: [...new Set(source.warnings)],
			};
		}
	}
	if (!source.messages.length) throw new HarnessError("取り込める会話メッセージがありません。");
	const modelFields = registry.resolveNewSessionModelFields(model, thinkingLevel);
	const descriptor: SessionDescriptor = {
		sessionId: randomUUID(),
		workspaceId,
		cwd,
		title: source.title,
		materialized: true,
		availability: "ready",
		model: modelFields.model,
		thinkingLevel: modelFields.thinkingLevel,
		...(modelFields.externalMode ? { externalMode: modelFields.externalMode } : {}),
		...(modelFields.serviceTier !== undefined ? { serviceTier: modelFields.serviceTier } : {}),
		...(modelFields.approvalMode ? { approvalMode: modelFields.approvalMode } : {}),
		importedFrom: {
			source: source.source,
			sourceSessionId: source.sourceSessionId,
			revision,
			importedAt: new Date().toISOString(),
			fidelityVersion: 1,
		},
	};
	const memory = SessionManager.inMemory(cwd, { id: descriptor.sessionId });
	memory.appendSessionInfo(source.title);
	memory.appendCustomEntry("harness-session-import", {
		...descriptor.importedFrom,
		cwd: source.cwd,
		warnings: source.warnings,
	});
	const assets = join(storage.importAssetsDirectory, descriptor.sessionId);
	const path = registry.prepareSessionManagerPath(descriptor);
	if (!path) throw new Error("Could not prepare imported session file");
	descriptor.path = path;
	const tempPath = `${path}.${randomUUID()}.tmp`;
	let tempWritten = false;
	const cleanupTempAndAssets = async () => {
		if (tempWritten) await unlink(tempPath).catch(() => undefined);
		await rm(assets, { recursive: true, force: true }).catch(() => undefined);
	};
	// Write and fsync the transcript outside registry.mutate() so large imports do not stall unrelated sessions.
	try {
		await storeImport(memory, source, assets);
		await mkdir(dirname(path), { recursive: true });
		const importedFile = await open(tempPath, "wx", 0o600);
		tempWritten = true;
		try {
			const entries = [memory.getHeader(), ...memory.getEntries()];
			let chunk = "";
			for (const entry of entries) {
				chunk += `${JSON.stringify(entry)}\n`;
				if (chunk.length >= 256 * 1024) {
					await importedFile.writeFile(chunk);
					chunk = "";
				}
			}
			if (chunk) await importedFile.writeFile(chunk);
			await importedFile.sync();
		} finally {
			await importedFile.close();
		}
	} catch (error) {
		await cleanupTempAndAssets();
		throw error;
	}
	return registry.mutate(async () => {
		if (!registry.isAccepting) {
			await cleanupTempAndAssets();
			throw new HarnessError("Host is shutting down", 503);
		}
		if (!options?.forceReimport) {
			const existing = findDuplicate();
			if (existing) {
				await cleanupTempAndAssets();
				return {
					descriptor: structuredClone(existing),
					deduplicated: true,
					warnings: [...new Set(source.warnings)],
				};
			}
		}
		let renamed = false;
		try {
			await rename(tempPath, path);
			renamed = true;
			tempWritten = false;
			const manager = SessionManager.open(path, dirname(path));
			registry.registerAttachedSessionWithinMutation(descriptor, manager);
			await registry.persist();
		} catch (error) {
			registry.rollbackAttachedSession(descriptor);
			if (renamed) await unlink(path).catch(() => undefined);
			if (tempWritten) await unlink(tempPath).catch(() => undefined);
			await rm(assets, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
		registry.changed(descriptor.sessionId);
		return {
			descriptor: structuredClone(descriptor),
			deduplicated: false,
			warnings: [...new Set(source.warnings)],
		};
	});
}

export async function importSessionForRegistry(
	registry: SessionRegistry,
	workspaceId: string,
	source: ImportedTranscript,
	revision: string,
	model?: ModelSelection,
	thinkingLevel?: ThinkingLevel,
	options?: ImportSessionOptions,
): Promise<SessionDescriptor> {
	const outcome = await importSessionDetailed(registry, workspaceId, source, revision, model, thinkingLevel, options);
	return outcome.descriptor;
}

export function getImportedRecord(
	registry: SessionRegistry,
	sessionId: string,
	recordId: string,
): Record<string, unknown> {
	const entry = registry.getSessionEntry(sessionId, recordId);
	if (entry?.type !== "custom" || entry.customType !== SESSION_IMPORT_RECORD_TYPE || !importedRecord(entry.data))
		throw new HarnessError("元の記録が見つかりません。", 404);
	return entry.data.raw;
}

export function getImportedRecords(registry: SessionRegistry, sessionId: string): Iterable<Record<string, unknown>> {
	const entries = registry.getSessionEntries(sessionId);
	return (function* () {
		for (const entry of entries)
			if (entry.type === "custom" && entry.customType === SESSION_IMPORT_RECORD_TYPE && importedRecord(entry.data))
				yield entry.data.raw;
	})();
}

export function getImportedAsset(
	registry: SessionRegistry,
	sessionId: string,
	assetId: string,
): ImportAsset & { path: string } {
	const storage = registry.sessionStorage;
	const asset = /^[a-f0-9]{64}$/.test(assetId) ? registry.getLiveImportAsset(sessionId, assetId) : undefined;
	if (!asset || !storage) throw new HarnessError("添付ファイルが見つかりません。", 404);
	return { ...asset, path: join(storage.importAssetsDirectory, sessionId, assetId) };
}
