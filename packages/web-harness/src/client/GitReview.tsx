import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "./api.ts";
import { countDiffStats } from "./diff-utils.ts";
import type { FileChangeSummary } from "./file-changes.ts";
import { FileIcon } from "./files/FileIcon.tsx";
import { splitRelativePath } from "./mention.ts";
import "./GitReview.css";

type Mode = "worktree" | "staged" | "branch" | "turn";
type Line = { text: string; old?: number; next?: number };
type Comment = { location: string; excerpt: string; text: string };

function diffLines(patch: string): Line[] {
	let old: number | undefined;
	let next: number | undefined;
	return patch.split("\n").map((text) => {
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
		if (hunk) {
			old = Number(hunk[1]);
			next = Number(hunk[2]);
		} else if (old !== undefined && next !== undefined) {
			if (text.startsWith("+")) return { text, next: next++ };
			if (text.startsWith("-")) return { text, old: old++ };
			if (text.startsWith(" ")) return { text, old: old++, next: next++ };
		}
		return { text };
	});
}

function unquoteGitPath(path: string): string {
	if (!path.startsWith('"') || !path.endsWith('"')) return path;
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "\\": "\\" };
	for (const token of path.slice(1, -1).match(/\\(?:[0-7]{3}|.)|[^\\]+/g) ?? []) {
		if (/^\\[0-7]{3}$/.test(token)) bytes.push(Number.parseInt(token.slice(1), 8));
		else bytes.push(...encoder.encode(token.startsWith("\\") ? escapes[token[1]] ?? token : token));
	}
	return new TextDecoder().decode(Uint8Array.from(bytes));
}

export function gitFiles(patches: string[]) {
	return patches.flatMap((patch) => patch.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith("diff --git ")).map((chunk) => {
		const metadata = chunk.split(/^@@ /m, 1)[0];
		const header = /^\+\+\+ (.+)$/m.exec(metadata)?.[1];
		const original = /^--- (.+)$/m.exec(metadata)?.[1];
		const source = original?.replace(/\t$/, "");
		const destination = header?.replace(/\t$/, "");
		const deleted = destination === "/dev/null" || /^deleted file mode /m.test(metadata);
		const extendedPath = /^(?:rename|copy) to (.+)$/m.exec(metadata)?.[1];
		const gitHeader = chunk.split("\n", 1)[0].slice("diff --git ".length);
		// Unquoted paths can contain spaces, including " b/". Prefer matching source and
		// destination paths before falling back to a split for headers with distinct paths.
		const samePath = /^a\/(.+) b\/\1$/.exec(gitHeader)?.[1];
		const pair = /^("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/.exec(gitHeader);
		const fileHeader = deleted ? source : destination;
		const side = deleted ? pair?.[1] : pair?.[2];
		const path = !deleted && extendedPath
			? unquoteGitPath(extendedPath)
			: fileHeader
				? unquoteGitPath(fileHeader).replace(/^[ab]\//, "")
				: samePath ?? unquoteGitPath(side ?? "").replace(/^[ab]\//, "");
		return { path, patches: [chunk.replace(/\n$/, "")] };
	}));
}

export function GitReview({ sessionId, turn, onDraft, onClose }: {
	sessionId: string;
	turn: FileChangeSummary[];
	onDraft: (text: string) => void;
	onClose: () => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [mode, setMode] = useState<Mode>("worktree");
	const [base, setBase] = useState("");
	const [request, setRequest] = useState({ base: "", revision: 0 });
	const [files, setFiles] = useState<{ path: string; patches: string[] }[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [target, setTarget] = useState<Omit<Comment, "text">>();
	const [note, setNote] = useState("");
	const [comments, setComments] = useState<Comment[]>([]);
	useEffect(() => { dialog.current?.showModal(); }, []);
	useEffect(() => {
		if (mode === "turn") return;
		const controller = new AbortController();
		const query = new URLSearchParams({ mode, base: request.base });
		setLoading(true); setError(""); setFiles([]);
		void api<{ patches: string[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/git-review?${query}`, { signal: controller.signal })
			.then((result) => { if (!controller.signal.aborted) setFiles(gitFiles(result.patches)); })
			.catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
			.finally(() => { if (!controller.signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [mode, request, sessionId]);
	const visible = mode === "turn" ? turn : files;
	const label = { worktree: "作業ツリー", staged: "ステージ", branch: "ブランチ", turn: "直近の応答" };
	return <dialog ref={dialog} className="git-review" aria-label="変更をレビュー" onCancel={onClose}>
		<header><strong>変更をレビュー</strong><button type="button" onClick={onClose}>閉じる</button></header>
		<div className="git-review-modes">{(Object.keys(label) as Mode[]).map((value) => <button type="button" key={value} aria-pressed={value === mode} onClick={() => { setMode(value); setTarget(undefined); }}>{label[value]}</button>)}</div>
		{mode !== "turn" && <form className="git-review-refresh" onSubmit={(event) => { event.preventDefault(); setTarget(undefined); setRequest({ base, revision: request.revision + 1 }); }}>
			{mode === "branch" && <input aria-label="比較先ブランチ" placeholder="比較先（既定: upstream）" value={base} onChange={(event) => setBase(event.target.value)} />}
			<button type="submit">{mode === "branch" ? "比較" : "更新"}</button>
		</form>}
		<div className="git-review-files">
			{mode !== "turn" && error && <p role="alert">{error}</p>}
			{mode !== "turn" && loading ? (
				<div className="git-review-skeleton shimmer-stack" role="status" aria-label="差分を読み込み中">
					<span className="shimmer-line" style={{ width: "42%" }} />
					<span className="shimmer-line" style={{ width: "100%", height: "54px" }} />
					<span className="shimmer-line" style={{ width: "36%" }} />
					<span className="shimmer-line" style={{ width: "100%", height: "54px" }} />
				</div>
			) : !visible.length && (mode === "turn" || !error) ? <p>表示できる変更はありません。</p> : visible.map((file, index) => <ReviewFile key={`${mode}:${request.revision}:${file.path}:${index}`} file={file} onLine={(line) => {
				setTarget({ location: `${file.path}:${line.next ?? line.old}（${label[mode]}${line.next === undefined ? "・変更前" : ""}）`, excerpt: line.text.slice(0, 500) });
				setNote("");
			}} />)}
		</div>
		{target && <form className="git-review-comment" onSubmit={(event) => {
			event.preventDefault();
			if (!note.trim()) return;
			setComments([...comments, { ...target, text: note.trim() }]); setTarget(undefined);
		}}>
			<label>{target.location}<textarea autoFocus required maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="この行へのコメント" /></label>
			<button type="button" onClick={() => setTarget(undefined)}>キャンセル</button><button type="submit">コメントを追加</button>
		</form>}
		{comments.length > 0 && <ol className="git-review-comments">{comments.map((comment, index) => <li key={index}><strong>{comment.location}</strong><span>{comment.text}</span><button type="button" onClick={() => setComments(comments.filter((_, item) => index !== item))}>削除</button></li>)}</ol>}
		<footer><span>行番号を選ぶとコメントできます</span><button type="button" disabled={!comments.length || !!target} onClick={() => onDraft(`差分へのコメント:\n\n${comments.map((comment) => `- ${comment.location}\n  対象行: ${comment.excerpt}\n  コメント: ${comment.text}`).join("\n\n")}`)}>入力欄に追加（{comments.length}）</button></footer>
	</dialog>;
}

function ReviewFile({ file, onLine }: { file: { path: string; patches: string[] }; onLine: (line: Line) => void }) {
	const [open, setOpen] = useState(false);
	const { name, dir } = splitRelativePath(file.path);
	const stats = useMemo(() => {
		let additions = 0;
		let deletions = 0;
		for (const patch of file.patches) {
			const counts = countDiffStats(patch);
			additions += counts.additions;
			deletions += counts.deletions;
		}
		return { additions, deletions };
	}, [file.patches]);
	return <details className="git-review-file" onToggle={(event) => setOpen(event.currentTarget.open)}>
		<summary className="git-review-file-header" title={file.path}>
			<span className="git-review-file-icon" aria-hidden="true"><FileIcon name={name} /></span>
			<span className="git-review-file-name">{name}</span>
			{dir && <span className="git-review-file-dir">{dir}</span>}
			<span className="git-review-file-stats" aria-label={`+${stats.additions} -${stats.deletions}`}>
				{stats.additions > 0 && <span className="git-review-stat-add">+{stats.additions}</span>}
				{stats.deletions > 0 && <span className="git-review-stat-del">-{stats.deletions}</span>}
			</span>
		</summary>
		{open && <div className="git-review-lines">{file.patches.map((patch, index) => <div key={index}>{diffLines(patch).map((line, row) => <div key={row} data-kind={line.text[0] === "+" && line.next !== undefined ? "add" : line.text[0] === "-" && line.old !== undefined ? "remove" : undefined}>
			{line.next !== undefined || line.old !== undefined ? <button type="button" onClick={() => onLine(line)} aria-label={`${line.next ?? line.old}行にコメント`}>{line.old ?? ""}{" "}{line.next ?? ""}</button> : <span />}
			<code>{line.text}</code>
		</div>)}</div>)}</div>}
	</details>;
}
