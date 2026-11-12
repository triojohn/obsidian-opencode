import { ItemView, WorkspaceLeaf, Notice, moment as obsidianMoment, Modal, App } from "obsidian";
import type OpencodePlugin from "../main";
import { OpencodeClient, OpencodeSession, OpencodeSessionInfo, OpencodeSessionMessage, ExportTooLargeError } from "../utils/opencode";
import { SessionExporter } from "../modules/sessionExporter";
import { sessionListErrorMessage } from "./conversationErrors";
import { OpenCodeCliGeneration } from "../utils/opencodeExecutable";
import { normalizeVaultPath } from "../utils/path";
import { sessionLinkMarkdown } from "../modules/sessionUri";

const moment: (input: number) => { format: (fmt: string) => string; fromNow: () => string } = obsidianMoment;

const SESSION_PAGE_LIMIT = 20;
const SESSION_SCROLL_THRESHOLD = 200;
/** Number of newest messages the details panel renders. */
const RECENT_MESSAGE_COUNT = 8;

export const OPENCODE_CONVERSATION_VIEW_TYPE = "opencode-conversations";

export class OpencodeConversationView extends ItemView {
	sessions: OpencodeSession[] = [];
	listContainer: HTMLElement | null = null;
	detailContainer: HTMLElement | null = null;
	private mainContainer: HTMLElement | null = null;
	private exporter: SessionExporter;
	private cliGeneration: OpenCodeCliGeneration = "stable";
	private nextCursor: string | null = null;
	private loadingMore = false;
	private scrollHandler: (() => void) | null = null;

	constructor(leaf: WorkspaceLeaf, private plugin: OpencodePlugin) {
		super(leaf);
		this.exporter = new SessionExporter(this.app);
	}

	private createClient(): OpencodeClient {
		const cwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
		return new OpencodeClient(this.plugin.settings.opencodePath, cwd, this.plugin.settings.environmentVariables);
	}

	getViewType() {
		return OPENCODE_CONVERSATION_VIEW_TYPE;
	}

	getDisplayText() {
		return "Opencode conversations";
	}

	getIcon(): string {
		return "message-circle";
	}

	async onOpen() {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("opencode-conversation-container");

		const header = container.createDiv({ cls: "opencode-conversation-header" });
		header.createEl("h3", { text: "Opencode sessions" });
		const headerActions = header.createDiv({ cls: "opencode-conversation-header-actions" });
		const refreshBtn = headerActions.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Refresh sessions" } });
		const svg = refreshBtn.createSvg("svg", { attr: { xmlns: "http://www.w3.org/2000/svg", width: "16", height: "16", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" } });
		svg.createSvg("path", { attr: { d: "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" } });
		svg.createSvg("path", { attr: { d: "M3 3v5h5" } });
		svg.createSvg("path", { attr: { d: "M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" } });
		svg.createSvg("path", { attr: { d: "M16 16h5v5" } });
		refreshBtn.addEventListener("click", () => { void this.loadSessions(); });

		const main = container.createDiv({ cls: "opencode-conversation-main" });
		this.mainContainer = main;
		this.listContainer = main.createDiv({ cls: "opencode-session-list" });
		const splitter = main.createDiv({
			cls: "opencode-session-splitter",
			attr: {
				role: "separator",
				"aria-label": "Resize session list",
				"aria-orientation": "vertical",
				tabindex: "0",
			},
		});
		this.detailContainer = main.createDiv({ cls: "opencode-session-detail" });

		const minimumListWidth = 140;
		const resizeList = (width: number) => {
			if (!this.listContainer) return;
			const availableWidth = main.clientWidth;
			const reservedDetailWidth = Math.min(240, Math.max(100, availableWidth * 0.35));
			const maximumListWidth = availableWidth > 0
				? Math.max(minimumListWidth, availableWidth - reservedDetailWidth - splitter.offsetWidth)
				: Math.max(minimumListWidth, width);
			const nextWidth = Math.round(Math.min(maximumListWidth, Math.max(minimumListWidth, width)));
			this.listContainer.style.width = `${nextWidth}px`;
			splitter.setAttribute("aria-valuemin", String(minimumListWidth));
			splitter.setAttribute("aria-valuemax", String(Math.round(maximumListWidth)));
			splitter.setAttribute("aria-valuenow", String(nextWidth));
		};
		resizeList(this.listContainer.getBoundingClientRect().width || 280);
		const resizeObserver = new ResizeObserver(() => {
			if (this.listContainer) resizeList(this.listContainer.getBoundingClientRect().width);
		});
		resizeObserver.observe(main);
		this.register(() => resizeObserver.disconnect());

		let dragStartX = 0;
		let dragStartWidth = 0;
		let activePointerId: number | null = null;
		splitter.addEventListener("pointerdown", (event) => {
			if (event.button !== 0 || activePointerId !== null || !this.listContainer) return;
			activePointerId = event.pointerId;
			dragStartX = event.clientX;
			dragStartWidth = this.listContainer.getBoundingClientRect().width;
			splitter.setPointerCapture(event.pointerId);
			splitter.addClass("is-resizing");
			event.preventDefault();
		});
		splitter.addEventListener("pointermove", (event) => {
			if (event.pointerId !== activePointerId || !splitter.hasPointerCapture(event.pointerId)) return;
			resizeList(dragStartWidth + event.clientX - dragStartX);
		});
		const finishResize = (event: PointerEvent) => {
			if (event.pointerId !== activePointerId) return;
			activePointerId = null;
			if (splitter.hasPointerCapture(event.pointerId)) splitter.releasePointerCapture(event.pointerId);
			splitter.removeClass("is-resizing");
		};
		splitter.addEventListener("pointerup", finishResize);
		splitter.addEventListener("pointercancel", finishResize);
		splitter.addEventListener("lostpointercapture", (event) => {
			if (event.pointerId !== activePointerId) return;
			activePointerId = null;
			splitter.removeClass("is-resizing");
		});
		splitter.addEventListener("keydown", (event) => {
			if (!this.listContainer || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
			const direction = event.key === "ArrowLeft" ? -1 : 1;
			resizeList(this.listContainer.getBoundingClientRect().width + direction * 16);
			event.preventDefault();
		});

		this.attachScrollListener();
		await this.loadSessions();
	}

	async loadSessions() {
		if (!this.listContainer) return;
		this.listContainer.empty();
		this.nextCursor = null;
		this.mainContainer?.removeClass("is-error");
		this.listContainer.createDiv({ cls: "opencode-loading", text: "Loading sessions..." });

		try {
			const client = this.createClient();
			const compatibility = await client.checkCompatibility();
			this.cliGeneration = compatibility.generation;
			const page = await client.listProjectSessionsPage(compatibility.generation, { limit: SESSION_PAGE_LIMIT });
			this.sessions = page.sessions;
			this.nextCursor = page.nextCursor;
		} catch (error) {
			console.error("Unable to load OpenCode sessions", error);
			this.sessions = [];
			this.renderSessionListError(error);
			return;
		}

		this.listContainer.empty();

		if (this.sessions.length === 0) {
			this.listContainer.createDiv({ cls: "opencode-empty", text: "No sessions found." });
			return;
		}

		// Sort by updated desc
		const sorted = [...this.sessions].sort((a, b) => b.updated - a.updated);
		for (const session of sorted) this.renderSessionItem(session);
	}

	private renderSessionItem(session: OpencodeSession): void {
		if (!this.listContainer) return;
		const item = this.listContainer.createDiv({ cls: "opencode-session-item" });
		item.createDiv({ cls: "opencode-session-title", text: session.title || "Untitled" });
		const meta = item.createDiv({ cls: "opencode-session-meta" });
		meta.createSpan({ cls: "opencode-session-folder", text: this.sessionFolderLabel(session) });
		meta.createSpan({ text: moment(session.updated).format("YYYY-MM-DD HH:mm") });

		item.addEventListener("click", () => {
			// Highlight selected
			this.listContainer?.querySelectorAll(".opencode-session-item").forEach((el) => el.removeClass("is-active"));
			item.addClass("is-active");
			void this.showSessionDetail(session);
		});
	}

	private sessionFolderLabel(session: OpencodeSession): string {
		const relative = normalizeVaultPath(session.directory, this.plugin.vaultRoot);
		if (!relative || relative === "." || relative === "./") return "vault";
		return relative;
	}

	private attachScrollListener(): void {
		const list = this.listContainer;
		if (!list) return;
		this.scrollHandler = () => {
			if (!this.nextCursor || this.loadingMore) return;
			if (list.scrollTop + list.clientHeight >= list.scrollHeight - SESSION_SCROLL_THRESHOLD) {
				void this.loadMoreSessions();
			}
		};
		list.addEventListener("scroll", this.scrollHandler);
	}

	private detachScrollListener(): void {
		if (this.scrollHandler && this.listContainer) {
			this.listContainer.removeEventListener("scroll", this.scrollHandler);
		}
		this.scrollHandler = null;
	}

	private async loadMoreSessions(): Promise<void> {
		if (!this.listContainer || !this.nextCursor || this.loadingMore) return;
		this.loadingMore = true;
		try {
			const page = await this.createClient().listProjectSessionsPage(this.cliGeneration, {
				cursor: this.nextCursor,
				limit: SESSION_PAGE_LIMIT,
			});
			this.nextCursor = page.nextCursor;
			const sorted = [...page.sessions].sort((a, b) => b.updated - a.updated);
			for (const session of sorted) {
				this.sessions.push(session);
				this.renderSessionItem(session);
			}
		} catch (error) {
			console.error("Unable to load more OpenCode sessions", error);
		} finally {
			this.loadingMore = false;
		}
	}

	private renderSessionListError(error: unknown): void {
		if (!this.listContainer) return;
		this.mainContainer?.addClass("is-error");
		this.listContainer.empty();
		this.listContainer.style.removeProperty("width");
		const errorContainer = this.listContainer.createDiv({ cls: "opencode-session-error" });
		errorContainer.createDiv({ cls: "opencode-error", text: sessionListErrorMessage(error) });
		const actions = errorContainer.createDiv({ cls: "opencode-session-error-actions" });
		const retryButton = actions.createEl("button", { text: "Retry", cls: "mod-cta" });
		retryButton.addEventListener("click", () => { void this.loadSessions(); });
		const settingsButton = actions.createEl("button", { text: "Open settings" });
		settingsButton.addEventListener("click", () => this.plugin.openSettings());
	}

	async showSessionDetail(session: OpencodeSession) {
		if (!this.detailContainer) return;
		this.detailContainer.empty();

		this.detailContainer.createEl("h4", { text: session.title || "Untitled" });

		const actions = this.detailContainer.createDiv({ cls: "opencode-session-actions" });

		const restoreBtn = actions.createEl("button", { text: "Restore in terminal", cls: "mod-cta" });
		restoreBtn.addEventListener("click", () => {
			void this.plugin.openTerminalWithSession(session.id, session.directory);
		});

		const copyLinkBtn = actions.createEl("button", { text: "Copy link" });
		copyLinkBtn.addEventListener("click", () => {
			void navigator.clipboard.writeText(sessionLinkMarkdown(session.title, session.id, session.directory))
				.then(() => new Notice("Session link copied"))
				.catch((error) => console.debug("Unable to copy session link", error));
		});

		const exportBtn = actions.createEl("button", { text: "Export to note" });
		exportBtn.addEventListener("click", () => {
			void this.exportSessionToNote(session);
		});

		const deleteBtn = actions.createEl("button", { text: "Delete", cls: "mod-warning" });
		deleteBtn.addEventListener("click", () => {
			new ConfirmDeleteModal(this.app, session.title, async () => {
				const ok = await this.createClient().deleteSession(session.id);
				if (ok) {
					new Notice("Session deleted");
					void this.loadSessions();
					this.detailContainer?.empty();
				}
			}).open();
		});

		this.detailContainer.createDiv({ cls: "opencode-loading", text: "Loading conversation..." });

		let infoData: OpencodeSessionInfo;
		try {
			infoData = await this.createClient().getSessionInfo(session.id, this.cliGeneration);
		} catch (error) {
			this.detailContainer.querySelector(".opencode-loading")?.remove();
			if (error instanceof ExportTooLargeError) {
				this.detailContainer.createDiv({ cls: "opencode-warning", text: "Session too large to preview." });
			} else {
				const reason = error instanceof Error ? error.message : String(error);
				this.detailContainer.createDiv({ cls: "opencode-error", text: `Failed to load conversation: ${reason}` });
			}
			return;
		}
		this.detailContainer.querySelector(".opencode-loading")?.remove();

		const info = this.detailContainer.createDiv({ cls: "opencode-session-info" });
		info.createDiv({ text: `Model: ${infoData.model?.id || "unknown"}` });
		info.createDiv({ text: `Agent: ${infoData.agent || "default"}` });
		info.createDiv({ text: `Tokens: ${infoData.tokens?.input || 0} in / ${infoData.tokens?.output || 0} out` });
		info.createDiv({ text: `Cost: $${(infoData.cost || 0).toFixed(4)}` });

		try {
			const messages = await this.createClient().listSessionMessages(session.id, RECENT_MESSAGE_COUNT);
			this.renderRecentMessages(messages);
		} catch (error) {
			console.error("Failed to load session messages", error);
			this.renderRecentMessages([]);
		}
	}

	private renderRecentMessages(messages: OpencodeSessionMessage[]): void {
		if (!this.detailContainer) return;
		const container = this.detailContainer.createDiv({ cls: "opencode-session-messages" });
		container.createDiv({ cls: "opencode-session-messages-title", text: "Последние сообщения" });
		const recent = messages.slice(-RECENT_MESSAGE_COUNT);
		if (recent.length === 0) {
			container.createDiv({ cls: "opencode-session-messages-empty", text: "нет сообщений" });
			return;
		}
		for (const msg of recent) {
			const text = msg.text.replace(/\s+/g, " ").trim();
			const item = container.createDiv({ cls: "opencode-session-message-item" });
			const header = item.createDiv({ cls: "opencode-session-message-header" });
			header.createSpan({
				cls: "opencode-session-message-role",
				text: msg.role === "assistant" ? "AGENT" : msg.role,
			});
			header.createSpan({ cls: "opencode-session-message-time", text: moment(msg.created).fromNow() });
			item.createDiv({
				cls: "opencode-session-message-text",
				text: text ? (text.length > 200 ? `${text.slice(0, 200)}…` : text) : "(no text)",
			});
		}
	}

	async exportSessionToNote(session: OpencodeSession) {
		try {
			const data = await this.createClient().exportSession(session.id, this.cliGeneration);
			if (!data) {
				new Notice("Failed to export session");
				return;
			}
			await this.exporter.exportToNote(session, data);
		} catch (error) {
			if (error instanceof ExportTooLargeError) {
				new Notice("Session too large to export to note.");
			} else {
				new Notice("Failed to export session.");
			}
		}
	}

	async onClose() {
		this.detachScrollListener();
	}
}

class ConfirmDeleteModal extends Modal {
	private title: string;
	private onConfirm: () => void | Promise<void>;

	constructor(app: App, title: string, onConfirm: () => void | Promise<void>) {
		super(app);
		this.title = title;
		this.onConfirm = onConfirm;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("p", {
			text: `Delete session "${this.title}"? This cannot be undone.`,
		});

		const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
		const cancelBtn = buttonRow.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		const confirmBtn = buttonRow.createEl("button", { text: "Delete", cls: "mod-warning" });
		confirmBtn.addEventListener("click", () => {
			void this.onConfirm();
			this.close();
		});
	}

	onClose() {
		this.contentEl.empty();
	}
}
