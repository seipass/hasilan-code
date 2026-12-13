import { Fragment, isValidElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { highlightLines } from "./highlight.tsx";
import { Icon } from "./Icon.tsx";
import "./MarkdownCodeBlock.css";

function extractText(node: ReactNode): string {
	if (typeof node === "string") return node;
	if (typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(extractText).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
	return "";
}

function normalizeLanguage(className?: string): string | undefined {
	const match = /(?:^|\s)language-([^\s]+)/.exec(className ?? "");
	return match?.[1]?.toLowerCase();
}

export function extractFencedCode(children: ReactNode): { code: string; language?: string } | undefined {
	const child = Array.isArray(children) ? children.find((entry) => isValidElement(entry)) : children;
	if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return undefined;
	const raw = extractText(child.props.children);
	if (!raw && child.type !== "code") return undefined;
	const code = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
	return { code, language: normalizeLanguage(child.props.className) };
}

export function MarkdownCodeBlock({ code, language }: { code: string; language?: string }) {
	const [copied, setCopied] = useState(false);
	const [wrapped, setWrapped] = useState(false);
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(timer.current), []);

	const lines = useMemo(() => highlightLines(code, language, language === undefined), [code, language]);
	const label = language || "code";

	async function copyCode() {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
			window.clearTimeout(timer.current);
			timer.current = window.setTimeout(() => setCopied(false), 1600);
		} catch {
			setCopied(false);
		}
	}

	return (
		<div className={`md-codeblock${wrapped ? " is-wrapped" : ""}`}>
			<div className="md-codeblock-header">
				<span className="md-codeblock-lang">{label}</span>
				<div className="md-codeblock-actions">
					<button
						type="button"
						className="md-codeblock-btn"
						aria-pressed={wrapped}
						title={wrapped ? "横スクロールに戻す" : "行を折り返す"}
						onClick={() => setWrapped((value) => !value)}
					>
						<span>{wrapped ? "折り返し中" : "折り返し"}</span>
					</button>
					<button
						type="button"
						className={`md-codeblock-btn${copied ? " is-copied" : ""}`}
						aria-label={copied ? "コピーしました" : "コードをコピー"}
						title={copied ? "コピーしました" : "コードをコピー"}
						onClick={() => { void copyCode(); }}
					>
						<Icon name={copied ? "check" : "copy"} size="inline" />
						<span>{copied ? "コピー済み" : "コピー"}</span>
					</button>
				</div>
			</div>
			<pre className="md-codeblock-pre files-highlight">
				<code>
					{lines.map((line, index) => (
						<Fragment key={index}>
							{index > 0 ? "\n" : null}
							{line}
						</Fragment>
					))}
				</code>
			</pre>
		</div>
	);
}
