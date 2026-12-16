import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HttpError } from "../src/server/http-host.ts";
import { CORE_SERVICES } from "../src/server/plugins/core-services.ts";
import { loadServerProfile } from "../src/server/plugins/server-profile.ts";
import { terminalPlugin } from "../src/server/plugins/terminal.ts";
import type { WorkspaceFiles } from "../src/server/workspace-files.ts";

describe("terminal plugin graceful node-pty fallback", () => {
	it("activates without crashing when node-pty fails to load and serves actionable fallback responses", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-term-fallback-"));
		const warnings: string[] = [];
		const profile = await loadServerProfile(
			agentDir,
			new Map([
				[
					"terminal",
					{
						id: "terminal",
						meta: { label: "統合ターミナル", description: "test", category: "workspace" },
						load: () =>
							terminalPlugin({
								platform: "linux",
								loadPty: () => {
									throw new Error("Cannot find module './prebuilds/linux-x64/pty.node'");
								},
								warn: (msg) => warnings.push(msg),
							}),
					},
				],
			]),
		);

		try {
			profile.services.provide(CORE_SERVICES.files, {
				getWorkspaceRoot: (id: string) => `/workspace/${id}`,
			} as WorkspaceFiles);
			expect(profile.isBuiltinActive("terminal")).toBe(true);
			expect(warnings.length).toBe(1);
			expect(warnings[0]).toContain("node-pty is unavailable");

			let statusCode = 0;
			let bodyText = "";
			const mockRes = {
				writeHead(code: number) {
					statusCode = code;
					return this;
				},
				end(chunk?: string) {
					bodyText = chunk ?? "";
				},
			} as unknown as ServerResponse;

			const handledGet = await profile.handleApi(
				{ method: "GET" } as IncomingMessage,
				mockRes,
				new URL("http://127.0.0.1:3080/api/terminals?workspaceId=ws1"),
				["api", "terminals"],
			);
			expect(handledGet).toBe(true);
			expect(statusCode).toBe(200);
			expect(JSON.parse(bodyText)).toEqual([]);

			await expect(
				profile.handleApi(
					{ method: "POST" } as IncomingMessage,
					mockRes,
					new URL("http://127.0.0.1:3080/api/terminals"),
					["api", "terminals"],
				),
			).rejects.toMatchObject({
				status: 503,
				message: expect.stringContaining("hsc setup --build-pty"),
			} satisfies Partial<HttpError>);
		} finally {
			await profile.close();
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});
