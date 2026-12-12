import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import lockfile from "proper-lockfile";

/** OS ownership disappears on process death, unlike a fresh heartbeat directory. */
async function acquireProcessLease(profile: string): Promise<() => Promise<void>> {
	const hash = createHash("sha256")
		.update(process.platform === "win32" ? profile.toLowerCase() : profile)
		.digest();
	const identity = hash.toString("hex");
	const port = 20_000 + (hash.readUInt32BE(0) % 20_000);
	const address =
		process.platform === "win32"
			? { path: `\\\\.\\pipe\\hasilan-code-profile-${identity}` }
			: { host: "127.0.0.1", port };
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => socket.destroy());
		socket.on("close", () => sockets.delete(socket));
		socket.setTimeout(1000, () => socket.destroy());
		socket.end(`${JSON.stringify({ profile: identity, pid: process.pid })}\n`);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen({ ...address, exclusive: true }, () => {
				server.off("error", reject);
				resolve();
			});
		});
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!("code" in error) ||
			!(error.code === "EADDRINUSE" || (process.platform === "win32" && error.code === "EACCES"))
		)
			throw error;
		const owner = await new Promise<number | undefined>((resolve) => {
			const socket = createConnection(address);
			let data = "";
			const finish = (pid?: number) => {
				socket.destroy();
				resolve(pid);
			};
			socket.setEncoding("utf8");
			socket.setTimeout(500, () => finish());
			socket.on("error", () => finish());
			socket.on("end", () => finish());
			socket.on("data", (chunk: string) => {
				data += chunk;
				if (data.length > 512) {
					finish();
					return;
				}
				if (!data.includes("\n")) return;
				try {
					const value: unknown = JSON.parse(data);
					if (
						value &&
						typeof value === "object" &&
						"profile" in value &&
						value.profile === identity &&
						"pid" in value &&
						typeof value.pid === "number" &&
						Number.isSafeInteger(value.pid) &&
						value.pid > 0
					) {
						finish(value.pid);
						return;
					}
				} catch {
					/* A different service may own this port. */
				}
				finish();
			});
		});
		if (owner !== undefined)
			throw new Error(
				`このデータを使うhCodeが既に起動しています（PID: ${owner}）。Web版または別のデスクトップ版を終了してください。`,
			);
		throw new Error(
			process.platform === "win32"
				? "起動確認用の通信経路が使用中です。hCodeの起動状態を確認できません。"
				: `起動確認用ポート ${port} が別のプロセスに使われています。hCodeの起動状態を確認できません。`,
		);
	}
	server.unref();
	return () =>
		new Promise<void>((resolve, reject) => {
			for (const socket of sockets) socket.destroy();
			server.close((error) => {
				if (error) reject(error);
				else resolve();
			});
		});
}

function isSqliteBusyError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = "code" in error ? error.code : undefined;
	const errcode = "errcode" in error ? error.errcode : undefined;
	return code === "SQLITE_BUSY" || errcode === 5 || /database is locked/i.test(error.message);
}

/**
 * Holds an OS-level exclusive SQLite write transaction for the lifetime of the server process.
 * Automatically released by the OS kernel if the process crashes or is SIGKILLed.
 */
function acquireSqliteOwnershipLock(directory: string): () => void {
	const dbPath = join(directory, "server-owner.sqlite");
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("PRAGMA busy_timeout = 0;");
		db.exec("PRAGMA locking_mode = EXCLUSIVE;");
		db.exec("BEGIN EXCLUSIVE;");
		db.exec(
			"CREATE TABLE IF NOT EXISTS server_owner (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, started_at TEXT NOT NULL);",
		);
		db.prepare(
			"INSERT INTO server_owner (id, pid, started_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, started_at = excluded.started_at;",
		).run(process.pid, new Date().toISOString());
	} catch (error) {
		let existingPid: number | undefined;
		try {
			const ro = new DatabaseSync(dbPath, { readOnly: true });
			try {
				const row = ro.prepare("SELECT pid FROM server_owner WHERE id = 1;").get() as { pid?: number } | undefined;
				if (typeof row?.pid === "number" && row.pid > 0) existingPid = row.pid;
			} finally {
				ro.close();
			}
		} catch {
			// Ignore read failure when locked exclusively.
		}
		try {
			db.close();
		} catch {
			// Ignore close error.
		}
		if (isSqliteBusyError(error)) {
			const pidSuffix = existingPid ? `（PID: ${existingPid}）` : "";
			throw new Error(
				`このデータを使うhCodeが既に起動しています${pidSuffix}。別のインスタンスを終了してから再試行してください。`,
			);
		}
		throw error;
	}
	return () => {
		try {
			db.exec("COMMIT;");
		} catch {
			// Ignore commit errors on shutdown.
		}
		try {
			db.close();
		} catch {
			// Ignore close errors on shutdown.
		}
	};
}

/** The disk lease still protects shared data against an older running host. */
export async function acquireProfile(agentDir: string): Promise<() => Promise<void>> {
	await mkdir(join(agentDir, "web-harness"), { recursive: true });
	const directory = await realpath(join(agentDir, "web-harness"));
	const releaseProcess = await acquireProcessLease(directory);
	let releaseSqlite: (() => void) | undefined;
	try {
		releaseSqlite = acquireSqliteOwnershipLock(directory);
	} catch (error) {
		await releaseProcess();
		throw error;
	}
	const ownerPath = join(directory, "profile-owner.json");
	let releaseFile: (() => Promise<void>) | undefined;
	try {
		try {
			const owner: unknown = JSON.parse(await readFile(ownerPath, "utf8"));
			const previous = await stat(`${directory}.lock`);
			if (
				owner &&
				typeof owner === "object" &&
				"version" in owner &&
				owner.version === 1 &&
				"inode" in owner &&
				owner.inode === previous.ino &&
				"createdAt" in owner &&
				owner.createdAt === previous.birthtimeMs
			) {
				// We own the kernel lease, so this exact marked directory belongs to a dead owner.
				// Never recursively remove it or remove a different directory created by an older host.
				await rmdir(`${directory}.lock`);
			}
		} catch (error) {
			if (
				!(error instanceof SyntaxError) &&
				(!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
			)
				throw error;
		}
		releaseFile = await lockfile.lock(directory, { stale: 60_000, update: 10_000, retries: 0 });
		const owned = await stat(`${directory}.lock`);
		await writeFile(
			ownerPath,
			JSON.stringify({ version: 1, pid: process.pid, inode: owned.ino, createdAt: owned.birthtimeMs }),
			{ mode: 0o600 },
		);
		let releasing: Promise<void> | undefined;
		return () => {
			releasing ??= (async () => {
				try {
					await releaseFile!();
					await rm(ownerPath, { force: true });
				} finally {
					releaseSqlite?.();
					await releaseProcess();
				}
			})();
			return releasing;
		};
	} catch (error) {
		try {
			await releaseFile?.();
		} finally {
			releaseSqlite?.();
			await releaseProcess();
		}
		if (error instanceof Error && "code" in error && error.code === "ELOCKED") {
			throw new Error(
				"このデータの起動ロックを確認できません。旧版が起動中か、前回のロックが残っています。旧版を終了し、最大1分後に再試行してください。",
			);
		}
		throw error;
	}
}
