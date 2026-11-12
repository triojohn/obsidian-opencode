import { hostname } from "node:os";

/**
 * Build an `obsidian://opencode` URI that opens the given session in the
 * plugin's terminal.
 *
 * @param sessionId OpenCode session id
 * @param directory Optional session working directory; when omitted the
 *   handler resolves it from the session list
 */
export function sessionUri(sessionId: string, directory?: string): string {
	let uri = `obsidian://opencode?session=${encodeURIComponent(sessionId)}`;
	if (directory) uri += `&directory=${encodeURIComponent(directory)}`;
	return uri;
}

/**
 * Build the markdown link to a session, tagged with the machine it came from.
 *
 * @param title Session title; `[`/`]` are escaped so the link stays valid
 * @param sessionId OpenCode session id
 * @param directory Optional session working directory
 * @param host Machine name, lowercased; defaults to the current hostname
 */
export function sessionLinkMarkdown(
	title: string,
	sessionId: string,
	directory?: string,
	host: string = hostname().toLowerCase(),
): string {
	const safeTitle = title.replace(/[[\]]/g, "\\$&");
	return `[${safeTitle} - ${host}](${sessionUri(sessionId, directory)})`;
}
