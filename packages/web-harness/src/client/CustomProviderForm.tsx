import { useState } from "react";
import { Select } from "./Select.tsx";

export interface CustomProviderInput {
	id: string;
	name: string;
	baseUrl: string;
	api: string;
	models: string[];
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	images: boolean;
	noKey: boolean;
	key?: string;
}

export function CustomProviderForm({ busy, onAdd, onCancel }: {
	busy: boolean;
	onAdd: (provider: CustomProviderInput) => void;
	onCancel: () => void;
}) {
	const [name, setName] = useState("");
	const [id, setId] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [api, setApi] = useState("openai-completions");
	const [models, setModels] = useState("");
	const [key, setKey] = useState("");
	const [noKey, setNoKey] = useState(false);
	const [contextWindow, setContextWindow] = useState(128000);
	const [maxTokens, setMaxTokens] = useState(16384);
	const [reasoning, setReasoning] = useState(false);
	const [images, setImages] = useState(false);
	return <form className="settings-section" onSubmit={(event) => {
		event.preventDefault();
		onAdd({ id: id.trim(), name: name.trim(), baseUrl: baseUrl.trim(), api, models: models.split(/\r?\n/).map((item) => item.trim()).filter(Boolean), contextWindow, maxTokens, reasoning, images, noKey, ...(key.trim() && !noKey ? { key: key.trim() } : {}) });
	}}>
		<h4>プロバイダーを追加</h4>
		<div className="settings-field-grid">
			<label>表示名<input required maxLength={120} value={name} placeholder="例: ローカルモデル" onChange={(event) => setName(event.target.value)} /></label>
			<label>プロバイダー ID<input required maxLength={80} pattern="[a-zA-Z0-9][a-zA-Z0-9._-]*" value={id} placeholder="例: local-models" onChange={(event) => setId(event.target.value)} /></label>
		</div>
		<label>API の種類<Select value={api} onChange={setApi} aria-label="API の種類"><option value="openai-completions">OpenAI 互換（Chat Completions）</option><option value="openai-responses">OpenAI 互換（Responses）</option><option value="anthropic-messages">Anthropic 互換（Messages）</option><option value="google-generative-ai">Google Generative AI</option></Select></label>
		<label>ベース URL<input required type="url" maxLength={2048} value={baseUrl} placeholder="http://localhost:11434/v1" onChange={(event) => setBaseUrl(event.target.value)} /></label>
		<label>モデル ID（1 行に 1 件）<textarea required rows={3} value={models} placeholder={"model-name\nother-model"} onChange={(event) => setModels(event.target.value)} /></label>
		<div className="settings-field-grid">
			<label>コンテキスト長<input required type="number" min={1} max={100000000} step={1} value={Number.isNaN(contextWindow) ? "" : contextWindow} onChange={(event) => setContextWindow(event.target.valueAsNumber)} /></label>
			<label>最大出力トークン<input required type="number" min={1} max={contextWindow || 1} step={1} value={Number.isNaN(maxTokens) ? "" : maxTokens} onChange={(event) => setMaxTokens(event.target.valueAsNumber)} /></label>
		</div>
		<label className="settings-toggle appearance-toggle-row"><span>推論モデル</span><input type="checkbox" checked={reasoning} onChange={(event) => setReasoning(event.target.checked)} /></label>
		<label className="settings-toggle appearance-toggle-row"><span>画像入力に対応</span><input type="checkbox" checked={images} onChange={(event) => setImages(event.target.checked)} /></label>
		<label className="settings-toggle appearance-toggle-row"><span>API キーなしで使用</span><input type="checkbox" checked={noKey} onChange={(event) => setNoKey(event.target.checked)} /></label>
		{noKey ? <p className="fine-print">キー不要の接続先には代わりに no-key を送信します。</p> : <label>API キー（後から設定できます）<input type="password" autoComplete="new-password" spellCheck={false} value={key} onChange={(event) => setKey(event.target.value)} /></label>}
		<p className="fine-print">料金は未設定のため、使用量の金額は 0 と表示されます。</p>
		<div className="settings-form-footer"><div className="settings-actions"><button type="button" disabled={busy} onClick={onCancel}>キャンセル</button><button type="submit" disabled={busy}>{busy ? "追加中…" : "追加"}</button></div></div>
	</form>;
}
