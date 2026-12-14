import { useState } from "react";
import { WEB_SEARCH_ID } from "../../../shared/plugin-profile.ts";
import { api, command } from "../../api.ts";
import { Select } from "../../Select.tsx";
import type { Settings } from "../../types.ts";
import type { PluginSettingsTabContext } from "../registry.tsx";

const SEARCH_KEY_PROVIDERS = [
	{ id: "brave", label: "Brave" },
	{ id: "tavily", label: "Tavily" },
	{ id: "exa", label: "Exa" },
	{ id: "firecrawl", label: "Firecrawl" },
] as const;
const SEARCH_PROVIDERS = [...SEARCH_KEY_PROVIDERS, { id: "rustxng", label: "RustXNG" }] as const;
type SearchProviderId = Settings["search"]["defaultProvider"];
type SearchKeyProviderId = (typeof SEARCH_KEY_PROVIDERS)[number]["id"];

export function SearchSettingsTab({ context }: { context: PluginSettingsTabContext }) {
	const { busy, settings, savedSettings, setSettings, setSavedSettings, perform } = context;
	const [searchKeys, setSearchKeys] = useState<Record<SearchKeyProviderId, string>>({
		brave: "",
		tavily: "",
		exa: "",
		firecrawl: "",
	});
	if (!settings) return null;

	const searchChanged =
		settings.search.defaultProvider !== savedSettings?.search.defaultProvider ||
		(settings.search.defaultProvider === "rustxng" && settings.search.rustxngUrl !== savedSettings?.search.rustxngUrl);

	return (
		<>
			<h3>Web 検索</h3>
			<p className="settings-state">
				現在の既定: {SEARCH_PROVIDERS.find((provider) => provider.id === savedSettings?.search.defaultProvider)?.label} ·{" "}
				{savedSettings?.search.defaultProvider === "rustxng"
					? "APIキー不要"
					: settings.search.configured[savedSettings?.search.defaultProvider ?? "brave"]
						? "キー設定済み"
						: "キー未設定"}
			</p>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (!searchChanged || !perform) return;
					const provider = settings.search.defaultProvider;
					void perform(
						async () => {
							const saved = await command<Settings["search"]>(
								`/api/plugin-config/${WEB_SEARCH_ID}`,
								{
									defaultProvider: provider,
									...(provider === "rustxng" ? { rustxngUrl: settings.search.rustxngUrl } : {}),
								},
								"PATCH",
							);
							setSettings?.((current) => current && { ...current, search: saved });
							setSavedSettings?.((current) => current && { ...current, search: saved });
						},
						"既定の検索サービスを保存しました。",
						"既定の検索サービスを保存できませんでした。",
					);
				}}
			>
				<fieldset disabled={busy} className="settings-section">
					<legend>既定の検索サービス</legend>
					<label>
						プロバイダー
						<Select
							value={settings.search.defaultProvider}
							onChange={(value) => {
								setSettings?.({ ...settings, search: { ...settings.search, defaultProvider: value as SearchProviderId } });
								context.clearNotice?.();
							}}
						>
							{SEARCH_PROVIDERS.map((provider) => (
								<option key={provider.id} value={provider.id}>
									{provider.label}
								</option>
							))}
						</Select>
					</label>
					{settings.search.defaultProvider === "rustxng" && (
						<>
							<label>
								RustXNGの接続先URL
								<input
									type="url"
									required
									maxLength={2048}
									value={settings.search.rustxngUrl}
									onChange={(event) => {
										setSettings?.({ ...settings, search: { ...settings.search, rustxngUrl: event.target.value } });
										context.clearNotice?.();
									}}
								/>
							</label>
							<p className="fine-print">RustXNGは別途インストールして起動してください。APIキーは不要です。</p>
							<p className="settings-next-action">
								RustXNGは複数の検索サイトに並列アクセスします。利用状況によっては、RustXNGを動かすサーバーのIPアドレスが検索サイトから一時的または長期にブロックされる可能性があります。
							</p>
						</>
					)}
					<div className="settings-form-footer">
						<p className="settings-inline-status" role="status">
							{searchChanged ? "変更は未保存です。" : "変更なし"}{" "}
							{settings.search.defaultProvider === "rustxng"
								? "APIキー不要"
								: settings.search.configured[settings.search.defaultProvider]
									? "キー設定済み"
									: "検索するには下でキーを保存してください。"}
						</p>
						<div className="settings-actions">
							<button type="submit" disabled={!searchChanged}>
								既定の検索サービスを保存
							</button>
						</div>
					</div>
				</fieldset>
			</form>
			<fieldset disabled={busy} className="settings-section">
				<legend>検索 API キー（サーバーに保存）</legend>
				{SEARCH_KEY_PROVIDERS.map(({ id: provider, label }) => (
					<div className="credential-row" key={provider}>
						<label>
							{label} ·{" "}
							{searchKeys[provider].trim()
								? "新しいキーは未保存"
								: settings.search.configured[provider]
									? "保存済み"
									: "キー未設定"}
							<input
								type="password"
								autoComplete="new-password"
								spellCheck={false}
								value={searchKeys[provider]}
								placeholder="新しい API キー"
								onChange={(event) => {
									setSearchKeys({ ...searchKeys, [provider]: event.target.value });
									context.clearNotice?.();
								}}
							/>
						</label>
						<button
							type="button"
							disabled={!searchKeys[provider].trim()}
							onClick={() => {
								const key = searchKeys[provider];
								if (!perform) return;
								void perform(
									async () => {
										await command(`/api/plugins/${WEB_SEARCH_ID}/credentials/${provider}`, { key }, "PUT");
										setSearchKeys((keys) => ({ ...keys, [provider]: "" }));
										setSettings?.(
											(current) =>
												current && {
													...current,
													search: { ...current.search, configured: { ...current.search.configured, [provider]: true } },
												},
										);
									},
									`${label} のキーをサーバーに保存しました。`,
									`${label} のキーを保存できませんでした。`,
								);
							}}
						>
							キーを保存
						</button>
						<button
							type="button"
							disabled={!settings.search.configured[provider]}
							onClick={() => {
								if (!perform) return;
								void perform(
									async () => {
										await api(`/api/plugins/${WEB_SEARCH_ID}/credentials/${provider}`, { method: "DELETE" });
										setSettings?.(
											(current) =>
												current && {
													...current,
													search: { ...current.search, configured: { ...current.search.configured, [provider]: false } },
												},
										);
									},
									`${label} の保存済みキーを削除しました。`,
									`${label} の保存済みキーを削除できませんでした。`,
								);
							}}
						>
							キーを削除
						</button>
					</div>
				))}
			</fieldset>
		</>
	);
}
