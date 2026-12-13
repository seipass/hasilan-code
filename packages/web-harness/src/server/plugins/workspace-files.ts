import { fileEditSchema, readEditableFile, saveEditableFile } from "../file-editor.ts";
import { fileView } from "../file-view.ts";
import { HttpError, readJson, sendJson } from "../http-host.ts";
import { serveWorkspaceImage } from "../image-content.ts";
import { mediaView, serveMedia } from "../media.ts";
import { FILE_PREVIEW_LIMIT } from "../workspace-files.ts";
import { CORE_SERVICES } from "./core-services.ts";
import { defineServerPlugin, type ServerPlugin } from "./server-profile.ts";

export const WORKSPACE_FILES_META = {
	label: "ファイルビューア・エディタ",
	description: "右パネルのファイルツリー・プレビュー・編集とクイックオープンを提供します。",
	category: "workspace",
} as const;

export function workspaceFilesPlugin(): ServerPlugin {
	return defineServerPlugin({
		apiVersion: 2,
		meta: WORKSPACE_FILES_META,
		hotReloadable: true,
		activate(ctx) {
			ctx.registerApi(async (request, response, url, parts) => {
				const [, section, id, resource] = parts;
				if (section !== "workspaces" || !id) return false;
				const files = ctx.requireService(CORE_SERVICES.files);
				const path = url.searchParams.get("path") ?? "";
				const method = request.method;
				if (resource === "files" && method === "GET") sendJson(response, 200, await files.list(id, path));
				else if (resource === "file-search" && method === "GET") {
					const query = url.searchParams.get("q") ?? "";
					if (query.length > 200) throw new HttpError(400, "Search text is too long");
					const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 200) || 200);
					sendJson(response, 200, await files.search(id, query, limit));
				} else if (resource === "file-edit" && parts.length === 4 && method === "GET")
					sendJson(response, 200, await readEditableFile(files, id, path));
				else if (resource === "file-edit" && parts.length === 4 && method === "PUT") {
					const { revision, text } = await readJson(request, fileEditSchema, 12 * 1024 * 1024);
					sendJson(response, 200, await saveEditableFile(files, id, path, revision, text));
				} else if (resource === "file" && method === "GET") {
					const view =
						(await mediaView(files, id, path)) ??
						fileView(
							await files.read(id, path, FILE_PREVIEW_LIMIT),
							Number(url.searchParams.get("offset") ?? 1),
							Number(url.searchParams.get("limit") ?? 200),
						);
					sendJson(response, 200, view);
				} else if (resource === "file-content" && (method === "GET" || method === "HEAD")) {
					const revision = url.searchParams.get("revision");
					if (!(await serveMedia(files, id, path, revision, request, response)))
						await serveWorkspaceImage(
							{ read: (wsId, filePath) => files.read(wsId, filePath, FILE_PREVIEW_LIMIT) },
							id,
							path,
							revision,
							request,
							response,
						);
				} else return false;
				return true;
			});
		},
	});
}
