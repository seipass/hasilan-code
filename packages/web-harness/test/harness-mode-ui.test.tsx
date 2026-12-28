import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HarnessModeControl } from "../src/client/HarnessModeControl.tsx";
import { BUILTIN_CLIENT_PLUGINS, resolveActiveHarnessModes } from "../src/client/plugins/registry.tsx";
import { FREEHAND_ID } from "../src/shared/plugin-profile.ts";

describe("HarnessModeControl plugin extensibility", () => {
	it("renders Standard, Minimal, and Freehand in order right of Minimal when freehand plugin is active", () => {
		const extraModes = resolveActiveHarnessModes([FREEHAND_ID], BUILTIN_CLIENT_PLUGINS);
		expect(extraModes).toEqual([
			{
				id: "freehand",
				label: "Freehand",
				title: "Freehand: bash 単一ツール・自己コンテキスト管理・CLI 経由の Goal/サブエージェント操作",
				order: 10,
			},
		]);

		const html = renderToStaticMarkup(
			<HarnessModeControl
				mode="freehand"
				minimalTools={["bash"]}
				extraModes={extraModes}
				isExternal={false}
				onChangeMode={() => {}}
				onChangeMinimalTools={() => {}}
			/>,
		);

		const standardIdx = html.indexOf(">Standard<");
		const minimalIdx = html.indexOf(">Minimal<");
		const freehandIdx = html.indexOf(">Freehand<");
		expect(standardIdx).toBeGreaterThan(-1);
		expect(minimalIdx).toBeGreaterThan(standardIdx);
		expect(freehandIdx).toBeGreaterThan(minimalIdx);
		expect(html).toContain('data-mode="freehand"');
		expect(html).toMatch(/class="harness-mode-option is-active"[^>]*aria-pressed="true"[^>]*>Freehand</);
		expect(html).not.toContain("harness-mode-tools-trigger");
	});

	it("hides Freehand when extraModes is empty or the plugin is disabled", () => {
		const extraModes = resolveActiveHarnessModes([], BUILTIN_CLIENT_PLUGINS);
		expect(extraModes).toEqual([]);

		const html = renderToStaticMarkup(
			<HarnessModeControl
				mode="standard"
				minimalTools={["bash"]}
				extraModes={extraModes}
				isExternal={false}
				onChangeMode={() => {}}
				onChangeMinimalTools={() => {}}
			/>,
		);

		expect(html).toContain(">Standard<");
		expect(html).toContain(">Minimal<");
		expect(html).not.toContain("Freehand");
		expect(html).toMatch(/class="harness-mode-option is-active"[^>]*aria-pressed="true"[^>]*>Standard</);
	});

	it("merges server-provided harnessModes without duplicating client contributions and skips reserved ids", () => {
		const extraModes = resolveActiveHarnessModes(
			[FREEHAND_ID],
			BUILTIN_CLIENT_PLUGINS,
			[
				{ id: "standard", label: "Override", description: "Should be ignored", order: 0 },
				{ id: "minimal", label: "Override", description: "Should be ignored", order: 0 },
				{ id: "freehand", label: "Freehand Server", description: "Server copy", order: 99 },
				{ id: "zeta-mode", label: "Zeta", description: "Custom server mode", order: 20 },
			],
		);

		expect(extraModes).toEqual([
			{
				id: "freehand",
				label: "Freehand",
				title: "Freehand: bash 単一ツール・自己コンテキスト管理・CLI 経由の Goal/サブエージェント操作",
				order: 10,
			},
			{
				id: "zeta-mode",
				label: "Zeta",
				title: "Custom server mode",
				order: 20,
			},
		]);
	});
});
