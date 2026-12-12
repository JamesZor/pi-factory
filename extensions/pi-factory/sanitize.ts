/**
 * pi-factory — terminal-safe display sanitisation for untrusted strings (LLM proposals, repo paths, branch
 * names, reviewer output) before they reach any TUI surface (select titles, input placeholders, notify,
 * widget rows, steer messages).
 *
 * Removes ANSI CSI / OSC / DCS / SOS / PM / APC sequences (7-bit ESC and 8-bit C1 forms), every remaining
 * C0/C1 control character, and bidi / zero-width format characters that enable visual spoofing.
 */

// Ordered: string-type sequences and CSI first, then generic 2-byte escapes.
const ESCAPE_RE =
	/\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|[\x90\x98\x9d\x9e\x9f][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[ -/]*[0-~]?/g;
const CONTROL_EXCEPT_NL_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const FORMAT_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** True when `s` contains any escape, control (C0 except none, C1) or bidi/zero-width format character. */
export function hasTerminalControls(s: string): boolean {
	CONTROL_RE.lastIndex = 0;
	FORMAT_RE.lastIndex = 0;
	const r = CONTROL_RE.test(s) || FORMAT_RE.test(s);
	CONTROL_RE.lastIndex = 0;
	FORMAT_RE.lastIndex = 0;
	return r;
}

/** Single display line: escapes/controls/format chars removed, whitespace collapsed, optionally clipped. */
export function sanitizeLine(s: string | undefined, max?: number): string {
	const out = (s ?? "").replace(ESCAPE_RE, "").replace(FORMAT_RE, "").replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
	return max !== undefined && out.length > max ? `${out.slice(0, Math.max(0, max - 1))}…` : out;
}

/** Single display line preserving internal space runs (used where exact shell spacing matters). */
export function sanitizeLinePreserveSpaces(s: string | undefined, max?: number): string {
	const out = (s ?? "").replace(ESCAPE_RE, "").replace(FORMAT_RE, "").replace(CONTROL_RE, " ").trim();
	return max !== undefined && out.length > max ? `${out.slice(0, Math.max(0, max - 1))}…` : out;
}

/** Multi-line display text: like `sanitizeLine` but newlines are preserved (tabs become spaces). */
export function sanitizeText(s: string | undefined): string {
	return (s ?? "").replace(/\r\n?/g, "\n").replace(ESCAPE_RE, "").replace(FORMAT_RE, "").replace(CONTROL_EXCEPT_NL_RE, " ");
}
