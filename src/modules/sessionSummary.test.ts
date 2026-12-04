import { describe, expect, it } from "vitest";
import { buildSessionSummaryPrompt, journalNotePath, localDateIso } from "./sessionSummary";

describe("buildSessionSummaryPrompt", () => {
	const date = "2026-12-04";
	const prompt = buildSessionSummaryPrompt(date);

	it("puts the requested date and the journal note path in the text", () => {
		expect(prompt).toContain(date);
		expect(prompt).toContain(`70-journal/daily-notes/${date}-notes.md`);
	});

	it("names the journal skill and the aaz_vault CLI invocation", () => {
		expect(prompt).toContain("session-journal");
		expect(prompt).toContain("vault=aaz_vault");
	});

	it("requires reading existing session ids before appending", () => {
		expect(prompt).toContain("#### journal");
		expect(prompt).toContain("obsidian://opencode?session=");
		expect(prompt).toContain("дублируй");
	});

	it("forbids invention and changes only the date between days", () => {
		const other = buildSessionSummaryPrompt("2026-12-05");
		expect(prompt).toContain("не выдумывай");
		expect(prompt.split(date).join("<DATE>")).toBe(other.split("2026-12-05").join("<DATE>"));
		expect(other).toContain("70-journal/daily-notes/2026-12-05-notes.md");
	});
});

describe("localDateIso", () => {
	it("formats a local date as YYYY-MM-DD", () => {
		expect(localDateIso(new Date(2026, 11, 4, 23, 59))).toBe("2026-12-04");
		expect(localDateIso(new Date(2026, 0, 9, 0, 0))).toBe("2026-01-09");
	});
});

describe("journalNotePath", () => {
	it("builds the absolute note path", () => {
		expect(journalNotePath("2026-12-04")).toBe("C:\\aaz_vault\\70-journal\\daily-notes\\2026-12-04-notes.md");
	});
});
