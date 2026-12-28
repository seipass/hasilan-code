import { useEffect, useId, useRef, useState } from "react";
import {
	DEFAULT_MINIMAL_TOOLS,
	type HarnessMode,
	MINIMAL_TOOL_CATALOG,
	normalizeMinimalTools,
	sameMinimalTools,
} from "../shared/harness-mode.ts";
import { Icon } from "./Icon.tsx";
import type { PluginHarnessModeContribution } from "./plugins/registry.tsx";
import "./HarnessModeControl.css";

function summarizeTools(tools: readonly string[]): string {
	if (tools.length === 0) return "ツールなし";
	if (tools.length === 1) return tools[0];
	return `${tools[0]} +${tools.length - 1}`;
}

export function HarnessModeControl({
	mode,
	minimalTools,
	extraModes = [],
	isExternal,
	disabled = false,
	savingTools = false,
	onChangeMode,
	onChangeMinimalTools,
}: {
	mode: HarnessMode;
	minimalTools: readonly string[];
	extraModes?: readonly PluginHarnessModeContribution[];
	isExternal: boolean;
	disabled?: boolean;
	savingTools?: boolean;
	onChangeMode: (mode: HarnessMode) => void;
	onChangeMinimalTools: (tools: string[]) => void;
}) {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const popoverId = useId();
	const normalized = normalizeMinimalTools(minimalTools);
	const selectedSet = new Set(normalized);
	const isDefault = sameMinimalTools(normalized, DEFAULT_MINIMAL_TOOLS);

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.stopPropagation();
				setOpen(false);
			}
		};
		const onClosePopovers = () => setOpen(false);
		window.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("hasilan:close-popovers", onClosePopovers);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("hasilan:close-popovers", onClosePopovers);
		};
	}, [open]);

	useEffect(() => {
		if (mode !== "minimal" || isExternal) setOpen(false);
	}, [mode, isExternal]);

	if (isExternal) {
		return (
			<span className="composer-env-pill is-location" title="外部エージェントで実行">
				<Icon name="external" size="inline" className="composer-env-icon" />
				<span>外部エージェント</span>
			</span>
		);
	}

	function toggleTool(toolId: string) {
		const next = selectedSet.has(toolId)
			? normalized.filter((id) => id !== toolId)
			: normalizeMinimalTools([...normalized, toolId]);
		onChangeMinimalTools(next);
	}

	return (
		<div ref={rootRef} className="harness-mode-control" data-mode={mode}>
			<div className="harness-mode-segment" role="group" aria-label="ハーネスモード">
				<button
					type="button"
					className={`harness-mode-option${mode === "standard" ? " is-active" : ""}`}
					aria-pressed={mode === "standard"}
					disabled={disabled}
					title="Standard: 通常のフル機能ハーネス（全ツール・チーム・計画機能あり）"
					onClick={() => onChangeMode("standard")}
				>
					Standard
				</button>
				<button
					type="button"
					className={`harness-mode-option${mode === "minimal" ? " is-active" : ""}`}
					aria-pressed={mode === "minimal"}
					disabled={disabled}
					title="Minimal: 軽量プロンプト＋許可したツールのみ使用"
					onClick={() => onChangeMode("minimal")}
				>
					Minimal
				</button>
				{extraModes.map((extra) => (
					<button
						key={extra.id}
						type="button"
						className={`harness-mode-option${mode === extra.id ? " is-active" : ""}`}
						aria-pressed={mode === extra.id}
						disabled={disabled}
						title={extra.title ?? extra.label}
						onClick={() => onChangeMode(extra.id)}
					>
						{extra.label}
					</button>
				))}
			</div>
			{mode === "minimal" && (
				<button
					type="button"
					className="harness-mode-tools-trigger"
					aria-haspopup="dialog"
					aria-expanded={open}
					aria-controls={popoverId}
					disabled={disabled}
					title={`Minimal モードで許可するツールを設定（現在: ${normalized.length ? normalized.join(", ") : "なし"}）`}
					onClick={() => setOpen((value) => !value)}
				>
					<Icon name="settings" size="inline" className="composer-env-icon" />
					<code>{summarizeTools(normalized)}</code>
				</button>
			)}
			{open && mode === "minimal" && (
				<div id={popoverId} className="harness-mode-popover" role="dialog" aria-label="Minimal モードの許可ツール">
					<div className="harness-mode-popover-header">
						<div className="harness-mode-popover-title">
							<strong>Minimal 許可ツール</strong>
							<span>{savingTools ? "保存中…" : `${normalized.length} 件選択中`}</span>
						</div>
						<button
							type="button"
							className="harness-mode-reset"
							disabled={savingTools || isDefault}
							onClick={() => onChangeMinimalTools([...DEFAULT_MINIMAL_TOOLS])}
						>
							既定 (bash)
						</button>
					</div>
					<div className="harness-mode-tool-list">
						{MINIMAL_TOOL_CATALOG.map((tool) => {
							const checked = selectedSet.has(tool.id);
							return (
								<label key={tool.id} className="harness-mode-tool-row">
									<input
										type="checkbox"
										checked={checked}
										disabled={savingTools}
										onChange={() => toggleTool(tool.id)}
									/>
									<span className="harness-mode-tool-copy">
										<code>{tool.label}</code>
										<span>{tool.description}</span>
									</span>
								</label>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);
}
