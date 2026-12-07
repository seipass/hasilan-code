export type SessionRetryActivity =
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };

export type SessionCompactionActivity =
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result?: unknown;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  };

export interface SessionActivity {
	queue?: { steering: readonly string[]; followUp: readonly string[] };
	retry?: SessionRetryActivity;
	compaction?: SessionCompactionActivity;
}
