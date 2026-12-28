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
import { Tooltip } from "./Tooltip.tsx";
import "./HarnessModeControl.css";

interface ModeOption {
	readonly id: HarnessMode;
	readonly label: string;
	readonly description: string;
	readonly tooltip: string;
}

const STANDARD_DESCRIPTION = "通常のフル機能ハーネス（全ツール・チーム・計画機能あり）";
const MINIMAL_DESCRIPTION = "軽量プロンプト＋許可したツールのみ使用";

function stripLabelPrefix(label: string, text: string): string {
	const prefix = `${label}: `;
	return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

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
	variant = "segment",
	onChangeMode,
	onChangeMinimalTools,
}: {
	mode: HarnessMode;
	minimalTools: readonly string[];
	extraModes?: readonly PluginHarnessModeContribution[];
	isExternal: boolean;
	disabled?: boolean;
	savingTools?: boolean;
	variant?: "segment" | "compact";
	onChangeMode: (mode: HarnessMode) => void;
	onChangeMinimalTools: (tools: string[]) => void;
}) {
	const [open, setOpen] = useState(false);
	const [toolsExpanded, setToolsExpanded] = useState(false);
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
		if (disabled || isExternal || (variant === "segment" && mode !== "minimal")) {
			setOpen(false);
		}
	}, [disabled, isExternal, variant, mode]);

	useEffect(() => {
		if (mode === "minimal") setToolsExpanded(true);
	}, [mode]);

	if (isExternal) {
		if (variant === "compact") return null;
		return (
			<span className="composer-env-pill is-location" title="外部エージェントで実行">
				<Icon name="external" size="inline" className="composer-env-icon" />
				<span>外部エージェント</span>
			</span>
		);
	}

	const options: ModeOption[] = [
		{
			id: "standard",
			label: "Standard",
			description: STANDARD_DESCRIPTION,
			tooltip: `Standard: ${STANDARD_DESCRIPTION}`,
		},
		{
			id: "minimal",
			label: "Minimal",
			description: MINIMAL_DESCRIPTION,
			tooltip: `Minimal: ${MINIMAL_DESCRIPTION}`,
		},
		...extraModes.map((extra) => {
			const rawTitle = extra.title ?? extra.label;
			return {
				id: extra.id,
				label: extra.label,
				description: stripLabelPrefix(extra.label, rawTitle),
				tooltip: rawTitle,
			};
		}),
	];

	function toggleTool(toolId: string) {
		const next = selectedSet.has(toolId)
			? normalized.filter((id) => id !== toolId)
			: normalizeMinimalTools([...normalized, toolId]);
		onChangeMinimalTools(next);
	}

	if (variant === "compact") {
		const activeOption = options.find((opt) => opt.id === mode) ?? options[0];
		const tooltipLabel = disabled ? "AI 実行中はモードを変更できません" : "ハーネスモードを変更";
		return (
			<div
				ref={rootRef}
				className="harness-mode-control is-compact"
				data-mode={mode}
				data-variant="compact"
			>
				<Tooltip label={tooltipLabel} placement="top">
					<button
						type="button"
						className={`composer-chip harness-mode-compact-trigger${open ? " is-open" : ""}`}
						aria-haspopup="menu"
						aria-expanded={open}
						aria-controls={popoverId}
						aria-label={`ハーネスモード: ${activeOption.label}${disabled ? "（実行中は変更不可）" : ""}`}
						title={tooltipLabel}
						disabled={disabled}
						onClick={() => {
							if (disabled) return;
							setOpen((value) => !value);
						}}
					>
						<span>{activeOption.label}</span>
						<Icon name="chevronDown" size="inline" className="harness-mode-compact-chevron" />
					</button>
				</Tooltip>
				{open && !disabled && (
					<div
						id={popoverId}
						className="harness-mode-popover is-compact-up"
						role="dialog"
						aria-label="ハーネスモードを選択"
					>
						<div className="harness-mode-menu" role="menu" aria-label="ハーネスモード一覧">
							{options.map((opt) => {
								const active = mode === opt.id;
								return (
									<button
										key={opt.id}
										type="button"
										role="menuitemradio"
										aria-checked={active}
										className={`harness-mode-menu-item${active ? " is-active" : ""}`}
										onClick={() => {
											onChangeMode(opt.id);
											if (opt.id === "minimal") {
												setToolsExpanded(true);
											} else {
												setOpen(false);
											}
										}}
									>
										<span className="harness-mode-menu-copy">
											<span className="harness-mode-menu-label">{opt.label}</span>
											<span className="harness-mode-menu-desc">{opt.description}</span>
										</span>
										<span className="harness-mode-menu-check" aria-hidden="true">
											{active && <Icon name="check" size="inline" />}
										</span>
									</button>
								);
							})}
						</div>
						{mode === "minimal" && (
							<div className="harness-mode-minimal-section">
								<div className="harness-mode-popover-header">
									<button
										type="button"
										className="harness-mode-minimal-toggle"
										aria-expanded={toolsExpanded}
										onClick={() => setToolsExpanded((value) => !value)}
									>
										<Icon name={toolsExpanded ? "chevronDown" : "chevronRight"} size="inline" />
										<span className="harness-mode-popover-title">
											<strong>Minimal 許可ツール</strong>
											<span>{savingTools ? "保存中…" : `${normalized.length} 件選択中`}</span>
										</span>
									</button>
									<button
										type="button"
										className="harness-mode-reset"
										disabled={savingTools || isDefault}
										onClick={() => onChangeMinimalTools([...DEFAULT_MINIMAL_TOOLS])}
									>
										既定 (bash)
									</button>
								</div>
								{toolsExpanded && (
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
								)}
							</div>
						)}
					</div>
				)}
			</div>
		);
	}

	return (
		<div ref={rootRef} className="harness-mode-control" data-mode={mode}>
			<div className="harness-mode-segment" role="group" aria-label="ハーネスモード">
				{options.map((opt) => (
					<button
						key={opt.id}
						type="button"
						className={`harness-mode-option${mode === opt.id ? " is-active" : ""}`}
						aria-pressed={mode === opt.id}
						disabled={disabled}
						title={opt.tooltip}
						onClick={() => onChangeMode(opt.id)}
					>
						{opt.label}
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
