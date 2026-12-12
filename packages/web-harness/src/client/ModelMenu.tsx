import type { ThinkingLevel } from "@hasilan-code/pi-agent-core";
import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AcpConfigOption, getExternalRuntimeLabel } from "../shared/external-agents.ts";
import { errorMessage } from "./api.ts";
import { Icon } from "./Icon.tsx";
import { MobileSheet, useMobileLayout } from "./MobileSheet.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { Select } from "./Select.tsx";
import type { Model, ModelCatalog } from "./types.ts";
import "./ModelMenu.css";

const EFFORT_LABELS: Record<ThinkingLevel, string> = {
	off: "オフ", minimal: "最小", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大",
};

export function ModelMenu({
	catalog,
	value,
	thinkingLevel,
	thinkingLevels,
	serviceTier,
	externalConfigOptions,
	onChange,
	onThinkingChange,
	onServiceTierChange,
	onConfigOptionChange,
	onSettings,
	onClose,
	disabled,
}: {
	catalog?: ModelCatalog;
	value?: Model;
	thinkingLevel?: ThinkingLevel;
	thinkingLevels?: readonly ThinkingLevel[];
	serviceTier?: string | null;
	externalConfigOptions?: readonly AcpConfigOption[];
	onChange: (selection: Model) => Promise<void>;
	onThinkingChange: (level: ThinkingLevel) => Promise<void>;
	onServiceTierChange?: (tier: string | null) => Promise<void>;
	onConfigOptionChange?: (configId: string, value: string | boolean) => Promise<void>;
	onSettings: () => void;
	onClose: () => void;
	disabled: boolean;
}) {
	const mobile = useMobileLayout();
	const available = useMemo(() => {
		if (!catalog) return undefined;
		const configured = new Set(catalog.providers.filter((entry) => entry.configured === true).map((entry) => entry.id));
		return { providers: catalog.providers.filter((entry) => configured.has(entry.id)), models: catalog.models.filter((model) => configured.has(model.provider)) };
	}, [catalog]);
	const selectedModel = available?.models.find((model) => model.provider === value?.provider && model.id === value.id);
	const selectedProvider = available?.providers.find((provider) => provider.id === (selectedModel?.provider ?? value?.provider));
	const selectedProviderName = selectedProvider?.name;
	const selectedRuntimeBadge = getExternalRuntimeLabel(selectedModel?.runtime ?? selectedProvider?.runtime);
	const levels: ThinkingLevel[] = thinkingLevels?.length
		? [...thinkingLevels]
		: (selectedModel?.thinkingLevels ?? ["off"]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [showModels, setShowModels] = useState(!value);
	const [preview, setPreview] = useState<ThinkingLevel>();
	const [dragProgress, setDragProgress] = useState<number>();
	const pointer = useRef<{ id: number; startX: number; left: number; travel: number } | undefined>(undefined);
	const thumb = useRef<HTMLDivElement>(null);
	const heading = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const currentLevel = preview ?? thinkingLevel ?? (selectedModel && levels.length === 1 ? levels[0] : undefined);
	const effortIndex = Math.max(0, levels.findIndex((level) => level === currentLevel));
	// The projection update can arrive after the PATCH response; keep the optimistic level until the
	// session reports it so the slider does not snap back to the previous level in between.
	useEffect(() => {
		if (preview !== undefined && thinkingLevel === preview) setPreview(undefined);
	}, [preview, thinkingLevel]);
	useLayoutEffect(() => {
		if (mobile) return;
		const anchor = document.querySelector<HTMLButtonElement>(".model-trigger");
		const element = menu.current;
		if (!anchor || !element) return;
		function position() {
			const bounds = anchor!.getBoundingClientRect();
			const width = Math.min(336, window.innerWidth - 24);
			const spaceAbove = Math.max(0, bounds.top - 48);
			const spaceBelow = Math.max(0, window.innerHeight - bounds.bottom - 36);
			const openBelow = spaceAbove < 340 && spaceBelow > spaceAbove;
			Object.assign(element!.style, {
				position: "fixed",
				width: `${width}px`,
				left: `${Math.max(12, Math.min(bounds.left, window.innerWidth - width - 12))}px`,
				top: openBelow ? `${bounds.bottom + 8}px` : "auto",
				bottom: openBelow ? "auto" : `${window.innerHeight - bounds.top + 8}px`,
				maxHeight: `${Math.min(460, openBelow ? spaceBelow : spaceAbove)}px`,
				transformOrigin: openBelow ? "top left" : "bottom left",
			});
		}
		position();
		const observer = new ResizeObserver(position);
		observer.observe(anchor);
		const column = anchor.closest(".chat-column");
		if (column) observer.observe(column);
		const composer = anchor.closest(".composer");
		if (composer) observer.observe(composer);
		window.addEventListener("resize", position);
		window.addEventListener("scroll", position, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", position);
			window.removeEventListener("scroll", position, true);
		};
	}, [mobile]);
	const requestClose = () => {
		if (!busy) onClose();
	};
	useEffect(() => {
		if (mobile) return;
		const outside = (event: PointerEvent) => {
			if (!busy && event.target instanceof Element && !menu.current?.contains(event.target) && !event.target.closest(".model-trigger")) requestClose();
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [mobile, busy, onClose]);
	useEffect(() => {
		if (!showModels && !mobile) heading.current?.focus({ preventScroll: true });
	}, [mobile, showModels]);

	function selectView(models: boolean) {
		setShowModels(models);
		setError(undefined);
	}

	async function choose(selection: Model) {
		if (busy || disabled) return;
		if (value?.provider === selection.provider && value.id === selection.id) { selectView(false); return; }
		setBusy(true); setError(undefined);
		try { await onChange(selection); setPreview(undefined); selectView(false); }
		catch (reason) { setError(errorMessage(reason)); }
		finally { setBusy(false); }
	}

	async function commitEffort(level: ThinkingLevel) {
		if (busy || disabled || level === thinkingLevel) { setPreview(undefined); return; }
		setPreview(level);
		setBusy(true); setError(undefined);
		try { await onThinkingChange(level); }
		catch (reason) { setError(errorMessage(reason)); setPreview(undefined); }
		finally { setBusy(false); }
	}

	async function commitServiceTier(tier: string | null) {
		if (!onServiceTierChange || busy || disabled) return;
		const currentTier = serviceTier !== undefined ? serviceTier : (selectedModel?.defaultServiceTier ?? null);
		if (tier === currentTier) return;
		setBusy(true); setError(undefined);
		try { await onServiceTierChange(tier); }
		catch (reason) { setError(errorMessage(reason)); }
		finally { setBusy(false); }
	}

	async function commitConfigOption(configId: string, nextValue: string | boolean) {
		if (!onConfigOptionChange || busy || disabled) return;
		setBusy(true); setError(undefined);
		try { await onConfigOptionChange(configId, nextValue); }
		catch (reason) { setError(errorMessage(reason)); }
		finally { setBusy(false); }
	}

	const serviceTiers = selectedModel?.serviceTiers ?? [];
	const hasExplicitDefaultTier = serviceTiers.some((tier) => tier.id === "default" || tier.id === "standard");
	const currentServiceTier = serviceTier !== undefined ? serviceTier : (selectedModel?.defaultServiceTier ?? null);

	const content = <>
		{showModels ? <div className="model-menu-list-view">
			<header className="model-menu-list-header">
				{value ? <button type="button" className="model-menu-back" aria-label="モデル選択、推論レベルに戻る" disabled={busy} onClick={() => selectView(false)}><Icon name="chevronLeft" size="inline" /><span>モデルを選択</span></button> : <span className="model-menu-list-title"><Icon name="sparkles" size="inline" /><span>モデルを選択</span></span>}
				{available && available.models.length > 0 && <span className="model-menu-count">{available.models.length}件</span>}
			</header>
			<section className="model-menu-models" aria-label="モデル選択">
				{available && available.models.length === 0 ? <div className="model-menu-empty-state">
					<span className="model-menu-empty-icon" aria-hidden="true"><Icon name="sparkles" size="control" /></span>
					<strong>接続済みのモデルがありません</strong>
					<p>プロバイダーの認証を設定するとモデルを選べます。</p>
					<button type="button" className="model-settings-link" onClick={onSettings}>設定でモデルを接続</button>
				</div> : <ModelPicker catalog={available} value={value} onChange={(selection) => { void choose(selection); }} disabled={busy || disabled} autoFocus={!mobile} compact />}
			</section>
			{available && available.models.length > 0 && (
				<footer className="model-menu-list-footer">
					<button type="button" className="model-menu-settings-btn" onClick={onSettings}>
						<Icon name="settings" size="inline" />
						<span>モデル・外部エージェント設定</span>
					</button>
				</footer>
			)}
		</div> : <div className="model-menu-effort-view">
			<button ref={heading} type="button" className="model-menu-current" aria-label="モデル一覧を開く" disabled={busy || disabled} onClick={() => selectView(true)}>
				<span className="model-menu-current-icon" aria-hidden="true"><Icon name="sparkles" size="inline" /></span>
				<span className="model-menu-current-copy">
					{(selectedProviderName || selectedRuntimeBadge) && (
						<span className="model-menu-provider-row">
							{selectedProviderName && <span className="model-menu-provider-label">{selectedProviderName}</span>}
							{selectedRuntimeBadge && <span className="model-runtime-badge">{selectedRuntimeBadge}</span>}
						</span>
					)}
					<span className="model-menu-current-name">{selectedModel?.name ?? value?.name ?? value?.id ?? "モデルを選択"}</span>
				</span>
				<span className="model-menu-switch-hint" aria-hidden="true"><span>変更</span><Icon name="chevronRight" size="inline" /></span>
			</button>
			{(selectedModel || value) && levels.length > 1 && <div className="model-effort-section">
				<div className="model-effort-header">
					<span className="model-effort-title"><Icon name="brain" size="inline" />推論レベル</span>
					<span className="model-menu-effort-pill">{currentLevel ? EFFORT_LABELS[currentLevel] : "自動"}</span>
				</div>
				<div className="model-effort-control" data-dragging={dragProgress !== undefined} style={{ "--effort-progress": dragProgress ?? effortIndex / (levels.length - 1) } as CSSProperties}>
					<div className="model-effort-track" aria-hidden="true"><div className="model-effort-fill" /><div className="model-effort-ticks">{levels.map((level, index) => <span key={level} data-filled={index <= effortIndex} />)}</div></div>
					<div ref={thumb} className="model-effort-thumb" aria-hidden="true" />
					<input type="range" className="model-effort-slider" aria-label="推論レベル" aria-valuetext={currentLevel ? EFFORT_LABELS[currentLevel] : "自動"} min={0} max={levels.length - 1} step={1} value={effortIndex} disabled={disabled} aria-disabled={busy || undefined}
						onPointerDown={(event) => {
							if (event.button !== 0 || busy || pointer.current) { event.preventDefault(); return; }
							const bounds = event.currentTarget.getBoundingClientRect();
							const thumbWidth = thumb.current?.offsetWidth ?? 0;
							pointer.current = { id: event.pointerId, startX: event.clientX, left: bounds.left + thumbWidth / 2, travel: Math.max(1, bounds.width - thumbWidth) };
							event.currentTarget.setPointerCapture(event.pointerId);
						}}
						onPointerMove={(event) => {
							const active = pointer.current;
							if (active?.id !== event.pointerId || (dragProgress === undefined && Math.abs(event.clientX - active.startX) < 3)) return;
							setDragProgress(Math.max(0, Math.min(1, (event.clientX - active.left) / active.travel)));
						}}
						onPointerUp={(event) => {
							if (pointer.current?.id !== event.pointerId) return;
							pointer.current = undefined;
							setDragProgress(undefined);
							void commitEffort(levels[event.currentTarget.valueAsNumber]);
						}}
						onLostPointerCapture={(event) => {
							if (pointer.current?.id !== event.pointerId) return;
							pointer.current = undefined;
							setDragProgress(undefined);
							setPreview(undefined);
						}}
						onChange={(event) => {
							if (busy) return;
							const level = levels[event.currentTarget.valueAsNumber];
							if (pointer.current) setPreview(level);
							else void commitEffort(level);
						}} />
				</div>
				<div className="model-effort-labels" role="group" aria-label="推論レベルの選択">
					{levels.map((level) => <button key={level} type="button" className="model-effort-step" data-active={level === currentLevel || undefined} disabled={busy || disabled} onClick={() => { void commitEffort(level); }}>{EFFORT_LABELS[level]}</button>)}
				</div>
			</div>}
			{selectedModel && serviceTiers.length > 0 && onServiceTierChange && (
				<div className="model-extra-section">
					<div className="model-effort-header">
						<span className="model-effort-title">サービスティア</span>
						<span className="model-menu-effort-pill">
							{currentServiceTier
								? (serviceTiers.find((t) => t.id === currentServiceTier)?.name ?? currentServiceTier)
								: "標準"}
						</span>
					</div>
					<div className="model-tier-pills" role="group" aria-label="サービスティアの選択">
						{!hasExplicitDefaultTier && (
							<button
								type="button"
								className="model-effort-step"
								data-active={currentServiceTier === null || undefined}
								disabled={busy || disabled}
								onClick={() => { void commitServiceTier(null); }}
							>
								標準
							</button>
						)}
						{serviceTiers.map((tier) => (
							<button
								key={tier.id}
								type="button"
								className="model-effort-step"
								title={tier.description}
								data-active={tier.id === currentServiceTier || undefined}
								disabled={busy || disabled}
								onClick={() => { void commitServiceTier(tier.id); }}
							>
								{tier.name}
							</button>
						))}
					</div>
				</div>
			)}
			{externalConfigOptions && externalConfigOptions.length > 0 && onConfigOptionChange && (
				<div className="model-extra-section" aria-label="ACP オプション">
					<div className="model-effort-header">
						<span className="model-effort-title">セッション設定</span>
					</div>
					<div className="model-config-options">
						{externalConfigOptions.map((opt) =>
							opt.type === "boolean" ? (
								<label key={opt.id} className="model-config-toggle" title={opt.description}>
									<span>{opt.name}</span>
									<input
										type="checkbox"
										checked={Boolean(opt.currentValue)}
										disabled={busy || disabled}
										onChange={(event) => {
											void commitConfigOption(opt.id, event.currentTarget.checked);
										}}
									/>
								</label>
							) : opt.options && opt.options.length > 0 ? (
								<div key={opt.id} className="model-config-select-row" title={opt.description}>
									<span className="model-config-label">{opt.name}</span>
									<Select
										aria-label={opt.name}
										value={String(opt.currentValue)}
										disabled={busy || disabled}
										onChange={(nextVal) => {
											void commitConfigOption(opt.id, nextVal);
										}}
									>
										{opt.options.map((choice) => (
											<option key={choice.value} value={choice.value}>
												{choice.name}
											</option>
										))}
									</Select>
								</div>
							) : null,
						)}
					</div>
				</div>
			)}
		</div>}
		{disabled && <p className="fine-print">実行が終わるとモデルを変更できます。</p>}
		{error && <p className="composer-error" role="alert">{error}</p>}
	</>;
	if (mobile) return <MobileSheet open side="bottom" title="モデル・Thinking" busy={busy} onClose={requestClose}><div className="mobile-model-menu" aria-busy={busy}>{content}</div></MobileSheet>;
	return <div ref={menu} className="composer-popover model-popover" role="dialog" aria-label="モデル・Thinking" aria-busy={busy} onKeyDown={(event) => {
		if (event.key !== "Escape") return;
		event.preventDefault(); event.stopPropagation();
		if (!busy) {
			if (showModels && value) selectView(false);
			else { requestClose(); document.querySelector<HTMLButtonElement>(".model-trigger")?.focus(); }
		}
	}}>
		{content}
	</div>;
}
