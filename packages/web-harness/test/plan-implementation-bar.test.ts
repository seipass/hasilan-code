import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	isExternalPlanMode,
	PlanImplementationBar,
	resolveImplementationModes,
} from "../src/client/PlanImplementationBar.tsx";

describe("PlanImplementationBar", () => {
	it("detects plan modes and resolves OpenCode & Antigravity implementation targets", () => {
		expect(isExternalPlanMode("plan")).toBe(true);
		expect(isExternalPlanMode("plan_mode")).toBe(true);
		expect(isExternalPlanMode("architect")).toBe(true);
		expect(isExternalPlanMode("build")).toBe(false);
		expect(isExternalPlanMode("default")).toBe(false);
		expect(isExternalPlanMode("accept-edits")).toBe(false);

		const openCode = resolveImplementationModes(
			[
				{ id: "build", name: "Build" },
				{ id: "plan", name: "Plan" },
			],
			"build",
		);
		expect(openCode?.primary.id).toBe("build");
		expect(openCode?.secondary).toBeUndefined();

		const antigravity = resolveImplementationModes(
			[
				{ id: "default", name: "Default" },
				{ id: "accept-edits", name: "Accept edits" },
				{ id: "auto", name: "Auto" },
				{ id: "plan", name: "Plan" },
			],
			"default",
		);
		expect(antigravity?.primary.id).toBe("default");
		expect(antigravity?.secondary?.id).toBe("accept-edits");
	});

	it("renders 1-click implementation buttons for OpenCode and Antigravity", () => {
		const openCodeHtml = renderToStaticMarkup(
			createElement(PlanImplementationBar, {
				modes: [
					{ id: "build", name: "Build" },
					{ id: "plan", name: "Plan" },
				],
				defaultModeId: "build",
				onImplement: async () => {},
				onDismiss: () => {},
			}),
		);
		expect(openCodeHtml).toContain("Build で実装を開始");
		expect(openCodeHtml).not.toContain("plan-impl-secondary");

		const agyHtml = renderToStaticMarkup(
			createElement(PlanImplementationBar, {
				modes: [
					{ id: "default", name: "Default" },
					{ id: "accept-edits", name: "Accept edits" },
					{ id: "plan", name: "Plan" },
				],
				defaultModeId: "default",
				onImplement: async () => {},
				onDismiss: () => {},
			}),
		);
		expect(agyHtml).toContain("Default で実装を開始");
		expect(agyHtml).toContain("Accept edits で実装");
	});
});
