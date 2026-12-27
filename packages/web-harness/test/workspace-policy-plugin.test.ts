import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError, sendJson } from "../src/server/http-host.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import {
	type BuiltinPluginSpec,
	defineBuiltinPlugin,
	loadServerProfile,
} from "../src/server/plugins/server-profile.ts";
import {
	POLICY_MAX_ENTRIES,
	POLICY_MAX_ENTRY_CHARS,
	type WorkspacePolicyResponse,
	workspacePolicyPlugin,
} from "../src/server/plugins/workspace-policy.ts";
import { loadProjectPolicy } from "../src/server/project-policy.ts";
import type { SessionRegistry } from "../src/server/session-registry.ts";
import { WORKSPACE_POLICY_ID } from "../src/shared/plugin-profile.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function startPolicyHarness(agentDir: string, workspaces: Readonly<Record<string, string>>) {
	const registryStub = {
		getWorkspaceRoot(id: string): string {
			const root = workspaces[id];
			if (!root) throw new HttpError(404, "Unknown workspace");
			return root;
		},
	} as unknown as SessionRegistry;

	const builtins = new Map<string, BuiltinPluginSpec>([
		[
			WORKSPACE_POLICY_ID,
			defineBuiltinPlugin({
				id: WORKSPACE_POLICY_ID,
				hotReloadable: true,
				load: () => workspacePolicyPlugin(),
			}),
		],
	]);

	const runtime = await loadServerProfile(agentDir, builtins, {
		initialServices(services) {
			services.provide(CORE_SERVICES.registry, registryStub);
		},
	});

	const server = createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const parts = url.pathname.split("/").filter(Boolean);
			const handled = await runtime.handleApi(request, response, url, parts);
			if (!handled) sendJson(response, 404, { error: "Not found" });
		} catch (error) {
			if (error instanceof HttpError) {
				sendJson(response, error.status, { error: error.message });
				return;
			}
			sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Failed to bind server");
	return {
		runtime,
		baseUrl: `http://127.0.0.1:${address.port}`,
	};
}

describe("workspacePolicyPlugin", () => {
	it("returns empty default policy when policy.json is missing", async () => {
		const agentDir = await makeTempDir("hcode-policy-agent-");
		const ws = await makeTempDir("hcode-policy-ws-");
		const { runtime, baseUrl } = await startPolicyHarness(agentDir, { "ws-1": ws });
		try {
			const res = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`);
			expect(res.status).toBe(200);
			const body = (await res.json()) as WorkspacePolicyResponse;
			expect(body).toEqual({
				workspaceId: "ws-1",
				path: join(ws, ".hasilan-code", "policy.json"),
				exists: false,
				policy: {
					allowCommands: [],
					denyCommands: [],
					denyPaths: [],
					readOnlyPaths: [],
				},
			});
		} finally {
			await runtime.close();
		}
	});

	it("atomically writes normalized policy.json and reloads via loadProjectPolicy", async () => {
		const agentDir = await makeTempDir("hcode-policy-agent-");
		const ws = await makeTempDir("hcode-policy-ws-");
		const { runtime, baseUrl } = await startPolicyHarness(agentDir, { "ws-1": ws });
		try {
			const putRes = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					allowCommands: [" npm test* ", "npm test*", "", "git status"],
					denyCommands: ["rm -rf /*"],
					denyPaths: [".env", "secrets/**"],
					readOnlyPaths: ["package-lock.json"],
				}),
			});
			expect(putRes.status).toBe(200);
			const saved = (await putRes.json()) as WorkspacePolicyResponse;
			expect(saved.exists).toBe(true);
			expect(saved.path).toBe(join(ws, ".hasilan-code", "policy.json"));
			expect(saved.policy).toEqual({
				allowCommands: ["npm test*", "git status"],
				denyCommands: ["rm -rf /*"],
				denyPaths: [".env", "secrets/**"],
				readOnlyPaths: ["package-lock.json"],
			});

			const policyDir = join(ws, ".hasilan-code");
			expect(existsSync(saved.path)).toBe(true);
			expect(await readdir(policyDir)).toEqual(["policy.json"]);

			const raw = JSON.parse(await readFile(saved.path, "utf8")) as unknown;
			expect(raw).toEqual(saved.policy);

			const loaded = await loadProjectPolicy(ws);
			expect(loaded).toEqual(saved.policy);

			const getRes = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`);
			expect(getRes.status).toBe(200);
			expect((await getRes.json()) as WorkspacePolicyResponse).toEqual(saved);

			// Saving empty arrays keeps exists: true while loadProjectPolicy returns undefined
			const clearRes = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					allowCommands: [],
					denyCommands: [],
					denyPaths: [],
					readOnlyPaths: [],
				}),
			});
			expect(clearRes.status).toBe(200);
			expect(((await clearRes.json()) as WorkspacePolicyResponse).exists).toBe(true);
			expect(await loadProjectPolicy(ws)).toBeUndefined();
		} finally {
			await runtime.close();
		}
	});

	it("rejects invalid payloads, unknown workspaces, bad encodings, and unsupported methods", async () => {
		const agentDir = await makeTempDir("hcode-policy-agent-");
		const ws = await makeTempDir("hcode-policy-ws-");
		const { runtime, baseUrl } = await startPolicyHarness(agentDir, { "ws-1": ws });
		try {
			// Unknown workspace -> 404
			const missingWs = await fetch(`${baseUrl}/api/workspaces/nope/policy`);
			expect(missingWs.status).toBe(404);

			// Invalid URL encoding -> 400
			const badEncoding = await fetch(`${baseUrl}/api/workspaces/%E0%A4%A/policy`);
			expect(badEncoding.status).toBe(400);

			// Unsupported method -> 405
			const badMethod = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, { method: "DELETE" });
			expect(badMethod.status).toBe(405);

			// Additional property -> 400
			const extraProp = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					allowCommands: [],
					denyCommands: [],
					denyPaths: [],
					readOnlyPaths: [],
					unknown: [],
				}),
			});
			expect(extraProp.status).toBe(400);

			// Missing field -> 400
			const missingField = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ allowCommands: [] }),
			});
			expect(missingField.status).toBe(400);

			// Too many entries -> 400
			const tooMany = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					allowCommands: Array.from({ length: POLICY_MAX_ENTRIES + 1 }, (_, i) => `cmd-${i}`),
					denyCommands: [],
					denyPaths: [],
					readOnlyPaths: [],
				}),
			});
			expect(tooMany.status).toBe(400);

			// Entry too long -> 400
			const tooLong = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					allowCommands: ["x".repeat(POLICY_MAX_ENTRY_CHARS + 1)],
					denyCommands: [],
					denyPaths: [],
					readOnlyPaths: [],
				}),
			});
			expect(tooLong.status).toBe(400);
		} finally {
			await runtime.close();
		}
	});

	it("rejects symlinked .hasilan-code directory and symlinked policy.json on GET and PUT", async () => {
		const agentDir = await makeTempDir("hcode-policy-agent-");
		const wsDirLink = await makeTempDir("hcode-policy-ws-dirlink-");
		const wsFileLink = await makeTempDir("hcode-policy-ws-filelink-");
		const outside = await makeTempDir("hcode-policy-outside-");

		const outsideDir = join(outside, "dir");
		await mkdir(outsideDir, { recursive: true });
		const outsidePolicy = join(outside, "secret-policy.json");
		const outsideInitial = JSON.stringify({
			allowCommands: ["echo outside"],
			denyCommands: [],
			denyPaths: [],
			readOnlyPaths: [],
		});
		await writeFile(outsidePolicy, outsideInitial, "utf8");

		// Symlinked .hasilan-code dir
		await symlink(outsideDir, join(wsDirLink, ".hasilan-code"));

		// Symlinked policy.json file inside real .hasilan-code dir
		await mkdir(join(wsFileLink, ".hasilan-code"), { recursive: true });
		await symlink(outsidePolicy, join(wsFileLink, ".hasilan-code", "policy.json"));

		const { runtime, baseUrl } = await startPolicyHarness(agentDir, {
			"ws-dirlink": wsDirLink,
			"ws-filelink": wsFileLink,
		});
		const validBody = JSON.stringify({
			allowCommands: ["npm test"],
			denyCommands: [],
			denyPaths: [],
			readOnlyPaths: [],
		});
		try {
			const getDir = await fetch(`${baseUrl}/api/workspaces/ws-dirlink/policy`);
			expect(getDir.status).toBe(400);
			const putDir = await fetch(`${baseUrl}/api/workspaces/ws-dirlink/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: validBody,
			});
			expect(putDir.status).toBe(400);
			expect(await readdir(outsideDir)).toEqual([]);

			const getFile = await fetch(`${baseUrl}/api/workspaces/ws-filelink/policy`);
			expect(getFile.status).toBe(400);
			const putFile = await fetch(`${baseUrl}/api/workspaces/ws-filelink/policy`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: validBody,
			});
			expect(putFile.status).toBe(400);
			expect(await readFile(outsidePolicy, "utf8")).toBe(outsideInitial);
		} finally {
			await runtime.close();
		}
	});

	it("unregisters API routes when disabled via EffectScope disposal", async () => {
		const agentDir = await makeTempDir("hcode-policy-agent-");
		const ws = await makeTempDir("hcode-policy-ws-");
		const { runtime, baseUrl } = await startPolicyHarness(agentDir, { "ws-1": ws });
		try {
			const before = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`);
			expect(before.status).toBe(200);

			await runtime.togglePlugin(WORKSPACE_POLICY_ID, false);

			const after = await fetch(`${baseUrl}/api/workspaces/ws-1/policy`);
			expect(after.status).toBe(404);
		} finally {
			await runtime.close();
		}
	});
});
