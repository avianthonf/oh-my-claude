/**
 * A plan review is a conversation turn (SPEC §4.1, decided by Af 2026-12-02): `message {text}` requests changes,
 * `message {approve: true, how?}` approves. Every other choice stays in the approval-gated `answer`.
 */

export const APPROVE_CHOICES = ["keep", "compact", "execute"] as const;
export type ApproveChoice = (typeof APPROVE_CHOICES)[number];

export interface PlanAction {
	choice: ApproveChoice | "refine";
	feedback?: string;
	/** One line for the session transcript. */
	notice: string;
}

/** Maps a message to a plan-review answer; throws on a request the conversation path does not allow. */
export function planActionOf(a: { approve?: unknown; how?: unknown; text?: unknown }, chat: string): PlanAction {
	if (a.approve === true) {
		const how = a.how === undefined ? "keep" : String(a.how);
		if (!(APPROVE_CHOICES as readonly string[]).includes(how)) {
			throw new Error(`how must be one of ${APPROVE_CHOICES.join(", ")}; other plan choices need the answer tool`);
		}
		return { choice: how as ApproveChoice, notice: `Claude (chat ${chat}) approved the plan (${how})` };
	}
	const text = typeof a.text === "string" ? a.text.trim() : "";
	if (!text) throw new Error("a plan review is pending: pass text to request changes, or approve:true to approve");
	const short = text.length > 200 ? `${text.slice(0, 200)}…` : text;
	return { choice: "refine", feedback: text, notice: `Claude (chat ${chat}) requested plan changes: ${short}` };
}
