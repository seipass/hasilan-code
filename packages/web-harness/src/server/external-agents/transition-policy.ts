export type ProviderSessionTransition =
	| { readonly type: "reuse" }
	| { readonly type: "switch_model_in_session" }
	| { readonly type: "restart_and_resume" }
	| { readonly type: "create_with_handoff" }
	| { readonly type: "reject"; readonly reason: string };

export type SelectionTransitionPlan =
	| { readonly type: "apply_on_next_turn" }
	| { readonly type: "restart_session" }
	| { readonly type: "create_with_handoff" }
	| { readonly type: "reject"; readonly reason: string };

export interface ProviderSessionTransitionState {
	readonly driver: string;
	readonly continuationKey: string;
	readonly instanceId: string;
	readonly modelId: string;
	readonly thinkingLevel?: string;
	readonly runtimeMode: string;
	readonly workspace: string;
}

export interface ProviderSessionTransitionTarget extends ProviderSessionTransitionState {
	readonly available: boolean;
}

function selectionsEqual(a: ProviderSessionTransitionState, b: ProviderSessionTransitionState): boolean {
	return (
		a.instanceId === b.instanceId && a.modelId === b.modelId && (a.thinkingLevel ?? "") === (b.thinkingLevel ?? "")
	);
}

/**
 * Pure state machine deciding whether a provider/model/mode/workspace change can reuse
 * the active session, switch models in-place, restart & resume, hand off, or be rejected.
 */
export function decideProviderSessionTransition(input: {
	readonly current: ProviderSessionTransitionState | null;
	readonly target: ProviderSessionTransitionTarget;
	readonly selectionTransition?: SelectionTransitionPlan;
}): ProviderSessionTransition {
	if (!input.target.available) {
		return { type: "reject", reason: "Target provider instance is unavailable." };
	}
	if (input.current === null) {
		return { type: "create_with_handoff" };
	}

	const { current, target } = input;
	if (current.driver !== target.driver || current.continuationKey !== target.continuationKey) {
		return { type: "create_with_handoff" };
	}

	const instanceChanged = current.instanceId !== target.instanceId;
	const runtimeChanged = current.runtimeMode !== target.runtimeMode;
	const workspaceChanged = current.workspace !== target.workspace;
	const selectionChanged = !selectionsEqual(current, target);

	if (selectionChanged && !instanceChanged) {
		switch (input.selectionTransition?.type) {
			case "create_with_handoff":
				return { type: "create_with_handoff" };
			case "reject":
				return { type: "reject", reason: input.selectionTransition.reason };
			case "restart_session":
				return { type: "restart_and_resume" };
			case "apply_on_next_turn":
				break;
			case undefined:
				break;
		}
	}

	if (instanceChanged || runtimeChanged || workspaceChanged) {
		return { type: "restart_and_resume" };
	}
	if (selectionChanged) {
		return { type: "switch_model_in_session" };
	}
	return { type: "reuse" };
}
