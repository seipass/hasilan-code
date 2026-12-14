import { randomUUID } from "node:crypto";
import { mkdir, open, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { SessionManager } from "@hasilan-code/pi-coding-agent";
import { type ImportedTranscript, SESSION_IMPORT_RECORD_TYPE } from "../../shared/session-import.ts";
import {
	HarnessError,
	type ModelSelection,
	type SessionDescriptor,
	type SessionRegistry,
} from "../session-registry.ts";
import { sameWorkspace } from "./common.ts";
import { importedRecord, storeImport } from "./persistence.ts";
import type { ImportAsset } from "./projection.ts";

export function importSessionForRegistry(
	registry: SessionRegistry,
	workspaceId: string,
	source: ImportedTranscript,
	revision: string,
	model?: ModelSelection,
	thinkingLevel?: ThinkingLevel,
): Promise<SessionDescriptor> {
	return registry.mutate(async () => {
		const storage = registry.sessionStorage;
		if (!storage) throw new HarnessError("Session storage is disabled", 409);
		if (!registry.isAccepting) throw new HarnessError("Host is shutting down", 503);
		const cwd = registry.getWorkspaceRoot(workspaceId);
		if (!(await sameWorkspace(source.cwd, cwd)))
			throw new HarnessError("このセッションは現在のワークスペースの履歴ではありません。");
		const existing = registry.state.sessions.find(
			(entry) =>
				entry.workspaceId === workspaceId &&
				entry.importedFrom?.source === source.source &&
				entry.importedFrom.sourceSessionId === source.sourceSessionId &&
				entry.importedFrom.revision === revision &&
				entry.importedFrom.fidelityVersion === 1,
		);
		if (existing) return structuredClone(existing);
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
		let written = false;
		try {
			await storeImport(memory, source, assets);
			await mkdir(dirname(path), { recursive: true });
			const importedFile = await open(path, "wx", 0o600);
			written = true;
			try {
				for (const entry of [memory.getHeader(), ...memory.getEntries()])
					await importedFile.writeFile(`${JSON.stringify(entry)}\n`);
			} finally {
				await importedFile.close();
			}
			const manager = SessionManager.open(path, dirname(path));
			registry.registerAttachedSessionWithinMutation(descriptor, manager);
			await registry.persist();
		} catch (error) {
			registry.rollbackAttachedSession(descriptor);
			if (written) await unlink(path);
			await rm(assets, { recursive: true, force: true });
			throw error;
		}
		registry.changed(descriptor.sessionId);
		return structuredClone(descriptor);
	});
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
