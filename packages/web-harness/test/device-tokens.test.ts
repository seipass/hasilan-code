import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceTokenStore } from "../src/server/device-tokens.ts";
import { createHttpHost, sendJson } from "../src/server/http-host.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("persistent scoped device tokens", () => {
	it("persists hashed tokens on disk and enforces read-only, approve-only, and full scopes over HTTP", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "hcode-devtokens-"));
		tempDirs.push(agentDir);
		const store = new DeviceTokenStore(agentDir);
		const host = createHttpHost({
			port: 0,
			deviceTokens: store,
			handleApi: async (request, response, url) => {
				if (url.pathname === "/api/ping" && request.method === "GET") {
					sendJson(response, 200, { ok: true });
					return true;
				}
				if (url.pathname === "/api/sessions" && request.method === "POST") {
					sendJson(response, 201, { created: true });
					return true;
				}
				if (url.pathname === "/api/sessions/s1/surfaces/sf1/action" && request.method === "POST") {
					sendJson(response, 200, { approved: true });
					return true;
				}
				if (url.pathname === "/api/sessions/s1/abort" && request.method === "POST") {
					sendJson(response, 200, { aborted: true });
					return true;
				}
				return false;
			},
		});

		const launch = await host.listen();
		try {
			// Exchange ephemeral launch token for full-scope session cookie
			const login = await fetch(launch.launchUrl, { redirect: "manual" });
			expect(login.status).toBe(303);
			const fullCookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
			expect(fullCookie.length).toBeGreaterThan(0);

			// Issue read-only and approve-only tokens via management API
			const roCreate = await fetch(`${launch.origin}/api/device-tokens`, {
				method: "POST",
				headers: {
					Cookie: fullCookie,
					Origin: launch.origin,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ name: "iPad Monitor", scope: "read-only" }),
			});
			expect(roCreate.status).toBe(201);
			const roIssued = (await roCreate.json()) as {
				token: string;
				record: { id: string; scope: string };
				pairingUrls: string[];
			};
			expect(roIssued.token.startsWith("hct_")).toBe(true);
			expect(roIssued.pairingUrls[0]).toContain("?token=hct_");

			// Disk file must NOT contain the plaintext token
			const diskText = await readFile(join(agentDir, "web-harness", "device-tokens.json"), "utf8");
			expect(diskText).not.toContain(roIssued.token);

			const approveCreate = await fetch(`${launch.origin}/api/device-tokens`, {
				method: "POST",
				headers: {
					Cookie: fullCookie,
					Origin: launch.origin,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ name: "Phone Approver", scope: "approve-only" }),
			});
			expect(approveCreate.status).toBe(201);
			const approveIssued = (await approveCreate.json()) as { token: string; record: { id: string } };

			// Test read-only token via cookie exchange
			const roExchange = await fetch(`${launch.origin}/?token=${encodeURIComponent(roIssued.token)}`, {
				redirect: "manual",
			});
			expect(roExchange.status).toBe(303);
			const roCookie = roExchange.headers.get("set-cookie")?.split(";")[0] ?? "";
			expect((await fetch(`${launch.origin}/api/ping`, { headers: { Cookie: roCookie } })).status).toBe(200);
			expect(
				(
					await fetch(`${launch.origin}/api/sessions/s1/surfaces/sf1/action`, {
						method: "POST",
						headers: { Cookie: roCookie, Origin: launch.origin },
					})
				).status,
			).toBe(403);

			// Test approve-only token via Bearer auth
			const approveHeaders = { Authorization: `Bearer ${approveIssued.token}` };
			expect((await fetch(`${launch.origin}/api/ping`, { headers: approveHeaders })).status).toBe(200);
			expect(
				(
					await fetch(`${launch.origin}/api/sessions/s1/surfaces/sf1/action`, {
						method: "POST",
						headers: approveHeaders,
					})
				).status,
			).toBe(200);
			expect(
				(await fetch(`${launch.origin}/api/sessions/s1/abort`, { method: "POST", headers: approveHeaders })).status,
			).toBe(200);
			// approve-only cannot create new sessions or manage device tokens
			expect(
				(await fetch(`${launch.origin}/api/sessions`, { method: "POST", headers: approveHeaders })).status,
			).toBe(403);
			expect((await fetch(`${launch.origin}/api/device-tokens`, { headers: approveHeaders })).status).toBe(403);

			// Persistence across store reload
			const reloadedStore = new DeviceTokenStore(agentDir);
			expect(reloadedStore.verify(approveIssued.token)?.scope).toBe("approve-only");

			// Revoke approve-only token -> immediately 401
			const revokeRes = await fetch(`${launch.origin}/api/device-tokens/${approveIssued.record.id}`, {
				method: "DELETE",
				headers: { Cookie: fullCookie, Origin: launch.origin },
			});
			expect(revokeRes.status).toBe(200);
			expect((await fetch(`${launch.origin}/api/ping`, { headers: approveHeaders })).status).toBe(401);
		} finally {
			await host.close();
		}
	});
});
