import { isExternalRuntime } from "../../../shared/external-agents.ts";
import { encodeModelKey, parseModelKey } from "../../../shared/object-utils.ts";
import { TEXT_TRANSFORM_ID } from "../../../shared/plugin-profile.ts";
import { command } from "../../api.ts";
import { Select } from "../../Select.tsx";
import type { Settings } from "../../types.ts";
import type { PluginSettingsTabContext } from "../registry.tsx";

export function TranslationSettingsTab({ context }: { context: PluginSettingsTabContext }) {
	const { busy, catalog, settings, savedSettings, setSettings, setSavedSettings, perform } = context;
	if (!settings) return null;

	const nativeProviders = catalog?.providers.filter((provider) => !isExternalRuntime(provider.runtime)) ?? [];
	const translationChanged =
		settings.translation.language !== savedSettings?.translation.language ||
		settings.translation.model?.provider !== savedSettings?.translation.model?.provider ||
		settings.translation.model?.id !== savedSettings?.translation.model?.id;
	const translationModel = settings.translation.model;
	const translationModelAvailable =
		!!translationModel &&
		!!catalog?.providers.some((provider) => provider.id === translationModel.provider && provider.configured === true) &&
		!!catalog.models.some((model) => model.provider === translationModel.provider && model.id === translationModel.id);

	return (
		<>
			<h3>翻訳・要約</h3>
			<p className="settings-description">テキスト選択時の翻訳・要約で使う言語とモデルを設定します。</p>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (!translationChanged || !perform) return;
					void perform(
						async () => {
							const saved = await command<Settings["translation"]>(
								`/api/plugin-config/${TEXT_TRANSFORM_ID}`,
								{ language: settings.translation.language, model: settings.translation.model ?? null },
								"PATCH",
							);
							setSettings?.((current) => current && { ...current, translation: saved });
							setSavedSettings?.((current) => current && { ...current, translation: saved });
						},
						"翻訳・要約の設定を保存しました。",
						"設定を保存できませんでした。",
					);
				}}
			>
				<fieldset disabled={busy} className="settings-section">
					<legend>出力の設定</legend>
					<div className="settings-field-grid">
						<label>
							母国語
							<input
								required
								maxLength={80}
								value={settings.translation.language}
								onChange={(event) => {
									setSettings?.({ ...settings, translation: { ...settings.translation, language: event.target.value } });
									context.clearNotice?.();
								}}
							/>
						</label>
						<label>
							翻訳・要約モデル
							<Select
								value={
									translationModelAvailable && translationModel
										? encodeModelKey(translationModel.provider, translationModel.id)
										: ""
								}
								onChange={(value) => {
									const parsed = parseModelKey(value);
									const model = parsed
										? catalog?.models.find(
												(entry) =>
													entry.provider === parsed.provider &&
													entry.id === parsed.id &&
													nativeProviders.some((provider) => provider.id === entry.provider && provider.configured === true),
											)
										: undefined;
									setSettings?.({
										...settings,
										translation: {
											...settings.translation,
											model: model ? { provider: model.provider, id: model.id } : undefined,
										},
									});
									context.clearNotice?.();
								}}
							>
								<option value="">選択してください</option>
								{nativeProviders
									.filter((provider) => provider.configured === true)
									.map((provider) => {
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
					</div>
					{translationModel && !translationModelAvailable && (
						<p className="settings-next-action">
							保存済みのモデルは利用できません。プロバイダーの認証を確認するか、別のモデルを選択してください。
						</p>
					)}
					<p className="fine-print">
						翻訳・要約を押したときに対象の内容を選択したモデルへ送信します。ファイルや会話の原文は変更しません。
					</p>
					<div className="settings-form-footer">
						<p className="settings-inline-status" role="status">
							{translationChanged ? "変更は未保存です。" : "変更なし"}
						</p>
						<div className="settings-actions">
							<button type="submit" disabled={!translationChanged || !settings.translation.language.trim()}>
								設定を保存
							</button>
						</div>
					</div>
				</fieldset>
			</form>
		</>
	);
}
