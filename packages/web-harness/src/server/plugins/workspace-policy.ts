import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { Type } from "typebox";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { loadProjectPolicy, type ProjectPermissionPolicy } from "../project-policy.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const WORKSPACE_POLICY_META = {
	label: "プロジェクトポリシー設定",
	description: "ワークスペースごとの許可・確認・拒否ポリシーを閲覧・更新します。",
	category: "workspace",
} as const;

export const POLICY_MAX_ENTRIES = 200;
export const POLICY_MAX_ENTRY_CHARS = 512;

const policyRuleListSchema = Type.Array(Type.String({ maxLength: POLICY_MAX_ENTRY_CHARS }), {
	maxItems: POLICY_MAX_ENTRIES,
});

export const projectPolicyBodySchema = Type.Object(
	{
		allowCommands: policyRuleListSchema,
		denyCommands: policyRuleListSchema,
		denyPaths: policyRuleListSchema,
		readOnlyPaths: policyRuleListSchema,
	},
	{ additionalProperties: false },
);

export interface WorkspacePolicyResponse {
	workspaceId: string;
	path: string;
	exists: boolean;
	policy: ProjectPermissionPolicy;
}

function emptyPolicy(): ProjectPermissionPolicy {
	return {
		allowCommands: [],
		denyCommands: [],
		denyPaths: [],
		readOnlyPaths: [],
	};
}

function normalizeRules(values: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of values) {
		const trimmed = raw.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function decodeWorkspaceId(raw: string): string {
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		throw new HttpError(400, "無効な URL エンコーディングです。");
	}
	if (!decoded.trim()) {
		throw new HttpError(400, "ワークスペース ID が空です。");
	}
	return decoded;
}

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isWithin(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function assertPolicyPathConfined(
	cwd: string,
): Promise<{ policyDir: string; policyPath: string; exists: boolean }> {
	const canonicalCwd = await realpath(cwd);
	const policyDir = join(cwd, ".hasilan-code");
	const policyPath = join(policyDir, "policy.json");

	try {
		const dirInfo = await lstat(policyDir);
		if (dirInfo.isSymbolicLink()) {
			throw new HttpError(400, "ポリシーディレクトリ (.hasilan-code) にシンボリックリンクは使用できません。");
		}
		if (!dirInfo.isDirectory()) {
			throw new HttpError(400, "ポリシーパス (.hasilan-code) がディレクトリではありません。");
		}
		const canonicalDir = await realpath(policyDir);
		if (!isWithin(canonicalCwd, canonicalDir)) {
			throw new HttpError(400, "ポリシーディレクトリがワークスペース外を参照しています。");
		}
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) {
			return { policyDir, policyPath, exists: false };
		}
		throw error;
	}

	try {
		const fileInfo = await lstat(policyPath);
		if (fileInfo.isSymbolicLink()) {
			throw new HttpError(400, "ポリシーファイル (policy.json) にシンボリックリンクは使用できません。");
		}
		if (!fileInfo.isFile()) {
			throw new HttpError(400, "ポリシーファイル (policy.json) が通常ファイルではありません。");
		}
		const canonicalFile = await realpath(policyPath);
		if (!isWithin(canonicalCwd, canonicalFile)) {
			throw new HttpError(400, "ポリシーファイルがワークスペース外を参照しています。");
		}
		return { policyDir, policyPath, exists: true };
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) {
			return { policyDir, policyPath, exists: false };
		}
		throw error;
	}
}

export function workspacePolicyPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: WORKSPACE_POLICY_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, _url, parts) => {
				if (parts.length !== 4 || parts[0] !== "api" || parts[1] !== "workspaces" || parts[3] !== "policy") {
					return false;
				}
				const workspaceId = decodeWorkspaceId(parts[2]);
				const registry = ctx.requireService(CORE_SERVICES.registry);
				const cwd = registry.getWorkspaceRoot(workspaceId);

				if (request.method === "GET") {
					const { policyPath, exists } = await assertPolicyPathConfined(cwd);
					const loaded = exists ? await loadProjectPolicy(cwd) : undefined;
					const body: WorkspacePolicyResponse = {
						workspaceId,
						path: policyPath,
						exists,
						policy: loaded ?? emptyPolicy(),
					};
					sendJson(response, 200, body);
					return true;
				}

				if (request.method === "PUT") {
					const input = await readJson(request, projectPolicyBodySchema);
					const policy: ProjectPermissionPolicy = {
						allowCommands: normalizeRules(input.allowCommands),
						denyCommands: normalizeRules(input.denyCommands),
						denyPaths: normalizeRules(input.denyPaths),
						readOnlyPaths: normalizeRules(input.readOnlyPaths),
					};
					const { policyDir } = await assertPolicyPathConfined(cwd);
					await mkdir(policyDir, { recursive: true });
					const { policyPath } = await assertPolicyPathConfined(cwd);
					const tempPath = `${policyPath}.${randomUUID()}.tmp`;
					try {
						await writeFile(tempPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
						await rename(tempPath, policyPath);
					} finally {
						await rm(tempPath, { force: true }).catch(() => {});
					}
					const body: WorkspacePolicyResponse = {
						workspaceId,
						path: policyPath,
						exists: true,
						policy,
					};
					sendJson(response, 200, body);
					return true;
				}

				throw new HttpError(405, "Method is not allowed");
			});
		},
	});
}
