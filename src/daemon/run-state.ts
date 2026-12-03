/**
 * Session run state (SPEC §4.2) as a pure reducer: `step` folds a signal into the facts, `view` derives the state.
 * The daemon feeds signals (messages, extension events, transcript scans, ticks) and audits every state change.
 */

/** `completed` needs this long with no new activity after the main agent and all subagents went quiet. */
export const SETTLE_MS = 2_000;
/** A `running` session with no activity for this long is flagged `stale` (never `failed`). */
export const STALE_MS = 120_000;

export type RunState = "running" | "completed" | "waiting" | "failed";

/** What one scan of a subagent transcript (`<session>/<Agent>.jsonl`) shows. */
export interface SubagentObs {
	agentId: string;
	/** The transcript ends with a `session_exit` record. */
	exited: boolean;
	/** The last record is an assistant message that ends a turn (stop or aborted, not tool use). */
	terminal: boolean;
	/** The last record's stop reason, for the completion note. */
	stopReason?: string;
	/** When the file was last seen growing (ms). */
	grewAt: number;
	/** omp's timestamp of the last assistant record when the transcript is terminal or exited (ms). */
	terminalAt?: number;
}

export type Failure = { kind: "process" | "provider"; message: string };

export interface RunFacts {
	/** 0 until the first accepted message; each new run increments it. */
	runId: number;
	runStartedAt: number;
	/** omp went busy since the run started; a run cannot complete before its turn began. */
	started: boolean;
	busy: boolean;
	pending: unknown[];
	subagents: SubagentObs[];
	activityAt: number;
	failure?: Failure;
	/** The last terminal main-agent text of this run. */
	reply?: string;
	/** When the main agent last started a turn (busy true) and last ended one (terminal agent_end); 0 = never. */
	mainStartAt: number;
	mainEndAt: number;
	/** Who started the current run: a chat id, or `window` for a turn typed in the omp window. */
	startedBy?: string;
}

export type DeliveryMode = "prompt" | "steer" | "follow_up" | "aside";

export type RunSignal =
	| { t: "message"; mode: DeliveryMode; chat?: string }
	| { t: "busy"; busy: boolean }
	| { t: "agent_end"; text?: string; stopReason?: string; errorMessage?: string }
	| { t: "retry_failed"; message: string }
	| { t: "pending"; pending: unknown[] }
	| { t: "subagents"; subagents: SubagentObs[] }
	| { t: "activity" }
	| { t: "process_gone"; message: string }
	| { t: "tick" };

export interface RunView {
	runId: number;
	state: RunState;
	/** Subagents still holding the run: mid-turn, or finished with a result the main agent has not consumed yet. */
	liveSubagents: number;
	stale?: true;
	reply?: string;
	/** Who started this run: a chat id, or `window`. */
	startedBy?: string;
	/** Subagents that were active during this run, with their outcome. */
	subagentNote?: string[];
	/** Set on waiting: each pending request in plain words, with how to answer it. */
	howToAnswer?: string[];
	/** Set on completed: omp gives extensions no list of its background bash jobs or services. */
	backgroundJobs?: "not tracked";
	pending?: unknown[];
	failure?: Failure;
}

export function initialFacts(now: number): RunFacts {
	return { runId: 0, runStartedAt: now, started: false, busy: false, pending: [], subagents: [], activityAt: now, mainStartAt: 0, mainEndAt: 0 };
}

/**
 * A subagent holds the run while mid-turn, or while its finished result is undelivered. Delivered means it finished
 * before the main agent's last terminal agent_end (a sync result, consumed in that turn) or before the main agent's
 * last turn start (an async result, consumed by a new turn). Parked subagents with a delivered result do not hold it.
 */
export function subagentLive(s: SubagentObs, f: RunFacts): boolean {
	if (!s.exited && !s.terminal) return true;
	const t = s.terminalAt ?? s.grewAt;
	return !(t < f.mainEndAt || f.mainStartAt > t);
}

export function step(f: RunFacts, s: RunSignal, now: number): RunFacts {
	switch (s.t) {
		case "message": {
			const cur = view(f, now).state;
			if (cur === "failed" && f.failure?.kind === "process") throw new Error(`session failed: ${f.failure.message}`);
			// A message to an idle or provider-failed session starts a new run at once; otherwise it joins the current one.
			if (f.runId === 0 || cur === "completed" || cur === "failed") {
				return {
					...f,
					runId: f.runId + 1,
					runStartedAt: now,
					started: f.busy,
					failure: undefined,
					reply: undefined,
					activityAt: now,
					startedBy: s.chat ?? "window",
				};
			}
			return { ...f, activityAt: now };
		}
		case "busy": {
			// A turn nobody here asked for (typed in the omp window) still makes a run. After a completed run, a turn joins
			// that run only when it had subagents (their late results arrive as a new main turn); otherwise it is a new window run.
			const completedWithSubagents = view(f, now).state === "completed" && f.subagents.length > 0;
			const starts = s.busy && (f.runId === 0 || (view(f, now).state === "completed" && !completedWithSubagents));
			const fresh = starts ? { runId: f.runId + 1, runStartedAt: now, reply: undefined, startedBy: "window" } : {};
			// omp starting a turn on its own after a provider failure means it recovered.
			return {
				...f,
				...fresh,
				busy: s.busy,
				started: f.started || s.busy,
				failure: s.busy && f.failure?.kind === "provider" ? undefined : f.failure,
				activityAt: now,
				mainStartAt: s.busy ? now : f.mainStartAt,
			};
		}
		case "agent_end": {
			const failure: Failure | undefined =
				s.stopReason === "error" ? { kind: "provider", message: s.errorMessage ?? "provider error" } : f.failure;
			return { ...f, reply: s.text ?? f.reply, failure, activityAt: now, mainEndAt: now };
		}
		case "retry_failed":
			return { ...f, failure: { kind: "provider", message: s.message }, activityAt: now };
		case "pending":
			return { ...f, pending: s.pending, activityAt: now };
		case "subagents": {
			const grew = s.subagents.some((n) => {
				const o = f.subagents.find((x) => x.agentId === n.agentId);
				return !o || o.grewAt !== n.grewAt;
			});
			return { ...f, subagents: s.subagents, activityAt: grew ? Math.max(f.activityAt, ...s.subagents.map((x) => x.grewAt)) : f.activityAt };
		}
		case "activity":
			return { ...f, activityAt: now };
		case "process_gone":
			return { ...f, busy: false, failure: { kind: "process", message: s.message } };
		case "tick":
			return f;
	}
}

/** Precedence when signals coincide: failed > waiting > running > completed. */
export function view(f: RunFacts, now: number): RunView {
	const live = f.subagents.filter((s) => subagentLive(s, f)).length;
	const base = { runId: f.runId, liveSubagents: live, ...(f.startedBy ? { startedBy: f.startedBy } : {}) };
	if (f.failure) return { ...base, state: "failed", failure: f.failure };
	if (f.pending.length > 0) return { ...base, state: "waiting", pending: f.pending };
	if (f.runId === 0) return { ...base, state: "completed" };
	if (!f.started || f.busy || live > 0 || now - f.activityAt < SETTLE_MS) {
		return now - f.activityAt >= STALE_MS ? { ...base, state: "running", stale: true } : { ...base, state: "running" };
	}
	const note = f.subagents
		.filter((s) => s.grewAt >= f.runStartedAt)
		.map((s) => `${s.agentId}: ${s.exited ? (s.stopReason === "aborted" ? "aborted" : "done") : "parked"}`);
	return { ...base, state: "completed", reply: f.reply ?? "", ...(note.length ? { subagentNote: note } : {}), backgroundJobs: "not tracked" };
}
