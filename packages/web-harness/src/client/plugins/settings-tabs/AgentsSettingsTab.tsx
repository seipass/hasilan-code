import { AGENT_CATEGORIES, type AgentModels } from "../../../shared/agent-categories.ts";
import { isExternalRuntime } from "../../../shared/external-agents.ts";
import {
	DEFAULT_MINIMAL_TOOLS,
	MINIMAL_TOOL_CATALOG,
	normalizeMinimalTools,
	sameMinimalTools,
} from "../../../shared/harness-mode.ts";
import { encodeModelKey, parseModelKey } from "../../../shared/object-utils.ts";
import {
	JEV_COMPUTER_ID,
	NATIVE_PI_RUNTIME_ID,
	TEAM_TOOLS_ID,
	WORKSPACE_ROUTER_ID,
} from "../../../shared/plugin-profile.ts";
import { AgentModelSettings } from "../../AgentModelSettings.tsx";
import { command } from "../../api.ts";
import { Select } from "../../Select.tsx";
import type { Settings } from "../../types.ts";
import type { PluginSettingsTabContext } from "../registry.tsx";

function sameAgentModels(a: AgentModels | undefined, b: AgentModels | undefined): boolean {
	if (a === b) return true;
	for (const category of Object.keys(AGENT_CATEGORIES) as (keyof typeof AGENT_CATEGORIES)[]) {
		const left = a?.[category];
		const right = b?.[category];
		if (
			left?.provider !== right?.provider ||
			left?.id !== right?.id ||
			left?.thinkingLevel !== right?.thinkingLevel
		) {
			return false;
		}
	}
	return true;
}

export function AgentsSettingsTab({ context }: { context: PluginSettingsTabContext }) {
	const { busy, catalog, settings, savedSettings, setSettings, setSavedSettings, perform, hasPlugin } = context;
	if (!settings) return null;

	const checkPlugin = (id: string) => (hasPlugin ? hasPlugin(id) : true);
	const nativePiEnabled = checkPlugin(NATIVE_PI_RUNTIME_ID);
	const teamToolsEnabled = checkPlugin(TEAM_TOOLS_ID);
	const workspaceRouterEnabled = checkPlugin(WORKSPACE_ROUTER_ID);
	const jevComputerEnabled = checkPlugin(JEV_COMPUTER_ID);

	const nativeProviders = catalog?.providers.filter((provider) => !isExternalRuntime(provider.runtime)) ?? [];
	const teamsChanged =
		settings.teams.maxConcurrentAgents !== savedSettings?.teams.maxConcurrentAgents ||
		settings.teams.maxDepth !== savedSettings?.teams.maxDepth;
	const minimalToolsChanged = !sameMinimalTools(settings.minimalMode?.tools, savedSettings?.minimalMode?.tools);
	const selectedJev = settings.jev?.model;
	const jevProvider = catalog?.providers.find((provider) => provider.id === selectedJev?.provider);
	const jevProviders =
		catalog?.providers.filter((provider) => catalog.classifiers?.some((model) => model.provider === provider.id)) ?? [];
	const jevModels = catalog?.classifiers?.filter((model) => model.provider === selectedJev?.provider) ?? [];
	const jevChanged =
		selectedJev?.provider !== savedSettings?.jev?.model?.provider || selectedJev?.id !== savedSettings?.jev?.model?.id;
	const textModel = settings.jevComputer?.textModel;
	const textModelChanged =
		textModel?.provider !== savedSettings?.jevComputer?.textModel.provider ||
		textModel?.id !== savedSettings?.jevComputer?.textModel.id;

	return (
		<>
			{nativePiEnabled && (
				<>
					<h3>Minimal モード（ネイティブプロバイダー）</h3>
					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (busy || !minimalToolsChanged || !perform) return;
							const nextTools = normalizeMinimalTools(settings.minimalMode?.tools);
							void perform(
								async () => {
									const saved = await command<Settings["minimalMode"]>(
										`/api/plugin-config/${NATIVE_PI_RUNTIME_ID}`,
										{ tools: nextTools },
										"PATCH",
									);
									setSettings?.((current) => current && { ...current, minimalMode: saved });
									setSavedSettings?.((current) => current && { ...current, minimalMode: saved });
								},
								"Minimal モードの許可ツールを保存しました。",
								"Minimal モードの許可ツールを保存できませんでした。",
							);
						}}
					>
						<fieldset disabled={busy} className="settings-section">
							<legend>Minimal モードで許可するツール</legend>
							<p>
								ホーム画面でネイティブプロバイダーを Minimal モードに切り替えたときに AI が呼び出せるツールを選びます。既定は{" "}
								<code>bash</code> のみです。
							</p>
							<div className="harness-mode-tool-list">
								{MINIMAL_TOOL_CATALOG.map((tool) => {
									const currentTools = normalizeMinimalTools(settings.minimalMode?.tools);
									const checked = currentTools.includes(tool.id);
									return (
										<label key={tool.id} className="harness-mode-tool-row">
											<input
												type="checkbox"
												checked={checked}
												onChange={() => {
													const next = checked
														? currentTools.filter((id) => id !== tool.id)
														: normalizeMinimalTools([...currentTools, tool.id]);
													setSettings?.((current) => current && { ...current, minimalMode: { tools: next } });
													context.clearNotice?.();
												}}
											/>
											<span className="harness-mode-tool-copy">
												<code>{tool.label}</code>
												<span>{tool.description}</span>
											</span>
										</label>
									);
								})}
							</div>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">
									{minimalToolsChanged ? "未保存 · " : ""}
									{normalizeMinimalTools(settings.minimalMode?.tools).length} 件選択中
								</p>
								<div className="settings-actions">
									<button
										type="button"
										disabled={sameMinimalTools(settings.minimalMode?.tools, DEFAULT_MINIMAL_TOOLS)}
										onClick={() => {
											setSettings?.(
												(current) => current && { ...current, minimalMode: { tools: [...DEFAULT_MINIMAL_TOOLS] } },
											);
											context.clearNotice?.();
										}}
									>
										既定に戻す (bash)
									</button>
									<button type="submit" disabled={!minimalToolsChanged}>
										許可ツールを保存
									</button>
								</div>
							</div>
						</fieldset>
					</form>
				</>
			)}
			{teamToolsEnabled && (
				<>
					<h3>サブエージェント</h3>
					<AgentModelSettings
						models={settings.agentModels ?? {}}
						catalog={catalog}
						busy={busy}
						changed={!sameAgentModels(settings.agentModels, savedSettings?.agentModels)}
						onChange={(agentModels) => setSettings?.((current) => current && { ...current, agentModels })}
						onSave={() => {
							if (!perform) return;
							void perform(
								async () => {
									const saved = await command<{ agentModels?: AgentModels }>(
										`/api/plugin-config/${TEAM_TOOLS_ID}`,
										{ agentModels: settings.agentModels ?? {} },
										"PATCH",
									);
									setSettings?.((current) => current && { ...current, agentModels: saved.agentModels });
									setSavedSettings?.((current) => current && { ...current, agentModels: saved.agentModels });
								},
								"担当タスク別のモデルを保存しました。",
								"担当タスク別のモデルを保存できませんでした。",
							);
						}}
					/>
				</>
			)}
			{workspaceRouterEnabled && (
				<>
					<h3>判断モデル · ワークスペース・会話の自動選択</h3>
					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (busy || !jevChanged || !perform) return;
							void perform(
								async () => {
									const saved = await command<Settings["jev"]>(
										`/api/plugin-config/${WORKSPACE_ROUTER_ID}`,
										{ model: selectedJev ?? null },
										"PATCH",
									);
									setSettings?.((current) => current && { ...current, jev: saved });
									setSavedSettings?.((current) => current && { ...current, jev: saved });
								},
								"判断モデルの接続先を保存しました。",
								"判断モデルの接続先を保存できませんでした。",
							);
						}}
					>
						<fieldset disabled={busy} className="settings-section">
							<legend>判断モデルの接続先</legend>
							<p>
								ホームで Ctrl / Cmd + Shift + Enter を押すと、作業内容からワークスペースと新規・既存の会話を選びます。曖昧な場合は入力欄の下に候補を表示します。既存の会話は履歴とモデル設定を引き継いで続行します。
							</p>
							<div className="settings-field-grid">
								<label>
									判断モデルのプロバイダー
									<Select
										value={selectedJev?.provider ?? ""}
										onChange={(value) => {
											const provider = value;
											const first = catalog?.classifiers?.find((model) => model.provider === provider);
											setSettings?.(
												(current) =>
													current && {
														...current,
														jev: {
															configured: !!catalog?.providers.find((entry) => entry.id === provider)?.configured,
															...(first ? { model: { provider, id: first.id } } : {}),
														},
													},
											);
											context.clearNotice?.();
										}}
									>
										<option value="">選択してください</option>
										{selectedJev && !jevProviders.some((provider) => provider.id === selectedJev.provider) && (
											<option value={selectedJev.provider}>{selectedJev.provider}（利用不可）</option>
										)}
										{jevProviders.map((provider) => (
											<option key={provider.id} value={provider.id}>
												{provider.name} · {provider.configured ? "認証設定あり" : "未認証"}
											</option>
										))}
									</Select>
								</label>
								<label>
									判断モデル
									<Select
										value={selectedJev?.id ?? ""}
										disabled={!jevModels.length}
										onChange={(value) => {
											if (!selectedJev) return;
											setSettings?.({
												...settings,
												jev: {
													...settings.jev,
													configured: !!jevProvider?.configured,
													model: { provider: selectedJev.provider, id: value },
												},
											});
											context.clearNotice?.();
										}}
									>
										{!selectedJev && <option value="">プロバイダーを選択してください</option>}
										{selectedJev && !jevModels.some((model) => model.id === selectedJev.id) && (
											<option value={selectedJev.id}>{selectedJev.id}（利用不可）</option>
										)}
										{jevModels.map((model) => (
											<option key={model.id} value={model.id}>
												{model.name ?? model.id} · {model.id}
											</option>
										))}
									</Select>
								</label>
							</div>
							<p className="fine-print">「プロバイダー」で設定した認証を共用します。</p>
							<p className="fine-print">
								本文・添付の名前と種類・登録フォルダーの概要・会話タイトルと直近の依頼・結果の抜粋を選択した判断モデルに送信します。添付ファイル本体は送信しません。
							</p>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">
									{jevChanged ? "未保存 · " : ""}
									{selectedJev
										? jevProvider?.configured
											? "認証設定あり"
											: "プロバイダーの認証が必要です。"
										: "モデル未選択"}
								</p>
								<div className="settings-actions">
									{selectedJev && (
										<button
											type="button"
											onClick={() => {
												context.selectProvider?.(selectedJev.provider);
												context.setActiveTab?.("providers");
											}}
										>
											プロバイダーの認証設定
										</button>
									)}
									<button
										type="submit"
										disabled={!jevChanged || (!!selectedJev && !jevModels.some((model) => model.id === selectedJev.id))}
									>
										接続先を保存
									</button>
								</div>
							</div>
						</fieldset>
					</form>
				</>
			)}
			{jevComputerEnabled && (
				<>
					<h3>判断モデルによる Computer Use</h3>
					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (busy || !textModelChanged || !perform) return;
							void perform(
								async () => {
									const saved = await command<{ textModel?: Settings["translation"]["model"] }>(
										`/api/plugin-config/${JEV_COMPUTER_ID}`,
										{ textModel: textModel ?? null },
										"PATCH",
									);
									const nextJevComputer = saved.textModel ? { textModel: saved.textModel } : undefined;
									setSettings?.((current) => current && { ...current, jevComputer: nextJevComputer });
									setSavedSettings?.((current) => current && { ...current, jevComputer: nextJevComputer });
								},
								"文章生成モデルを保存しました。",
								"文章生成モデルを保存できませんでした。",
							);
						}}
					>
						<fieldset disabled={busy} className="settings-section">
							<legend>入力する文章の生成</legend>
							<p>
								判断モデルが操作を選び、文章を作る必要があるときだけこのモデルを使います。指定された文字はそのまま入力します。
							</p>
							<p className="fine-print">
								Computer Useでは画面や操作候補を選択した判断モデルの接続先に送信します。
							</p>
							<label>
								文章生成モデル
								<Select
									value={textModel ? encodeModelKey(textModel.provider, textModel.id) : ""}
									onChange={(value) => {
										const parsed = parseModelKey(value);
										const selected = parsed
											? catalog?.models.find((model) => model.provider === parsed.provider && model.id === parsed.id)
											: undefined;
										setSettings?.(
											(current) =>
												current && {
													...current,
													jevComputer: selected
														? { textModel: { provider: selected.provider, id: selected.id } }
														: undefined,
												},
										);
										context.clearNotice?.();
									}}
								>
									<option value="">選択してください</option>
									{textModel &&
										!catalog?.models.some(
											(model) => model.provider === textModel.provider && model.id === textModel.id,
										) && (
											<option value={encodeModelKey(textModel.provider, textModel.id)}>
												{textModel.provider} / {textModel.id}（利用不可）
											</option>
										)}
									{nativeProviders.map((provider) => {
										const models = catalog?.models.filter((model) => model.provider === provider.id) ?? [];
										return models.length ? (
											<optgroup key={provider.id} label={provider.name}>
												{models.map((model) => (
													<option
														key={`${model.provider}/${model.id}`}
														value={encodeModelKey(model.provider, model.id)}
													>
														{model.name ?? model.id}
													</option>
												))}
											</optgroup>
										) : null;
									})}
								</Select>
							</label>
							<div className="settings-form-footer">
								<p className="settings-inline-status">
									{textModelChanged ? "未保存 · " : ""}
									{textModel
										? catalog?.providers.find((provider) => provider.id === textModel.provider)?.configured
											? "認証設定あり"
											: "プロバイダーの認証が必要です。"
										: "文章生成モデル未選択"}
								</p>
								<div className="settings-actions">
									<button type="submit" disabled={!textModelChanged}>
										文章生成モデルを保存
									</button>
								</div>
							</div>
						</fieldset>
					</form>
				</>
			)}
			{teamToolsEnabled && (
				<>
					<h3>エージェントチーム</h3>
					<p className="settings-state">
						現在の設定: 同時実行 {savedSettings?.teams.maxConcurrentAgents} · 最大深さ {savedSettings?.teams.maxDepth}
					</p>
					<form
						onSubmit={(event) => {
							event.preventDefault();
							if (!teamsChanged || !perform) return;
							const teams = { ...settings.teams };
							void perform(
								async () => {
									await command(`/api/plugin-config/${TEAM_TOOLS_ID}`, teams, "PATCH");
									setSavedSettings?.((current) => current && { ...current, teams });
								},
								"エージェントチームの上限を保存しました。実行中のチームにも適用されます。",
								"エージェントチームの上限を保存できませんでした。",
							);
						}}
					>
						<fieldset disabled={busy} className="settings-section">
							<legend>実行の上限</legend>
							<div className="settings-field-grid">
								<label>
									チームごとの同時実行数
									<input
										type="number"
										min={1}
										max={32}
										step={1}
										required
										value={Number.isNaN(settings.teams.maxConcurrentAgents) ? "" : settings.teams.maxConcurrentAgents}
										onChange={(event) => {
											setSettings?.({
												...settings,
												teams: { ...settings.teams, maxConcurrentAgents: event.target.valueAsNumber },
											});
											context.clearNotice?.();
										}}
									/>
								</label>
								<label>
									子エージェントの最大深さ
									<input
										type="number"
										min={1}
										max={8}
										step={1}
										required
										value={Number.isNaN(settings.teams.maxDepth) ? "" : settings.teams.maxDepth}
										onChange={(event) => {
											setSettings?.({
												...settings,
												teams: { ...settings.teams, maxDepth: event.target.valueAsNumber },
											});
											context.clearNotice?.();
										}}
									/>
								</label>
							</div>
							<p className="fine-print">1–8。深さ 1 は直下の子まで、深さ 2 は孫まで。</p>
							<div className="settings-form-footer">
								<p className="settings-inline-status" role="status">
									{teamsChanged ? "変更は未保存です。" : "変更なし"}
								</p>
								<div className="settings-actions">
									<button
										type="submit"
										disabled={
											!teamsChanged ||
											!Number.isInteger(settings.teams.maxConcurrentAgents) ||
											settings.teams.maxConcurrentAgents < 1 ||
											settings.teams.maxConcurrentAgents > 32 ||
											!Number.isInteger(settings.teams.maxDepth) ||
											settings.teams.maxDepth < 1 ||
											settings.teams.maxDepth > 8
										}
									>
										エージェント設定を保存
									</button>
								</div>
							</div>
						</fieldset>
					</form>
				</>
			)}
		</>
	);
}
