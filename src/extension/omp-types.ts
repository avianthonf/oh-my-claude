/**
 * Structural types for the omp extension API. Only what src/extension uses.
 *
 * Verification (omp 19.3.0; docs at omp://extensions.md, names also present in the omp binary):
 *  - documented: on, sendMessage, sendUserMessage, appendEntry, getCommands, setModel, setThinkingLevel,
 *    getThinkingLevel, ctx.compact, ctx.sessionModes, ctx.openPlanReview, ctx.getPendingPlanReview,
 *    ctx.resolvePlanReview, ctx.getContextUsage, ctx.mode, ctx.agent, ctx.ui.setEditorText/notify.
 *  - not documented (feature-detected at runtime, never called blind): sessionManager.getSessionFile,
 *    sessionManager.getSessionId, and the signatures of setModel and getCommands.
 */

export interface OmpSessionManager {
	/** Not documented on the read-only sessionManager; feature-detected. */
	getSessionId?(): string;
	/** Not documented on the read-only sessionManager; feature-detected. */
	getSessionFile?(): string | undefined | null;
}

export interface OmpSessionModes {
	getState(): unknown;
	set(request: Record<string, unknown>): Promise<unknown>;
}

export interface OmpCtx {
	cwd: string;
	/** "tui" | "rpc" | "json" | "print" */
	mode: string;
	model?: unknown;
	/** omp 19.3.0: `find(provider, modelId)` returns the Model object `setModel` takes, or undefined. */
	modelRegistry?: { find(provider: string, modelId: string): unknown };
	agent?: { kind: "main" | "sub"; id?: string; name?: string };
	ui: {
		setEditorText(text: string): void;
		notify(message: string, level?: string): void;
	};
	sessionManager: OmpSessionManager;
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	abort(): void;
	shutdown(): void;
	/** Documented: summary focus text or CompactOptions. Optional in practice; feature-detect before calling. */
	compact?(instructionsOrOptions?: string | Record<string, unknown>): Promise<unknown> | void;
	resolvePlanReview(
		reviewId: string,
		choice: string,
		input?: { feedback?: string; role?: string },
	): boolean | Promise<boolean>;
	/** Opens the interactive plan review on the newest plan file; resolves true once a review awaits an answer. */
	openPlanReview?(): Promise<boolean>;
	/** The open plan review awaiting an answer, in the `plan_review_requested` shape, or undefined. */
	getPendingPlanReview?(): Record<string, unknown> | undefined;
	/** Interactive TUI only; undefined in print, JSON, RPC, ACP and subagent sessions. */
	sessionModes?: OmpSessionModes;
	getContextUsage?(): unknown;
}

export interface OmpToolDefinition {
	name: string;
	label: string;
	description: string;
	/** JSON-schema-shaped parameters. */
	parameters: Record<string, unknown>;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>;
}

export interface OmpPi {
	on(event: string, handler: (event: unknown, ctx: OmpCtx) => unknown): void;
	/** Starts a turn when idle; otherwise queues per deliverAs. */
	sendUserMessage(text: string, options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }): void;
	/**
	 * Custom message in session context. `deliverAs: "nextTurn"` without `triggerTurn` appends it to context
	 * without starting a turn when idle. A `display: true` message renders immediately, except with "nextTurn".
	 * `excludeFromContext: true` makes a row that is drawn and persisted but never sent to the model.
	 */
	sendMessage?(
		message: { customType?: string; content: string; display?: boolean; excludeFromContext?: boolean },
		options?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside"; triggerTurn?: boolean },
	): void;
	/** Documented: persists a custom session entry (`appendEntry("type", data)`). Display behavior is not documented. */
	appendEntry?(customType: string, data?: unknown): void;
	registerTool(tool: OmpToolDefinition): void;
	/** omp 19.3.0: takes a Model object from `ctx.modelRegistry.find`; resolves false when no API key is configured. */
	setModel?(model: unknown): Promise<boolean>;
	setThinkingLevel?(level: string): void;
	getThinkingLevel?(): string | undefined;
	/** Name documented; return shape not documented. */
	getCommands?(): unknown[];
}
