import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { AcpRegistryService, currentAcpPlatformCandidates } from "../src/server/external-agents/registry.ts";
import { ExternalAgentsService } from "../src/server/external-agents/store.ts";

const execFileAsync = promisify(execFile);

const TINY_ACP_BIN = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "bin-acp", title: "Binary ACP Agent", version: "2.0.0" },
        agentCapabilities: { loadSession: false }
      }
    }) + "\\n");
  } else if ("id" in msg) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "Method not found" }
    }) + "\\n");
  }
});
`;

describe("ACP Registry Store & Installer", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRegistryFixture() {
		const root = await mkdtemp(join(tmpdir(), "acp-store-test-"));
		const agentDir = join(root, "agent");
		const workspaceDir = join(root, "ws");
		const distSrc = join(root, "dist-src");
		await mkdir(agentDir, { recursive: true });
		await mkdir(workspaceDir, { recursive: true });
		await mkdir(distSrc, { recursive: true });

		// Package a runnable JS executable inside a real .tar.gz archive cleanly
		await writeFile(join(distSrc, "my-bin-acp.mjs"), TINY_ACP_BIN, { mode: 0o755 });
		const archiveEntries = ["my-bin-acp.mjs"];
		const binaryCmd = process.platform === "win32" ? "./my-bin-acp.cmd" : "./my-bin-acp.mjs";
		if (process.platform === "win32") {
			await writeFile(
				join(distSrc, "my-bin-acp.cmd"),
				`@"${process.execPath}" "%~dp0my-bin-acp.mjs" %*\r\n`,
				"utf8",
			);
			archiveEntries.push("my-bin-acp.cmd");
		}
		const archivePath = join(root, "bin-acp.tar.gz");
		await execFileAsync("tar", ["-czf", archivePath, "-C", distSrc, ...archiveEntries]);
		const archiveBytes = await readFile(archivePath);
		const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

		const currentPlatform = currentAcpPlatformCandidates()[0];
		let serverClosed = false;
		let registryVersion = "1.0.0";
		let binVersion = "2.0.0";
		let badSha = false;
		let omitSha = false;
		let traversalCmd = false;

		const server = createServer((req, res) => {
			if (req.url === "/registry.json") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						version: registryVersion,
						agents: [
							{
								id: "bin-agent",
								name: "Binary Agent",
								version: binVersion,
								description: "Native packaged ACP agent",
								license: "MIT",
								authors: ["Hasilan"],
								website: "https://example.com/bin",
								icon: `${baseUrl}/icons/bin-agent.svg`,
								distribution: {
									binary: {
										[currentPlatform]: {
											archive: `${baseUrl}/downloads/bin-acp.tar.gz`,
											cmd: traversalCmd ? "../../escape-bin" : binaryCmd,
											args: ["--flag"],
											...(omitSha ? {} : { sha256: badSha ? "0".repeat(64) : archiveSha }),
										},
									},
									npx: {
										package: "bin-agent-acp@2.0.0",
										args: ["--acp"],
									},
								},
							},
							{
								id: "npx-agent",
								name: "NPX Agent",
								version: "1.4.0",
								description: "Node CLI ACP agent",
								license: "Apache-2.0",
								distribution: {
									npx: {
										package: "@example/npx-acp@1.4.0",
										args: ["--stdio"],
										env: { AGENT_OPT: "1" },
									},
								},
							},
							{
								id: "uvx-agent",
								name: "UVX Agent",
								version: "0.9.1",
								description: "Python ACP agent",
								distribution: {
									uvx: {
										package: "example-acp==0.9.1",
										args: ["--acp"],
									},
								},
							},
						],
					}),
				);
				return;
			}
			if (req.url === "/downloads/bin-acp.tar.gz") {
				res.writeHead(200, { "Content-Type": "application/gzip" });
				res.end(archiveBytes);
				return;
			}
			if (req.url === "/icons/bin-agent.svg") {
				res.writeHead(200, { "Content-Type": "image/svg+xml" });
				res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');
				return;
			}
			res.writeHead(404).end();
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const baseUrl = `http://127.0.0.1:${port}`;

		const store = await ExternalAgentsService.open(agentDir);
		const registry = new AcpRegistryService({
			agentDir,
			store,
			registryUrl: `${baseUrl}/registry.json`,
		});

		cleanups.push(async () => {
			if (!serverClosed) {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				serverClosed = true;
			}
			await rm(root, { recursive: true, force: true });
		});

		return {
			root,
			agentDir,
			workspaceDir,
			store,
			registry,
			setBinVersion: (v: string) => {
				binVersion = v;
				registryVersion = v;
			},
			setBadSha: (v: boolean) => {
				badSha = v;
			},
			setOmitSha: (v: boolean) => {
				omitSha = v;
			},
			setTraversalCmd: (v: boolean) => {
				traversalCmd = v;
			},
			stopServer: async () => {
				if (!serverClosed) {
					await new Promise<void>((resolve) => server.close(() => resolve()));
					serverClosed = true;
				}
			},
		};
	}

	it("lists registry agents, installs npx/uvx/binary agents, probes binary, updates, caches icons, and cleans up on delete", async () => {
		const fx = await createRegistryFixture();

		const initial = await fx.registry.getStoreCatalog();
		expect(initial.agents).toHaveLength(3);
		expect(initial.agents[0]?.supportedMethods).toEqual(["binary", "npx"]);
		expect(initial.agents[1]?.supportedMethods).toEqual(["npx"]);
		expect(initial.agents[2]?.supportedMethods).toEqual(["uvx"]);

		// Install npx & uvx distributions cleanly
		await fx.registry.installAgent({ agentId: "npx-agent" });
		await fx.registry.installAgent({ agentId: "uvx-agent" });
		expect(fx.store.getAcpAgent("npx-agent")).toMatchObject({
			command: process.platform === "win32" ? "npx.cmd" : "npx",
			args: ["-y", "@example/npx-acp@1.4.0", "--stdio"],
			env: { AGENT_OPT: "1" },
			installSource: "registry",
			installMethod: "npx",
		});
		expect(fx.store.getAcpAgent("uvx-agent")).toMatchObject({
			command: "uvx",
			args: ["example-acp==0.9.1", "--acp"],
			installMethod: "uvx",
		});

		// Install binary distribution -> verifies sha256, extracts cleanly, and passes live ACP initialize probe!
		await fx.registry.installAgent({ agentId: "bin-agent", method: "binary" });
		const binAgent = fx.store.getAcpAgent("bin-agent");
		expect(binAgent?.installDir).toBeTruthy();
		expect(existsSync(binAgent!.command)).toBe(true);
		const probe = await fx.store.probe({ runtime: "acp", id: "bin-agent" }, fx.workspaceDir);
		expect(probe.ok).toBe(true);
		expect(probe.agentName).toBe("Binary ACP Agent");

		// Cache & fetch icon cleanly (remains cached offline!)
		const icon1 = await fx.registry.getIcon("bin-agent");
		expect(icon1?.contentType).toContain("image/svg+xml");
		expect(icon1?.bytes.toString("utf8")).toContain("<svg");

		// Detect available update when registry version bumps
		fx.setBinVersion("2.1.0");
		const updatedCatalog = await fx.registry.getStoreCatalog({ refresh: true });
		const binStoreItem = updatedCatalog.agents.find((a) => a.id === "bin-agent");
		expect(binStoreItem?.updateAvailable).toBe(true);
		expect(binStoreItem?.installedVersion).toBe("2.0.0");

		// Install update cleanly replaces previous installDir
		const oldDir = binAgent!.installDir!;
		await fx.registry.installAgent({ agentId: "bin-agent", method: "binary" });
		const upgraded = fx.store.getAcpAgent("bin-agent");
		expect(upgraded?.version).toBe("2.1.0");
		expect(upgraded?.installDir).not.toBe(oldDir);
		expect(existsSync(oldDir)).toBe(false);

		// Deleting uninstalls managed directory cleanly
		await fx.store.deleteAcpAgent("bin-agent");
		expect(existsSync(upgraded!.installDir!)).toBe(false);

		// Stopping upstream server falls back cleanly to stale disk cache and cached icon
		await fx.stopServer();
		const fallback = await fx.registry.getStoreCatalog({ refresh: true });
		expect(fallback.stale).toBe(true);
		expect(fallback.agents.length).toBe(3);
		const cachedIcon = await fx.registry.getIcon("bin-agent");
		expect(cachedIcon?.bytes.toString("utf8")).toContain("<svg");
	});

	it("rejects tampered sha256 archives and path-traversal binary commands", async () => {
		const fx = await createRegistryFixture();

		fx.setBadSha(true);
		await expect(fx.registry.installAgent({ agentId: "bin-agent", method: "binary" })).rejects.toThrow(/SHA-256/);
		expect(fx.store.getAcpAgent("bin-agent")).toBeUndefined();

		fx.setBadSha(false);
		fx.setTraversalCmd(true);
		await fx.registry.getStoreCatalog({ refresh: true });
		await expect(fx.registry.installAgent({ agentId: "bin-agent", method: "binary" })).rejects.toThrow();
		expect(fx.store.getAcpAgent("bin-agent")).toBeUndefined();
	});

	it("extracts .zip binary distributions and enforces streaming download byte limits", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-zip-test-"));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		const distSrc = join(root, "dist-src");
		await mkdir(agentDir, { recursive: true });
		await mkdir(distSrc, { recursive: true });
		await writeFile(join(distSrc, "zip-acp.mjs"), TINY_ACP_BIN, { mode: 0o755 });
		const zipPath = join(root, "zip-acp.zip");
		await execFileAsync("python3", ["-m", "zipfile", "-c", zipPath, join(distSrc, "zip-acp.mjs")]);
		const zipBytes = await readFile(zipPath);
		const zipSha = createHash("sha256").update(zipBytes).digest("hex");
		const currentPlatform = currentAcpPlatformCandidates()[0];

		const server = createServer((req, res) => {
			if (req.url === "/registry.json") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						version: "1.0.0",
						agents: [
							{
								id: "zip-agent",
								name: "Zip ACP Agent",
								version: "1.0.0",
								description: "ZIP packaged ACP agent",
								distribution: {
									binary: {
										[currentPlatform]: {
											archive: `${baseUrl}/downloads/zip-acp.zip`,
											cmd: "./zip-acp.mjs",
											sha256: zipSha,
										},
									},
								},
							},
						],
					}),
				);
				return;
			}
			if (req.url === "/downloads/zip-acp.zip") {
				res.writeHead(200, { "Content-Type": "application/zip" });
				res.end(zipBytes);
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const { port } = server.address() as AddressInfo;
		const baseUrl = `http://127.0.0.1:${port}`;

		const store = await ExternalAgentsService.open(agentDir);
		const tightRegistry = new AcpRegistryService({
			agentDir,
			store,
			registryUrl: `${baseUrl}/registry.json`,
			maxDownloadBytes: 64,
		});
		await expect(tightRegistry.installAgent({ agentId: "zip-agent", method: "binary" })).rejects.toThrow(
			/ファイルサイズが上限/,
		);
		const leftover = await readdir(join(agentDir, "web-harness", "acp-agents")).catch(() => []);
		expect(leftover).toEqual([]);

		const okRegistry = new AcpRegistryService({
			agentDir,
			store,
			registryUrl: `${baseUrl}/registry.json`,
		});
		await okRegistry.installAgent({ agentId: "zip-agent", method: "binary" });
		const installed = store.getAcpAgent("zip-agent");
		expect(installed?.command).toBeTruthy();
		expect(existsSync(installed!.command)).toBe(true);
	});

	it("requires SHA-256 verification by default unless allowUnverified is explicitly enabled", async () => {
		const fx = await createRegistryFixture();
		fx.setOmitSha(true);
		await fx.registry.getStoreCatalog({ refresh: true });

		await expect(fx.registry.installAgent({ agentId: "bin-agent", method: "binary" })).rejects.toThrow(/SHA-256/);
		expect(fx.store.getAcpAgent("bin-agent")).toBeUndefined();

		await fx.registry.installAgent({ agentId: "bin-agent", method: "binary", allowUnverified: true });
		expect(fx.store.getAcpAgent("bin-agent")?.installDir).toBeTruthy();
	});

	it("rejects tar.gz and zip archives containing symlink entries before extraction", async () => {
		const root = await mkdtemp(join(tmpdir(), "acp-symlink-test-"));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		const tarSrc = join(root, "tar-src");
		await mkdir(agentDir, { recursive: true });
		await mkdir(tarSrc, { recursive: true });
		await writeFile(join(tarSrc, "bin.mjs"), TINY_ACP_BIN, { mode: 0o755 });
		await symlink("/etc/passwd", join(tarSrc, "escape-link"));

		const tarPath = join(root, "symlink.tar.gz");
		await execFileAsync("tar", ["-czf", tarPath, "-C", tarSrc, "bin.mjs", "escape-link"]);
		const tarBytes = await readFile(tarPath);
		const tarSha = createHash("sha256").update(tarBytes).digest("hex");

		const zipPath = join(root, "symlink.zip");
		await execFileAsync("python3", [
			"-c",
			[
				"import sys, zipfile",
				"z = zipfile.ZipFile(sys.argv[1], 'w')",
				"z.writestr('bin.mjs', '#!/usr/bin/env node\\n')",
				"info = zipfile.ZipInfo('escape-link')",
				"info.create_system = 3",
				"info.external_attr = (0o120777 << 16)",
				"z.writestr(info, '/etc/passwd')",
				"z.close()",
			].join("\n"),
			zipPath,
		]);
		const zipBytes = await readFile(zipPath);
		const zipSha = createHash("sha256").update(zipBytes).digest("hex");
		const currentPlatform = currentAcpPlatformCandidates()[0];

		const server = createServer((req, res) => {
			if (req.url === "/registry.json") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						version: "1.0.0",
						agents: [
							{
								id: "tar-symlink",
								name: "Tar Symlink Agent",
								version: "1.0.0",
								description: "Malformed tar with symlink",
								distribution: {
									binary: {
										[currentPlatform]: {
											archive: `${baseUrl}/downloads/symlink.tar.gz`,
											cmd: "./bin.mjs",
											sha256: tarSha,
										},
									},
								},
							},
							{
								id: "zip-symlink",
								name: "Zip Symlink Agent",
								version: "1.0.0",
								description: "Malformed zip with symlink",
								distribution: {
									binary: {
										[currentPlatform]: {
											archive: `${baseUrl}/downloads/symlink.zip`,
											cmd: "./bin.mjs",
											sha256: zipSha,
										},
									},
								},
							},
						],
					}),
				);
				return;
			}
			if (req.url === "/downloads/symlink.tar.gz") {
				res.writeHead(200, { "Content-Type": "application/gzip" });
				res.end(tarBytes);
				return;
			}
			if (req.url === "/downloads/symlink.zip") {
				res.writeHead(200, { "Content-Type": "application/zip" });
				res.end(zipBytes);
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const { port } = server.address() as AddressInfo;
		const baseUrl = `http://127.0.0.1:${port}`;

		const store = await ExternalAgentsService.open(agentDir);
		const registry = new AcpRegistryService({
			agentDir,
			store,
			registryUrl: `${baseUrl}/registry.json`,
		});

		await expect(registry.installAgent({ agentId: "tar-symlink", method: "binary" })).rejects.toThrow(
			/リンクエントリ/,
		);
		await expect(registry.installAgent({ agentId: "zip-symlink", method: "binary" })).rejects.toThrow(
			/シンボリックリンク/,
		);
		expect(store.getAcpAgent("tar-symlink")).toBeUndefined();
		expect(store.getAcpAgent("zip-symlink")).toBeUndefined();
		const leftover = await readdir(join(agentDir, "web-harness", "acp-agents")).catch(() => []);
		expect(leftover).toEqual([]);
	});
});
