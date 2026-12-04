/** Vault that owns the journal, whatever vault Obsidian has open. */
export const JOURNAL_VAULT_DIR = "C:\\aaz_vault";

/** Absolute directory of the shared journal notes on this machine. */
export const JOURNAL_NOTES_DIR = `${JOURNAL_VAULT_DIR}\\70-journal\\daily-notes`;

/**
 * Working directory for the background summary session.
 *
 * OpenCode records the session's directory, so starting the process here makes
 * the session findable under the journal folder instead of the vault root.
 */
export const SUMMARY_WORKING_DIR = JOURNAL_NOTES_DIR;

/** Skill that owns the journal format, deduplication and sorting rules. */
export const JOURNAL_SKILL_NAME = "session-journal";

/**
 * Formats a local date as `YYYY-MM-DD`.
 *
 * Local, not UTC: the journal day is the machine's calendar day.
 */
export function localDateIso(date: Date = new Date()): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/** Absolute path to the journal note for `dateIso`. */
export function journalNotePath(dateIso: string): string {
	return `${JOURNAL_NOTES_DIR}\\${dateIso}-notes.md`;
}

/**
 * Builds the prompt that fills a new OpenCode session with the
 * "summarize today's sessions into the journal" task.
 *
 * The prompt is plain text: no `obsidian` import, so it stays testable.
 *
 * Args:
 *   dateIso: Journal day in `YYYY-MM-DD` form.
 *
 * Returns:
 *   The composer text for the new session.
 */
export function buildSessionSummaryPrompt(dateIso: string): string {
	const notePath = journalNotePath(dateIso);
	return [
		`Запусти навык \`${JOURNAL_SKILL_NAME}\` и запиши сессии opencode за ${dateIso} в дневной журнал.`,
		"",
		`Журнал всегда лежит в vault \`aaz_vault\`, даже если Obsidian открыт в другом vault: \`${notePath}\` (в CLI — \`path="70-journal/daily-notes/${dateIso}-notes.md"\`).`,
		"",
		"Шаги:",
		`1. Работай по навыку \`${JOURNAL_SKILL_NAME}\`: формат пункта, время и сортировка — оттуда.`,
		`2. Собери сессии за ${dateIso}: \`python "C:\\aaz_vault\\90-system\\agent-skills\\session-journal\\scripts\\sessions.py" ${dateIso}\`.`,
		`3. Сначала прочитай секцию \`#### journal\` в \`${notePath}\` и собери id уже записанных сессий из ссылок \`obsidian://opencode?session=<id>\`. Сессии, чей id там уже есть, пропускай — не дублируй.`,
		"4. Новые пункты вставь в `#### journal` по возрастанию времени начала; пункты без времени не переставляй.",
		"5. Если все сессии за эту дату уже записаны, ответь «всё уже в журнале» и ничего не пиши в заметку.",
		"6. Ничего не выдумывай: пиши только то, что видно в сессиях. Другие секции дневной заметки не трогай.",
		"",
		"Все команды Obsidian CLI запускай с `vault=aaz_vault` первым аргументом — при другом порядке команда уйдёт в открытый vault.",
	].join("\n");
}
