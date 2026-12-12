import { buildAcpClientCapabilities, isAntigravityAgent } from "./antigravity-acp.ts";
import { buildCodexAppServerArgs } from "./codex-compat.ts";
import { JsonRpcStdioTransport } from "./jsonrpc-stdio.ts";

const DEVICE_CODE_DISABLED = /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
	"ChatGPT 側でデバイスコードサインインが無効になっています。ChatGPT のセキュリティ設定で Codex のデバイスコードサインインを有効にするか、API キーでログインしてください。";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export interface CodexAuthLoginResult {
	ok: boolean;
	status: "authenticated" | "pending_browser" | "failed";
	authUrl?: string;
	userCode?: string;
	accountEmail?: string;
	error?: string;
}

export interface CodexAuthLogoutResult {
	ok: boolean;
	error?: string;
}

export interface AcpAuthenticateResult {
	ok: boolean;
	methodId: string;
	authUrl?: string;
	error?: string;
}

/**
 * Mirrors T3 Code's `CodexCliAuth`: spawns a short-lived `codex app-server` and drives
 * `account/login/start` (`chatgpt` or `apiKey`) + `account/read` verification so the CLI
 * keeps owning `auth.json`.
 */
export async function runCodexCliLogin(options: {
	command: string;
	args?: readonly string[];
	cwd?: string;
	method: "chatgpt" | "apiKey";
	apiKey?: string;
	timeoutMs?: number;
}): Promise<CodexAuthLoginResult> {
	const timeoutMs = options.timeoutMs ?? 25_000;
	const transport = new JsonRpcStdioTransport({
		command: options.command,
		args: buildCodexAppServerArgs(options.args ?? []),
		cwd: options.cwd ?? process.cwd(),
		omitJsonrpcHeader: true,
		defaultTimeoutMs: timeoutMs,
	});

	try {
		await transport.request("initialize", {
			clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
			capabilities: { experimentalApi: true },
		});
		transport.notify("initialized", {});

		const loginParams =
			options.method === "apiKey" ? { type: "apiKey", apiKey: options.apiKey ?? "" } : { type: "chatgpt" };

		const started = asRecord(await transport.request("account/login/start", loginParams, { timeoutMs }));
		const authUrl =
			(typeof started?.authUrl === "string" && started.authUrl.trim()) ||
			(typeof started?.url === "string" && started.url.trim()) ||
			(typeof started?.verificationUri === "string" && started.verificationUri.trim()) ||
			undefined;
		const userCode =
			(typeof started?.userCode === "string" && started.userCode.trim()) ||
			(typeof started?.code === "string" && started.code.trim()) ||
			undefined;

		if (options.method === "apiKey") {
			const read = asRecord(await transport.request("account/read", { refreshToken: false }, { timeoutMs }));
			const account = asRecord(read?.account);
			const accountEmail = typeof account?.email === "string" ? account.email.trim() : undefined;
			return {
				ok: Boolean(account),
				status: account ? "authenticated" : "failed",
				...(accountEmail ? { accountEmail } : {}),
				...(!account ? { error: "API キーでのログインを確認できませんでした。" } : {}),
			};
		}

		if (authUrl) {
			return {
				ok: true,
				status: "pending_browser",
				authUrl,
				...(userCode ? { userCode } : {}),
			};
		}

		const read = asRecord(await transport.request("account/read", { refreshToken: false }, { timeoutMs }));
		const account = asRecord(read?.account);
		const accountEmail = typeof account?.email === "string" ? account.email.trim() : undefined;
		return {
			ok: Boolean(account),
			status: account ? "authenticated" : "failed",
			...(accountEmail ? { accountEmail } : {}),
			...(!account ? { error: "Codex のサインイン URL または認証完了を確認できませんでした。" } : {}),
		};
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			status: "failed",
			error: DEVICE_CODE_DISABLED.test(msg) ? DEVICE_CODE_DISABLED_DETAIL : msg,
		};
	} finally {
		transport.dispose();
	}
}

export async function runCodexCliLogout(options: {
	command: string;
	args?: readonly string[];
	cwd?: string;
	timeoutMs?: number;
}): Promise<CodexAuthLogoutResult> {
	const timeoutMs = options.timeoutMs ?? 15_000;
	const transport = new JsonRpcStdioTransport({
		command: options.command,
		args: buildCodexAppServerArgs(options.args ?? []),
		cwd: options.cwd ?? process.cwd(),
		omitJsonrpcHeader: true,
		defaultTimeoutMs: timeoutMs,
	});
	try {
		await transport.request("initialize", {
			clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
			capabilities: { experimentalApi: true },
		});
		transport.notify("initialized", {});
		await transport.request("account/logout", {}, { timeoutMs });
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		transport.dispose();
	}
}

/**
 * Drives the ACP `authenticate` RPC against an ACP agent (e.g. Antigravity OAuth).
 */
export async function runAcpAuthenticate(options: {
	agentId: string;
	agentName?: string;
	command: string;
	args?: readonly string[];
	env?: Record<string, string>;
	cwd?: string;
	methodId: string;
	timeoutMs?: number;
}): Promise<AcpAuthenticateResult> {
	const timeoutMs = options.timeoutMs ?? 60_000;
	const isAgy = isAntigravityAgent(options.agentId, options.agentName ?? options.command);
	const transport = new JsonRpcStdioTransport({
		command: options.command,
		args: [...(options.args ?? [])],
		cwd: options.cwd ?? process.cwd(),
		env: options.env,
		omitJsonrpcHeader: false,
		defaultTimeoutMs: timeoutMs,
	});

	try {
		await transport.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: buildAcpClientCapabilities(isAgy),
			clientInfo: { name: "hasilan-code", title: "hCode", version: "0.1.0" },
		});
		const res = asRecord(await transport.request("authenticate", { methodId: options.methodId }, { timeoutMs }));
		const authUrl =
			(typeof res?.authUrl === "string" && res.authUrl.trim()) ||
			(typeof res?.url === "string" && res.url.trim()) ||
			undefined;
		return {
			ok: true,
			methodId: options.methodId,
			...(authUrl ? { authUrl } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			methodId: options.methodId,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		transport.dispose();
	}
}
