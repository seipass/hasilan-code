import { acceptCompletion, completeAnyWord } from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorState, Prec, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import {
	Decoration,
	type DecorationSet,
	EditorView,
	GutterMarker,
	gutter,
	hoverTooltip,
	keymap,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LspDiagnostic, LspDiagnosticsResponse } from "../../shared/lsp.ts";
import { ApiError, api, errorMessage } from "../api.ts";
import { appConfirm } from "../AppDialog.tsx";
import { usePreferenceState } from "../preferences.ts";
import {
	discardDraft,
	draftKey,
	type FileDraft,
	getDraft,
	isDraftDirty,
	subscribeDraft,
	setDraft as updateDraft,
} from "./file-drafts.ts";
import "./FileEditor.css";

// Syntax highlighting mapped directly to ri0n-dev/111-theme tokenColors (themes/111-theme.json).
const highlight = syntaxHighlighting(
	HighlightStyle.define([
		{
			tag: [
				tags.keyword,
				tags.operatorKeyword,
				tags.modifier,
				tags.controlKeyword,
				tags.moduleKeyword,
				tags.definitionKeyword,
			],
			color: "var(--syntax-keyword, #c678dd)",
		},
		{ tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--syntax-string, #98c379)" },
		{
			tag: [
				tags.regexp,
				tags.escape,
				tags.operator,
				tags.compareOperator,
				tags.logicOperator,
				tags.arithmeticOperator,
				tags.bitwiseOperator,
				tags.definitionOperator,
				tags.updateOperator,
			],
			color: "var(--syntax-property, #56b6c2)",
		},
		{
			tag: [
				tags.number,
				tags.bool,
				tags.null,
				tags.atom,
				tags.constant(tags.variableName),
				tags.attributeName,
				tags.strong,
			],
			color: "var(--syntax-number, #d19a66)",
		},
		{
			tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.function(tags.variableName))],
			color: "var(--syntax-function, #61afef)",
		},
		{
			tag: [tags.typeName, tags.className, tags.namespace, tags.self, tags.standard(tags.name), tags.labelName],
			color: "var(--syntax-type, #e5c07b)",
		},
		{
			tag: [tags.variableName, tags.propertyName, tags.tagName, tags.heading, tags.meta, tags.processingInstruction],
			color: "var(--syntax-meta, #e06c75)",
		},
		{
			tag: [tags.punctuation, tags.bracket, tags.separator, tags.angleBracket],
			color: "var(--syntax-punctuation, #bababa)",
		},
		{
			tag: [tags.comment, tags.blockComment, tags.lineComment, tags.docComment],
			color: "var(--syntax-comment, #686868)",
			fontStyle: "italic",
		},
		{ tag: [tags.emphasis], color: "var(--syntax-keyword, #c678dd)", fontStyle: "italic" },
		{ tag: [tags.invalid], color: "var(--syntax-invalid, #f44747)", textDecoration: "underline" },
	]),
);

const setLspDiagnostics = StateEffect.define<readonly LspDiagnostic[]>();

const lspDiagnosticsField = StateField.define<readonly LspDiagnostic[]>({
	create: () => [],
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setLspDiagnostics)) return effect.value;
		}
		return value;
	},
});

function severityRank(severity: LspDiagnostic["severity"]): number {
	return severity === "error" ? 0 : severity === "warning" ? 1 : 2;
}

function severityClass(severity: LspDiagnostic["severity"]): string {
	return severity === "error" ? "is-error" : severity === "warning" ? "is-warning" : "is-info";
}

function clampDocPos(doc: EditorState["doc"], lineNum: number, colNum: number): number {
	if (doc.lines === 0) return 0;
	const line = doc.line(Math.min(Math.max(1, lineNum), doc.lines));
	return Math.min(line.from + Math.max(0, colNum - 1), line.to);
}

const lspDecorationsField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		if (tr.docChanged) value = value.map(tr.changes);
		for (const effect of tr.effects) {
			if (!effect.is(setLspDiagnostics)) continue;
			const ranges: { from: number; to: number; severity: LspDiagnostic["severity"] }[] = [];
			for (const diag of effect.value) {
				const from = clampDocPos(tr.state.doc, diag.line, diag.column);
				let to = clampDocPos(tr.state.doc, diag.endLine, diag.endColumn);
				if (to <= from) {
					const line = tr.state.doc.line(Math.min(Math.max(1, diag.line), tr.state.doc.lines));
					to = Math.min(line.to, from + 1);
				}
				if (to > from) ranges.push({ from, to, severity: diag.severity });
			}
			ranges.sort((a, b) => a.from - b.from || a.to - b.to || severityRank(a.severity) - severityRank(b.severity));
			const builder = new RangeSetBuilder<Decoration>();
			for (const r of ranges) {
				const cls =
					r.severity === "error"
						? "cm-lsp-diag-error"
						: r.severity === "warning"
							? "cm-lsp-diag-warning"
							: "cm-lsp-diag-info";
				builder.add(r.from, r.to, Decoration.mark({ class: cls }));
			}
			return builder.finish();
		}
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

class LspDiagMarker extends GutterMarker {
	private readonly severity: LspDiagnostic["severity"];
	private readonly summary: string;
	constructor(severity: LspDiagnostic["severity"], summary: string) {
		super();
		this.severity = severity;
		this.summary = summary;
	}
	override toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = `cm-lsp-diag-dot ${severityClass(this.severity)}`;
		el.title = this.summary;
		return el;
	}
}

const lspDiagGutter = gutter({
	class: "cm-lsp-diag-gutter",
	markers(view) {
		const diags = view.state.field(lspDiagnosticsField, false);
		if (!diags?.length) return new RangeSetBuilder<GutterMarker>().finish();
		const byLine = new Map<number, { severity: LspDiagnostic["severity"]; messages: string[] }>();
		for (const d of diags) {
			if (d.line < 1 || d.line > view.state.doc.lines) continue;
			const current = byLine.get(d.line);
			const text = d.source ? `[${d.source}] ${d.message}` : d.message;
			if (!current) {
				byLine.set(d.line, { severity: d.severity, messages: [text] });
			} else {
				if (severityRank(d.severity) < severityRank(current.severity)) current.severity = d.severity;
				current.messages.push(text);
			}
		}
		const builder = new RangeSetBuilder<GutterMarker>();
		const lines = [...byLine.entries()].sort((a, b) => a[0] - b[0]);
		for (const [lineNo, entry] of lines) {
			const line = view.state.doc.line(lineNo);
			builder.add(line.from, line.from, new LspDiagMarker(entry.severity, entry.messages.join("\n")));
		}
		return builder.finish();
	},
});

const lspDiagTooltip = hoverTooltip((view, pos) => {
	const diags = view.state.field(lspDiagnosticsField, false);
	if (!diags?.length) return null;
	const line = view.state.doc.lineAt(pos);
	const matching = diags.filter((d) => {
		if (d.line > line.number || d.endLine < line.number) return false;
		const from = clampDocPos(view.state.doc, d.line, d.column);
		const to = clampDocPos(view.state.doc, d.endLine, d.endColumn);
		return pos >= from && pos <= Math.max(from + 1, to);
	});
	if (matching.length === 0) return null;
	return {
		pos,
		above: true,
		create() {
			const dom = document.createElement("div");
			dom.className = "cm-lsp-tooltip";
			for (const d of matching) {
				const item = document.createElement("div");
				item.className = `cm-lsp-tooltip-item ${severityClass(d.severity)}`;
				const prefix = d.source ? `[${d.source}] ` : "";
				item.textContent = `${prefix}${d.message}`;
				dom.appendChild(item);
			}
			return { dom };
		},
	};
});

export function FileEditor({
	workspaceId,
	path,
	line,
	visible = true,
}: {
	workspaceId: string;
	path: string;
	line?: number;
	visible?: boolean;
}) {
	const key = draftKey(workspaceId, path);
	const [dirty, setDirty] = useState(() => isDraftDirty(key));
	const endpoint = `/api/workspaces/${encodeURIComponent(workspaceId)}/file-edit?path=${encodeURIComponent(path)}`;
	const [draft, setDraft] = useState(() => getDraft(key));
	const [error, setError] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [diagnostics, setDiagnostics] = useState<readonly LspDiagnostic[]>([]);
	const [wrapPreference, setWrapPreference] = usePreferenceState<boolean | null>("pi-web-editor-wrap", null);
	const [narrowViewport, setNarrowViewport] = useState(() => typeof window !== "undefined" && window.innerWidth <= 640);
	const wordWrap = wrapPreference ?? narrowViewport;
	const host = useRef<HTMLDivElement>(null);
	const editor = useRef<EditorView | undefined>(undefined);
	const wrappingCompartment = useRef<Compartment | undefined>(undefined);
	const suspended = useRef<
		{ key: string; state: EditorState; language: Compartment; wrapping: Compartment; top: number; left: number } | undefined
	>(undefined);
	const appliedLine = useRef<{ key: string; line: number } | undefined>(undefined);
	const savingRef = useRef(false);
	const diagAbortRef = useRef<AbortController | undefined>(undefined);
	const mountedRef = useRef(true);
	const [read, setRead] = useState(0);
	const saveRef = useRef<() => void>(() => {});

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			diagAbortRef.current?.abort();
		};
	}, []);

	const fetchDiagnostics = useCallback(() => {
		if (!mountedRef.current) return;
		diagAbortRef.current?.abort();
		const controller = new AbortController();
		diagAbortRef.current = controller;
		const lspUrl = `/api/lsp/diagnostics?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent(path)}`;
		void api<LspDiagnosticsResponse>(lspUrl, { signal: controller.signal })
			.then((res) => {
				if (controller.signal.aborted) return;
				setDiagnostics(Array.isArray(res.diagnostics) ? res.diagnostics : []);
			})
			.catch((reason: unknown) => {
				if (controller.signal.aborted) return;
				if (reason instanceof ApiError && reason.status === 404) {
					setDiagnostics([]);
					return;
				}
				setDiagnostics([]);
			});
	}, [workspaceId, path]);

	useEffect(() => {
		setDiagnostics([]);
		if (!visible) return;
		fetchDiagnostics();
		return () => {
			diagAbortRef.current?.abort();
		};
	}, [visible, fetchDiagnostics]);

	useEffect(() => {
		const view = editor.current;
		if (!view) return;
		view.dispatch({ effects: setLspDiagnostics.of(diagnostics) });
	}, [diagnostics]);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const onResize = () => setNarrowViewport(window.innerWidth <= 640);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);
	useEffect(() => {
		return subscribeDraft(key, (next) => {
			setDraft(next);
			setDirty(next.text !== next.saved);
			const view = editor.current;
			if (view && view.state.doc.toString() !== next.text)
				view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next.text } });
		});
	}, [key]);
	useEffect(() => {
		if (!visible) return;
		const controller = new AbortController();
		setError(undefined);
		const existing = getDraft(key);
		const unsaved = existing && existing.text !== existing.saved ? existing : undefined;
		// Keep an already-loaded clean draft visible while refreshing from disk, and always
		// re-sync React state after updateDraft (which skips listeners when content is unchanged).
		setDraft(existing);
		setDirty(!!unsaved);
		if (!unsaved)
			void api<{ text: string; revision: string }>(endpoint, { signal: controller.signal })
				.then(({ text, revision }) => {
					if (controller.signal.aborted) return;
					if (getDraft(key) !== existing) {
						const latest = getDraft(key);
						setDraft(latest);
						setDirty(!!latest && latest.text !== latest.saved);
						return;
					}
					const normalized = text.replace(/\r\n/g, "\n");
					const value: FileDraft = {
						text: normalized,
						saved: normalized,
						revision,
						newline: text.includes("\r\n") ? "\r\n" : "\n",
					};
					updateDraft(key, value);
					const synced = getDraft(key) ?? value;
					setDraft(synced);
					setDirty(synced.text !== synced.saved);
				})
				.catch((reason: unknown) => {
					if (!controller.signal.aborted) setError(errorMessage(reason));
				});
		return () => controller.abort();
	}, [endpoint, key, read, visible]);
	async function save() {
		const current = getDraft(key);
		if (!current || savingRef.current || current.text === current.saved) return;
		savingRef.current = true;
		setSaving(true);
		setError(undefined);
		try {
			const { revision } = await api<{ revision: string }>(endpoint, {
				method: "PUT",
				body: JSON.stringify({ revision: current.revision, text: current.text.replace(/\n/g, current.newline) }),
			});
			const latest = getDraft(key);
			if (latest) updateDraft(key, { ...latest, revision, saved: current.text });
			if (mountedRef.current) fetchDiagnostics();
		} catch (reason) {
			setError(errorMessage(reason));
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	}
	saveRef.current = () => {
		void save();
	};
	useEffect(() => {
		const current = getDraft(key);
		if (!visible || !draft || !current || !host.current) return;
		let disposed = false;
		const previous = suspended.current;
		const restored = previous?.key === key && previous.state.doc.toString() === current.text ? previous : undefined;
		const language = restored?.language ?? new Compartment();
		const wrapping = restored?.wrapping ?? new Compartment();
		const view = new EditorView({
			parent: host.current,
			state:
				restored?.state ??
				EditorState.create({
					doc: current.text,
					extensions: [
						basicSetup,
						highlight,
						language.of([]),
						wrapping.of(wordWrap ? EditorView.lineWrapping : []),
						lspDiagnosticsField,
						lspDecorationsField,
						lspDiagGutter,
						lspDiagTooltip,
						EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
						EditorView.contentAttributes.of({
							"aria-label": `${path} を編集`,
							"aria-multiline": "true",
							spellcheck: "false",
						}),
						Prec.highest(
							keymap.of([
								{
									key: "Mod-s",
									run: () => {
										saveRef.current();
										return true;
									},
								},
								{ key: "Tab", run: acceptCompletion },
								indentWithTab,
							]),
						),
						EditorView.updateListener.of((update) => {
							if (!update.docChanged) return;
							const prev = getDraft(key);
							if (!prev) return;
							const text = update.state.doc.toString();
							if (text !== prev.text) updateDraft(key, { ...prev, text });
						}),
					],
				}),
		});
		editor.current = view;
		wrappingCompartment.current = wrapping;
		suspended.current = undefined;
		view.dispatch({ effects: setLspDiagnostics.of(diagnostics) });
		if (restored) {
			view.dispatch({ effects: wrapping.reconfigure(wordWrap ? EditorView.lineWrapping : []) });
			view.requestMeasure({
				read: () => undefined,
				write: () => {
					view.scrollDOM.scrollTop = restored.top;
					view.scrollDOM.scrollLeft = restored.left;
				},
			});
		}
		const description = LanguageDescription.matchFilename(languages, path.split(/[\\/]/).at(-1) ?? path);
		if (description)
			void description
				.load()
				.then((support) => {
					if (!disposed) view.dispatch({ effects: language.reconfigure(support) });
				})
				.catch(() => {
					if (!disposed) setError("言語の読み込みに失敗しました。テキストは編集できます。");
				});
		return () => {
			disposed = true;
			suspended.current = {
				key,
				state: view.state,
				language,
				wrapping,
				top: view.scrollDOM.scrollTop,
				left: view.scrollDOM.scrollLeft,
			};
			editor.current = undefined;
			wrappingCompartment.current = undefined;
			view.destroy();
		};
	}, [key, path, !!draft, visible]);
	useEffect(() => {
		const view = editor.current;
		const wrapping = wrappingCompartment.current;
		if (!view || !wrapping) return;
		view.dispatch({ effects: wrapping.reconfigure(wordWrap ? EditorView.lineWrapping : []) });
	}, [wordWrap]);
	useEffect(() => {
		const view = editor.current;
		if (!line) {
			appliedLine.current = undefined;
			return;
		}
		if (!view || (appliedLine.current?.key === key && appliedLine.current.line === line)) return;
		appliedLine.current = { key, line };
		const position = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines)).from;
		view.dispatch({
			selection: { anchor: position },
			effects: EditorView.scrollIntoView(position, { y: "center" }),
		});
	}, [key, !!draft, line, visible]);

	const errorCount = diagnostics.filter((d) => d.severity === "error").length;
	const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

	return (
		<div className="file-editor">
			<div className="file-editor-toolbar">
				<button
					type="button"
					className="file-editor-wrap-toggle"
					aria-pressed={wordWrap}
					title={wordWrap ? "長い行の折り返しをオフにする" : "長い行を折り返して表示する"}
					onClick={() => setWrapPreference(!wordWrap)}
				>
					折り返し
				</button>
				{(errorCount > 0 || warningCount > 0) && (
					<span className="file-editor-diag-summary" aria-label={`エラー ${errorCount} 件、警告 ${warningCount} 件`}>
						{errorCount > 0 && <span className="file-editor-diag-badge is-error">エラー {errorCount}</span>}
						{warningCount > 0 && <span className="file-editor-diag-badge is-warning">警告 {warningCount}</span>}
					</span>
				)}
				<span role="status">{saving ? "保存中…" : !draft ? "読み込み中…" : dirty ? "未保存" : "保存済み"}</span>
				<button
					type="button"
					disabled={!draft || saving || !dirty}
					onClick={() => {
						void save();
					}}
				>
					保存
				</button>
				<button
					type="button"
					disabled={!draft || saving || !dirty}
					title="保存せずにファイルの内容を読み直す"
					onClick={() => {
						void (async () => {
							const discard = await appConfirm({
								title: "未保存の変更を破棄",
								message: "未保存の変更を破棄して、ファイルの内容を読み直しますか？",
								confirmLabel: "破棄して読み直す",
								tone: "danger",
							});
							if (!discard) return;
							discardDraft(key);
							setDraft(undefined);
							setDirty(false);
							setRead((value) => value + 1);
						})();
					}}
				>
					変更を破棄
				</button>
			</div>
			{error && (
				<p className="files-message error" role="alert">
					{error}
				</p>
			)}
			{draft && <div className="file-editor-body" ref={host} />}
		</div>
	);
}
