import { serveWorkspaceImage } from "../image-content.ts";
import { FILE_PREVIEW_LIMIT } from "../workspace-files.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const ATTACHMENTS_META = {
	label: "添付ファイル配信",
	description: "チャットへアップロードされた画像添付ファイルを配信します。",
	category: "sessions",
} as const;

const ATTACHMENT_PATH_RE = /^\.hasilan-code\/attachments\/([0-9a-f]{64})-[^/\\]+$/;

export function attachmentsPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: ATTACHMENTS_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url, parts) => {
				if (parts[1] !== "workspaces" || !parts[2] || parts[3] !== "file-content" || parts.length !== 4) {
					return false;
				}
				if (request.method !== "GET" && request.method !== "HEAD") return false;
				const path = url.searchParams.get("path") ?? "";
				const revision = url.searchParams.get("revision");
				const attachment = ATTACHMENT_PATH_RE.exec(path);
				if (!attachment || attachment[1] !== revision) return false;
				const files = ctx.requireService(CORE_SERVICES.files);
				await serveWorkspaceImage(
					{ read: (wsId, filePath) => files.read(wsId, filePath, FILE_PREVIEW_LIMIT) },
					parts[2],
					path,
					revision,
					request,
					response,
				);
				return true;
			});
		},
	});
}
