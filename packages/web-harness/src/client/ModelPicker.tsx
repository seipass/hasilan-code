import { useEffect, useId, useMemo, useRef, useState } from "react";
import { type ExternalRuntimeKind, getExternalRuntimeLabel, parseAcpProviderId } from "../shared/external-agents.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { Presence, useContentMotion } from "./Motion.tsx";
import { Select } from "./Select.tsx";
import type { ModelCatalog } from "./types.ts";
import "./ModelGroups.css";

export interface ModelPickerProps {
	catalog?: ModelCatalog;
	value?: { provider: string; id: string };
	onChange: (selection: { provider: string; id: string }) => void;
	disabled?: boolean;
	autoFocus?: boolean;
	compact?: boolean;
}

type DockFilter = "all" | "codex-app-server" | `provider:${string}`;

function AcpProviderDockIcon({ name, iconUrl }: { name: string; iconUrl?: string }) {
	const [failed, setFailed] = useState(!iconUrl);
	useEffect(() => {
		if (!iconUrl) {
			setFailed(true);
			return;
		}
		let cancelled = false;
		setFailed(false);
		const probe = new Image();
		probe.onerror = () => {
			if (!cancelled) setFailed(true);
		};
		probe.src = iconUrl;
		return () => {
			cancelled = true;
		};
	}, [iconUrl]);
	if (iconUrl && !failed) {
		return (
			<span
				className="model-dock-acp-mask"
				aria-hidden="true"
				style={{
					WebkitMaskImage: `url("${iconUrl}")`,
					maskImage: `url("${iconUrl}")`,
				}}
			/>
		);
	}
	return (
		<span className="model-dock-acp-fallback" aria-hidden="true">
			{name.trim().slice(0, 1).toUpperCase() || "A"}
		</span>
	);
}

const PAGE_SIZE = 20;

function runtimeCategoryOf(runtime: ExternalRuntimeKind | "native" | undefined): "builtin" | ExternalRuntimeKind {
	if (runtime === "codex-app-server" || runtime === "acp") return runtime;
	return "builtin";
}

function runtimeSortRank(runtime: ExternalRuntimeKind | "native" | undefined): number {
	if (runtime === "acp") return 1;
	if (runtime === "codex-app-server") return 2;
	return 0;
}

function formatCompactContextWindow(tokens: number | undefined): string | undefined {
	if (!tokens || !Number.isFinite(tokens) || tokens < 1_000) return undefined;
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
	}
	return `${Math.round(tokens / 1_000)}K`;
}

export function ModelPicker({
	catalog,
	value,
	onChange,
	disabled = false,
	autoFocus = false,
	compact = false,
}: ModelPickerProps) {
	const labelId = useId();
	const providerId = useId();
	const searchId = useId();
	const resultsId = useId();
	const search = useRef<HTMLInputElement>(null);
	const results = useRef<HTMLUListElement>(null);
	const [provider, setProvider] = useState("");
	const [dockFilter, setDockFilter] = useState<DockFilter>("all");
	const [query, setQuery] = useState("");
	const [connectedOnly, setConnectedOnly] = useState(false);
	const [cursor, setCursor] = useState(0);
	const [collapsedProviders, setCollapsedProviders] = useState<Set<string>>(() => new Set());
	const singleProvider = catalog?.providers.length === 1 ? catalog.providers[0].id : "";

	useEffect(() => {
		setProvider(singleProvider);
	}, [singleProvider]);

	useEffect(() => {
		if (autoFocus && !disabled) search.current?.focus({ preventScroll: true });
	}, [autoFocus, disabled, catalog]);

	const indexedModels = useMemo(() => {
		const providers = new Map(catalog?.providers.map((entry) => [entry.id, entry]));
		return (catalog?.models ?? [])
			.map((model) => {
				const providerEntry = providers.get(model.provider);
				const providerName = providerEntry?.name ?? model.provider;
				const runtime = model.runtime ?? providerEntry?.runtime;
				const runtimeLabel = getExternalRuntimeLabel(runtime) ?? "API";
				const runtimeKeywords =
					runtime === "codex-app-server"
						? "codex codex-app-server app server"
						: runtime === "acp"
							? "acp agent"
							: "api builtin";
				return {
					...model,
					searchText:
						`${model.name ?? ""} ${model.id} ${model.provider} ${providerName} ${runtimeLabel} ${runtimeKeywords}`.toLocaleLowerCase(),
					providerName,
					configured: providerEntry?.configured,
					authRequired: providerEntry?.authRequired === true,
					runtime,
					runtimeCategory: runtimeCategoryOf(runtime),
				};
			})
			.sort((a, b) => {
				const selectedDiff = compact
					? 0
					: Number(value?.provider === b.provider && value.id === b.id) -
						Number(value?.provider === a.provider && value.id === a.id);
				if (selectedDiff) return selectedDiff;
				const configuredDiff = compact ? 0 : Number(b.configured === true) - Number(a.configured === true);
				if (configuredDiff) return configuredDiff;
				const runtimeDiff = runtimeSortRank(a.runtime) - runtimeSortRank(b.runtime);
				if (runtimeDiff) return runtimeDiff;
				const providerDiff = a.provider.localeCompare(b.provider);
				if (providerDiff) return providerDiff;
				const defaultDiff = Number(b.isDefault === true) - Number(a.isDefault === true);
				if (defaultDiff) return defaultDiff;
				if (a.runtime === "codex-app-server") return 0;
				return (a.name ?? a.id).localeCompare(b.name ?? b.id);
			});
	}, [catalog, compact, value?.provider, value?.id]);

	const dockItems = useMemo(() => {
		const providerMeta = new Map(catalog?.providers.map((entry) => [entry.id, entry]));
		let hasCodex = false;
		const acpProviders = new Map<string, { name: string; iconUrl?: string }>();
		for (const model of indexedModels) {
			if (model.runtimeCategory === "codex-app-server") {
				hasCodex = true;
			} else if (model.runtimeCategory === "acp" && !acpProviders.has(model.provider)) {
				const entry = providerMeta.get(model.provider);
				const acpId = parseAcpProviderId(model.provider);
				acpProviders.set(model.provider, {
					name: entry?.name ?? model.providerName,
					iconUrl: entry?.iconUrl ?? (acpId ? `/api/external-agents/acp/icon/${encodeURIComponent(acpId)}` : undefined),
				});
			}
		}
		if (!hasCodex && acpProviders.size === 0) return [];
		const items: Array<
			| { id: DockFilter; label: string; kind: "icon"; icon: IconName }
			| { id: DockFilter; label: string; kind: "acp"; iconUrl?: string }
		> = [{ id: "all", label: "すべて", kind: "icon", icon: "grid" }];
		if (hasCodex) items.push({ id: "codex-app-server", label: "Codex", kind: "icon", icon: "codex" });
		for (const [providerIdKey, info] of acpProviders) {
			items.push({
				id: `provider:${providerIdKey}`,
				label: info.name,
				kind: "acp",
				iconUrl: info.iconUrl,
			});
		}
		return items;
	}, [catalog?.providers, indexedModels]);

	useEffect(() => {
		if (dockFilter !== "all" && !dockItems.some((item) => item.id === dockFilter)) {
			setDockFilter("all");
		}
	}, [dockFilter, dockItems]);

	const filteredModels = useMemo(() => {
		const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
		return indexedModels.filter((model) => {
			if (dockFilter === "codex-app-server" && model.runtimeCategory !== "codex-app-server") return false;
			if (dockFilter.startsWith("provider:") && model.provider !== dockFilter.slice("provider:".length)) return false;
			if (provider && model.provider !== provider) return false;
			if (connectedOnly && model.configured !== true) return false;
			return terms.every((term) => model.searchText.includes(term));
		});
	}, [indexedModels, dockFilter, provider, query, connectedOnly]);

	const matches = useMemo(
		() => (compact ? filteredModels.filter((model) => !collapsedProviders.has(model.provider)) : filteredModels),
		[compact, filteredModels, collapsedProviders],
	);
	const matchIndices = useMemo(
		() => new Map(matches.map((model, index) => [`${model.provider}/${model.id}`, index])),
		[matches],
	);
	const groups = useMemo(() => {
		const result = new Map<string, typeof filteredModels>();
		for (const model of filteredModels) {
			const group = result.get(model.provider) ?? [];
			group.push(model);
			result.set(model.provider, group);
		}
		return [...result.entries()];
	}, [filteredModels]);

	useEffect(() => {
		const selected =
			compact && !query
				? matches.findIndex((model) => model.provider === value?.provider && model.id === value.id)
				: -1;
		setCursor(Math.max(0, selected));
	}, [matches, compact, query, value?.provider, value?.id]);

	const lastPage = Math.max(0, Math.ceil(matches.length / PAGE_SIZE) - 1);
	const activeIndex = Math.min(cursor, Math.max(0, matches.length - 1));
	const currentPage = Math.floor(activeIndex / PAGE_SIZE);
	const visible = useMemo(
		() => matches.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE),
		[matches, currentPage],
	);
	useContentMotion(results, compact ? matches : visible);

	useEffect(() => {
		const list = results.current;
		const option = document.getElementById(`${resultsId}-${activeIndex}`);
		if (!list || !option) return;
		const listBounds = list.getBoundingClientRect();
		const optionBounds = option.getBoundingClientRect();
		if (optionBounds.top < listBounds.top) list.scrollTop += optionBounds.top - listBounds.top;
		else if (optionBounds.bottom > listBounds.bottom) list.scrollTop += optionBounds.bottom - listBounds.bottom;
	}, [activeIndex, resultsId, matches]);

	const showCompactSearch = compact && (catalog?.models.length ?? 0) > 4;
	useEffect(() => {
		if (!compact || !autoFocus || disabled || showCompactSearch || !catalog) return;
		const selected = matches.findIndex((model) => model.provider === value?.provider && model.id === value.id);
		setCursor(Math.max(selected, 0));
		document.getElementById(`${resultsId}-${Math.max(selected, 0)}`)?.focus({ preventScroll: true });
	}, [compact, autoFocus, disabled, showCompactSearch, catalog, resultsId, value?.provider, value?.id]);

	const renderRuntimeDock = () =>
		dockItems.length > 0 ? (
			<div className="model-runtime-dock" role="tablist" aria-label="プロバイダーで絞り込み">
				{dockItems.map((item) => (
					<Tooltip key={item.id} label={item.label} placement="top">
						<button
							type="button"
							role="tab"
							className="model-runtime-dock-btn"
							aria-label={item.label}
							aria-selected={dockFilter === item.id}
							disabled={disabled}
							onClick={() => {
								setDockFilter((current) => (item.id === "all" || current === item.id ? "all" : item.id));
								setCollapsedProviders(new Set());
							}}
						>
							{item.kind === "icon" ? (
								<Icon name={item.icon} size="inline" />
							) : (
								<AcpProviderDockIcon name={item.label} iconUrl={item.iconUrl} />
							)}
						</button>
					</Tooltip>
				))}
			</div>
		) : null;

	if (compact)
		return (
			<div
				className="model-picker model-picker-compact"
				role="group"
				aria-label="モデル一覧"
				onKeyDown={(event) => {
					if (
						event.target instanceof HTMLInputElement ||
						!matches.length ||
						(event.key !== "ArrowDown" && event.key !== "ArrowUp")
					)
						return;
					event.preventDefault();
					const next = (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
					setCursor(next);
					document.getElementById(`${resultsId}-${next}`)?.focus({ preventScroll: true });
				}}
			>
				{showCompactSearch && (
					<div className="model-compact-search">
						<label htmlFor={searchId} className="sr-only">
							モデルを検索
						</label>
						<Icon name="search" size="inline" className="model-compact-search-icon" />
						<input
							ref={search}
							id={searchId}
							type="search"
							role="combobox"
							disabled={disabled}
							aria-autocomplete="list"
							aria-expanded={matches.length > 0}
							aria-controls={resultsId}
							aria-activedescendant={matches.length ? `${resultsId}-${activeIndex}` : undefined}
							autoComplete="off"
							placeholder="モデル・Codex・ACP を検索…"
							value={query}
							onChange={(event) => {
								setQuery(event.target.value);
								if (event.target.value) setCollapsedProviders(new Set());
							}}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								if (event.key === "Escape" && query) {
									event.preventDefault();
									event.stopPropagation();
									setQuery("");
								} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
									event.preventDefault();
									setCursor(
										Math.max(0, Math.min(matches.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1))),
									);
								} else if (event.key === "Enter" && matches[activeIndex]) {
									event.preventDefault();
									onChange({ provider: matches[activeIndex].provider, id: matches[activeIndex].id });
								}
							}}
						/>
						{query && (
							<button
								type="button"
								className="model-compact-search-clear"
								aria-label="検索をクリア"
								onClick={() => {
									setQuery("");
									search.current?.focus({ preventScroll: true });
								}}
							>
								×
							</button>
						)}
					</div>
				)}
				{!catalog ? (
					<p role="status">モデル一覧を読み込み中…</p>
				) : (
					<>
						{filteredModels.length === 0 && (
							<p role="status">
								{catalog.models.length === 0 ? "利用できるモデルがありません。" : "一致するモデルはありません。"}
							</p>
						)}
						<ul ref={results} id={resultsId} className="model-picker-results" role="listbox" aria-label="モデル">
							{groups.map(([groupProviderId, models]) => {
								const runtime = models[0].runtime;
								const runtimeBadge = getExternalRuntimeLabel(runtime);
								const expanded = !collapsedProviders.has(groupProviderId);
								return (
									<li role="presentation" key={groupProviderId}>
										<button
											type="button"
											className="model-group-heading"
											disabled={disabled}
											aria-expanded={expanded}
											onClick={() =>
												setCollapsedProviders((current) => {
													const next = new Set(current);
													if (next.has(groupProviderId)) next.delete(groupProviderId);
													else next.add(groupProviderId);
													return next;
												})
											}
										>
											<Icon name="chevronRight" size="inline" className="model-group-chevron" />
											<span className="model-group-name">{models[0].providerName}</span>
											{models[0].authRequired && <span className="model-group-auth-hint">要認証</span>}
											{runtimeBadge && <span className="model-runtime-badge">{runtimeBadge}</span>}
											<span className="model-group-count">{models.length}</span>
										</button>
										{expanded &&
											models.map((model) => {
												const index = matchIndices.get(`${model.provider}/${model.id}`) ?? 0;
												const selected = value?.provider === model.provider && value.id === model.id;
												const supportsThinking = (model.thinkingLevels?.length ?? 0) > 1;
												const ctxLabel = formatCompactContextWindow(model.contextWindow);
												return (
													<button
														key={`${model.provider}/${model.id}`}
														id={`${resultsId}-${index}`}
														type="button"
														role="option"
														className="model-picker-option"
														disabled={disabled}
														aria-selected={selected}
														data-highlighted={activeIndex === index}
														onClick={() => onChange({ provider: model.provider, id: model.id })}
													>
														<span className="model-option-name">{model.name ?? model.id}</span>
														<span className="model-option-meta">
															{model.isDefault && <span className="model-option-default-tag">既定</span>}
															{ctxLabel && <span className="model-option-ctx">{ctxLabel}</span>}
															{supportsThinking && (
																<Icon
																	name="brain"
																	size="inline"
																	className="model-option-thinking-icon"
																	aria-hidden="true"
																/>
															)}
															{selected && (
																<span className="model-selected-mark motion-label" aria-label="選択中">
																	<Icon name="check" size="inline" />
																</span>
															)}
														</span>
													</button>
												);
											})}
									</li>
								);
							})}
						</ul>
					</>
				)}
				{renderRuntimeDock()}
			</div>
		);

	return (
		<fieldset className="model-picker" disabled={disabled} aria-labelledby={labelId}>
			<legend id={labelId} className={autoFocus ? "sr-only" : undefined}>
				モデルを選択
			</legend>
			<div className="model-picker-filters">
				{catalog && catalog.providers.length > 1 && (
					<label htmlFor={providerId}>
						プロバイダー
						<Select id={providerId} value={provider} onChange={(nextValue) => setProvider(nextValue)}>
							<option value="">すべてのプロバイダー</option>
							{catalog.providers.map((entry) => (
								<option key={entry.id} value={entry.id}>
									{entry.name}
									{entry.configured === true ? " · 設定済み" : entry.configured === false ? " · 未接続" : ""}
								</option>
							))}
						</Select>
					</label>
				)}
				<label htmlFor={searchId}>
					モデルを検索
					<input
						ref={search}
						id={searchId}
						type="search"
						role="combobox"
						aria-autocomplete="list"
						aria-expanded={!!catalog && matches.length > 0}
						aria-controls={resultsId}
						aria-activedescendant={matches.length ? `${resultsId}-${activeIndex}` : undefined}
						autoComplete="off"
						placeholder="名前・モデルID・Codex・ACP で絞り込む"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape" && query) {
								event.preventDefault();
								event.stopPropagation();
								setQuery("");
								return;
							}
							if (event.nativeEvent.isComposing) return;
							if (event.key === "ArrowDown" || event.key === "ArrowUp") {
								event.preventDefault();
								setCursor(
									Math.max(0, Math.min(matches.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1))),
								);
							} else if (event.key === "Enter") {
								event.preventDefault();
								if (!disabled && matches[activeIndex])
									onChange({ provider: matches[activeIndex].provider, id: matches[activeIndex].id });
							}
						}}
					/>
				</label>
			</div>
			{catalog && (
				<div className="model-picker-toolbar">
					<label>
						<input
							type="checkbox"
							checked={connectedOnly}
							onChange={(event) => setConnectedOnly(event.target.checked)}
						/>
						接続済みのみ
					</label>
					<span role="status">
						{matches.length === 0
							? "該当するモデルはありません"
							: `${matches.length} 件${lastPage > 0 ? ` · ${currentPage + 1} / ${lastPage + 1} ページ` : ""}`}
					</span>
				</div>
			)}
			{!catalog ? (
				<p role="status">モデル一覧を読み込み中…</p>
			) : (
				<>
					<ul ref={results} id={resultsId} className="model-picker-results" role="listbox" aria-label="モデル">
						{visible.map((model, offset) => {
							const index = currentPage * PAGE_SIZE + offset;
							const runtimeBadge = getExternalRuntimeLabel(model.runtime);
							return (
								<li role="presentation" key={`${model.provider}/${model.id}`}>
									<button
										id={`${resultsId}-${index}`}
										type="button"
										role="option"
										className="model-picker-option"
										aria-selected={value?.provider === model.provider && value.id === model.id}
										data-highlighted={activeIndex === index}
										onMouseMove={() => setCursor(index)}
										onClick={() => onChange({ provider: model.provider, id: model.id })}
									>
										<strong>
											{model.name ?? model.id}
											{runtimeBadge && <span className="model-runtime-badge">{runtimeBadge}</span>}
											{value?.provider === model.provider && value.id === model.id && (
												<span className="model-selected-mark">選択中</span>
											)}
										</strong>
										<span>
											{model.provider} / {model.id}
										</span>
										{model.configured === false && <span className="model-needs-connection">接続が必要</span>}
									</button>
								</li>
							);
						})}
					</ul>
					<Presence show={matches.length === 0}>
						<div className="model-picker-empty">
							<p>{connectedOnly ? "接続済みのモデルに一致しません。" : "検索語やプロバイダーを変えてください。"}</p>
							<button
								type="button"
								onClick={() => {
									setQuery("");
									setProvider(singleProvider);
									setDockFilter("all");
									setConnectedOnly(false);
									search.current?.focus();
								}}
							>
								絞り込みを解除
							</button>
						</div>
					</Presence>
					{lastPage > 0 && (
						<div className="model-picker-pagination" aria-label="モデル一覧のページ">
							<button
								type="button"
								disabled={disabled || currentPage === 0}
								onClick={() => setCursor((currentPage - 1) * PAGE_SIZE)}
							>
								前の20件
							</button>
							<span>
								{currentPage + 1} / {lastPage + 1}
							</span>
							<button
								type="button"
								disabled={disabled || currentPage === lastPage}
								onClick={() => setCursor((currentPage + 1) * PAGE_SIZE)}
							>
								次の20件
							</button>
						</div>
					)}
				</>
			)}
			{renderRuntimeDock()}
			<p className="fine-print">
				↑ ↓ で移動 · Enter で選択 · Esc で検索語を消去。接続が必要なモデルは選択後に認証できます。
			</p>
		</fieldset>
	);
}
