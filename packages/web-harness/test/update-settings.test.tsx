import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { UpdateSettings } from "../src/client/UpdateSettings.tsx";
import type { UpdateController } from "../src/client/updates.ts";

it("shows a retry and an error status when initial update information is unavailable", () => {
	const updater: UpdateController = {
		loading: true,
		check: async () => {},
		download: () => {},
		install: () => {},
		setAutoUpdate: () => {},
	};
	const loading = renderToStaticMarkup(<UpdateSettings updater={updater} />);
	expect(loading).toContain('data-status="loading"');
	expect(loading).not.toContain("再試行");

	const failed = renderToStaticMarkup(
		<UpdateSettings updater={{ ...updater, loading: false, loadError: "HTTP 500" }} />,
	);
	expect(failed).toContain('data-status="error"');
	expect(failed).toContain("更新情報を取得できませんでした");
	expect(failed).toContain("再試行");
});
