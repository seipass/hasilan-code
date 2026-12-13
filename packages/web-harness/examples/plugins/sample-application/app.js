// Minimal zero-dependency standalone application shell for hCode.
// Mounts without loading the standard workspace-ui JS/CSS chunks.
document.currentScript.dispatchEvent(
	new CustomEvent("hasilan:panel", {
		detail(root, { signal }) {
			const container = document.createElement("main");
			container.style.cssText =
				"max-width: 720px; margin: 40px auto; padding: 24px; font-family: system-ui, sans-serif; display: grid; gap: 12px;";

			const heading = document.createElement("h1");
			heading.textContent = "hCode Minimal Sample Application";

			const input = document.createElement("input");
			input.type = "text";
			input.placeholder = "Pi へのプロンプトを入力…";
			input.value = "Run workspace_info and report the workspace.";
			input.setAttribute("aria-label", "Prompt");

			const runBtn = document.createElement("button");
			runBtn.type = "button";
			runBtn.textContent = "Send to Pi";

			const output = document.createElement("output");
			output.setAttribute("aria-label", "Pi Response");
			output.style.cssText = "white-space: pre-wrap; padding: 12px; border: 1px solid #ccc; border-radius: 6px;";

			const request = async (path, body) => {
				const res = await fetch(
					path,
					body === undefined
						? { signal }
						: {
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify(body),
								signal,
							},
				);
				if (!res.ok) throw new Error(await res.text());
				return res.json();
			};

			runBtn.addEventListener(
				"click",
				async () => {
					runBtn.disabled = true;
					output.textContent = "Running…";
					try {
						const [workspaces, catalog] = await Promise.all([request("/api/workspaces"), request("/api/models")]);
						const workspace = workspaces[0];
						const configured = new Set((catalog.providers ?? []).filter((p) => p.configured).map((p) => p.id));
						const model = catalog.models.find((m) => configured.has(m.provider)) ?? catalog.models[0];
						if (!workspace || !model) throw new Error("Workspace or model unavailable");
						const { sessionId } = await request("/api/sessions", {
							workspaceId: workspace.workspaceId,
							model: { provider: model.provider, id: model.id },
						});
						const sessionUrl = `/api/sessions/${encodeURIComponent(sessionId)}`;
						await request(`${sessionUrl}/prompt`, { text: input.value, mode: "prompt" });
						while (!signal.aborted) {
							const detail = await request(sessionUrl);
							if (!detail.currentRun && detail.latestRun) {
								output.textContent = detail.latestRun.result ?? detail.latestRun.error ?? "(empty)";
								break;
							}
							await new Promise((resolve) => setTimeout(resolve, 40));
						}
					} catch (error) {
						if (!signal.aborted) output.textContent = `Error: ${error instanceof Error ? error.message : String(error)}`;
					} finally {
						runBtn.disabled = false;
					}
				},
				{ signal },
			);

			container.append(heading, input, runBtn, output);
			root.append(container);
			return () => container.remove();
		},
	}),
);
