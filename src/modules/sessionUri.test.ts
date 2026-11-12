import { hostname } from 'node:os';
import { describe, it, expect } from 'vitest';
import { sessionUri, sessionLinkMarkdown } from './sessionUri';

describe('sessionUri', () => {
	it('builds a bare session link without a directory', () => {
		expect(sessionUri('ses_123')).toBe('obsidian://opencode?session=ses_123');
	});

	it('appends the encoded directory when given', () => {
		expect(sessionUri('ses_123', 'C:\\vault')).toBe('obsidian://opencode?session=ses_123&directory=C%3A%5Cvault');
	});

	it('percent-encodes reserved and non-ASCII session ids', () => {
		expect(sessionUri('a&b?c#d e')).toBe('obsidian://opencode?session=a%26b%3Fc%23d%20e');
		expect(sessionUri('сессия-1')).toBe('obsidian://opencode?session=%D1%81%D0%B5%D1%81%D1%81%D0%B8%D1%8F-1');
	});

	it('treats an empty directory as absent', () => {
		expect(sessionUri('ses_123', '')).toBe('obsidian://opencode?session=ses_123');
	});
});

describe('sessionLinkMarkdown', () => {
	it('appends the host to the title and keeps the uri', () => {
		expect(sessionLinkMarkdown('Fix retry', 'ses_123', 'C:\\vault', 'esannikov-v')).toBe(
			'[Fix retry - esannikov-v](obsidian://opencode?session=ses_123&directory=C%3A%5Cvault)',
		);
	});

	it('omits the directory parameter when none is given', () => {
		const link = sessionLinkMarkdown('Fix retry', 'ses_123', undefined, 'esannikov-v');
		expect(link).toBe('[Fix retry - esannikov-v](obsidian://opencode?session=ses_123)');
		expect(link).not.toContain('directory=');
	});

	it('defaults the host to the lowercased hostname', () => {
		expect(sessionLinkMarkdown('Fix retry', 'ses_123')).toBe(
			`[Fix retry - ${hostname().toLowerCase()}](obsidian://opencode?session=ses_123)`,
		);
	});

	it('overrides the hostname with an explicit host', () => {
		expect(sessionLinkMarkdown('Fix retry', 'ses_123', undefined, 'other-box')).toBe(
			'[Fix retry - other-box](obsidian://opencode?session=ses_123)',
		);
	});

	it('escapes square brackets in the title', () => {
		expect(sessionLinkMarkdown('Fix [retry]', 'ses_123', undefined, 'h')).toBe(
			'[Fix \\[retry\\] - h](obsidian://opencode?session=ses_123)',
		);
	});
});
