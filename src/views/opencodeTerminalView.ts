import { createRequire } from "node:module";
import { ItemView, Keymap, MarkdownView, Notice, WorkspaceLeaf } from "obsidian";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TerminalLinks } from "../modules/terminalLinks";
import { ImageAddon } from "@xterm/addon-image";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { release, tmpdir } from "node:os";
import { mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { absoluteLineReference, deliverFileAttachment, deliverLineReference, FileLineReference, ReferenceDelivery } from "../modules/activeLineReference";
import type OpencodePlugin from "../main";
import { handleTerminalDrop } from "../terminalDrop";
import { EditorServer } from "../editorServer";
import { mentionPath, normalizeVaultPath } from "../utils/path";
import { PtySession } from "../modules/ptySession";
import { TerminalKeyRouter } from "../modules/terminalKeyRouter";
import {
	CLEAR_PICKER_QUERY,
	findOpenCodeScrollRegionRows,
	findOpenCodeScrollbarThumb,
	isOpenCodePicker,
	isMouseEmulationAllowed,
	pickerTargetAtRow,
	SCROLL_PAGE_DOWN,
	SCROLL_PAGE_UP,
	scrollbarDragInput,
	scrollbarPageInput,
} from "../modules/windowsTerminalMouse";
import { LifecycleQueue } from "../modules/lifecycleQueue";
import { handleTerminalContextMenu } from "../modules/terminalContextMenu";
import { loadOpenCodeHotkeys, loadOpenCodeManualCopy, loadOpenCodeSuspendHotkeys } from "../modules/openCodeKeymap";
import { mergeEnvironmentVariables } from "../utils/environment";
import { OpencodeClient, OpencodeError } from "../utils/opencode";
import { createWslWindowsClipboard } from "../modules/wslWindowsClipboard";
import {
	isOpenCodeThemePicker,
	terminalColorQueryResponse,
	ThemePreviewInputBatcher,
} from "../modules/themePreview";

interface VaultWithConfig {
	getConfig?(key: string): string;
}

export const OPENCODE_TERMINAL_VIEW_TYPE = "opencode-terminal";
// LF works as a newline in the opencode TUI (same as Ctrl+J); kitty CSI-u is not decoded in this pipeline (xterm.js + ConPTY).
const SHIFT_ENTER_NEWLINE_SEQUENCE = "\n";

export class OpencodeTerminalView extends ItemView {
	terminal: Terminal | null = null;
	fitAddon: FitAddon | null = null;
	imageAddon: ImageAddon | null = null;
	container: HTMLElement | null = null;
	editorServer: EditorServer | null = null;
	private editorPort: number | undefined;
	private ptySession: PtySession;
	private keyRouter: TerminalKeyRouter;
	private terminalLinks: TerminalLinks | null = null;
	private readonly lifecycle = new LifecycleQueue();
	private closing = false;
	private clipboardTempDirectory: string | null = null;
	private clipboardImageCounter = 0;
	private clipboardImageCleanupTimers: number[] = [];
	private copySelectionOnCtrlC = false;

	constructor(leaf: WorkspaceLeaf, private plugin: OpencodePlugin) {
		super(leaf);
		this.ptySession = this.plugin.createPtySession();
		this.keyRouter = new TerminalKeyRouter();
	}

	getViewType() {
		return OPENCODE_TERMINAL_VIEW_TYPE;
	}

	/** True while the PTY is alive and the TUI accepts session commands. */
	get isTuiReady(): boolean {
		return this.ptySession.isTuiReady && this.ptySession.ptyProcess !== null;
	}

	getDisplayText() {
		return "Opencode";
	}

	getIcon(): string {
		return "terminal";
	}

	setShiftEnterNewline(enabled: boolean): void {
		const terminal = this.terminal;
		if (!terminal) return;
		this.keyRouter.setShiftEnterNewline(
			terminal,
			enabled,
			() => this.sendShiftEnterNewline(terminal),
		);
	}

	private sendShiftEnterNewline(terminal: Terminal): void {
		terminal.input(SHIFT_ENTER_NEWLINE_SEQUENCE, true);
	}

	addFileReference(reference: FileLineReference): ReferenceDelivery {
		const terminal = this.terminal;
		const stdin = this.ptySession.getStdin();
		// Use an absolute path: the terminal can run outside the vault or resume a
		// session with a different working directory.
		const absolute = absoluteLineReference(reference, this.plugin.vaultRoot);
		return deliverLineReference(absolute, {
			ready: !this.closing && !!terminal && !!stdin && stdin.writable && !stdin.destroyed,
			notify: (ref) => this.editorServer?.notifyAtMentioned(ref.filePath, ref.lineStart, ref.lineEnd) ?? false,
			// xterm remains the sole ordered input producer; never write to the PTY.
			paste: (text) => terminal!.paste(text),
		});
	}

	/** Paste `text` into the composer of the running TUI. */
	insertComposerText(text: string): boolean {
		const paste = this.composerPaste();
		if (!paste) return false;
		this.focusTerminal();
		paste(text);
		return true;
	}

	/**
	 * Attach a file to the running TUI by pasting `@path` into the composer.
	 *
	 * The mention is relative to the session working directory, because that
	 * is where the TUI resolves it.
	 *
	 * Args:
	 *   vaultPath: Vault-relative path of the note to attach.
	 *
	 * Returns:
	 *   True when the mention was pasted; false when the TUI is not ready.
	 */
	insertFileReference(vaultPath: string): boolean {
		const paste = this.composerPaste();
		if (!paste) return false;
		this.focusTerminal();
		const cwd = this.plugin.currentTuiCwd
			?? this.plugin.settings.defaultWorkingDirectory
			?? this.plugin.vaultRoot;
		return deliverFileAttachment(mentionPath(vaultPath, cwd, this.plugin.vaultRoot), { ready: true, paste }) !== false;
	}

	/** Terminal paste sink, or null when the TUI cannot take input. */
	private composerPaste(): ((text: string) => void) | null {
		const terminal = this.terminal;
		const stdin = this.ptySession.getStdin();
		if (this.closing || !this.isTuiReady || !terminal || !stdin || !stdin.writable || stdin.destroyed) {
			return null;
		}
		// xterm remains the sole ordered input producer; never write to the PTY.
		return (text) => terminal.paste(text);
	}

	focusTerminal(): void {
		// revealLeaf has finished loading the view. Focus immediately so later
		// note navigation, sidebar collapse, and PTY startup cannot steal focus.
		if (this.closing || this.app.workspace.getActiveViewOfType(OpencodeTerminalView) !== this) return;
		const container = this.container;
		if (!container?.isConnected || container.clientWidth === 0 || container.clientHeight === 0) return;
		this.terminal?.focus();
	}

	async onOpen() {
		const terminalCwd = this.plugin.sessionCwd
			|| this.plugin.settings.defaultWorkingDirectory
			|| this.plugin.vaultRoot;
		const terminalEnvironment = mergeEnvironmentVariables(
			process.env,
			this.plugin.settings.environmentVariables,
		);
		this.copySelectionOnCtrlC = loadOpenCodeManualCopy(terminalCwd, terminalEnvironment, "stable");
		const windowsClipboard = createWslWindowsClipboard({ environment: terminalEnvironment });
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("opencode-terminal-container");
		this.container = container;

		const termContainer = container.createDiv({
			cls: "opencode-terminal",
		});

		// Get computed styles from Obsidian for theme integration
		const isDark = activeDocument.body.classList.contains("theme-dark") ||
		               ((this.app.vault as unknown as VaultWithConfig).getConfig?.("theme") === "obsidian");
		const fallbackBg = isDark ? "#1e1e1e" : "#ffffff";
		const fallbackFg = isDark ? "#d4d4d4" : "#333333";

		const computedStyle = getComputedStyle(activeDocument.body);
		const initialBg = computedStyle.getPropertyValue("--background-primary").trim();
		const initialFg = computedStyle.getPropertyValue("--text-normal").trim();
		const terminalBg = initialBg && initialBg !== "transparent" && initialBg !== "rgba(0, 0, 0, 0)"
			? initialBg
			: fallbackBg;
		const terminalFg = initialFg || fallbackFg;

		termContainer.style.backgroundColor = terminalBg;

		const terminal = new Terminal({
			fontSize: this.plugin.settings.terminalFontSize,
			fontFamily: this.plugin.settings.terminalFontFamily,
			lineHeight: 1.0,
			theme: {
				background: terminalBg,
				foreground: terminalFg,
				cursor: terminalFg,
				cursorAccent: terminalBg,
				selectionBackground: isDark ? "#264f78" : "#add6ff",
				black: "#666666",
				red: isDark ? "#f44747" : "#cd3131",
				green: isDark ? "#6a9955" : "#0bc765",
				yellow: isDark ? "#dcdcaa" : "#e5e510",
				blue: isDark ? "#569cd6" : "#2470fe",
				magenta: isDark ? "#c586c0" : "#bc3fbc",
				cyan: "#4ec9b0",
				white: terminalFg,
			},
			cursorBlink: true,
			scrollback: 10000,
			convertEol: false,
			windowOptions: {
				getWinSizePixels: true,
				getCellSizePixels: true,
			},
			windowsPty: process.platform === "win32"
				? { backend: "conpty", buildNumber: Number.parseInt(release().split(".")[2], 10) }
				: undefined,
			allowProposedApi: true,
		});

		const fitAddon = new FitAddon();
		terminal.loadAddon(fitAddon);

		const imageAddon = new ImageAddon({
			enableSizeReports: false,
			iipSupport: false,
		});
		terminal.loadAddon(imageAddon);
		this.imageAddon = imageAddon;

		terminal.loadAddon(new UnicodeGraphemesAddon());

		terminal.open(termContainer);
		const terminalLinks = new TerminalLinks(terminal, {
			vaultRoot: this.plugin.vaultRoot,
			wslDistro: terminalEnvironment.WSL_DISTRO_NAME,
			hasNote: path => Boolean(this.app.vault.getFileByPath(path)?.extension.toLowerCase() === "md"),
			isModEvent: event => Boolean(Keymap.isModEvent(event)),
			openExternal: url => {
				const electron = createRequire(__filename)("electron") as { shell: { openExternal(url: string): Promise<void> } };
				return electron.shell.openExternal(url);
			},
			openNote: async (target, event) => {
				const file = this.app.vault.getFileByPath(target.path);
				if (!file) return;
				const leaf = this.app.workspace.getLeaf(Keymap.isModEvent(event));
				await leaf.openFile(file, { active: true, state: target.line ? { mode: "source" } : undefined });
				if (target.line && leaf.view instanceof MarkdownView) {
					const editor = leaf.view.editor;
					const line = Math.min(target.line - 1, editor.lineCount() - 1);
					const ch = Math.min((target.column ?? 1) - 1, editor.getLine(line).length);
					editor.setCursor({ line, ch });
					editor.scrollIntoView({ from: { line, ch }, to: { line, ch } }, true);
				}
			},
			onError: error => {
				console.warn("Could not open terminal link", error);
				new Notice("Could not open terminal link");
			},
		});
		terminalLinks.attach(termContainer);
		this.terminalLinks = terminalLinks;
		this.register(() => terminalLinks.dispose());
		// OpenCode changes xterm's OSC colors while previewing. Its `system` theme
		// must still query Obsidian's host palette, not the preceding preview.
		for (const [osc, property] of [[10, "--text-normal"], [11, "--background-primary"]] as const) {
			const handler = terminal.parser.registerOscHandler(osc, (data) => {
				if (data !== "?") return false;
				const body = this.containerEl.ownerDocument.body;
				const dark = body.classList.contains("theme-dark") ||
					((this.app.vault as unknown as VaultWithConfig).getConfig?.("theme") === "obsidian");
				const value = getComputedStyle(body).getPropertyValue(property).trim();
				const fallback = osc === 10
					? (dark ? "#d4d4d4" : "#333333")
					: (dark ? "#1e1e1e" : "#ffffff");
				const response = terminalColorQueryResponse(osc, value) ?? terminalColorQueryResponse(osc, fallback);
				if (response) terminal.input(response, false);
				return true;
			});
			this.register(() => handler.dispose());
		}
		let scrollbarRail: HTMLElement | null = null;
		let scrollbarThumb: HTMLElement | null = null;
		if (process.platform === "win32") {
			termContainer.addClass("is-windows");
			scrollbarRail = termContainer.createDiv({ cls: "opencode-terminal-scrollbar" });
			scrollbarThumb = scrollbarRail.createDiv({ cls: "opencode-terminal-scrollbar-thumb" });
		}
		// ponytail: DOM renderer instead of the atlas addons. WebglAddon and
		// CanvasAddon rasterise glyphs into an atlas scaled by devicePixelRatio; at
		// fractional DPR (150% display scaling) glyph size desyncs from the cell,
		// letters render tiny in a full-size cell while the cursor looks normal. DOM
		// text has no atlas, so glyph and cell always share one measurement. Revisit
		// when xterm handles fractional DPR atlases correctly.
		this.terminal = terminal;
		this.fitAddon = fitAddon;

		let themeInitialized = false;
		// Dynamic theme update to match Obsidian colors precisely once DOM is mounted
		const updateTheme = () => {
			if (!terminal || themeInitialized) return;
			const docBody = this.containerEl.ownerDocument.body;
			const computedStyle = getComputedStyle(docBody);
			const currentIsDark = docBody.classList.contains("theme-dark") ||
			                     ((this.app.vault as unknown as VaultWithConfig).getConfig?.("theme") === "obsidian");

			const bg = computedStyle.getPropertyValue("--background-primary").trim();
			const fg = computedStyle.getPropertyValue("--text-normal").trim();

			// Only update if we get valid computed values
			if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
				termContainer.style.backgroundColor = bg;

				terminal.options.theme = {
					background: bg,
					foreground: fg || (currentIsDark ? "#d4d4d4" : "#333333"),
					cursor: fg || (currentIsDark ? "#d4d4d4" : "#333333"),
					cursorAccent: bg,
					selectionBackground: computedStyle.getPropertyValue("--text-selection").trim() || (currentIsDark ? "#264f78" : "#add6ff"),
					black: computedStyle.getPropertyValue("--text-faint").trim() || "#666666",
					red: computedStyle.getPropertyValue("--text-error").trim() || (currentIsDark ? "#f44747" : "#cd3131"),
					green: computedStyle.getPropertyValue("--text-success").trim() || (currentIsDark ? "#6a9955" : "#0bc765"),
					yellow: computedStyle.getPropertyValue("--text-warning").trim() || (currentIsDark ? "#dcdcaa" : "#e5e510"),
					blue: computedStyle.getPropertyValue("--text-accent").trim() || (currentIsDark ? "#569cd6" : "#2470fe"),
					magenta: computedStyle.getPropertyValue("--text-accent-hover").trim() || (currentIsDark ? "#c586c0" : "#bc3fbc"),
					cyan: "#4ec9b0",
					white: fg || (currentIsDark ? "#d4d4d4" : "#333333"),
				};
				themeInitialized = true;
			}
		};

		// Debounced fit function to avoid excessive calls
		let fitTimeout: number | null = null;
		const fitDelay = process.platform === "win32" ? 150 : 50;
		// Obsidian's status bar overlays the bottom of the leaf; reserve its height
		// so the TUI's last row stays visible.
		const applyStatusBarPadding = () => {
			const statusBar = container.ownerDocument.querySelector<HTMLElement>(".status-bar");
			container.style.paddingBottom = statusBar ? `${statusBar.offsetHeight}px` : "0px";
		};
		const doFit = () => {
			if (fitTimeout) window.clearTimeout(fitTimeout);
			fitTimeout = window.setTimeout(() => {
				if (termContainer.clientWidth > 0 && termContainer.clientHeight > 0) {
					try {
						updateTheme();
						applyStatusBarPadding();
						fitAddon.fit();
						terminal.refresh(0, terminal.rows - 1);
						this.ptySession.sendResize(terminal);
					} catch (err) {
						console.warn("Fit failed:", err);
					}
				}
			}, fitDelay);
		};

		// Initial fit with multiple attempts to ensure proper sizing
		window.setTimeout(doFit, 0);
		window.setTimeout(doFit, 100);
		window.setTimeout(doFit, 300);
		window.setTimeout(doFit, 500);

		// Observe container resize
		const resizeObserver = new ResizeObserver(() => {
			doFit();
		});
		resizeObserver.observe(termContainer);
		resizeObserver.observe(container);
		this.register(() => resizeObserver.disconnect());

		// Listen to workspace events
		this.registerEvent(
			this.app.workspace.on("resize", () => {
				doFit();
			})
		);

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				doFit();
			})
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.focusTerminal())
		);

		// Obsidian fires no event when a modal (e.g. Settings) closes, and
		// active-leaf-change does not fire either. Watch the body for the modal
		// container disappearing and reclaim focus only on the true->false edge,
		// so ordinary UI clicks keep their own focus target.
		const modalDocument = this.containerEl.ownerDocument;
		let hadModal = !!modalDocument.querySelector(".modal-container");
		const modalObserver = new MutationObserver(() => {
			const hasModal = !!modalDocument.querySelector(".modal-container");
			if (hadModal && !hasModal) {
				window.setTimeout(() => this.focusTerminal(), 0);
			}
			hadModal = hasModal;
		});
		modalObserver.observe(modalDocument.body, { childList: true });
		this.register(() => modalObserver.disconnect());

		// Handle window resize
		window.addEventListener("resize", doFit);
		this.register(() => window.removeEventListener("resize", doFit));

		const themePreviewInput = new ThemePreviewInputBatcher((data) => this.ptySession.writeStdin(data), termContainer.win);
		const inputDisposable = terminal.onData((data: string) => {
			themePreviewInput.send(data, isOpenCodeThemePicker(terminal.buffer.active, terminal.rows));
		});
		this.register(() => {
			inputDisposable.dispose();
			themePreviewInput.dispose();
		});

		const terminalCellAt = (event: MouseEvent | WheelEvent) => {
			const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
			if (!screen) return null;
			const rect = screen.getBoundingClientRect();
			return {
				column: Math.floor((event.clientX - rect.left) / (rect.width / terminal.cols)),
				row: Math.max(0, Math.min(terminal.rows - 1,
					Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows)))),
			};
		};

		let scrollbarDragRow: number | null = null;
		let scrollbarDragOffset = 0;
		let scrollbarDragTrackRows = terminal.rows;
		let scrollbarDragThumbRows = terminal.rows;
		const updateScrollbar = () => {
			if (!scrollbarRail || !scrollbarThumb) return;
			const thumb = findOpenCodeScrollbarThumb(terminal.buffer.active, terminal.rows);
			scrollbarRail.toggleClass("is-active", Boolean(thumb));
			if (!thumb || scrollbarRail.hasClass("is-dragging")) return;
			const trackRows = findOpenCodeScrollRegionRows(terminal.buffer.active, terminal.rows);
			scrollbarRail.style.height = `${trackRows / terminal.rows * 100}%`;
			scrollbarThumb.style.top = `${thumb.startRow / trackRows * 100}%`;
			scrollbarThumb.style.height = `${(thumb.endRow - thumb.startRow + 1) / trackRows * 100}%`;
		};
		const renderDisposable = terminal.onRender(updateScrollbar);
		this.register(() => renderDisposable.dispose());

		const emulationAllowed = (): boolean =>
			isMouseEmulationAllowed(process.platform, terminal.modes.mouseTrackingMode);
		let loggedMouseTrackingMode = false;
		const logMouseTrackingMode = () => {
			if (loggedMouseTrackingMode) return;
			loggedMouseTrackingMode = true;
			console.log(`[obsidian-opencode] mouseTrackingMode=${terminal.modes.mouseTrackingMode}`);
		};
		termContainer.addEventListener("mousedown", logMouseTrackingMode, true);
		this.register(() => termContainer.removeEventListener("mousedown", logMouseTrackingMode, true));

		const handleMessageWheel = (event: WheelEvent) => {
			if (!emulationAllowed() || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			terminal.input(event.deltaY < 0 ? SCROLL_PAGE_UP : SCROLL_PAGE_DOWN, true);
		};
		termContainer.addEventListener("wheel", handleMessageWheel, { capture: true, passive: false });
		this.register(() => termContainer.removeEventListener("wheel", handleMessageWheel, true));

		const handleScrollbarMouse = (event: MouseEvent) => {
			if (!emulationAllowed() || event.button !== 0) return;
			if ((event.target as Element).closest(".opencode-terminal-scrollbar")) return;
			const cell = terminalCellAt(event);
			const thumb = findOpenCodeScrollbarThumb(terminal.buffer.active, terminal.rows);
			if (!cell || !thumb) return;
			if (Math.abs(cell.column - thumb.column) <= 3 && cell.row >= thumb.startRow && cell.row <= thumb.endRow) {
				scrollbarDragRow = cell.row;
				scrollbarDragTrackRows = findOpenCodeScrollRegionRows(terminal.buffer.active, terminal.rows);
				scrollbarDragThumbRows = thumb.endRow - thumb.startRow + 1;
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			const input = scrollbarPageInput(thumb, cell.column, cell.row);
			if (!input) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			terminal.input(input, true);
		};
		termContainer.addEventListener("mousedown", handleScrollbarMouse, true);
		const handleScrollbarRailMouse = (event: MouseEvent) => {
			if (!emulationAllowed() || event.button !== 0) return;
			const cell = terminalCellAt(event);
			const thumb = findOpenCodeScrollbarThumb(terminal.buffer.active, terminal.rows);
			if (!cell || !thumb) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if ((event.target as Element).closest(".opencode-terminal-scrollbar-thumb")) {
				scrollbarDragRow = cell.row;
				scrollbarDragTrackRows = findOpenCodeScrollRegionRows(terminal.buffer.active, terminal.rows);
				scrollbarDragThumbRows = thumb.endRow - thumb.startRow + 1;
				const thumbRect = scrollbarThumb?.getBoundingClientRect();
				scrollbarDragOffset = thumbRect ? event.clientY - thumbRect.top : 0;
				scrollbarRail?.addClass("is-dragging");
				return;
			}
			terminal.input(cell.row < thumb.startRow ? SCROLL_PAGE_UP : SCROLL_PAGE_DOWN, true);
		};
		scrollbarRail?.addEventListener("mousedown", handleScrollbarRailMouse);
		const handleScrollbarDrag = (event: MouseEvent) => {
			if (scrollbarDragRow === null) return;
			const cell = terminalCellAt(event);
			if (!cell) return;
			if (scrollbarRail?.hasClass("is-dragging") && scrollbarThumb) {
				const railRect = scrollbarRail.getBoundingClientRect();
				const maximumTop = Math.max(0, railRect.height - scrollbarThumb.offsetHeight);
				const top = Math.max(0, Math.min(maximumTop,
					event.clientY - railRect.top - scrollbarDragOffset));
				scrollbarThumb.style.top = `${top}px`;
			}
			const input = scrollbarDragInput(
				scrollbarDragRow,
				cell.row,
				scrollbarDragTrackRows,
				scrollbarDragThumbRows,
			);
			event.preventDefault();
			event.stopImmediatePropagation();
			if (!input) return;
			scrollbarDragRow = cell.row;
			terminal.input(input, true);
		};
		const stopScrollbarDrag = (event: MouseEvent) => {
			if (scrollbarDragRow === null) return;
			scrollbarDragRow = null;
			scrollbarRail?.removeClass("is-dragging");
			window.setTimeout(updateScrollbar, 50);
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		const ownerDocument = termContainer.ownerDocument;
		ownerDocument.addEventListener("mousemove", handleScrollbarDrag, true);
		ownerDocument.addEventListener("mouseup", stopScrollbarDrag, true);
		this.register(() => {
			termContainer.removeEventListener("mousedown", handleScrollbarMouse, true);
			scrollbarRail?.removeEventListener("mousedown", handleScrollbarRailMouse);
			ownerDocument.removeEventListener("mousemove", handleScrollbarDrag, true);
			ownerDocument.removeEventListener("mouseup", stopScrollbarDrag, true);
		});

		const isMouseClickableTui = (): boolean => {
			return emulationAllowed() && isOpenCodePicker(terminal.buffer.active, terminal.rows);
		};
		const moveCursorOnMouseDown = (event: MouseEvent) => {
			terminal.focus();
			if (!emulationAllowed() || event.button !== 0 || isMouseClickableTui()) return;
			const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
			if (!screen) return;
			const rect = screen.getBoundingClientRect();
			const row = Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows));
			const buffer = terminal.buffer.active;
			if (row !== buffer.cursorY) return;
			const column = Math.max(0, Math.min(terminal.cols - 1,
				Math.floor((event.clientX - rect.left) / (rect.width / terminal.cols))));
			const delta = column - buffer.cursorX;
			if (delta === 0) return;
			window.setTimeout(() => {
				terminal.input((delta < 0 ? "\x1b[D" : "\x1b[C").repeat(Math.abs(delta)), true);
			}, 0);
		};
		termContainer.addEventListener("mousedown", moveCursorOnMouseDown);
		this.register(() => termContainer.removeEventListener("mousedown", moveCursorOnMouseDown));

		const handlePickerMouse = (event: MouseEvent) => {
			if (!emulationAllowed() || event.button !== 0 || !isMouseClickableTui()) return;
			const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
			if (!screen) return;
			const rect = screen.getBoundingClientRect();
			const clickedRow = Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows));
			event.preventDefault();
			event.stopImmediatePropagation();
			terminal.focus();
			if (event.type === "mouseup") {
				const targetText = pickerTargetAtRow(terminal.buffer.active, clickedRow);
				if (!targetText) return;
				terminal.input(CLEAR_PICKER_QUERY + targetText + "\r", true);
			}
		};
		termContainer.addEventListener("mousedown", handlePickerMouse, true);
		termContainer.addEventListener("mouseup", handlePickerMouse, true);
		this.register(() => {
			termContainer.removeEventListener("mousedown", handlePickerMouse, true);
			termContainer.removeEventListener("mouseup", handlePickerMouse, true);
		});

		// Obsidian builds a native Cut/Copy/Paste menu for any right click inside a
		// view, and that menu closes the one OpenCode draws itself. Cancel the event
		// for the whole terminal instead; the right-click SGR report reaches the TUI
		// through mousedown/mouseup and is unaffected.
		const writeImagePng = windowsClipboard?.writeImagePng;
		const suppressHostContextMenu = (event: MouseEvent) => {
			const screen = writeImagePng ? terminal.element?.querySelector<HTMLElement>(".xterm-screen") : null;
			handleTerminalContextMenu(event, screen && writeImagePng ? {
				grid: {
					cols: terminal.cols,
					rows: terminal.rows,
					rect: screen.getBoundingClientRect(),
				},
				getImageAt: (column, viewportRow) =>
					imageAddon.getImageAtBufferCell(column, terminal.buffer.active.viewportY + viewportRow) ?? null,
				writeImagePng: (png) => {
					void writeImagePng!(png).then(() => {
						new Notice("Copied terminal image to the Windows clipboard.");
					}, (error) => {
						const detail = error instanceof Error ? error.message : String(error);
						new Notice(`Windows clipboard: ${detail}`);
					});
				},
			} : null);
		};
		termContainer.addEventListener("contextmenu", suppressHostContextMenu, true);
		this.register(() => termContainer.removeEventListener("contextmenu", suppressHostContextMenu, true));

		// Keep this server private to the embedded OpenCode process. Publishing a
		// lock file would also connect unrelated OpenCode processes in this vault.
		this.editorServer = new EditorServer({ publishLock: false });
		try {
			this.editorPort = await this.editorServer.start(this.plugin.vaultRoot);
		} catch (err) {
			console.warn("OpenCode editor server failed to start:", err);
			this.editorServer = null;
			this.editorPort = undefined;
		}

		// Wait until the container has been fully mounted and has a non-zero size,
		// then fit the terminal and spawn the PTY with the exact correct initial size.
		// This is extremely important for Flatpak/sandboxed PTY compatibility!
		const spawnWithCorrectSize = () => {
			if (termContainer.clientWidth > 0 && termContainer.clientHeight > 0) {
				try {
					applyStatusBarPadding();
					fitAddon.fit();
				} catch (e) {
					console.warn("Initial fit failed:", e);
				}
				void this.lifecycle.enqueue(() => this.spawnPty(terminal));
			} else {
				window.setTimeout(spawnWithCorrectSize, 50);
			}
		};
		spawnWithCorrectSize();

		// Register key interception and drag/drop
		this.keyRouter.register({
			app: this.app,
			terminal,
			container,
			shiftEnterNewline: this.plugin.settings.shiftEnterNewline,
			onShiftEnterNewline: () => this.sendShiftEnterNewline(terminal),
			reservedTerminalHotkeys: loadOpenCodeHotkeys(terminalCwd, terminalEnvironment),
			suspendTerminalHotkeys: loadOpenCodeSuspendHotkeys(terminalCwd, terminalEnvironment),
			onSuspendBlocked: () => new Notice("Cannot suspend the terminal inside Obsidian. Close or restart it instead."),
			clipboard: windowsClipboard ?? undefined,
			copySelectionOnCtrlC: () => this.copySelectionOnCtrlC,
			onClipboardError: (message) => new Notice(message),
			onClipboardImagePaste: (png) => {
				if (!this.clipboardTempDirectory) {
					this.clipboardTempDirectory = mkdtempSync(join(tmpdir(), "obsidian-opencode-clipboard-"));
				}
				const imagePath = join(this.clipboardTempDirectory, `clipboard-${++this.clipboardImageCounter}.png`);
				writeFileSync(imagePath, png, { mode: 0o600 });
				terminal.paste(imagePath);
				const cleanupTimer = window.setTimeout(() => {
					this.clipboardImageCleanupTimers = this.clipboardImageCleanupTimers.filter((timer) => timer !== cleanupTimer);
					try { unlinkSync(imagePath); } catch { /* already removed during terminal close */ }
					if (this.clipboardTempDirectory) {
						try {
							if (readdirSync(this.clipboardTempDirectory).length === 0) {
								rmdirSync(this.clipboardTempDirectory);
								this.clipboardTempDirectory = null;
							}
						} catch { /* directory was already removed */ }
					}
				}, 60_000);
				this.clipboardImageCleanupTimers.push(cleanupTimer);
			},
		});
		this.register(() => this.keyRouter.dispose());

		// Handle drag and drop for files and folders
		const dragOverHandler = (e: DragEvent) => {
			const target = e.target as Node;
			if (!container.contains(target)) return;
			e.preventDefault();
		};

		const dropHandler = (e: DragEvent) => {
			const target = e.target as Node;
			if (!container.contains(target)) return;

			e.preventDefault();
			e.stopImmediatePropagation();

			const dragMgr = (this.app as unknown as Record<string, unknown>).dragManager as { draggable?: unknown } | undefined;
			handleTerminalDrop({
				dragManager: dragMgr,
				dataTransfer: e.dataTransfer,
				terminalInput: this.ptySession.getStdin() ? (data: string) => terminal.input(data, true) : undefined,
				terminalPaste: this.ptySession.getStdin() ? (text: string) => terminal.paste(text) : undefined,
				onFileDrop: this.editorServer ? (filePath: string) => {
					const normalized = normalizeVaultPath(filePath, this.plugin.vaultRoot);
					return this.editorServer!.notifyAtMentioned(normalized);
				} : undefined
			});
		};

		container.addEventListener('dragover', dragOverHandler, true);
		container.addEventListener('drop', dropHandler, true);
		this.register(() => {
			container.removeEventListener('dragover', dragOverHandler, true);
			container.removeEventListener('drop', dropHandler, true);
		});

	}

	async restartPty(): Promise<void> {
		await this.lifecycle.enqueue(async () => {
			if (this.closing) return;
			await this.ptySession.kill();
			if (this.terminal && !this.closing) {
				this.terminal.reset();
				try {
					this.fitAddon?.fit();
				} catch (error) {
					console.warn("Restart fit failed:", error);
				}
				await this.spawnPty(this.terminal);
				this.ptySession.sendResize(this.terminal);
			}
		});
	}

	private async spawnPty(terminal: Terminal): Promise<void> {
		const defaultCwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
		const cwd = this.plugin.sessionCwd || defaultCwd;
		// Survives the one-time sessionCwd reset below: the session-switch
		// bridge needs to know which directory the running TUI is rooted in.
		this.plugin.currentTuiCwd = cwd;
		const configuredPath = this.plugin.settings.opencodePath || "opencode";
		let opencodePath: string;
		try {
			const compatibility = await new OpencodeClient(
				configuredPath,
				cwd,
				this.plugin.settings.environmentVariables
			).checkCompatibility();
			opencodePath = compatibility.executable;
			const terminalEnvironment = mergeEnvironmentVariables(
				process.env,
				this.plugin.settings.environmentVariables,
			);
			this.copySelectionOnCtrlC = loadOpenCodeManualCopy(cwd, terminalEnvironment, compatibility.generation);
		} catch (error) {
			const message = error instanceof OpencodeError
				? error.message
				: "Unable to verify the configured OpenCode executable.";
			terminal.writeln(`\r\n${message}\r\n`);
			return;
		}
		if (this.closing) return;

		let args: string[] = [];
		if (this.plugin.sessionArgs) {
			args = [...this.plugin.sessionArgs];
		} else {
			args = this.plugin.settings.newSessionArgs
				? this.plugin.settings.newSessionArgs.split(/\s+/).filter(Boolean)
				: [];
		}

		// Clear one-time session args after reading them
		const routeSessionId = this.plugin.pendingRouteSessionId;
		this.plugin.sessionArgs = null;
		this.plugin.sessionCwd = null;
		this.plugin.pendingRouteSessionId = null;

		// Handle pending prompt from @opencode editor suggest
		if (this.plugin.pendingPrompt) {
			args.push("--prompt", this.plugin.pendingPrompt);
			this.plugin.pendingPrompt = null;
		}

		this.ptySession.spawn(terminal, {
			opencodePath,
			cwd,
			args,
			environmentVariables: this.plugin.settings.environmentVariables,
			editorPort: this.editorPort,
			routeSessionId: routeSessionId ?? undefined,
		});

		// Pre-fill the active note as an @mention, on every open. Waits for the
		// TUI to be ready instead of a fixed delay: ConPTY takes seconds to
		// start and the app discards input while it initialises, so a timer is
		// unreliable, and the child's first byte is ConPTY housekeeping, not the
		// TUI. No Enter: the mention menu stays open for the user to confirm.
		// Existing composer text is left untouched.
		const attachPath = this.plugin.pendingAttachPath;
		this.plugin.pendingAttachPath = null;
		if (attachPath) {
			this.ptySession.onTuiReady(() => {
				if (this.closing || this.terminal !== terminal || !this.ptySession.getStdin()) return;
				terminal.input(`@${mentionPath(attachPath, cwd, this.plugin.vaultRoot)}`, true);
			});
		}
	}

	async onClose() {
		this.closing = true;
		this.terminalLinks?.dispose();
		this.terminalLinks = null;
		await this.lifecycle.enqueue(async () => {
			if (this.editorServer) {
				await this.editorServer.stop();
				this.editorServer = null;
				this.editorPort = undefined;
			}
			await this.plugin.closePtySession(this.ptySession);
			if (this.terminal) {
				try {
					this.terminal.dispose();
				} catch {
					// xterm canvas addon may throw on dispose
				}
				this.terminal = null;
				this.imageAddon = null;
			}
			this.keyRouter.dispose();
			for (const timer of this.clipboardImageCleanupTimers) window.clearTimeout(timer);
			this.clipboardImageCleanupTimers = [];
			if (this.clipboardTempDirectory) {
				rmSync(this.clipboardTempDirectory, { recursive: true, force: true });
				this.clipboardTempDirectory = null;
				this.clipboardImageCounter = 0;
			}
		});
	}

}
