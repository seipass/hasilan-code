import { type CSSProperties, useEffect, useId, useState } from "react";
import { Check } from "typebox/value";
import { standardTheme } from "../shared/plugin-profile.ts";
import { type Appearance, appearanceSchema } from "../shared/ui-preferences.ts";
import { usePreferenceState } from "./preferences.ts";
import "./FontAppearance.css";

const FONT_KEY = "pi-web-ui-font";
const APPEARANCE_KEY = "pi-web-appearance";
const DEFAULT_FONT = "system-ui";
export const CURSOR_UI_FONT_STACK =
	'-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, Ubuntu, "Droid Sans", sans-serif';
export const CURSOR_CODE_FONT_STACK =
	'ui-monospace, "SF Mono", SFMono-Regular, "JetBrains Mono", "UDEV Gothic", Menlo, Monaco, Consolas, "Ubuntu Mono", "Liberation Mono", "DejaVu Sans Mono", "Courier New", monospace';
const DEFAULT_APPEARANCE: Appearance = {
	mode: "dark",
	dark: standardTheme.dark,
	light: standardTheme.light,
	codeTheme: "auto",
	contentFont: "",
	codeFont: "",
	uiSize: 13,
	codeSize: 13,
	translucentSidebar: false,
};

const GENERIC_FAMILIES = new Set([
	"system-ui",
	"sans-serif",
	"serif",
	"monospace",
	"ui-sans-serif",
	"ui-serif",
	"ui-monospace",
	"ui-rounded",
	"cursive",
	"fantasy",
	"emoji",
	"math",
	"fangsong",
	"inherit",
]);

const UI_PRESETS = [
	{ value: DEFAULT_FONT, label: "Cursor 標準" },
	{ value: "Gen Interface JP", label: "Gen Interface JP" },
	{ value: "Yu Gothic UI", label: "Yu Gothic UI" },
	{ value: "Inter", label: "Inter" },
	{ value: "Noto Sans JP", label: "Noto Sans JP" },
	{ value: "BIZ UDPGothic", label: "BIZ UDPGothic" },
	{ value: "Hiragino Sans", label: "Hiragino Sans" },
	{ value: "Meiryo", label: "Meiryo" },
	{ value: "Segoe UI", label: "Segoe UI" },
];

const CONTENT_PRESETS = [
	{ value: "", label: "画面と同じ" },
	{ value: "Gen Interface JP", label: "Gen Interface JP" },
	{ value: "Noto Sans JP", label: "Noto Sans JP" },
	{ value: "Noto Serif JP", label: "Noto Serif JP" },
	{ value: "BIZ UDPMincho", label: "BIZ UDPMincho" },
	{ value: "Georgia", label: "Georgia" },
	{ value: "Inter", label: "Inter" },
];

const CODE_PRESETS = [
	{ value: "", label: "Cursor 標準" },
	{ value: "JetBrains Mono, UDEV Gothic", label: "JetBrains + UDEV" },
	{ value: "SF Mono", label: "SF Mono" },
	{ value: "JetBrains Mono", label: "JetBrains Mono" },
	{ value: "UDEV Gothic", label: "UDEV Gothic" },
	{ value: "Cascadia Code", label: "Cascadia Code" },
	{ value: "Fira Code", label: "Fira Code" },
	{ value: "HackGen", label: "HackGen" },
	{ value: "Consolas", label: "Consolas" },
	{ value: "monospace", label: "monospace" },
];

function readAppearance(raw: string | null): Appearance {
	try {
		const value: unknown = JSON.parse(raw ?? "null");
		return Check(appearanceSchema, value) ? (value as Appearance) : DEFAULT_APPEARANCE;
	} catch {
		return DEFAULT_APPEARANCE;
	}
}

/** Formats a single font name or comma-separated CSS font stack safely. */
export function formatFontStack(value: string, fallback: string): string {
	const parts = value
		.split(",")
		.map((part) => part.trim().replace(/^["']+|["']+$/g, "").trim())
		.filter(Boolean)
		.map((part) => (GENERIC_FAMILIES.has(part.toLowerCase()) ? part.toLowerCase() : JSON.stringify(part)));
	if (!parts.length) return fallback;
	return `${parts.join(", ")}, ${fallback}`;
}

interface LocalFontData {
	family: string;
}

declare global {
	interface Window {
		queryLocalFonts?: () => Promise<LocalFontData[]>;
	}
}

/** Mounted independently of settings so saved fonts also apply on startup and remote sync. */
export function ApplicationFont() {
	const [font] = usePreferenceState(FONT_KEY, DEFAULT_FONT);
	useEffect(() => {
		const trimmed = font.trim();
		document.documentElement.style.fontFamily =
			!trimmed || trimmed === DEFAULT_FONT
				? CURSOR_UI_FONT_STACK
				: formatFontStack(trimmed, CURSOR_UI_FONT_STACK);
		return () => {
			document.documentElement.style.removeProperty("font-family");
		};
	}, [font]);
	return null;
}

export function FontAppearance() {
	const listId = useId();
	const [font, setFont] = usePreferenceState(FONT_KEY, DEFAULT_FONT);
	const [appearance, setAppearance] = usePreferenceState(APPEARANCE_KEY, DEFAULT_APPEARANCE, readAppearance);
	const [localFonts, setLocalFonts] = useState<string[]>([]);
	const [loadingFonts, setLoadingFonts] = useState(false);
	const [fontNotice, setFontNotice] = useState("");
	const updateAppearance = (patch: Partial<Appearance>) => setAppearance((old) => ({ ...old, ...patch }));
	const canQueryLocal = typeof window !== "undefined" && typeof window.queryLocalFonts === "function";

	async function loadLocalFonts() {
		if (!window.queryLocalFonts || loadingFonts) return;
		setLoadingFonts(true);
		setFontNotice("");
		try {
			const entries = await window.queryLocalFonts();
			const families = [...new Set(entries.map((entry) => entry.family.trim()).filter(Boolean))].sort((a, b) =>
				a.localeCompare(b),
			);
			setLocalFonts(families);
			setFontNotice(`${families.length} 件のシステムフォントを候補に追加しました。`);
		} catch {
			setFontNotice("システムフォントの一覧を取得できませんでした。フォント名を直接入力してください。");
		} finally {
			setLoadingFonts(false);
		}
	}

	function resetFonts() {
		setFont(DEFAULT_FONT);
		updateAppearance({ contentFont: "", codeFont: "", uiSize: 13, codeSize: 13 });
		setFontNotice("フォント設定を標準に戻しました。");
	}

	const uiSuggestions = [...new Set([...UI_PRESETS.map((entry) => entry.value), ...localFonts])];
	const codeSuggestions = [...new Set([...CODE_PRESETS.map((entry) => entry.value).filter(Boolean), ...localFonts])];

	return (
		<section id="appearance-font" className="appearance-card font-appearance">
			<div className="appearance-card-header">
				<div>
					<h3>フォント</h3>
					<p className="appearance-card-desc">UI・本文・コードの書体と文字サイズ（変更は即座に反映されます）</p>
				</div>
				<div className="appearance-card-actions">
					{canQueryLocal && (
						<button type="button" className="appearance-ghost-btn" disabled={loadingFonts} onClick={() => { void loadLocalFonts(); }}>
							{loadingFonts ? "読み込み中…" : "端末のフォントを取得"}
						</button>
					)}
					<button type="button" className="appearance-ghost-btn" onClick={resetFonts}>
						標準に戻す
					</button>
				</div>
			</div>

			<div className="font-preview" aria-label="フォントのプレビュー">
				<p className="font-preview-ui">画面 UI: 「設定」やボタンの見え方・等幅数字 0123456789</p>
				<p className="font-preview-content">本文: TypeScriptで和欧混植や「約物」の詰まり具合を確認できます。The quick brown fox jumps over the lazy dog.</p>
				<pre className="font-preview-code"><code>const greeting = "こんにちは 0O1lI != === -&gt;";</code></pre>
			</div>

			<div className="font-size-grid">
				<label className="font-size-control">
					<span className="font-size-label">
						<span>画面の文字サイズ</span>
						<output>{appearance.uiSize}px</output>
					</span>
					<div className="font-size-row">
						<input
							type="range"
							min="11"
							max="20"
							aria-label="画面の文字サイズスライダー"
							value={appearance.uiSize}
							style={{ "--font-range-progress": `${((appearance.uiSize - 11) / 9) * 100}%` } as CSSProperties}
							onChange={(event) => updateAppearance({ uiSize: Number(event.currentTarget.value) })}
						/>
						<input
							type="number"
							min="11"
							max="20"
							aria-label="画面の文字サイズ"
							value={appearance.uiSize}
							onChange={(event) => {
								const value = event.currentTarget.valueAsNumber;
								if (Number.isInteger(value) && value >= 11 && value <= 20) updateAppearance({ uiSize: value });
							}}
						/>
					</div>
				</label>
				<label className="font-size-control">
					<span className="font-size-label">
						<span>コード・端末の文字サイズ</span>
						<output>{appearance.codeSize}px</output>
					</span>
					<div className="font-size-row">
						<input
							type="range"
							min="10"
							max="24"
							aria-label="コードの文字サイズスライダー"
							value={appearance.codeSize}
							style={{ "--font-range-progress": `${((appearance.codeSize - 10) / 14) * 100}%` } as CSSProperties}
							onChange={(event) => updateAppearance({ codeSize: Number(event.currentTarget.value) })}
						/>
						<input
							type="number"
							min="10"
							max="24"
							aria-label="コードの文字サイズ"
							value={appearance.codeSize}
							onChange={(event) => {
								const value = event.currentTarget.valueAsNumber;
								if (Number.isInteger(value) && value >= 10 && value <= 24) updateAppearance({ codeSize: value });
							}}
						/>
					</div>
				</label>
			</div>

			<div className="font-field">
				<label>
					画面のフォント
					<input
						aria-label="画面のフォント"
						list={`${listId}-ui`}
						maxLength={200}
						value={font}
						placeholder="例: Inter, Noto Sans JP, sans-serif"
						onChange={(event) => setFont(event.currentTarget.value)}
					/>
				</label>
				<datalist id={`${listId}-ui`}>
					{uiSuggestions.map((family) => (
						<option key={family} value={family} />
					))}
				</datalist>
				<div className="font-presets" role="group" aria-label="画面のフォント候補">
					{UI_PRESETS.map((preset) => (
						<button
							type="button"
							key={preset.value}
							aria-pressed={font.trim() === preset.value}
							onClick={() => setFont(preset.value)}
						>
							{preset.label}
						</button>
					))}
				</div>
			</div>

			<div className="font-field">
				<label>
					本文のフォント
					<input
						aria-label="本文のフォント"
						list={`${listId}-ui`}
						maxLength={200}
						value={appearance.contentFont}
						placeholder="空欄なら画面のフォントを使用"
						onChange={(event) => updateAppearance({ contentFont: event.currentTarget.value })}
					/>
				</label>
				<div className="font-presets" role="group" aria-label="本文のフォント候補">
					{CONTENT_PRESETS.map((preset) => (
						<button
							type="button"
							key={preset.value || "inherit"}
							aria-pressed={appearance.contentFont.trim() === preset.value}
							onClick={() => updateAppearance({ contentFont: preset.value })}
						>
							{preset.label}
						</button>
					))}
				</div>
			</div>

			<div className="font-field">
				<label>
					コード・端末のフォント
					<input
						aria-label="コード・端末のフォント"
						list={`${listId}-code`}
						maxLength={200}
						value={appearance.codeFont}
						placeholder="例: JetBrains Mono, UDEV Gothic, monospace"
						onChange={(event) => updateAppearance({ codeFont: event.currentTarget.value })}
					/>
				</label>
				<datalist id={`${listId}-code`}>
					{codeSuggestions.map((family) => (
						<option key={family} value={family} />
					))}
				</datalist>
				<div className="font-presets" role="group" aria-label="コード・端末のフォント候補">
					{CODE_PRESETS.map((preset) => (
						<button
							type="button"
							key={preset.value || "default"}
							aria-pressed={appearance.codeFont.trim() === preset.value}
							onClick={() => updateAppearance({ codeFont: preset.value })}
						>
							{preset.label}
						</button>
					))}
				</div>
			</div>

			{fontNotice && <p className="appearance-status-msg" role="status">{fontNotice}</p>}
		</section>
	);
}
