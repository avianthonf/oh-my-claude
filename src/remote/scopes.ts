/** OAuth scopes. Checkboxes are independent; a token carries exactly the scopes the user granted. */
export const SCOPES = ["omc:read", "omc:control", "omc:exec"] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * Scope needed for one daemon op. Unknown ops fail closed to omc:exec.
 * read: events, link view, sessions list. control: everything else. exec: exec, rpc_raw.
 */
export function requiredScope(op: string, args: Record<string, unknown>): Scope {
	switch (op) {
		case "sessions":
			return args.action === "list" ? "omc:read" : "omc:control";
		case "events":
		case "status":
			return "omc:read";
		case "link":
			return args.access === "view" ? "omc:read" : "omc:control";
		case "send":
		case "message":
		case "control":
		case "answer":
		case "agents":
			return "omc:control";
		case "exec":
		case "rpc_raw":
			return "omc:exec";
		default:
			return "omc:exec";
	}
}

/** Parses a space-separated scope string, keeping only known scopes. */
export function parseScopes(text: string | undefined): Scope[] {
	if (!text) return [];
	return text.split(/\s+/).filter((s): s is Scope => (SCOPES as readonly string[]).includes(s));
}
