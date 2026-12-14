import { useId, useState } from "react";
import { isExternalRuntime } from "../../../shared/external-agents.ts";
import { api, command } from "../../api.ts";
import { CustomProviderForm } from "../../CustomProviderForm.tsx";
import { Icon } from "../../Icon.tsx";
import { MotionSwap } from "../../MotionSwap.tsx";
import { OAuthLogin } from "../../OAuthLogin.tsx";
import type { ModelCatalog } from "../../types.ts";
import type { PluginSettingsTabContext } from "../registry.tsx";

export function ProvidersSettingsTab({ context }: { context: PluginSettingsTabContext }) {
	const { busy, catalog, setCatalog, perform, onNotice, onError, onSaved, isActive } = context;
	const [addingProvider, setAddingProvider] = useState(false);
	const [providerQuery, setProviderQuery] = useState("");
	const [llmKeys, setLlmKeys] = useState<Record<string, string>>({});
	const [loginActive, setLoginActive] = useState(false);
	const keyId = useId();

	const nativeProviders = catalog?.providers.filter((provider) => !isExternalRuntime(provider.runtime)) ?? [];
	const llmProvider = context.selectedProviderId || nativeProviders.find((p) => p.configured)?.id || nativeProviders[0]?.id || "";
	const selectedProvider = nativeProviders.find((provider) => provider.id === llmProvider);
	const llmKey = llmKeys[llmProvider] ?? "";
	const hasLlmKey = !!selectedProvider?.apiKey && !!llmKey.trim();
	const matchingProviders = nativeProviders.filter((provider) =>
		`${provider.name} ${provider.id}`.toLocaleLowerCase().includes(providerQuery.trim().toLocaleLowerCase()),
	);

	async function accountConnected() {
		if (!perform) {
			try {
				const next = await api<ModelCatalog>("/api/models");
				setCatalog?.(next);
				onNotice("認証を設定しました。");
				onSaved();
			} catch (reason) {
				onError(reason instanceof Error ? reason.message : String(reason));
			}
			return;
		}
		await perform(
			async () => {
				setCatalog?.(await api<ModelCatalog>("/api/models"));
			},
			"認証を設定しました。",
			"認証を設定できませんでした。",
		);
	}

	const keyForm = selectedProvider?.apiKey && (
		<form
			className="settings-key-entry"
			onSubmit={(event) => {
				event.preventDefault();
				if (!hasLlmKey || busy || loginActive || !perform) return;
				const providerId = selectedProvider.id;
				void perform(
					async () => {
						await command(`/api/credentials/llm/${encodeURIComponent(providerId)}`, { key: llmKey.trim() }, "PUT");
						setCatalog?.(
							(current) =>
								current && {
									...current,
									providers: current.providers.map((provider) =>
										provider.id === providerId ? { ...provider, configured: true } : provider,
									),
								},
						);
						setLlmKeys((keys) => ({ ...keys, [providerId]: "" }));
					},
					"API キーを保存しました。",
					`${selectedProvider.name} のAPI キーを保存できませんでした。`,
				);
			}}
		>
			<label htmlFor={keyId}>
				{selectedProvider.name} のAPI キー
				<input
					id={keyId}
					type="password"
					autoComplete="new-password"
					spellCheck={false}
					disabled={busy || loginActive}
					value={llmKey}
					placeholder="API キーを入力"
					onChange={(event) => {
						setLlmKeys((keys) => ({ ...keys, [selectedProvider.id]: event.target.value }));
						context.clearNotice?.();
					}}
				/>
			</label>
			<p className="fine-print">サーバーに保存され、再起動後も利用できます。</p>
			<div className="settings-form-footer">
				<p className="settings-inline-status" role="status">
					{hasLlmKey ? "入力中 · 未保存" : selectedProvider.configured ? "認証設定あり" : "キー未設定"}
				</p>
				<div className="settings-actions">
					<button type="submit" disabled={busy || loginActive || !hasLlmKey}>
						{busy ? "保存中…" : "API キーを保存"}
					</button>
				</div>
			</div>
		</form>
	);

	return (
		<>
			<h3>プロバイダーの認証</h3>
			<p className="settings-description">利用するAIサービスを選び、アカウントまたはAPIキーを接続します。</p>
			{addingProvider ? (
				<CustomProviderForm
					busy={busy}
					onCancel={() => setAddingProvider(false)}
					onAdd={(provider) => {
						if (!perform) return;
						void perform(
							async () => {
								const models = await command<ModelCatalog>("/api/providers", provider);
								setCatalog?.(models);
								context.selectProvider?.(provider.id);
								setProviderQuery("");
								setAddingProvider(false);
							},
							"プロバイダーを追加しました。",
							"プロバイダーを追加できませんでした。",
						);
					}}
				/>
			) : (
				<p>
					<button type="button" disabled={busy || loginActive} onClick={() => setAddingProvider(true)}>
						＋ プロバイダーを追加
					</button>
				</p>
			)}
			<div className="settings-provider-layout">
				<div className="settings-section settings-provider-selector">
					{(() => {
						const configuredCount = catalog?.providers.filter((provider) => provider.configured).length ?? 0;
						return (
							<p className="settings-provider-count" data-empty={configuredCount === 0 || undefined}>
								{configuredCount}件接続済み
							</p>
						);
					})()}
					<label>
						プロバイダーを検索
						<input
							type="search"
							value={providerQuery}
							disabled={busy || loginActive}
							placeholder="名前または ID で検索"
							onChange={(event) => setProviderQuery(event.target.value)}
						/>
					</label>
					<div className="settings-provider-options" role="group" aria-label="プロバイダー">
						{matchingProviders.map((provider) => (
							<button
								type="button"
								key={provider.id}
								disabled={busy || loginActive}
								aria-pressed={provider.id === llmProvider}
								onClick={() => {
									context.selectProvider?.(provider.id);
									context.clearNotice?.();
								}}
							>
								<span
									className="settings-provider-dot"
									data-configured={provider.configured}
									role="img"
									aria-label={
										provider.configured === true ? "接続済み" : provider.configured === false ? "未設定" : "状態不明"
									}
								/>
								<span>{provider.name}</span>
								{provider.id === llmProvider && <Icon name="check" size="inline" />}
							</button>
						))}
					</div>
					{providerQuery.trim() && (
						<p className="settings-inline-status" role="status">
							{matchingProviders.length
								? `${matchingProviders.length} 件が一致しました。`
								: "一致するプロバイダーはありません。"}
						</p>
					)}
					{catalog?.providers.length === 0 && (
						<p className="settings-next-action">
							利用できるプロバイダーがありません。サーバーのモデル設定を確認してください。
						</p>
					)}
				</div>
				<MotionSwap identity={llmProvider} animateHeight>
					{selectedProvider && (
						<div className="settings-section settings-provider-section">
							<div className="settings-provider-header">
								<h4>{selectedProvider.name}</h4>
								<p className="credential-status" data-configured={selectedProvider.configured}>
									{selectedProvider.configured === true
										? "認証設定あり"
										: selectedProvider.configured === false
											? "認証未設定"
											: "認証状態は不明"}
								</p>
							</div>
							{!selectedProvider.oauth && !selectedProvider.apiKey && (
								<p className="settings-next-action">
									auth.json / models.json または環境変数で認証を設定し、設定画面を開き直してください。
								</p>
							)}
							{selectedProvider.oauth &&
								isActive &&
								(selectedProvider.configured === true ? (
									<details className="settings-reconnect">
										<summary>アカウントを再接続</summary>
										<OAuthLogin
											key={llmProvider}
											provider={llmProvider}
											label={selectedProvider.oauth.label}
											disabled={busy}
											onActiveChange={setLoginActive}
											onComplete={accountConnected}
										/>
									</details>
								) : (
									<OAuthLogin
										key={llmProvider}
										provider={llmProvider}
										label={selectedProvider.oauth.label}
										disabled={busy}
										onActiveChange={setLoginActive}
										onComplete={accountConnected}
									/>
								))}
							{selectedProvider.apiKey &&
								(selectedProvider.configured === true ? (
									<details className="settings-reconnect">
										<summary>API キーを変更{hasLlmKey ? " · 入力中（未反映）" : ""}</summary>
										{keyForm}
									</details>
								) : (
									<>
										{selectedProvider.oauth && <p className="auth-method-divider">または、API キーで接続</p>}
										{keyForm}
									</>
								))}
						</div>
					)}
				</MotionSwap>
			</div>
		</>
	);
}
