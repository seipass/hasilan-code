import { acceptCompletion, completeAnyWord } from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.ts";
import { usePreferenceState } from "../preferences.ts";
import { discardDraft, draftKey, type FileDraft, getDraft, isDraftDirty, setDraft as updateDraft, subscribeDraft } from "./file-drafts.ts";
import "./FileEditor.css";

// Syntax highlighting mapped directly to ri0n-dev/111-theme tokenColors (themes/111-theme.json).
const highlight = syntaxHighlighting(HighlightStyle.define([
	{ tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword, tags.moduleKeyword, tags.definitionKeyword], color: "var(--syntax-keyword, #c678dd)" },
	{ tag: [tags.string, tags.special(tags.string), tags.attributeValue], color: "var(--syntax-string, #98c379)" },
	{ tag: [tags.regexp, tags.escape, tags.operator, tags.compareOperator, tags.logicOperator, tags.arithmeticOperator, tags.bitwiseOperator, tags.definitionOperator, tags.updateOperator], color: "var(--syntax-property, #56b6c2)" },
	{ tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.variableName), tags.attributeName, tags.strong], color: "var(--syntax-number, #d19a66)" },
	{ tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.function(tags.variableName))], color: "var(--syntax-function, #61afef)" },
	{ tag: [tags.typeName, tags.className, tags.namespace, tags.self, tags.standard(tags.name), tags.labelName], color: "var(--syntax-type, #e5c07b)" },
	{ tag: [tags.variableName, tags.propertyName, tags.tagName, tags.heading, tags.meta, tags.processingInstruction], color: "var(--syntax-meta, #e06c75)" },
	{ tag: [tags.punctuation, tags.bracket, tags.separator, tags.angleBracket], color: "var(--syntax-punctuation, #bababa)" },
	{ tag: [tags.comment, tags.blockComment, tags.lineComment, tags.docComment], color: "var(--syntax-comment, #686868)", fontStyle: "italic" },
	{ tag: [tags.emphasis], color: "var(--syntax-keyword, #c678dd)", fontStyle: "italic" },
	{ tag: [tags.invalid], color: "var(--syntax-invalid, #f44747)", textDecoration: "underline" },
]));

export function FileEditor({ workspaceId, path, line, visible = true }: { workspaceId: string; path: string; line?: number; visible?: boolean }) {
	const key = draftKey(workspaceId, path);
	const [dirty, setDirty] = useState(() => isDraftDirty(key));
	const endpoint = `/api/workspaces/${encodeURIComponent(workspaceId)}/file-edit?path=${encodeURIComponent(path)}`;
	const [draft, setDraft] = useState(() => getDraft(key));
	const [error, setError] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [wrapPreference, setWrapPreference] = usePreferenceState<boolean | null>("pi-web-editor-wrap", null);
	const [narrowViewport, setNarrowViewport] = useState(() => typeof window !== "undefined" && window.innerWidth <= 640);
	const wordWrap = wrapPreference ?? narrowViewport;
	const host = useRef<HTMLDivElement>(null);
	const editor = useRef<EditorView | undefined>(undefined);
	const wrappingCompartment = useRef<Compartment | undefined>(undefined);
	const suspended = useRef<{ key: string; state: EditorState; language: Compartment; wrapping: Compartment; top: number; left: number } | undefined>(undefined);
	const appliedLine = useRef<{ key: string; line: number } | undefined>(undefined);
	const savingRef = useRef(false);
	const [read, setRead] = useState(0);
	const saveRef = useRef<() => void>(() => {});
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
			if (view && view.state.doc.toString() !== next.text) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next.text } });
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
		if (!unsaved) void api<{ text: string; revision: string }>(endpoint, { signal: controller.signal }).then(({ text, revision }) => {
			if (controller.signal.aborted) return;
			if (getDraft(key) !== existing) {
				const latest = getDraft(key);
				setDraft(latest);
				setDirty(!!latest && latest.text !== latest.saved);
				return;
			}
			const normalized = text.replace(/\r\n/g, "\n");
			const value: FileDraft = { text: normalized, saved: normalized, revision, newline: text.includes("\r\n") ? "\r\n" : "\n" };
			updateDraft(key, value);
			const synced = getDraft(key) ?? value;
			setDraft(synced);
			setDirty(synced.text !== synced.saved);
		}).catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
		return () => controller.abort();
	}, [endpoint, key, read, visible]);
	async function save() {
		const current = getDraft(key);
		if (!current || savingRef.current || current.text === current.saved) return;
		savingRef.current = true; setSaving(true); setError(undefined);
		try {
			const { revision } = await api<{ revision: string }>(endpoint, { method: "PUT", body: JSON.stringify({ revision: current.revision, text: current.text.replace(/\n/g, current.newline) }) });
			const latest = getDraft(key);
			if (latest) updateDraft(key, { ...latest, revision, saved: current.text });
		} catch (reason) { setError(errorMessage(reason)); }
		finally { savingRef.current = false; setSaving(false); }
	}
	saveRef.current = () => { void save(); };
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
			state: restored?.state ?? EditorState.create({ doc: current.text, extensions: [
				basicSetup,
				highlight,
				language.of([]),
				wrapping.of(wordWrap ? EditorView.lineWrapping : []),
				EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
				EditorView.contentAttributes.of({ "aria-label": `${path} を編集`, "aria-multiline": "true", spellcheck: "false" }),
				Prec.highest(keymap.of([{ key: "Mod-s", run: () => { saveRef.current(); return true; } }, { key: "Tab", run: acceptCompletion }, indentWithTab])),
				EditorView.updateListener.of((update) => {
					if (!update.docChanged) return;
					const previous = getDraft(key);
					if (!previous) return;
					const text = update.state.doc.toString();
					if (text !== previous.text) updateDraft(key, { ...previous, text });
				}),
			] }),
		});
		editor.current = view;
		wrappingCompartment.current = wrapping;
		suspended.current = undefined;
		if (restored) {
			view.dispatch({ effects: wrapping.reconfigure(wordWrap ? EditorView.lineWrapping : []) });
			view.requestMeasure({ read: () => undefined, write: () => { view.scrollDOM.scrollTop = restored.top; view.scrollDOM.scrollLeft = restored.left; } });
		}
		const description = LanguageDescription.matchFilename(languages, path.split(/[\\/]/).at(-1) ?? path);
		if (description) void description.load().then((support) => {
			if (!disposed) view.dispatch({ effects: language.reconfigure(support) });
		}).catch(() => { if (!disposed) setError("言語の読み込みに失敗しました。テキストは編集できます。"); });
		return () => {
			disposed = true;
			suspended.current = { key, state: view.state, language, wrapping, top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft };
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
		if (!line) { appliedLine.current = undefined; return; }
		if (!view || appliedLine.current?.key === key && appliedLine.current.line === line) return;
		appliedLine.current = { key, line };
		const position = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines)).from;
		view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: "center" }) });
	}, [key, !!draft, line, visible]);
	return <div className="file-editor">
		<div className="file-editor-toolbar"><button type="button" className="file-editor-wrap-toggle" aria-pressed={wordWrap} title={wordWrap ? "長い行の折り返しをオフにする" : "長い行を折り返して表示する"} onClick={() => setWrapPreference(!wordWrap)}>折り返し</button><span role="status">{saving ? "保存中…" : !draft ? "読み込み中…" : dirty ? "未保存" : "保存済み"}</span><button type="button" disabled={!draft || saving || !dirty} onClick={() => { void save(); }}>保存</button><button type="button" disabled={!draft || saving || !dirty} title="保存せずにファイルの内容を読み直す" onClick={() => {
			if (!window.confirm("未保存の変更を破棄して、ファイルの内容を読み直しますか？")) return;
			discardDraft(key); setDraft(undefined); setDirty(false); setRead((value) => value + 1);
		}}>変更を破棄</button></div>
		{error && <p className="files-message error" role="alert">{error}</p>}
		{draft && <div className="file-editor-body" ref={host} />}
	</div>;
}
