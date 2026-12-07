import { EditorView, keymap } from "@codemirror/view";
// Side-effect only: registers the bundled document fonts' @font-face rules.
// Imported first so every face is on document.fonts before the first
// pagination pass — see ./fontfaces for why the ordering matters.
import "./fontfaces";

// macOS gets native window decorations (see tauri.macos.conf.json), so our
// Windows-style custom title bar — and its min/maximize/close buttons, which
// would otherwise sit duplicated under the real traffic lights — only belongs
// on the platforms where decorations are off. Shortcut labels and the few
// Mac-specific key bindings come from the same platform module.
import {
  isMac as isMacOS,
  isWindows,
  formatShortcut,
  localizeShortcutLabels,
} from "./platform";
import { cellSpellcheck, recheckWord, spellUnderlines } from "./spellcheck";
import { editorSetup, rawViewExtensions } from "./setup";
import {
  Compartment,
  Prec,
  StateCommand,
  TransactionSpec,
} from "@codemirror/state";
import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { MenuItem, showContextMenu } from "./contextmenu";
import {
  htmlToMarkdown,
  htmlHasRichFormatting,
  looksLikeMarkdown,
  tsvToMarkdownTable,
} from "./paste";
import { insertTable, insertTableSized, tableMenuItems } from "./tablewidget";
import { countWords } from "./wordcount";
import {
  EDITOR_WIDTHS,
  editorMaxWidthCss,
  parseEditorWidth,
  type EditorWidth,
} from "./editorwidth";
import {
  changedRange,
  createDocumentState,
  documentLineBreakInput,
  insertedLength,
  serializeDocument,
  toDocumentLineBreaks,
} from "./document";
import { citationCompletion, citationHover } from "./citations";
import { refreshLiveCitations } from "./livecitations";
import {
  applyMeta,
  frontMatter,
  parseMeta,
  type DocMeta,
  type MetaFormat,
  headerLength,
  setHeaderLines,
} from "./meta";
import {
  DEFAULT_STYLE,
  EXAMPLE_BIB,
  headerEntries,
  setupFromHeader,
  templateText,
  type CitationSetup,
} from "./citationsetup";
import {
  currentReferences,
  describeSources,
  forgetLoadedReferences,
  referencesLabel,
  syncReferences,
} from "./references";
import { PortabilityMode, portabilityExtensions } from "./portability";
import { livePreviewExtensions } from "./livepreview";
import { imageReferenceAt, type ImageReference } from "./imageref";
import {
  getCurrentDocumentPath,
  IMAGE_EXTENSIONS,
  loadLocalImagesForExport,
  relativizeUnderDocument,
  setCurrentDocumentPath,
} from "./localimages";
import {
  applyLink,
  changeCase,
  type CaseMode,
  clearFormatting,
  collectHeadings,
  cursorLineEnd,
  cursorLineStart,
  deleteHardBreakBackward,
  hardBreakEnter,
  imageMarkup,
  insertAdmonition,
  insertMath,
  insertPageBreak,
  insertTableOfContents,
  linkAt,
  paragraphEnter,
  setAlignment,
  setHeading,
  toggleBold,
  toggleBulletList,
  toggleHighlight,
  toggleInlineCode,
  toggleItalic,
  toggleOrderedList,
  toggleStrikethrough,
  toggleSubscript,
  toggleSuperscript,
  toggleQuote,
  toggleTaskList,
  toggleUnderline,
} from "./commands";
import { footnoteDefPos, footnoteRefPos } from "./footnotes";
import { ADMONITIONS, ADMONITION_KINDS } from "./admonitions";
import {
  addReplySpec,
  commentsExtension,
  createCommentSpec,
  deleteResolvedSpec,
  deleteThreadSpec,
  parseComments,
  setResolvedSpec,
} from "./comments";
import {
  acceptAllChanges,
  acceptAtCursor,
  criticExtension,
  nextChange,
  parseCritic,
  regionAt,
  rejectAllChanges,
  rejectAtCursor,
  trackingExtension,
} from "./critic";
import { renderSidebar } from "./sidebar";
import { renderOutline } from "./outline";
import { openSearchPanel } from "@codemirror/search";
import {
  buildPrintCss,
  type EmbeddedFontFace,
  MARGIN_RE,
  marginToPx,
  parsePageConfig,
  PRINT_FONT_PX,
  wrapStandaloneHtml,
  setPageConfigSpec,
  renderDocumentHtmlAsync,
  type CitationRenderer,
  type RenderedCitations,
  tolerantRenderer,
} from "./export";
import { fitImagesToPage, IMAGE_PAGE_SLACK_PX } from "./imagefit";
import { embedFontsForExport } from "./fontEmbeds";
import {
  DEFAULT_FONT_ID,
  DOCUMENT_FONTS,
  fontFamily,
  fontStack,
  isFontId,
} from "./fonts";
import { linkHrefForClick, sanitizeDocumentHtml } from "./sanitize";
import {
  collectRecoveryDrafts,
  discardDraft,
  draftName,
  recoveryKey,
  writeDraft,
} from "./recovery";
import {
  clampSelection,
  coalesce,
  decideExternalChange,
  serialize,
} from "./filewatch";
import {
  loadRemoteImagePreference,
  setRemoteImagesAllowed,
  storeRemoteImagePreference,
} from "./remoteimages";
import { Previewer } from "pagedjs";
import {
  BreakToken,
  extractPageBreaks,
  pageAt,
  pageBreaksField,
  PageBreak,
  setPageBreaks,
} from "./pagination";
import { getVersion } from "@tauri-apps/api/app";
import {
  clearSkippedVersion,
  dueForRecheck,
  isVersionSkipped,
  RECHECK_POLL_MS,
  releaseNotesText,
  skipVersion,
} from "./updates";
import thirdPartyLicenses from "../THIRD_PARTY_LICENSES.md?raw";

// Uncaught errors must be visible, not lost in an invisible console.
const errorBar = document.getElementById("error-bar")!;
const errorText = document.getElementById("error-text")!;
document.getElementById("btn-dismiss-error")!.addEventListener("click", () => {
  errorBar.hidden = true;
});
function reportError(message: string) {
  errorText.textContent = message;
  errorBar.hidden = false;
}
// Paged.js internals can hiccup during best-effort measurement: while
// fragmenting content across a page it walks the DOM and dereferences a node
// that's momentarily null — a trailing layout callback touches the measure
// container we already cleared (null nextSibling), or its split/rebuild code
// reads getAttribute/parentNode off a null node. These are Paged.js bugs, not
// ours (our own code guards every such access with optional chaining), the
// document is never affected, and they must not red-flag the app. In dev the
// stack names the pagedjs module; the production bundle is one file, so we also
// match the null-property-read signature on the DOM-walk fields Paged.js uses.
const PAGEDJS_NULL_READ =
  /reading '?(nextSibling|previousSibling|getAttribute|parentNode|firstChild|appendChild|childNodes|dataset)'?/;
function isPagedjsInternalError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? (err.stack ?? "") : "";
  return stack.includes("pagedjs") || PAGEDJS_NULL_READ.test(msg);
}
window.addEventListener("error", (e) => {
  if (e.filename?.includes("pagedjs") || PAGEDJS_NULL_READ.test(e.message)) {
    console.error("[monoleaf] pagedjs internal error:", e.message);
    return;
  }
  reportError(`${e.message} (${e.filename?.split("/").pop()}:${e.lineno})`);
});
window.addEventListener("unhandledrejection", (e) => {
  reportError(`Unhandled: ${String(e.reason)}`);
});

// Open and save targets. PDF appears in neither: it is not a document Monoleaf
// opens or writes, it is a format converted into one — see IMPORT_FILTERS and
// File ▸ Import from PDF. (The backend's write_file refuses the extension too.)
const MARKDOWN_FILTERS = [
  { name: "Markdown", extensions: ["md", "markdown"] },
  { name: "All files", extensions: ["*"] },
];

// Import targets: formats converted to Markdown rather than opened as-is.
const IMPORT_FILTERS = [{ name: "PDF", extensions: ["pdf"] }];

// Browse-for-an-image target (Insert Image dialog, and the extension check on
// a drag-and-drop). Kept in sync with IMAGE_EXTENSIONS (localimages.ts),
// which is itself kept in sync with lib.rs's image_mime_type.
const IMAGE_FILTERS = [{ name: "Images", extensions: IMAGE_EXTENSIONS }];

let currentPath: string | null = null;
let dirty = false;

// The text this window last read from or wrote to `currentPath`: what it
// believes is on disk. A change event is judged against this (see
// ./filewatch), which is how Monoleaf's own saves are told apart from someone
// else's. Null when the window has never been in step with the file: a
// recovered draft, or no file at all.
let diskBaseline: string | null = null;

// File name to offer on first save for a document that has no path yet, set
// when a PDF is imported (from its title metadata or its file name). Purely a
// suggestion: it names the window and seeds the Save dialog, and is cleared as
// soon as the document has a real path.
let suggestedName: string | null = null;

// This window's identity. The config-defined window is "main"; File ▸ Open /
// New, opening multiple files, and file-association launches spawn additional
// "win-N" windows, each an independent document (see open_document_window in
// the Rust backend).
const thisWindow = getCurrentWindow();
const windowLabel = thisWindow.label;
const isMainWindow = windowLabel === "main";

const fileNameEl = document.getElementById("file-name")!;

function fileLabel(): string {
  if (currentPath === null) return suggestedName ?? "Untitled";
  const parts = currentPath.split(/[\\/]/);
  return parts[parts.length - 1] || currentPath;
}

// True from the moment the open file is reported gone until it is readable
// again (it came back, or the user saved it). Shown in the status bar, and it
// keeps autosave from quietly writing the old name back (see
// scheduleAutosaveRecovery). Declared before refreshTitle, which reads it and
// may run during startup.
let missingOnDisk = false;

function refreshTitle() {
  const label = `${dirty ? "● " : ""}${fileLabel()}`;
  // The status bar also says when the file is gone from disk; the window
  // title stays the plain label (see the note on its format below).
  fileNameEl.textContent = missingOnDisk ? `${label} (not on disk)` : label;
  fileNameEl.title = missingOnDisk
    ? `${currentPath} was deleted or moved. Save to write it back.`
    : (currentPath ?? "Unsaved document");
  // The em dash here is deliberate, and it is the one em dash in the UI that
  // stays. "<file> — Monoleaf" is the conventional window-title form, and
  // e2e/harness.mjs normalises every dash before comparing titles precisely
  // because of this string — see the note about console encoding there. Changing
  // it rewrites every window title and taskbar entry, so it is a product
  // decision, not a punctuation fix.
  getCurrentWindow()
    .setTitle(`${label} — Monoleaf`)
    .catch(() => {});
}

function setDirty(value: boolean) {
  if (dirty === value) return;
  dirty = value;
  refreshTitle();
}

// Custom title bar: native decorations are off, so the min/maximize/close
// buttons drive the window directly. The maximize glyph swaps to a restore
// glyph whenever the window is maximized. On macOS decorations are on
// instead (real traffic lights), so this bar would just duplicate them —
// hide it and skip wiring buttons that aren't there.
function setupWindowControls() {
  if (isMacOS) {
    document.getElementById("titlebar")?.setAttribute("hidden", "");
    return;
  }
  const win = getCurrentWindow();
  const maxBtn = document.getElementById("win-max");
  document
    .getElementById("win-min")
    ?.addEventListener("click", () => void win.minimize());
  maxBtn?.addEventListener("click", () => void win.toggleMaximize());
  document
    .getElementById("win-close")
    ?.addEventListener("click", () => void win.close());

  const syncMaxState = async () => {
    try {
      const maximized = await win.isMaximized();
      maxBtn?.classList.toggle("maximized", maximized);
      if (maxBtn) maxBtn.title = maximized ? "Restore" : "Maximize";
    } catch {
      /* ignore — window API unavailable */
    }
  };
  void syncMaxState();
  win.onResized(() => void syncMaxState()).catch(() => {});
}

// Closing a window with unsaved changes (custom close button, Alt+F4, or OS
// close) asks Save / Don't save / Cancel first, Word-style. A clean window
// closes immediately. `win.close()` routes through this; `win.destroy()` (used
// once the user commits) force-closes without re-triggering it.
const closeDialog = document.getElementById(
  "close-dialog",
) as HTMLDialogElement;
const closeMessage = document.getElementById("close-message")!;

// In-app confirm/alert built on the styled ml-dialog, so every prompt matches
// the app's look instead of the plain native OS dialog. (File open/save stay
// native — those are the OS file browser.)
const confirmDialog = document.getElementById(
  "confirm-dialog",
) as HTMLDialogElement;
const confirmTitle = document.getElementById("confirm-title")!;
const confirmMessage = document.getElementById("confirm-message")!;
const confirmOk = document.getElementById("confirm-ok") as HTMLButtonElement;
const confirmCancel = document.getElementById(
  "confirm-cancel",
) as HTMLButtonElement;

function uiConfirm(
  msg: string,
  opts: { title?: string; okLabel?: string; cancelLabel?: string } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    confirmTitle.textContent = opts.title ?? "Monoleaf";
    confirmMessage.textContent = msg;
    confirmOk.textContent = opts.okLabel ?? "OK";
    confirmCancel.hidden = false;
    confirmCancel.textContent = opts.cancelLabel ?? "Cancel";
    confirmDialog.returnValue = "cancel";
    confirmDialog.addEventListener(
      "close",
      () => resolve(confirmDialog.returnValue === "ok"),
      { once: true },
    );
    confirmDialog.showModal();
    confirmOk.focus();
  });
}

function uiAlert(msg: string, opts: { title?: string } = {}): Promise<void> {
  return new Promise((resolve) => {
    confirmTitle.textContent = opts.title ?? "Monoleaf";
    confirmMessage.textContent = msg;
    confirmOk.textContent = "OK";
    confirmCancel.hidden = true; // alert: single acknowledge button
    confirmDialog.returnValue = "ok";
    confirmDialog.addEventListener("close", () => resolve(), { once: true });
    confirmDialog.showModal();
    confirmOk.focus();
  });
}

function promptClose(): Promise<"save" | "discard" | "cancel"> {
  return new Promise((resolve) => {
    closeMessage.textContent = `${fileLabel()} has unsaved changes. Save before closing?`;
    closeDialog.returnValue = "cancel";
    closeDialog.addEventListener(
      "close",
      () => {
        const v = closeDialog.returnValue;
        resolve(v === "save" || v === "discard" ? v : "cancel");
      },
      { once: true },
    );
    closeDialog.showModal();
  });
}

/**
 * Rust's name for "write your unsaved work to localStorage now".
 *
 * COUPLED: `FLUSH_RECOVERY_EVENT` in src-tauri/src/lib.rs. A rename on either
 * side does not break anything loudly — it makes every install postpone itself,
 * because Rust waits for an acknowledgement that can no longer arrive.
 */
const FLUSH_RECOVERY_EVENT = "flush-recovery";

/**
 * Answer Rust's pre-install request that this window secure its unsaved work.
 *
 * Rust installs an update only if *every* window acknowledges, so the one rule
 * here is that every path answers. A clean window that stayed silent would abort
 * every update the user ever tried to install.
 *
 * The snapshot is written synchronously, not scheduled: an acknowledgement has to
 * mean the bytes are in storage. Rescheduling `scheduleAutosaveRecovery` would
 * acknowledge an intention — and the process is about to be replaced by the
 * installer, which is exactly the window in which an intention is worth nothing.
 */
function setupRecoveryFlush() {
  void listen<number>(FLUSH_RECOVERY_EVENT, (event) => {
    // The debounced snapshot is now redundant: this writes the same thing, and
    // sooner. Cancelling it also stops it rewriting the key after the install
    // has already read it.
    window.clearTimeout(autosaveTimer);

    // The user answered "Don't save" to this install's prompt in this window, so
    // there is deliberately nothing to write. Acknowledged all the same, and Rust
    // needs no notion of this: a suppressed window is indistinguishable from a
    // clean one, and clean windows already acknowledge without writing.
    if (flushSuppressedForInstall) {
      void invoke("ack_recovery_flush", { round: event.payload }).catch(
        () => {},
      );
      return;
    }

    // Wider than `dirty` alone as defence in depth, not because a gap is known:
    // every current path that loads content with no file behind it — an imported
    // PDF, a recovered draft — sets dirty on the next line. But `loadIntoEditor`
    // assigns `dirty = false` itself, so a future caller that forgets to flip it
    // would silently make this window's content invisible to an install, and
    // "content with nowhere else to be" is the condition that actually matters.
    const unsaved =
      dirty || (currentPath === null && view.state.doc.length > 0);

    if (unsaved) {
      const stored = writeDraft(
        RECOVERY_KEY,
        currentPath,
        serializeDocument(view.state),
      );
      // Storage refused it — over quota. Deliberately NOT acknowledged: a
      // refused write means this document exists nowhere but in this window, and
      // the install is about to end the process holding it. Withholding the
      // acknowledgement costs a postponed update, which the user can retry after
      // saving; acknowledging would cost the document. Rust names this window in
      // the postponement message, so the cause is findable rather than mysterious.
      if (!stored) return;
    }

    void invoke("ack_recovery_flush", { round: event.payload }).catch(() => {});
  }).catch(() => {
    // Registration failed, so this window can never acknowledge and every
    // install will postpone. Nothing here can fix that, but a silent catch would
    // hide it from whoever has to work out why updates never install.
    console.error(
      `Monoleaf: could not listen for ${FLUSH_RECOVERY_EVENT}; updates will not install.`,
    );
  });
}

/**
 * Rust's name for "your document changed on disk".
 *
 * COUPLED: `FILE_CHANGED_EVENT` in src-tauri/src/filewatch.rs. A rename on
 * either side breaks nothing loudly; external edits just stop being noticed.
 */
const FILE_CHANGED_EVENT = "file-changed-on-disk";

/**
 * Rust's name for "a reference file of your document changed on disk".
 *
 * COUPLED: `REFERENCES_CHANGED_EVENT` in src-tauri/src/filewatch.rs.
 */
const REFERENCES_CHANGED_EVENT = "references-changed-on-disk";

/** The payload of FILE_CHANGED_EVENT (filewatch::FileChange in Rust). */
interface FileChange {
  path: string;
  kind: "changed" | "removed";
}

// The path the backend is currently watching for this window, so the watch is
// only replaced when the document's path actually changes (an ordinary save
// keeps it, Save As and opening another file move it).
let watchedPath: string | null = null;

// True while the "changed on disk" prompt is open. Holds off autosave, which
// would otherwise write over the version the user is being asked about.
let externalChangePrompt = false;

// The most recent kind reported for the current path. Events are coalesced
// (see checkDiskVersion), so the run that handles a burst acts on the latest.
let latestChangeKind: FileChange["kind"] = "changed";

// missingOnDisk itself is declared beside refreshTitle, which reads it.

function setMissingOnDisk(value: boolean) {
  if (missingOnDisk === value) return;
  missingOnDisk = value;
  refreshTitle();
}

/** Point the backend's watch at `currentPath` (or stop it, with no path). */
function syncFileWatch() {
  if (currentPath === watchedPath) return;
  watchedPath = currentPath;
  // A failure only means this document will not be watched: a network path
  // the setting refuses, or a directory that cannot be watched. Neither is
  // worth interrupting the user over, since everything else still works.
  void invoke("watch_file", { path: currentPath }).catch(() => {});
}

/** Load the references the header names for the document as it is now. */
function syncReferencesNow() {
  void syncReferences(currentPath, view.state.doc.toString()).then(
    refreshReferencesStatus,
  );
}

// --- references panel: what the header names, and what could not be read ---
const referencesStatus = document.getElementById(
  "references-status",
) as HTMLButtonElement;
const referencesPanel = document.getElementById("references-panel")!;

/** What the last rendering of the document's citations warned about: an
 * unknown key, a date that is none. Set by every export and page measurement. */
let exportWarnings: readonly string[] = [];

/** The status-bar entry follows the loaded list; absent without references. */
function refreshReferencesStatus() {
  const refs = currentReferences();
  const parts = [referencesLabel(refs)];
  if (exportWarnings.length > 0) {
    const n = exportWarnings.length;
    parts.push(`${n} export warning${n === 1 ? "" : "s"}`);
  }
  const label = parts.filter((part) => part !== "").join(", ");
  referencesStatus.hidden = label === "";
  referencesStatus.textContent = label;
  const warned = refs.warnings.length > 0 || exportWarnings.length > 0;
  referencesStatus.classList.toggle("has-warnings", warned);
  if (referencesStatus.hidden) toggleReferencesPanel(false);
  else if (!referencesPanel.hidden) renderReferencesPanel();
}

// Text only: a source name or warning comes from a file the document names.
function renderReferencesPanel() {
  referencesPanel.replaceChildren();
  for (const line of describeSources(currentReferences())) {
    const row = document.createElement("div");
    row.className = "references-source";
    const name = document.createElement("span");
    name.textContent = line.name;
    const summary = document.createElement("span");
    summary.className = "summary";
    summary.textContent = line.summary;
    row.append(name, summary);
    for (const warning of line.warnings) {
      const item = document.createElement("div");
      item.className = "warning";
      item.textContent = warning;
      row.append(item);
    }
    referencesPanel.append(row);
  }
  if (exportWarnings.length === 0) return;
  const row = document.createElement("div");
  row.className = "references-source";
  const name = document.createElement("span");
  name.textContent = "last export";
  row.append(name);
  for (const warning of exportWarnings) {
    const item = document.createElement("div");
    item.className = "warning";
    item.textContent = warning;
    row.append(item);
  }
  referencesPanel.append(row);
}

function toggleReferencesPanel(show = referencesPanel.hidden) {
  referencesPanel.hidden = !show;
  referencesStatus.setAttribute("aria-expanded", String(show));
  if (!show) return;
  renderReferencesPanel();
  // Right-aligned with the entry that opened it, kept on screen.
  const entry = referencesStatus.getBoundingClientRect();
  const left = Math.max(8, entry.right - referencesPanel.offsetWidth);
  referencesPanel.style.left = `${left}px`;
}

referencesStatus.addEventListener("click", () => toggleReferencesPanel());
document.addEventListener("mousedown", (e) => {
  if (referencesPanel.hidden) return;
  const target = e.target as HTMLElement;
  if (target.closest("#references-panel, #references-status") === null) {
    toggleReferencesPanel(false);
  }
});

// Loading reads the bibliography files, so typing inside the header waits
// for a pause rather than reading them on every keystroke.
const REFERENCES_SYNC_DELAY_MS = 400;
let referencesSyncTimer: number | undefined;
function scheduleReferencesSync() {
  clearTimeout(referencesSyncTimer);
  referencesSyncTimer = window.setTimeout(
    syncReferencesNow,
    REFERENCES_SYNC_DELAY_MS,
  );
}

/** Wait until the shared confirm dialog is free, so a prompt never overwrites
 * the text and handlers of a question that is still on screen. */
async function confirmDialogFree() {
  while (confirmDialog.open) {
    await new Promise((resolve) =>
      confirmDialog.addEventListener("close", resolve, { once: true }),
    );
  }
}

/** Replace the document with `content` from disk, keeping the cursor and the
 * scroll position where they were as far as the new text allows. */
function reloadFromDisk(content: string, path: string) {
  const { anchor, head } = view.state.selection.main;
  const scrollTop = view.scrollDOM.scrollTop;
  loadFromDisk(content, path);
  // The file now matches the editor, so a snapshot of the old text (from an
  // earlier removal, say) would only offer stale work back at the next launch.
  discardDraft(RECOVERY_KEY);
  view.dispatch({
    selection: clampSelection(anchor, head, view.state.doc.length),
  });
  // Set now and again after layout: setState rebuilt the content, and the
  // scroller's height is only final once CodeMirror has measured it.
  view.scrollDOM.scrollTop = scrollTop;
  requestAnimationFrame(() => {
    view.scrollDOM.scrollTop = scrollTop;
  });
}

/**
 * React to the current file having changed on disk. Coalesced: never two runs
 * at once, and events arriving during a run (or during its prompt) fold into a
 * single follow-up run that re-reads the file.
 */
const checkDiskVersion = coalesce(async () => {
  const path = currentPath;
  if (path === null) return;

  if (latestChangeKind === "removed") {
    // Deleted or renamed away. The editor keeps the document (clearing it, or
    // closing the window, would destroy the only remaining copy) and marks it
    // unsaved, so closing asks first and Save writes it back. Deliberately no
    // autosave: if the file was renamed, writing the old name back on our own
    // would leave the user with two copies they did not ask for. A recovery
    // snapshot instead, written now rather than on the next edit, because this
    // window is the only place the text still exists.
    setDirty(true);
    writeDraft(RECOVERY_KEY, path, serializeDocument(view.state));
    if (missingOnDisk) return; // already told; a later event changes nothing
    setMissingOnDisk(true);
    // Said once, not left to the status bar alone: with nothing on screen
    // changing, the user would otherwise only find out when they next try to
    // open the file from Explorer.
    await confirmDialogFree();
    await uiAlert(
      `${fileLabel()} was deleted or moved by another program. It is still open here; save to write it back.`,
      { title: "File removed from disk" },
    );
    return;
  }

  // Our own saves first: a read that slipped between two queued writes would
  // see the older one and take it for another program's edit.
  await persist.idle();
  let diskText: string;
  try {
    diskText = await invoke<string>("read_file", { path });
  } catch {
    // Unreadable right now: locked mid-write, or gone again. Whatever
    // finishes that will raise another event, which is handled then.
    return;
  }
  // Another document was opened while the file was being read.
  if (currentPath !== path) return;
  // Readable, so it is back (restored, or recreated by the tool that moved it).
  setMissingOnDisk(false);

  const action = decideExternalChange({
    diskText,
    lastKnownText: diskBaseline,
    editorText: serializeDocument(view.state),
    dirty,
  });
  switch (action) {
    case "ignore":
      return;
    case "adopt":
      diskBaseline = diskText;
      if (dirty) {
        setDirty(false);
        discardDraft(RECOVERY_KEY);
      }
      return;
    case "reload":
      reloadFromDisk(diskText, path);
      return;
    case "prompt": {
      await confirmDialogFree();
      externalChangePrompt = true;
      let reload: boolean;
      try {
        reload = await uiConfirm(
          `${fileLabel()} was changed by another program. Reload it and discard your unsaved changes, or keep your version?`,
          {
            title: "File changed on disk",
            okLabel: "Reload",
            cancelLabel: "Keep mine",
          },
        );
      } finally {
        externalChangePrompt = false;
      }
      if (currentPath !== path) return;
      if (reload) {
        reloadFromDisk(diskText, path);
      } else {
        // Keeping the editor's version means the disk version has been seen
        // and declined: record it, so it is not asked about again, and leave
        // the document unsaved so the next save (or autosave) replaces it.
        diskBaseline = diskText;
        setDirty(true);
        scheduleAutosaveRecovery();
      }
      return;
    }
  }
});

/** Listen for the backend's reports about this window's file. */
function setupFileWatch() {
  // Window-scoped, matching Rust's emit_to(label): the event is for this
  // window's document only.
  void thisWindow
    .listen<FileChange>(FILE_CHANGED_EVENT, (event) => {
      // A late event from a watch that has since been replaced.
      if (event.payload.path !== currentPath) return;
      latestChangeKind = event.payload.kind;
      void checkDiskVersion().catch((err) => {
        console.error("Monoleaf: checking the file on disk failed", err);
      });
    })
    .catch(() => {
      console.error(
        `Monoleaf: could not listen for ${FILE_CHANGED_EVENT}; external edits will not be noticed.`,
      );
    });
}

/** A changed reference file: load the list again, after the usual pause. */
function setupReferenceWatch() {
  void thisWindow
    .listen(REFERENCES_CHANGED_EVENT, () => {
      forgetLoadedReferences();
      scheduleReferencesSync();
      // The live view's citations were rendered from the old file.
      view.dispatch({ effects: refreshLiveCitations.of(null) });
    })
    .catch(() => {
      console.error(
        `Monoleaf: could not listen for ${REFERENCES_CHANGED_EVENT}; edits to reference files will not be noticed.`,
      );
    });
}

function setupCloseGuard() {
  let handling = false;
  thisWindow
    .onCloseRequested(async (event) => {
      if (!dirty) return; // nothing unsaved — let it close
      event.preventDefault();
      if (handling) return; // a prompt is already open
      handling = true;
      try {
        const choice = await promptClose();
        if (choice === "cancel") return; // stay open
        // Save failed or the Save-As dialog was cancelled: keep the window.
        // Likewise if the user typed on while the save was writing, since
        // those edits are not in the file.
        if (choice === "save" && (!(await saveFile()) || dirty)) return;
        // Discarded: forget this window's recovery snapshot so it isn't
        // offered on the next launch.
        if (choice === "discard") discardDraft(RECOVERY_KEY);
        await thisWindow.destroy();
      } finally {
        handling = false;
      }
    })
    .catch(() => {});
}

const MODE_STORAGE_KEY = "monoleaf.portability-mode";
const FLAGS_STORAGE_KEY = "monoleaf.show-portability-flags";
const VIEW_STORAGE_KEY = "monoleaf.view-mode";

// Autosave / crash recovery. RECOVERY_KEY holds a debounced snapshot of
// unsaved work (cleared on save); on launch a lingering snapshot means the
// last session ended with unsaved changes (crash/forced close) and is offered
// for recovery. AUTOSAVE (opt-in) additionally writes straight to the open
// file after edits settle.
// Each window gets its OWN recovery key so two open windows never clobber
// each other's autosave snapshot; on launch the main window sweeps every key
// under this prefix to recover drafts left by a crashed/force-closed session.
const RECOVERY_KEY = recoveryKey(windowLabel);
// Remote images are opt-in: rendering a document fetches them immediately, so a
// document from an untrusted source would otherwise report when it was opened.
// The module owns the storage key and the default (off).
let remoteImagesEnabled = loadRemoteImagePreference();

const AUTOSAVE_KEY = "monoleaf.autosave";
let autosaveEnabled = localStorage.getItem(AUTOSAVE_KEY) === "true";

// Opening a file on a network share (\\server\share) makes Windows authenticate
// to that server and hand it a hash of the user's credentials, so the backend
// refuses those paths unless this is on. Plenty of people keep documents on a
// file server, so it has to be switchable — the default is what stops a path
// Monoleaf did not choose from reaching a host it did not choose.
//
// Rust holds the authoritative flag; this pushes the stored preference to it on
// startup and on every toggle, the same shape as the remote-image setting.
const NETWORK_PATHS_KEY = "monoleaf.allow-network-paths";
let networkPathsEnabled = localStorage.getItem(NETWORK_PATHS_KEY) === "true";
function pushNetworkPathSetting(): void {
  void invoke("set_allow_network_paths", { allow: networkPathsEnabled }).catch(
    () => {},
  );
}
pushNetworkPathSetting();

// Reopen the last file on launch (on by default). LAST_FILE_KEY remembers the
// path of the most recently opened/saved document; on startup — when no crash
// recovery is pending — the user is asked whether to reopen it, otherwise the
// window starts blank.
const LAST_FILE_KEY = "monoleaf.last-file";
const REOPEN_KEY = "monoleaf.reopen-last";
let reopenLastEnabled = localStorage.getItem(REOPEN_KEY) !== "false";

// Appearance: a manual light/dark toggle. Defaults to the OS preference until
// the user picks one, then that choice is remembered. The theme-dark or
// theme-light class on the root forces color-scheme, which every light-dark()
// value resolves against, and also drives the logo-variant swap (styles.css).
const THEME_KEY = "monoleaf.theme";
let darkMode =
  localStorage.getItem(THEME_KEY) === "dark" ||
  (localStorage.getItem(THEME_KEY) === null &&
    window.matchMedia("(prefers-color-scheme: dark)").matches);
applyTheme();

function loadMode(): PortabilityMode {
  // Enhanced is the first-launch default; strict only when chosen.
  return localStorage.getItem(MODE_STORAGE_KEY) === "strict"
    ? "strict"
    : "enhanced";
}

function loadShowFlags(): boolean {
  return localStorage.getItem(FLAGS_STORAGE_KEY) === "true";
}

const TRACKING_STORAGE_KEY = "monoleaf.tracking";

let mode: PortabilityMode = loadMode();
let showFlags = loadShowFlags();
// The user works in the pretty view by default; raw view is the opt-out.
let liveView = localStorage.getItem(VIEW_STORAGE_KEY) !== "raw";
let tracking = localStorage.getItem(TRACKING_STORAGE_KEY) === "true";
const EDITOR_WIDTH_KEY = "monoleaf.editorWidth";
let editorWidth: EditorWidth = parseEditorWidth(
  localStorage.getItem(EDITOR_WIDTH_KEY),
);
const modeCompartment = new Compartment();
const liveCompartment = new Compartment();
const trackingCompartment = new Compartment();
// Spellcheck, on by default. One setting for both views: when only the writing
// view set the attribute, switching to the raw view silently turned it off,
// which read as spellcheck disabling itself (issue #83). The dictionary
// language is the OS's.
//
// On Windows the editor draws the underlines itself from the native checker
// (spellcheck.ts) and the webview's are switched off, since WebView2 only
// checks words as they are typed: an opened document never showed any.
// Elsewhere the webview's spellcheck is all there is. Table cells always use
// the webview's, as they sit outside the text the editor underlines.
const SPELLCHECK_KEY = "monoleaf.spellcheck";
let spellcheckEnabled = localStorage.getItem(SPELLCHECK_KEY) !== "false";
const spellcheckCompartment = new Compartment();
const spellcheckExtensions = () => [
  EditorView.contentAttributes.of({
    spellcheck: spellcheckEnabled && !isWindows ? "true" : "false",
  }),
  cellSpellcheck.of(spellcheckEnabled),
  spellcheckEnabled && isWindows ? spellUnderlines() : [],
];
const modeButton = document.getElementById("btn-mode")!;
const flagsButton = document.getElementById("btn-flags") as HTMLButtonElement;
const liveButton = document.getElementById("btn-live")!;

const settingsButton = document.getElementById("btn-settings")!;
const settingsMenu = document.getElementById("settings-menu")!;

function refreshModeButtons() {
  liveButton.setAttribute("aria-pressed", String(liveView));
  modeButton.setAttribute("aria-pressed", String(mode === "enhanced"));
  document
    .getElementById("btn-pagination")!
    .setAttribute("aria-pressed", String(paginationEnabled));
  // The width only applies to the sheet-less live view.
  (document.getElementById("btn-editor-width") as HTMLButtonElement).disabled =
    paginationEnabled || !liveView;
  document.getElementById("menu-editor-width")!.textContent =
    `${EDITOR_WIDTHS[editorWidth].label} ›`;
  // Flag visibility only means something when enhanced parsing is on.
  flagsButton.disabled = mode !== "enhanced";
  flagsButton.setAttribute("aria-pressed", String(showFlags));
  document
    .getElementById("btn-theme")!
    .setAttribute("aria-pressed", String(darkMode));
  document
    .getElementById("btn-spellcheck")!
    .setAttribute("aria-pressed", String(spellcheckEnabled));
  document
    .getElementById("btn-autosave")!
    .setAttribute("aria-pressed", String(autosaveEnabled));
  document
    .getElementById("btn-remote-images")!
    .setAttribute("aria-pressed", String(remoteImagesEnabled));
  document
    .getElementById("btn-network-paths")!
    .setAttribute("aria-pressed", String(networkPathsEnabled));
  document
    .getElementById("btn-reopen")!
    .setAttribute("aria-pressed", String(reopenLastEnabled));
  // Off while consent is unset: nothing is being checked until it is "yes".
  document
    .getElementById("btn-updates")!
    .setAttribute("aria-pressed", String(updateConsent() === "yes"));
  document.getElementById("menu-name")!.textContent =
    localStorage.getItem(AUTHOR_KEY)?.trim() ?? "";
}

function applyTheme() {
  const root = document.documentElement;
  // Classes, not an inline color-scheme: see html.theme-dark in styles.css
  // for why only a stylesheet rule reaches the production build.
  root.classList.toggle("theme-dark", darkMode);
  root.classList.toggle("theme-light", !darkMode);
}

function toggleTheme() {
  darkMode = !darkMode;
  localStorage.setItem(THEME_KEY, darkMode ? "dark" : "light");
  applyTheme();
  refreshModeButtons();
  view.focus();
}

function toggleSettingsMenu(show = settingsMenu.hidden) {
  settingsMenu.hidden = !show;
  settingsButton.setAttribute("aria-expanded", String(show));
  if (show) {
    // Drop it just below the toolbar (its height varies with the layout).
    const bar = document.getElementById("toolbar")!.getBoundingClientRect();
    settingsMenu.style.top = `${bar.bottom + 4}px`;
    refreshModeButtons();
  }
}

settingsButton.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleSettingsMenu();
});

// Close the menu on any click outside it.
document.addEventListener("mousedown", (e) => {
  if (settingsMenu.hidden) return;
  const target = e.target as HTMLElement;
  if (target.closest("#settings-menu, #btn-settings") === null) {
    toggleSettingsMenu(false);
  }
});

// --- File menu (Word-style) ---
const fileButton = document.getElementById("btn-file")!;
const fileMenu = document.getElementById("file-menu")!;

function toggleFileMenu(show = fileMenu.hidden) {
  fileMenu.hidden = !show;
  fileButton.setAttribute("aria-expanded", String(show));
  if (show) {
    const rect = fileButton.getBoundingClientRect();
    fileMenu.style.top = `${rect.bottom + 4}px`;
    fileMenu.style.left = `${rect.left}px`;
    fileMenu.style.right = "auto";
  }
}

fileButton.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleFileMenu();
});

// --- Ribbon tabs (Edit / Insert / Review) ---
type RibbonTab = "edit" | "review";
const RIBBON_KEY = "monoleaf.ribbon-tab";
const ribbonTabs: Record<RibbonTab, HTMLElement> = {
  edit: document.getElementById("tab-edit")!,
  review: document.getElementById("tab-review")!,
};
const ribbonPanels: Record<RibbonTab, HTMLElement> = {
  edit: document.getElementById("panel-edit")!,
  review: document.getElementById("panel-review")!,
};

function selectRibbonTab(tab: RibbonTab) {
  for (const key of Object.keys(ribbonTabs) as RibbonTab[]) {
    ribbonPanels[key].hidden = key !== tab;
    ribbonTabs[key].setAttribute("aria-selected", String(key === tab));
  }
  localStorage.setItem(RIBBON_KEY, tab);
}

for (const key of Object.keys(ribbonTabs) as RibbonTab[]) {
  ribbonTabs[key].addEventListener("click", () => selectRibbonTab(key));
}
selectRibbonTab(
  localStorage.getItem(RIBBON_KEY) === "review" ? "review" : "edit",
);
// Close after choosing an item (its own id-bound handler runs first on bubble).
fileMenu.addEventListener("click", () => toggleFileMenu(false));
document.addEventListener("mousedown", (e) => {
  if (fileMenu.hidden) return;
  const target = e.target as HTMLElement;
  if (target.closest("#file-menu, #btn-file") === null) toggleFileMenu(false);
});

// --- Toolbar overflow (Word-style "more tools" chevron) ------------------
// When the window is too narrow for every tool, trailing groups are peeled
// into a popover reachable via a chevron, and moved back to their own panel
// when space returns. Groups are relocated as LIVE nodes (never cloned), so
// every button keeps the exact click handler wired to it by id.
const overflowBtn = document.getElementById(
  "btn-overflow",
) as HTMLButtonElement;
const overflowMenu = document.getElementById("overflow-menu")!;
const toolbarPanelsRow = document.querySelector(
  ".toolbar-panels",
) as HTMLElement;

function visibleRibbonPanel(): HTMLElement | null {
  return toolbarPanelsRow.querySelector(".ribbon-panel:not([hidden])");
}

let reflowingToolbar = false;
function reflowToolbarOverflow() {
  if (reflowingToolbar) return;
  reflowingToolbar = true;
  try {
    // 1. Send every parked item home (preserving order) so we measure the
    //    natural layout, then reset the chevron/popover.
    while (overflowMenu.firstElementChild) {
      const el = overflowMenu.firstElementChild as HTMLElement;
      const owner =
        document.getElementById(el.dataset.ownerPanel ?? "") ??
        visibleRibbonPanel();
      if (!owner) {
        el.remove();
        continue;
      }
      owner.appendChild(el);
    }
    overflowMenu.hidden = true;
    overflowBtn.hidden = true;
    overflowBtn.setAttribute("aria-expanded", "false");

    const panel = visibleRibbonPanel();
    if (!panel) return;
    // Everything fits — leave the chevron hidden.
    if (panel.scrollWidth <= panel.clientWidth + 1) return;

    // 2. Reserve the chevron's width, then peel trailing groups (with their
    //    leading separator) into the popover until what remains fits.
    overflowBtn.hidden = false;
    let guard = 0;
    while (panel.scrollWidth > panel.clientWidth + 1 && guard++ < 40) {
      const groups = panel.querySelectorAll<HTMLElement>(
        ":scope > .toolbar-group",
      );
      if (groups.length <= 1) break; // always keep at least one group visible
      const group = groups[groups.length - 1];
      group.dataset.ownerPanel = panel.id;
      overflowMenu.insertBefore(group, overflowMenu.firstChild);
      const sep = panel.lastElementChild;
      if (sep && sep.classList.contains("separator")) {
        (sep as HTMLElement).dataset.ownerPanel = panel.id;
        overflowMenu.insertBefore(sep, overflowMenu.firstChild);
      }
    }
    overflowBtn.hidden = overflowMenu.childElementCount === 0;
  } finally {
    reflowingToolbar = false;
  }
}

function toggleOverflowMenu(show = overflowMenu.hidden) {
  overflowMenu.hidden = !show;
  overflowBtn.setAttribute("aria-expanded", String(show));
  if (show) {
    const r = overflowBtn.getBoundingClientRect();
    overflowMenu.style.top = `${r.bottom + 4}px`;
    overflowMenu.style.left = "auto";
    // Right-align to the chevron, clamped into the viewport.
    overflowMenu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  }
}

overflowBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleOverflowMenu();
});
document.addEventListener("mousedown", (e) => {
  if (overflowMenu.hidden) return;
  const target = e.target as HTMLElement;
  if (target.closest("#overflow-menu, #btn-overflow") === null) {
    toggleOverflowMenu(false);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !overflowMenu.hidden) toggleOverflowMenu(false);
});

// Recompute when the toolbar's available width changes (window resize) or the
// ribbon tab switches. The observer MUST be kept in a variable — an
// unreferenced ResizeObserver can be garbage-collected and silently stop
// firing. A window resize listener is a belt-and-suspenders fallback, and a
// deferred first pass handles the initial layout.
const toolbarResizeObserver = new ResizeObserver(() => reflowToolbarOverflow());
toolbarResizeObserver.observe(document.getElementById("toolbar")!);
window.addEventListener("resize", () => reflowToolbarOverflow());
requestAnimationFrame(() => reflowToolbarOverflow());
for (const key of Object.keys(ribbonTabs) as RibbonTab[]) {
  ribbonTabs[key].addEventListener("click", () => {
    toggleOverflowMenu(false);
    reflowToolbarOverflow();
  });
}

// A function, not a constant: fresh states (per file load) must pick up the
// mode active at that moment, not the mode at startup.
// --- link dialog ---------------------------------------------------------

const linkDialog = document.getElementById("link-dialog") as HTMLDialogElement;
const linkInput = document.getElementById("link-url") as HTMLInputElement;

function promptForUrl(initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    linkInput.value = initial;
    linkDialog.returnValue = "cancel";
    linkDialog.addEventListener(
      "close",
      () => {
        const url = linkInput.value.trim();
        resolve(linkDialog.returnValue === "ok" && url !== "" ? url : null);
      },
      { once: true },
    );
    linkDialog.showModal();
    linkInput.select();
  });
}

async function editLink() {
  const existing = linkAt(view.state);
  const initial =
    existing === null
      ? ""
      : view.state.sliceDoc(existing.urlFrom, existing.urlTo);
  const url = await promptForUrl(initial);
  if (url !== null) {
    view.dispatch(applyLink(view.state, url));
  }
  view.focus();
}

// --- document properties (metadata) ---
const metaDialog = document.getElementById("meta-dialog") as HTMLDialogElement;
const metaFields: Record<keyof DocMeta, HTMLInputElement> = {
  title: document.getElementById("meta-title") as HTMLInputElement,
  author: document.getElementById("meta-author") as HTMLInputElement,
  date: document.getElementById("meta-date") as HTMLInputElement,
  subject: document.getElementById("meta-subject") as HTMLInputElement,
  keywords: document.getElementById("meta-keywords") as HTMLInputElement,
};
const metaFrontmatter = document.getElementById(
  "meta-frontmatter",
) as HTMLInputElement;

// --- references dialog ---
const referencesDialog = document.getElementById(
  "references-dialog",
) as HTMLDialogElement;
const refsFields = {
  style: document.getElementById("refs-style") as HTMLSelectElement,
  lang: document.getElementById("refs-lang") as HTMLSelectElement,
  files: document.getElementById("refs-files") as HTMLInputElement,
  inline: document.getElementById("refs-inline") as HTMLInputElement,
  title: document.getElementById("refs-title") as HTMLInputElement,
  // Radio groups: their value is the checked option's, "true" or "false".
  suppress: referencesDialog
    .querySelector("form")!
    .elements.namedItem("refs-suppress") as RadioNodeList,
  segment: referencesDialog
    .querySelector("form")!
    .elements.namedItem("refs-segment") as RadioNodeList,
  template: document.getElementById("refs-template") as HTMLInputElement,
};
// The styles most writers want, at the top of the select; the rest follow.
const COMMON_STYLES = [
  "apa",
  "ieee",
  "chicago-author-date",
  "vancouver",
  "nature",
  "mla",
];
let catalogueFilled = false;

/** The selects, filled once from the backend's bundled styles and locales. */
async function fillCatalogue() {
  if (catalogueFilled) return;
  catalogueFilled = true;
  let styles = [DEFAULT_STYLE];
  let locales: string[] = [];
  try {
    const found = await invoke<{ styles: string[]; locales: string[] }>(
      "citation_catalogue",
    );
    const common = COMMON_STYLES.filter((s) => found.styles.includes(s));
    styles = [...common, ...found.styles.filter((s) => !common.includes(s))];
    locales = found.locales;
  } catch {
    // Without the backend the default style is still offered.
  }
  for (const name of styles) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    refsFields.style.append(option);
  }
  for (const code of locales) {
    const option = document.createElement("option");
    option.value = code;
    option.textContent = code;
    refsFields.lang.append(option);
  }
}

/** Selects `value`, adding it as an option when the list lacks it: the header
 * may name a style or language the list does not show (`lang: de`, a style's
 * long name), and saving the dialog must not quietly replace it. */
function selectValue(select: HTMLSelectElement, value: string) {
  if (value !== "" && ![...select.options].some((o) => o.value === value)) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.append(option);
  }
  select.value = value;
}

async function openReferencesDialog() {
  await fillCatalogue();
  const header = frontMatter(serializeDocument(view.state));
  const { setup, hasReferences } = setupFromHeader(header);
  selectValue(refsFields.style, setup.style || DEFAULT_STYLE);
  selectValue(refsFields.lang, setup.lang);
  refsFields.files.value = setup.bibliography;
  refsFields.inline.checked = false;
  // A header that holds a list keeps it; the dialog adds, never replaces.
  refsFields.inline.disabled = hasReferences;
  refsFields.inline.title = hasReferences
    ? "The header already holds a references list."
    : "";
  refsFields.title.value = setup.sectionTitle;
  refsFields.suppress.value = String(setup.suppressBibliography);
  refsFields.segment.value = String(setup.refsegment);
  refsFields.template.checked = false;
  // A document that already names references has its own text; the how-to
  // and the example file are for one that starts from nothing.
  const hasFiles = setup.bibliography !== "" || hasReferences;
  refsFields.template.disabled = hasFiles;
  refsFields.template.title = hasFiles
    ? "The header already names references."
    : "";
  referencesDialog.returnValue = "cancel";
  referencesDialog.addEventListener(
    "close",
    () => {
      if (referencesDialog.returnValue !== "ok") return;
      void applyReferencesSetup({
        style: refsFields.style.value,
        lang: refsFields.lang.value,
        bibliography: refsFields.files.value,
        inlineReferences:
          refsFields.inline.checked && !refsFields.inline.disabled,
        sectionTitle: refsFields.title.value,
        suppressBibliography: refsFields.suppress.value === "true",
        refsegment: refsFields.segment.value === "true",
        template: refsFields.template.checked && !refsFields.template.disabled,
      });
    },
    { once: true },
  );
  referencesDialog.showModal();
}

/** Writes the header lines, the template after the header, and the example
 * file beside a saved document before the text changes, so the list loads
 * with the file in place. One transaction, so one undo takes it back. */
async function applyReferencesSetup(setup: CitationSetup) {
  const path = getCurrentDocumentPath();
  if (setup.template && path !== null) {
    try {
      await invoke("write_example_bibliography", {
        documentPath: path,
        contents: EXAMPLE_BIB,
      });
    } catch (err) {
      console.error("example bibliography not written", err);
    }
  }
  const nl = view.state.lineBreak;
  const current = serializeDocument(view.state);
  let updated = setHeaderLines(
    current,
    headerEntries(setup, path !== null),
    nl,
  );
  if (setup.template) {
    const at = headerLength(updated);
    const gap = at > 0 ? nl : "";
    updated = updated.slice(0, at) + gap + templateText(nl) + updated.slice(at);
  }
  if (updated !== current) {
    view.dispatch({
      changes: changedRange(current, updated, nl),
      userEvent: "input.references",
    });
  }
  view.focus();
}

function openMetaDialog() {
  const { meta, format, locked } = parseMeta(serializeDocument(view.state));
  metaFields.title.value = meta.title;
  metaFields.author.value =
    meta.author || (localStorage.getItem(AUTHOR_KEY)?.trim() ?? "");
  // Convenience: seed the date with today when the document has none yet.
  // Only committed if the user hits Save; they can overwrite or clear it.
  metaFields.date.value = meta.date || new Date().toLocaleDateString();
  metaFields.subject.value = meta.subject;
  metaFields.keywords.value = meta.keywords;
  // A field the header holds as a list or block is shown, not edited: one line
  // of text cannot hold it. It gets no default either, which would read as the
  // document's own value.
  for (const field of Object.keys(metaFields) as (keyof DocMeta)[]) {
    const input = metaFields[field];
    input.readOnly = locked.includes(field);
    input.title = input.readOnly
      ? "A list in the document's header. Edit it there."
      : "";
    if (input.readOnly) input.value = meta[field];
  }
  metaFrontmatter.checked = format === "frontmatter";
  metaDialog.returnValue = "cancel";
  metaDialog.addEventListener(
    "close",
    () => {
      if (metaDialog.returnValue !== "ok") return;
      const next: DocMeta = {
        title: metaFields.title.value,
        author: metaFields.author.value,
        date: metaFields.date.value,
        subject: metaFields.subject.value,
        keywords: metaFields.keywords.value,
      };
      const fmt: MetaFormat = metaFrontmatter.checked
        ? "frontmatter"
        : "comment";
      // In the file's own line endings, not doc.toString()'s LF: the result
      // replaces the whole document, and a CRLF or CR state would read LF
      // breaks as line content, folding the file into one line.
      const current = serializeDocument(view.state);
      const updated = applyMeta(current, next, fmt, view.state.lineBreak);
      if (updated !== current) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: updated },
          userEvent: "input.meta",
        });
      }
      view.focus();
    },
    { once: true },
  );
  metaDialog.showModal();
  metaFields.title.select();
}

const imageDialog = document.getElementById(
  "image-dialog",
) as HTMLDialogElement;
const imageUrlInput = document.getElementById("image-url") as HTMLInputElement;
const imageAltInput = document.getElementById("image-alt") as HTMLInputElement;

// Insert a URL image reference (![alt](url)); any selected text prefills alt.
async function insertImage() {
  const { from, to } = view.state.selection.main;
  imageUrlInput.value = "";
  imageAltInput.value = view.state.sliceDoc(from, to);
  imageDialog.returnValue = "cancel";
  const result = await new Promise<{ url: string; alt: string } | null>(
    (resolve) => {
      imageDialog.addEventListener(
        "close",
        () => {
          const url = imageUrlInput.value.trim();
          resolve(
            imageDialog.returnValue === "ok" && url !== ""
              ? { url, alt: imageAltInput.value.trim() }
              : null,
          );
        },
        { once: true },
      );
      imageDialog.showModal();
      imageUrlInput.select();
    },
  );
  if (result !== null) {
    const md = imageMarkup(result.url, result.alt);
    const sel = view.state.selection.main;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: md },
      selection: { anchor: sel.from + md.length },
      userEvent: "input.image",
    });
  }
  view.focus();
}

/** A file's name with its extension stripped, for a default alt-text guess
 * ("diagram.png" -> "diagram"). Falls back to the whole name for a
 * dotfile-style name with no extension to strip. */
function baseNameWithoutExtension(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

const imageBrowseButton = document.getElementById(
  "image-browse",
) as HTMLButtonElement;
imageBrowseButton.addEventListener("click", () => void browseForImage());

/** Browse… in the Insert Image dialog: fills in the URL field with a picked
 * file's path (relative to the open document when possible) without closing
 * the dialog — the user still confirms with Insert, same as typing it by
 * hand. */
async function browseForImage() {
  const path = await open({ filters: IMAGE_FILTERS, multiple: false });
  if (path === null) return;
  imageUrlInput.value = relativizeUnderDocument(path, currentPath) ?? path;
  if (imageAltInput.value.trim() === "") {
    imageAltInput.value = baseNameWithoutExtension(path);
  }
}

// Dropping a file onto the window: Tauri's native drag-drop (paths, not
// browser File objects, so this works the same way read_image_as_data_url
// does — no asset-protocol scope or fs plugin needed). Registered once for
// the window's lifetime; every dropped path that isn't a recognised image
// extension is silently ignored; a doc position outside the editor (e.g. a
// drop on the toolbar) falls back to the current cursor.
void getCurrentWebview().onDragDropEvent((event) => {
  if (event.payload.type !== "drop") return;
  const imagePaths = event.payload.paths.filter((p) =>
    IMAGE_EXTENSIONS.some((ext) => p.toLowerCase().endsWith(`.${ext}`)),
  );
  if (imagePaths.length === 0) return;

  const ratio = window.devicePixelRatio || 1;
  const pos =
    view.posAtCoords({
      x: event.payload.position.x / ratio,
      y: event.payload.position.y / ratio,
    }) ?? view.state.selection.main.head;

  const markdown = imagePaths
    .map((p) =>
      imageMarkup(
        relativizeUnderDocument(p, currentPath) ?? p,
        baseNameWithoutExtension(p),
      ),
    )
    .join(view.state.lineBreak);
  view.dispatch({
    changes: { from: pos, insert: markdown },
    selection: { anchor: pos + insertedLength(view.state, markdown) },
    userEvent: "input.image",
  });
  view.focus();
});

// --- comments ---------------------------------------------------------------

const AUTHOR_KEY = "monoleaf.author";
const commentsSidebar = document.getElementById("comments-sidebar")!;
const commentsButton = document.getElementById("btn-comments")!;
const commentDialog = document.getElementById(
  "comment-dialog",
) as HTMLDialogElement;
const commentText = document.getElementById(
  "comment-text",
) as HTMLTextAreaElement;
const nameDialog = document.getElementById("name-dialog") as HTMLDialogElement;
const nameInput = document.getElementById("name-input") as HTMLInputElement;

let showComments = false;

function author(): string {
  return localStorage.getItem(AUTHOR_KEY)?.trim() || "Anonymous";
}

function promptForName(): Promise<string | null> {
  return new Promise((resolve) => {
    nameInput.value = localStorage.getItem(AUTHOR_KEY) ?? "";
    nameDialog.returnValue = "cancel";
    nameDialog.addEventListener(
      "close",
      () => {
        const name = nameInput.value.trim();
        resolve(nameDialog.returnValue === "ok" && name !== "" ? name : null);
      },
      { once: true },
    );
    nameDialog.showModal();
    nameInput.select();
  });
}

async function changeName() {
  const name = await promptForName();
  if (name !== null) {
    localStorage.setItem(AUTHOR_KEY, name);
    refreshComments();
  }
  view.focus();
}

/** Make sure a name is set; asks once (first use) and remembers. */
async function ensureAuthor(): Promise<boolean> {
  if (localStorage.getItem(AUTHOR_KEY)?.trim()) return true;
  const name = await promptForName();
  if (name === null) return false;
  localStorage.setItem(AUTHOR_KEY, name);
  return true;
}

/** Mirror the document's paper size (ml:page block) into CSS variables so
 * the live view's page card matches: A4/Letter at CSS 96dpi. */
let paperDims = { w: 794, h: 1123 }; // A4 at CSS 96dpi
let pageMarginPx = { top: 75.6, right: 75.6, bottom: 75.6, left: 75.6 }; // 20mm
let currentFontId = DEFAULT_FONT_ID;

// CSS custom properties would not resolve in the .cm-content sizing in this
// WebView (a literal works, a var/calc silently drops), so the page size is
// scaled by editing the actual rule's literal values through the CSSOM.
let liveContentRule: CSSStyleRule | null = null;
let editorFontRule: CSSStyleRule | null = null;
let liveImageRule: CSSStyleRule | null = null;

function findRule(selector: string): CSSStyleRule | null {
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // cross-origin sheet; skip
    }
    for (const r of Array.from(rules)) {
      if (r instanceof CSSStyleRule && r.selectorText === selector) return r;
    }
  }
  return null;
}

/**
 * Scale the page card (width, height, padding, font) and the raw-view font
 * by the zoom factor, by writing literal px into the live rules. Page width,
 * height, font and padding scale together, so line and page breaks are
 * identical at every zoom — only the sheet size changes.
 */
function applyPageVars() {
  // Best-effort: must never throw, or it would abort the init sequence
  // (and applyViewClass, leaving the page card unstyled).
  try {
    const z = (Number.isFinite(zoom) ? zoom : 100) / 100;
    if (liveContentRule?.parentStyleSheet == null) {
      liveContentRule = findRule("#editor.live .cm-content");
    }
    if (liveContentRule !== null) {
      const s = liveContentRule.style;
      const m = pageMarginPx;
      // Page card mirrors the print page: same paper size, same margins,
      // same 11pt body font — so text lands at the same spot as the PDF.
      s.setProperty("width", `${Math.round(paperDims.w * z)}px`, "important");
      s.setProperty("min-height", `${Math.round(paperDims.h * z)}px`);
      s.setProperty(
        "padding",
        `${m.top * z}px ${m.right * z}px ${m.bottom * z}px ${m.left * z}px`,
      );
      // No .toFixed() here: rounding to 2 decimals (14.67px) versus print's
      // exact 11pt (14.666666...px) is a tiny per-line discrepancy that
      // compounds over a long paragraph — CodeMirror's own word-wrapping and
      // Paged.js's can end up disagreeing about which word ends a line
      // purely from that drift, independent of where any page-break marker
      // is placed. Not rounding doesn't make the two engines' layouts
      // identical (they're still separate renderers), but it removes this
      // one concrete, needless source of divergence between them.
      s.setProperty("font-size", `${PRINT_FONT_PX * z}px`);
      s.setProperty("font-family", fontStack(currentFontId));
    }
    if (editorFontRule?.parentStyleSheet == null) {
      editorFontRule = findRule("#editor .cm-editor");
    }
    editorFontRule?.style.setProperty("font-size", `${PRINT_FONT_PX * z}px`);
    // Page layout off (#editor.pageless): the text column's cap, and the page
    // body width that .cm-live-image keeps images within in either mode.
    const editorEl = document.getElementById("editor")!;
    editorEl.style.setProperty(
      "--editor-max-w",
      editorMaxWidthCss(editorWidth, zoom),
    );
    editorEl.style.setProperty("--page-body-w", `${pageBodyWidthPx() * z}px`);
    // Images are capped to the page body here exactly as the print sheet
    // caps them (buildPrintCss, export.ts): an image cannot cross a page, so
    // both views scale a tall one down to a page — otherwise the editor shows
    // a photo spanning several pages that the PDF fits onto one. 16px is the
    // print rule's 12pt of slack at 96dpi, scaled with the page.
    if (liveImageRule?.parentStyleSheet == null) {
      liveImageRule = findRule(".cm-live-image");
    }
    liveImageRule?.style.setProperty(
      "max-height",
      `${pageBodyHeightPx() * z}px`,
    );
  } catch (err) {
    console.error("[monoleaf] applyPageVars failed:", err);
  }
}

/** The tallest an image may be, in unzoomed px: the page body (paper minus
 * top and bottom margins) less the slack the print sheet keeps for a lead-in
 * line or caption (IMAGE_PAGE_SLACK_PT, imagefit.ts). Mirrors buildPrintCss. */
function pageBodyHeightPx(): number {
  return (
    paperDims.h - pageMarginPx.top - pageMarginPx.bottom - IMAGE_PAGE_SLACK_PX
  );
}

/** Width of the page body in px, for percentage image widths. */
function pageBodyWidthPx(): number {
  return paperDims.w - pageMarginPx.left - pageMarginPx.right;
}

function updatePageMetrics() {
  const cfg = parsePageConfig(view.state.doc.toString());
  paperDims =
    cfg.size === "Letter"
      ? { w: 816, h: 1056 } // 8.5in × 11in
      : { w: 794, h: 1123 }; // 210mm × 297mm
  pageMarginPx = marginToPx(cfg.margin);
  const editorEl = document.getElementById("editor")!;
  editorEl.style.setProperty("--doc-align", cfg.justify ? "justify" : "left");
  const fontChanged = cfg.font !== currentFontId;
  currentFontId = cfg.font;
  applyPageVars();
  if (fontChanged) {
    // CodeMirror re-arms document.fonts.ready only once, at construction
    // (see @codemirror/view's EditorView constructor), so a font swapped in
    // afterwards needs an explicit re-measure — otherwise the caret,
    // selection and page-gap widgets stay positioned against the previous
    // font's metrics until the next zoom change. Guarded on an actual id
    // change: this runs on every edit via scheduleDocRefresh, and an
    // unconditional document.fonts.load(...).then(...) would queue a
    // promise and a forced measure per keystroke.
    void document.fonts
      .load(`${PRINT_FONT_PX}px "${fontFamily(cfg.font)}"`)
      .then(() => view.requestMeasure())
      .catch(() => {});
  }
}

function refreshComments() {
  const threads = parseComments(view.state.doc.toString());
  const open = threads.filter((t) => t.body !== null && !t.resolved).length;
  const badge = document.getElementById("comments-count")!;
  badge.hidden = open === 0;
  badge.textContent = String(open);
  commentsButton.title =
    open > 0 ? `Comments sidebar (${open} open)` : "Comments sidebar";
  commentsButton.setAttribute("aria-pressed", String(showComments));
  commentsSidebar.hidden = !showComments;
  if (!showComments) return;
  renderSidebar(commentsSidebar, threads, author(), {
    onChangeName() {
      void changeName();
    },
    onReply(id, text) {
      void (async () => {
        if (!(await ensureAuthor())) return;
        const spec = addReplySpec(view.state, id, {
          author: author(),
          ts: new Date().toISOString(),
          text,
        });
        if (spec !== null) view.dispatch(spec);
      })();
    },
    onResolve(id, resolved) {
      const spec = setResolvedSpec(view.state, id, resolved);
      if (spec !== null) view.dispatch(spec);
    },
    onDelete(id) {
      void (async () => {
        const thread = parseComments(view.state.doc.toString()).find(
          (t) => t.id === id,
        );
        const n = thread?.thread.length ?? 0;
        const ok = await uiConfirm(
          formatShortcut(
            `Delete this thread${n > 1 ? ` and its ${n} comments` : ""} from ` +
              "the document? The commented text stays. Ctrl+Z restores it.",
          ),
          { title: "Delete comment thread", okLabel: "Delete" },
        );
        if (!ok) return;
        // Built from the state as it is now, not before the dialog: the
        // document may have changed underneath it (an autosave reload, an
        // edit in another pane), and stale offsets would cut the wrong text.
        dispatchCommentRemoval(deleteThreadSpec(view.state, id));
      })();
    },
    onDeleteResolved() {
      void (async () => {
        const n = parseComments(view.state.doc.toString()).filter(
          (t) => t.resolved,
        ).length;
        if (n === 0) return;
        const ok = await uiConfirm(
          formatShortcut(
            `Delete ${n === 1 ? "the resolved thread" : `all ${n} resolved threads`} ` +
              "from the document? The commented text stays. Ctrl+Z restores them.",
          ),
          { title: "Delete resolved comments", okLabel: "Delete" },
        );
        if (!ok) return;
        dispatchCommentRemoval(deleteResolvedSpec(view.state));
      })();
    },
    onSelect(id) {
      const thread = parseComments(view.state.doc.toString()).find(
        (t) => t.id === id,
      );
      if (thread?.anchor == null) return;
      view.dispatch({
        selection: { anchor: thread.anchor.startTo },
        effects: EditorView.scrollIntoView(thread.anchor.startTo, {
          y: "center",
        }),
      });
      view.focus();
    },
  });
}

/**
 * Apply a thread deletion and hand focus back to the editor: the Delete
 * button that was focused is gone once the sidebar re-renders, and the
 * promised Ctrl+Z only reaches the undo history from inside the editor.
 */
function dispatchCommentRemoval(spec: TransactionSpec | null) {
  if (spec !== null) view.dispatch(spec);
  view.focus();
}

// Page setup and comments are both parsed from the document text. An edit
// re-derives both through scheduleDocRefresh, coalesced to one pass per frame;
// loading a document (setState, which fires no update listener) and startup
// call refreshFromDocText directly. Nothing else can change the page config,
// so the name, sidebar and new-comment paths refresh only the comments.
function refreshFromDocText() {
  updatePageMetrics();
  refreshComments();
}

let docRefreshQueued = false;
function scheduleDocRefresh() {
  if (docRefreshQueued) return;
  docRefreshQueued = true;
  requestAnimationFrame(() => {
    docRefreshQueued = false;
    refreshFromDocText();
  });
}

function toggleCommentsSidebar() {
  showComments = !showComments;
  refreshComments();
}

async function newComment() {
  if (view.state.selection.main.empty) {
    await uiAlert("Select the text you want to comment on first.", {
      title: "Monoleaf",
    });
    return;
  }
  if (!(await ensureAuthor())) return;
  commentText.value = "";
  commentDialog.returnValue = "cancel";
  commentDialog.addEventListener(
    "close",
    () => {
      const text = commentText.value.trim();
      if (commentDialog.returnValue !== "ok" || text === "") {
        view.focus();
        return;
      }
      const spec = createCommentSpec(
        view.state,
        author(),
        text,
        new Date().toISOString(),
      );
      if (spec !== null) {
        view.dispatch(spec);
        showComments = true;
        refreshComments();
      }
      view.focus();
    },
    { once: true },
  );
  commentDialog.showModal();
  commentText.focus();
}

// --- About ------------------------------------------------------------------

const aboutDialog = document.getElementById(
  "about-dialog",
) as HTMLDialogElement;

function showAbout() {
  const licensesEl = document.getElementById("about-licenses")!;
  if (licensesEl.textContent === "") {
    licensesEl.textContent = thirdPartyLicenses;
  }
  getVersion()
    .then((v) => {
      document.getElementById("about-title")!.textContent = `Monoleaf ${v}`;
    })
    .catch(() => {});
  aboutDialog.showModal();
}

document.getElementById("btn-about")!.addEventListener("click", showAbout);
document.getElementById("btn-close-about")!.addEventListener("click", () => {
  aboutDialog.close();
  view.focus();
});

// --- PDF export -------------------------------------------------------------

const printPreview = document.getElementById("print-preview")!;
const printRoot = document.getElementById("print-root")!;
const pageDialog = document.getElementById("page-dialog") as HTMLDialogElement;
const pageSize = document.getElementById("page-size") as HTMLSelectElement;
const pageMargin = document.getElementById("page-margin") as HTMLInputElement;
const pageFont = document.getElementById("page-font") as HTMLSelectElement;
const pageHeader = document.getElementById("page-header") as HTMLInputElement;
const pageFooter = document.getElementById("page-footer") as HTMLInputElement;

// Each Paged.js page keeps a ResizeObserver alive after `preview()` resolves
// (it's how Paged.js re-paginates on reflow). Wiping a preview container's
// innerHTML directly — without running Chunker#removePages() first, which is
// what disconnects it — leaves that observer attached to nodes that no
// longer exist; its callback still fires (via requestAnimationFrame) and
// throws "Cannot read properties of null (reading 'nextSibling')" from deep
// inside Paged.js's own layout code (matched by PAGEDJS_NULL_READ above).
// Tearing down through the previewer instead of past it avoids the crash
// rather than merely swallowing it — and, since a mid-pagination crash is
// what leaves the live page indicator stuck on stale breaks (see
// runPagination's catch below), this is also what keeps it in sync with a
// real PDF export.
function teardownPreview(root: HTMLElement, previewer: Previewer | null) {
  try {
    previewer?.chunker.removePages();
  } catch {
    // Best-effort: pagination tooling is never allowed to block on cleanup.
  }
  root.innerHTML = "";
}

let printPreviewer: Previewer | null = null;
// True for the entire duration of previewer.preview() in exportPdf(). Paged.js's
// chunker is still actively creating/laying out Page objects during that
// window (its render loop isn't cancelled just because our await is pending),
// so tearing down through teardownPreview() then — e.g. Escape or the close
// button firing mid-render — would call chunker.removePages(), which nulls
// out each page's element/wrapper while the chunker's own loop is still
// using them. That's a *different*, worse crash than the one teardownPreview
// exists to prevent, and one that may not match PAGEDJS_NULL_READ. Guarding
// here mirrors how runPagination() already refuses to overlap itself.
let printPreviewRendering = false;

function closePreview() {
  if (printPreviewRendering) return;
  printPreview.hidden = true;
  teardownPreview(printRoot, printPreviewer);
  printPreviewer = null;
  // Drop the stylesheets Paged.js injected into the document head.
  document
    .querySelectorAll("style[data-pagedjs-inserted-styles]")
    .forEach((s) => s.remove());
  schedulePagination(300);
  view.focus();
}

// The document's HTML for print, PDF, HTML export and page measurement, with
// local images embedded. The renderer is synchronous and never touches the
// disk, so the bytes are gathered first (cached per path in localimages.ts,
// so a document that was just measured costs nothing to export) and handed
// in. A reference that cannot be loaded is left out and renders as alt text,
// as every local reference did before local images rendered at all.
async function renderDocumentHtmlWithImages(
  markdown: string,
  sourceLines = false,
): Promise<string> {
  exportWarnings = [];
  const html = await renderDocumentHtmlAsync(
    markdown,
    mode,
    sourceLines,
    (sources) => loadLocalImagesForExport(sources, getCurrentDocumentPath()),
    (citations) => renderCitationsForExport(frontMatter(markdown), citations),
  );
  refreshReferencesStatus();
  return sanitizeDocumentHtml(html);
}

// The backend reads the files the header names and renders with hayagriva;
// tolerantRenderer keeps a refusal from stopping the export.
const renderCitationsForExport: (
  header: string,
  ...rest: Parameters<CitationRenderer>
) => ReturnType<CitationRenderer> = async (header, citations) => {
  const render = tolerantRenderer((cited) =>
    invoke<RenderedCitations>("render_citations", {
      documentPath: getCurrentDocumentPath(),
      frontMatter: header,
      citations: cited,
    }),
  );
  const rendered = await render(citations);
  exportWarnings = rendered.warnings;
  return rendered;
};

async function exportPdf() {
  // A previous call's Paged.js render may still be in flight (its own loop
  // isn't cancelled just because that earlier await settled our caller) —
  // never tear down or re-render over it.
  if (printPreviewRendering) return;
  // Never run two Paged.js layouts at once: cancel pending measurements and
  // wait out a running one before taking over the pipeline.
  window.clearTimeout(paginationTimer);
  paginationQueued = false;
  while (paginationRunning) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const markdown = serializeDocument(view.state);
  const cfg = parsePageConfig(markdown);
  const fileTitle = fileLabel().replace(/\.(md|markdown)$/i, "");
  const { meta } = parseMeta(markdown);
  const html = await renderDocumentHtmlWithImages(markdown);
  // Header/footer placeholders resolve from the document metadata, falling
  // back to the filename, the saved author name, and today's date.
  const css = buildPrintCss(cfg, {
    title: meta.title.trim() || fileTitle,
    author:
      meta.author.trim() || (localStorage.getItem(AUTHOR_KEY)?.trim() ?? ""),
    date: meta.date.trim() || new Date().toLocaleDateString(),
  });
  teardownPreview(printRoot, printPreviewer);
  printPreview.hidden = false;
  const source = document.createElement("div");
  source.innerHTML = html;
  // Explicitly sized images: shrink the width where the page-body height cap
  // would otherwise leave a letterboxed picture in a wide box (imagefit.ts).
  await fitImagesToPage(source, pageBodyHeightPx(), pageBodyWidthPx());
  const previewer = new Previewer();
  printPreviewer = previewer;
  printPreviewRendering = true;
  try {
    await previewer.preview(source, [{ "monoleaf-print": css }], printRoot);
    printPreviewRendering = false;
    printRoot.querySelectorAll("a[href]").forEach((a) => {
      a.setAttribute("title", "Opens in your default browser");
    });
  } catch (err) {
    printPreviewRendering = false;
    closePreview();
    await showError(err);
  }
}

// Self-contained HTML: one portable .html file, everything inlined. No
// pagination pipeline needed — it's a screen document, not print media.
async function exportHtml() {
  try {
    const markdown = serializeDocument(view.state);
    const cfg = parsePageConfig(markdown);
    const fileTitle = fileLabel().replace(/\.(md|markdown)$/i, "");
    const { meta } = parseMeta(markdown);
    const body = await renderDocumentHtmlWithImages(markdown);
    // Embed only the faces this document actually uses, so a plain-text
    // export doesn't pay for an italic or code face it never renders.
    let embeddedFonts: EmbeddedFontFace[] = [];
    try {
      embeddedFonts = await embedFontsForExport(cfg.font, {
        hasItalic: /<(em|i)[ >]/i.test(body),
        hasCode: /<(code|pre)[ >]/i.test(body),
      });
    } catch (err) {
      // Fail soft: an export without the embedded font (falling back to
      // fontStack's system-font tail) beats no export at all.
      console.error("[monoleaf] font embedding failed:", err);
    }
    // The exported file gets a CSP mirroring this window's setting, so a shared
    // .html cannot fetch what the app itself was told not to fetch.
    const html = wrapStandaloneHtml(
      body,
      meta.title.trim() || fileTitle,
      remoteImagesEnabled,
      cfg.font,
      embeddedFonts,
    );
    const path = await save({
      filters: [{ name: "HTML", extensions: ["html"] }],
      defaultPath: `${fileTitle}.html`,
    });
    if (path === null) return;
    await invoke("write_file", { path, contents: html });
  } catch (err) {
    await showError(err);
  }
}

const pageJustify = document.getElementById("page-justify") as HTMLInputElement;

function pageSetup() {
  const cfg = parsePageConfig(view.state.doc.toString());
  pageSize.value = cfg.size;
  pageMargin.value = cfg.margin;
  pageFont.value = cfg.font;
  pageHeader.value = cfg.header;
  pageFooter.value = cfg.footer;
  pageJustify.checked = cfg.justify;
  pageDialog.returnValue = "cancel";
  pageDialog.addEventListener(
    "close",
    () => {
      if (pageDialog.returnValue === "ok") {
        // The margin is interpolated into the @page block, so only plain CSS
        // lengths may be written (see MARGIN_RE). Say so rather than silently
        // storing a different margin than the one that was typed.
        const margin = pageMargin.value.trim();
        if (!MARGIN_RE.test(margin)) {
          reportError(
            `Page margin must be one to four CSS lengths, e.g. "20mm" or "25mm 18mm". Page setup was not saved.`,
          );
          view.focus();
          return;
        }
        view.dispatch(
          setPageConfigSpec(view.state, {
            size: pageSize.value === "Letter" ? "Letter" : "A4",
            margin,
            // The <select> only ever offers known ids, but validate anyway
            // rather than trust the DOM — the same posture parsePageConfig
            // takes when reading this value back out of the file.
            font: isFontId(pageFont.value) ? pageFont.value : DEFAULT_FONT_ID,
            header: pageHeader.value,
            footer: pageFooter.value,
            justify: pageJustify.checked,
          }),
        );
      }
      view.focus();
    },
    { once: true },
  );
  pageDialog.showModal();
}

// The app webview must NEVER navigate away (there is no back button — the
// editor would be lost). Links are routed to the system's default browser
// instead: plain click on any link in the document (print preview; see
// linkHrefForClick for what counts as one), Ctrl+click on
// editor links (which carry data-url and say so in their hover tooltip).
function openExternal(url: string) {
  if (/^(https?:|mailto:|tel:)/i.test(url)) {
    openUrl(url).catch(() => {});
  }
}

// Jump to the heading matching a #anchor link (table-of-contents links).
function scrollToAnchor(anchor: string): void {
  const slug = anchor.replace(/^#/, "");
  const h = collectHeadings(view.state).find((x) => x.slug === slug);
  if (h === undefined) return;
  const line = view.state.doc.line(h.line);
  view.dispatch({
    selection: { anchor: line.from },
    effects: EditorView.scrollIntoView(line.from, { y: "start" }),
  });
  view.focus();
}

// Scroll to (and place the cursor at) a document position, if found.
function scrollToPos(pos: number | null): void {
  if (pos === null) return;
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: "center" }),
  });
  view.focus();
}

function followLink(url: string): void {
  if (url.startsWith("#fn:"))
    scrollToPos(footnoteDefPos(view.state, url.slice(4)));
  else if (url.startsWith("#fnref:"))
    scrollToPos(footnoteRefPos(view.state, url.slice(7)));
  else if (url.startsWith("#")) scrollToAnchor(url);
  else openExternal(url);
}

for (const eventName of ["click", "auxclick"] as const) {
  document.addEventListener(
    eventName,
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target === null) return;
      const editorLink = target.closest("[data-url]");
      if (editorLink !== null && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        followLink(editorLink.getAttribute("data-url")!);
        return;
      }
      // <a>, image-map <area> and SVG <a xlink:href> all navigate the window.
      const href = linkHrefForClick(target);
      if (href !== null) {
        e.preventDefault();
        e.stopPropagation();
        if (eventName === "click") openExternal(href);
      }
    },
    { capture: true },
  );
}

document.getElementById("btn-print")!.addEventListener("click", () => {
  window.print();
});
document
  .getElementById("btn-close-preview")!
  .addEventListener("click", closePreview);

// --- accurate pagination ------------------------------------------------------
// Runs the real export pipeline (markdown-it + print CSS + Paged.js) in a
// hidden container after edits settle, then feeds the true break positions
// into the editor as decorations. Purely ephemeral: never touches the file.

// --- zoom (geometric page scaling; see applyPageVars) -----------------------

const ZOOM_KEY = "monoleaf.zoom";
const zoomSlider = document.getElementById("zoom-slider") as HTMLInputElement;
const zoomPct = document.getElementById("zoom-pct")!;
let zoom = Math.min(
  200,
  Math.max(50, Number(localStorage.getItem(ZOOM_KEY)) || 100),
);

function applyZoom() {
  applyPageVars(); // recompute the scaled page-size CSS vars
  zoomSlider.value = String(zoom);
  zoomPct.textContent = `${zoom}%`;
  localStorage.setItem(ZOOM_KEY, String(zoom));
  // The font/geometry changed underneath CodeMirror; make it re-measure so the
  // caret and selection are repositioned (otherwise they lag or vanish until
  // the next editor interaction). Guarded: applyZoom also runs once at init,
  // which is after `view` is created.
  view.requestMeasure();
}

function setZoom(percent: number) {
  zoom = Math.min(200, Math.max(50, Math.round(percent / 10) * 10));
  applyZoom();
}

document
  .getElementById("zoom-out")!
  .addEventListener("click", () => setZoom(zoom - 10));
document
  .getElementById("zoom-in")!
  .addEventListener("click", () => setZoom(zoom + 10));
zoomPct.addEventListener("click", () => setZoom(100));
zoomSlider.addEventListener("input", () => setZoom(Number(zoomSlider.value)));

// Ctrl+scroll zooms the page (like a browser/editor). Capture phase +
// preventDefault so it wins over — and suppresses — WebView2's own ctrl+wheel
// zoom. One 10% step per wheel notch, following the wheel direction.
window.addEventListener(
  "wheel",
  (e) => {
    // macOS reports a trackpad pinch as ctrlKey too; Cmd+wheel is the
    // keyboard-and-mouse equivalent there.
    if (!(e.ctrlKey || (isMacOS && e.metaKey))) return;
    e.preventDefault();
    setZoom(zoom + (e.deltaY < 0 ? 10 : -10));
  },
  { passive: false, capture: true },
);

const wordCountEl = document.getElementById("word-count")!;
function refreshWordCount() {
  const n = countWords(view.state.doc.toString());
  wordCountEl.textContent = n === 1 ? "1 word" : `${n} words`;
}

const measureRoot = document.getElementById("pagination-measure")!;
const pageIndicator = document.getElementById("page-indicator")!;
const PAGINATION_KEY = "monoleaf.pagination";
let paginationEnabled = localStorage.getItem(PAGINATION_KEY) !== "false";
let knownBreaks: PageBreak[] = [];
// null until a measurement has succeeded for this document. A Paged.js
// internal crash on the very first pass keeps the last known count, and before
// any pass there is none — showing "1" there would be a confident wrong number
// (#38), so the indicator shows "?" instead.
let knownPages: number | null = null;
// The crash is a timing race, so a document's first measurement is attempted
// up to this many times before "?" is left standing until the next edit.
const FIRST_MEASURE_ATTEMPTS = 3;
let firstMeasureFailures = 0;
let paginationTimer: number | undefined;
let paginationRunning = false;
let paginationQueued = false;
let lastMeasureKey = "";
let paginationPreviewer: Previewer | null = null;

function refreshPageIndicator() {
  if (
    !paginationEnabled ||
    view.state.field(pageBreaksField, false) === undefined
  ) {
    pageIndicator.textContent = "";
    return;
  }
  const page = pageAt(knownBreaks, view.state.selection.main.head);
  pageIndicator.textContent = `p. ${page} / ${knownPages ?? "?"}`;
}

function togglePagination() {
  paginationEnabled = !paginationEnabled;
  localStorage.setItem(PAGINATION_KEY, String(paginationEnabled));
  if (paginationEnabled) {
    lastMeasureKey = "";
    schedulePagination(50);
  } else {
    knownBreaks = [];
    knownPages = null;
    firstMeasureFailures = 0;
    if (view.state.field(pageBreaksField, false) !== undefined) {
      view.dispatch({ effects: setPageBreaks.of([]) });
    }
  }
  applyViewClass();
  view.requestMeasure(); // the text column changed width underneath CodeMirror
  refreshModeButtons();
  refreshPageIndicator();
  view.focus();
}

function chooseEditorWidth(id: EditorWidth) {
  toggleSettingsMenu(false);
  editorWidth = id;
  localStorage.setItem(EDITOR_WIDTH_KEY, id);
  applyPageVars();
  refreshModeButtons();
  view.requestMeasure();
  view.focus();
}

function openEditorWidthMenu() {
  const rect = document
    .getElementById("btn-editor-width")!
    .getBoundingClientRect();
  // To the left of the row: the settings menu sits at the window's right edge.
  // 236 = .context-menu min-width (220) + its padding and border.
  showContextMenu(
    rect.left - 236,
    rect.top - 6,
    (Object.keys(EDITOR_WIDTHS) as EditorWidth[]).map((id) => {
      const { label, px } = EDITOR_WIDTHS[id];
      return {
        kind: "item",
        label: px === null ? label : `${label} (${px} px)`,
        strong: id === editorWidth,
        action: () => chooseEditorWidth(id),
      };
    }),
  );
}

async function runPagination() {
  // Skip when off, while the export preview owns the Paged.js styles, or in
  // raw view.
  if (!paginationEnabled || !printPreview.hidden) return;
  if (view.state.field(pageBreaksField, false) === undefined) return;
  if (paginationRunning) {
    paginationQueued = true;
    return;
  }
  paginationRunning = true;
  try {
    const markdown = serializeDocument(view.state);
    // Nothing changed since the last measurement: skip the costly Paged.js
    // pass — but still re-apply the cached breaks. The decoration field lives
    // in livePreviewExtensions, so it gets wiped whenever the state is reloaded
    // (open file) or re-created by a live/raw (or flags) toggle; doing nothing
    // here would leave that fresh field empty and the page boundaries gone.
    const key = `${mode}|${markdown}`;
    if (key === lastMeasureKey) {
      view.dispatch({ effects: setPageBreaks.of(knownBreaks) });
      refreshPageIndicator();
      return;
    }
    const cfg = parsePageConfig(markdown);
    // Images included, so the page count the editor shows is measured on the
    // same layout the PDF gets — a figure is often most of a page.
    const html = await renderDocumentHtmlWithImages(markdown, true);
    const css = buildPrintCss(
      cfg,
      { title: "", author: "", date: "" },
      ".ml-measure",
    );
    // paginationPreviewer is always null here — every path out of this
    // function (including an early return above) goes through the finally
    // block below, which tears the previous instance down and resets it.
    // measureRoot is therefore already empty; this is just insurance.
    measureRoot.innerHTML = "";
    const source = document.createElement("div");
    source.innerHTML = html;
    // Same image fitting as exportPdf, so the measured breaks match the PDF.
    await fitImagesToPage(source, pageBodyHeightPx(), pageBodyWidthPx());
    // Tracked immediately (not just after a successful preview) so the
    // finally block below can always tear this instance down properly, even
    // if preview() itself is what throws.
    const previewer = new Previewer();
    paginationPreviewer = previewer;
    // Collect the exact break token Paged.js cut each page at, keyed by the
    // page it ends (0-based) — afterPageLayout can re-fire for the same page
    // during Paged.js's own overflow retries, so last write wins, same as
    // Paged.js's own resolution. extractPageBreaks uses these for a
    // pixel-exact divider when the straddling block turns out to be plain
    // text, falling back to its proportional approximation otherwise.
    const exactBreaks = new Map<number, BreakToken | undefined>();
    previewer.chunker.hooks.afterPageLayout.register((_el, page, token) => {
      exactBreaks.set(page.position, token);
    });
    await previewer.preview(source, [{ "monoleaf-measure": css }], measureRoot);
    const { breaks, pages } = extractPageBreaks(
      measureRoot,
      view.state,
      exactBreaks,
    );
    knownBreaks = breaks;
    knownPages = pages;
    firstMeasureFailures = 0;
    lastMeasureKey = key;
    view.dispatch({ effects: setPageBreaks.of(breaks) });
    refreshPageIndicator();
  } catch (err) {
    // Measurement is best-effort; the document is never affected. A Paged.js
    // internal crash (see isPagedjsInternalError) is swallowed to the console —
    // the same category the global error handler already ignores — and we keep
    // the last known breaks/indicator rather than blanking them, since the doc
    // is fine and only this one measurement pass failed. Anything else is a
    // genuine bug in our own code, so it must be visible, not silent.
    console.error("[monoleaf] pagination measurement failed:", err);
    if (isPagedjsInternalError(err)) {
      view.dispatch({ effects: setPageBreaks.of(knownBreaks) });
      refreshPageIndicator();
      // No good count to fall back on yet: try again (the finally block
      // schedules the queued run), a bounded number of times.
      if (knownPages === null) {
        firstMeasureFailures++;
        if (firstMeasureFailures < FIRST_MEASURE_ATTEMPTS) {
          paginationQueued = true;
        }
      }
    } else {
      reportError(`Pagination: ${String(err)}`);
      pageIndicator.textContent = "";
    }
  } finally {
    teardownPreview(measureRoot, paginationPreviewer);
    paginationPreviewer = null;
    document
      .querySelectorAll("style[data-pagedjs-inserted-styles]")
      .forEach((s) => s.remove());
    paginationRunning = false;
    if (paginationQueued) {
      paginationQueued = false;
      schedulePagination();
    }
  }
}

function schedulePagination(delay = 450) {
  window.clearTimeout(paginationTimer);
  paginationTimer = window.setTimeout(() => void runPagination(), delay);
}

// --- tracked changes --------------------------------------------------------

const suggestButton = document.getElementById("btn-suggest")!;
const acceptButton = document.getElementById("btn-accept") as HTMLButtonElement;
const rejectButton = document.getElementById("btn-reject") as HTMLButtonElement;
const acceptAllButton = document.getElementById(
  "btn-accept-all",
) as HTMLButtonElement;
const rejectAllButton = document.getElementById(
  "btn-reject-all",
) as HTMLButtonElement;
const nextChangeButton = document.getElementById(
  "btn-next-change",
) as HTMLButtonElement;

function refreshReviewButtons(state = view.state) {
  const regions = parseCritic(state.doc.toString());
  const at = regionAt(regions, state.selection.main.head) !== null;
  const any = regions.some((r) =>
    ["insertion", "deletion", "substitution"].includes(r.kind),
  );
  acceptButton.disabled = !at;
  rejectButton.disabled = !at;
  acceptAllButton.disabled = !any;
  rejectAllButton.disabled = !any;
  nextChangeButton.disabled = !any;

  suggestButton.textContent = "Track changes";
  suggestButton.setAttribute("aria-pressed", String(tracking));
  suggestButton.title = tracking
    ? formatShortcut(
        "Track changes is ON: edits become tracked changes (CriticMarkup). Click to edit directly (Ctrl+Shift+E).",
      )
    : formatShortcut(
        "Track changes is OFF. Click so edits become tracked changes instead of applying directly (Ctrl+Shift+E).",
      );
}

function toggleTracking() {
  tracking = !tracking;
  localStorage.setItem(TRACKING_STORAGE_KEY, String(tracking));
  view.dispatch({
    effects: trackingCompartment.reconfigure(
      tracking ? trackingExtension() : [],
    ),
  });
  refreshReviewButtons();
  view.focus();
}

// --- editor ---------------------------------------------------------------

const formattingKeymap = keymap.of([
  { key: "Backspace", run: deleteHardBreakBackward },
  // Home/End announce themselves ("select.boundary") so the repair layer
  // snaps the cursor beside a hidden marker instead of reading the move as
  // an arrow-key step; see lineBoundary in commands.ts.
  { key: "Home", run: cursorLineStart },
  { key: "End", run: cursorLineEnd },
  { mac: "Cmd-ArrowLeft", run: cursorLineStart },
  { mac: "Cmd-ArrowRight", run: cursorLineEnd },
  { key: "Enter", run: paragraphEnter },
  { key: "Shift-Enter", run: hardBreakEnter },
  { key: "Mod-Enter", run: insertPageBreak },
  { key: "Mod-b", run: toggleBold },
  { key: "Mod-i", run: toggleItalic },
  { key: "Mod-Shift-x", run: toggleStrikethrough },
  { key: "Mod-u", run: toggleUnderline },
  // The `mac:` alternatives below mirror MAC_OVERRIDES in platform.ts:
  // Cmd+Option+H (hide others), Cmd+` (cycle windows) and Cmd+M (minimise)
  // are taken by macOS before the webview sees them. Windows/Linux unchanged.
  { key: "Mod-Alt-h", mac: "Shift-Cmd-h", run: toggleHighlight },
  { key: "Mod-l", run: setAlignment("left") },
  { key: "Mod-e", run: setAlignment("center") },
  { key: "Mod-r", run: setAlignment("right") },
  { key: "Mod-j", run: setAlignment("justify") },
  { key: "Mod-`", mac: "Shift-Cmd-c", run: toggleInlineCode },
  { key: "Mod-=", run: toggleSubscript },
  { key: "Mod-Shift-=", run: toggleSuperscript },
  { key: "Mod-m", mac: "Alt-Cmd-e", run: insertMath },
  ...[1, 2, 3, 4, 5, 6].map((n) => ({
    key: `Mod-Shift-${n}`,
    // ⇧⌘3/4/5/6 are macOS's system-wide screenshot shortcuts and never
    // reach an app; Word for Mac puts headings on ⌥⌘1/2/3, so follow it.
    mac: `Alt-Cmd-${n}`,
    run: setHeading(n),
  })),
  { key: "Mod-Shift-0", mac: "Alt-Cmd-0", run: setHeading(0) },
  {
    key: "Mod-k",
    run: () => {
      void editLink();
      return true;
    },
  },
  {
    key: "Mod-Shift-m",
    run: () => {
      void newComment();
      return true;
    },
  },
  {
    key: "Mod-Shift-v",
    run: () => {
      void clipboardPaste(); // plain text, no formatting
      return true;
    },
  },
  {
    key: "Mod-Shift-e",
    run: () => {
      toggleTracking();
      return true;
    },
  },
]);

// Ctrl+click on a link opens it in the default browser INSTEAD of moving
// the cursor; handled at mousedown so CodeMirror's own mouse handling (and
// its pointer capture) never sees the event.
const linkClickExtension = Prec.highest(
  EditorView.domEventHandlers({
    mousedown(e) {
      if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return false;
      const link = (e.target as HTMLElement).closest("[data-url]");
      if (link === null) return false;
      e.preventDefault();
      followLink(link.getAttribute("data-url")!);
      return true;
    },
  }),
);

// Paste-with-formatting: when the clipboard carries genuinely rich HTML (Word,
// Outlook, rendered web pages) or a spreadsheet grid, convert it to markdown.
// When it is only plain text — including markdown SOURCE, which browsers put on
// the clipboard as text wrapped in bare <div>/<br> tags — we must NOT run it
// through turndown (that escapes every markdown character, so `#### Focus`
// becomes `\#### Focus` and never renders); instead we let CodeMirror paste the
// plain text as-is, which already renders as markdown. Ctrl+Shift+V remains the
// explicit paste-without-formatting escape hatch.
const richPaste = Prec.highest(
  EditorView.domEventHandlers({
    paste(e, v) {
      const plain = e.clipboardData?.getData("text/plain") ?? "";
      const html = e.clipboardData?.getData("text/html") ?? "";
      let markdown: string;
      try {
        // Excel/Sheets: the clean TSV plain text beats their messy HTML.
        const tsv = tsvToMarkdownTable(plain);
        if (tsv !== null) markdown = tsv;
        // Already markdown source? Paste it verbatim — converting the HTML
        // flavor would escape the syntax and it would never render.
        else if (looksLikeMarkdown(plain)) return false;
        // Otherwise only convert HTML that actually carries formatting; plain
        // text (incl. wrapper-only HTML) is pasted verbatim.
        else if (html !== "" && htmlHasRichFormatting(html))
          markdown = htmlToMarkdown(html);
        else return false; // let CM paste the plain text as-is
      } catch (err) {
        console.error("[monoleaf] paste conversion failed:", err);
        return false; // fall back to the plain-text paste
      }
      if (markdown === "") return false;
      e.preventDefault();
      // Inserted strings split only on the document's configured separator,
      // so turndown's \n must become the document's line break first.
      const text = toDocumentLineBreaks(v.state, markdown);
      v.dispatch({
        ...v.state.replaceSelection(text),
        userEvent: "input.paste",
        scrollIntoView: true,
      });
      return true;
    },
  }),
);

const editorExtensions = () => [
  editorSetup,
  linkClickExtension,
  richPaste,
  documentLineBreakInput, // the plain-text paste richPaste falls back to
  Prec.high(formattingKeymap),
  modeCompartment.of(portabilityExtensions(mode, showFlags)),
  liveCompartment.of(liveView ? livePreviewExtensions() : rawViewExtensions),
  trackingCompartment.of(tracking ? trackingExtension() : []),
  spellcheckCompartment.of(spellcheckExtensions()),
  commentsExtension(),
  criticExtension(),
  citationCompletion(),
  citationHover(),
  EditorView.lineWrapping,
  EditorView.updateListener.of((update) => {
    if (update.docChanged) {
      setDirty(true);
      scheduleDocRefresh();
      schedulePagination();
      scheduleAutosaveRecovery();
      scheduleReferencesSync();
    }
    if (update.docChanged) refreshWordCount();
    if (update.docChanged || update.selectionSet) {
      refreshReviewButtons(update.state);
      refreshPageIndicator();
      refreshStyleButton();
      refreshFontButton();
      refreshOutline();
    }
  }),
];

const view = new EditorView({
  state: createDocumentState("", editorExtensions()),
  parent: document.getElementById("editor")!,
});

// --- Outline sidebar (document navigator) ---
const outlineSidebar = document.getElementById("outline-sidebar")!;
const outlineButton = document.getElementById("btn-outline")!;
const OUTLINE_KEY = "monoleaf.outline";

function refreshOutline() {
  if (outlineSidebar.hidden) return;
  renderOutline(view, outlineSidebar);
}

function toggleOutline(show = outlineSidebar.hidden) {
  outlineSidebar.hidden = !show;
  outlineButton.setAttribute("aria-pressed", String(show));
  localStorage.setItem(OUTLINE_KEY, show ? "1" : "0");
  refreshOutline();
}

outlineButton.addEventListener("click", () => toggleOutline());
if (localStorage.getItem(OUTLINE_KEY) === "1") toggleOutline(true);

// Reconfigure in place: same document, same cursor, only the parser and
// flagging change.
function applyModeConfig() {
  view.dispatch({
    effects: modeCompartment.reconfigure(
      portabilityExtensions(mode, showFlags),
    ),
  });
  refreshModeButtons();
  schedulePagination(100);
  view.focus();
}

function toggleMode() {
  mode = mode === "enhanced" ? "strict" : "enhanced";
  localStorage.setItem(MODE_STORAGE_KEY, mode);
  applyModeConfig();
}

function toggleFlags() {
  showFlags = !showFlags;
  localStorage.setItem(FLAGS_STORAGE_KEY, String(showFlags));
  applyModeConfig();
}

// The `live` class drives the page-card CSS (styles.css #editor.live …);
// `pageless` drops the card for a window-wide column when Page layout is off.
function applyViewClass() {
  const editorEl = document.getElementById("editor")!;
  editorEl.classList.toggle("live", liveView);
  editorEl.classList.toggle("pageless", !paginationEnabled);
}

function toggleLiveView() {
  liveView = !liveView;
  localStorage.setItem(VIEW_STORAGE_KEY, liveView ? "live" : "raw");
  // Same document, decorations only: the cursor cannot move here.
  view.dispatch({
    effects: liveCompartment.reconfigure(
      liveView ? livePreviewExtensions() : rawViewExtensions,
    ),
  });
  applyViewClass();
  refreshModeButtons();
  schedulePagination(100);
  refreshPageIndicator();
  view.focus();
}

/** Remember (or forget) the document to reopen on the next launch. */
function rememberLastFile(path: string | null) {
  if (path === null) localStorage.removeItem(LAST_FILE_KEY);
  else localStorage.setItem(LAST_FILE_KEY, path);
}

function loadIntoEditor(
  content: string,
  path: string | null,
  suggested: string | null = null,
) {
  // Pushed before setState, not after: setState synchronously rebuilds the
  // live-preview decorations (ViewPlugin.fromClass's constructor runs
  // immediately), which is where local image references get resolved
  // against this path. Setting it after would resolve the new document's
  // images against the *previous* document's directory (or null, on the
  // first file opened this session).
  setCurrentDocumentPath(path);
  // A fresh state per file so the lineSeparator facet matches the file's
  // actual line endings (the facet is fixed at state creation).
  view.setState(createDocumentState(content, editorExtensions()));
  currentPath = path;
  // Forgotten here and set again only by the callers that actually read the
  // file (see loadFromDisk). A recovered draft also arrives through this
  // function with a path, and its content is precisely *not* what is on disk.
  diskBaseline = null;
  missingOnDisk = false; // a different document; refreshTitle below shows it
  syncFileWatch();
  syncReferencesNow();
  // A document with a path needs no suggestion; one without keeps whatever the
  // caller supplied (an import) and otherwise reverts to "Untitled".
  suggestedName = path === null ? suggested : null;
  if (path !== null) rememberLastFile(path);
  dirty = false;
  knownBreaks = [];
  knownPages = null;
  firstMeasureFailures = 0;
  // setState wiped the (per-state) page-break field; force a real re-measure
  // rather than let a matching cache key short-circuit it to an empty field.
  lastMeasureKey = "";
  refreshTitle();
  refreshFromDocText();
  refreshPageIndicator();
  refreshWordCount();
  schedulePagination(300);
  view.focus();
}

/** Load text just read from `path`, recording it as what is on disk. */
function loadFromDisk(content: string, path: string) {
  loadIntoEditor(content, path);
  diskBaseline = content;
}

async function showError(err: unknown) {
  await uiAlert(String(err), { title: "Monoleaf" });
}

/** A brand-new, empty, unsaved window — safe to reuse when opening a file
 * instead of spawning (and leaving behind) another empty one. */
function isPristineBlank(): boolean {
  return currentPath === null && !dirty && view.state.doc.length === 0;
}

/** Open a new editor window. `payload` seeds what it loads on startup:
 * {path} opens a file, {recover} restores an unsaved draft; blank otherwise.
 *
 * Returns the new window's label, or null if it could not be opened. Most callers
 * have no use for it; recovery does, because a draft handed to a new window has
 * to be written back under *that* window's key. */
async function openWindow(payload?: {
  path?: string;
  recover?: { path: string | null; content: string };
}): Promise<string | null> {
  try {
    return await invoke<string>("open_document_window", {
      payload: payload ? JSON.stringify(payload) : null,
    });
  } catch (err) {
    await showError(err);
    return null;
  }
}

// New / Open never destroy the current document — they open a fresh window
// instead. The one exception: if THIS window is still a pristine blank, reuse
// it rather than leave an empty window behind.
async function newFile() {
  if (isPristineBlank()) return; // already an empty document here
  await openWindow();
}

function isPdfPath(path: string): boolean {
  return path.toLowerCase().endsWith(".pdf");
}

/** What the backend returns for an imported PDF (see import_pdf_as_markdown). */
interface PdfImport {
  markdown: string;
  suggestedName: string;
}

/** Convert a PDF and load the Markdown into THIS editor as a new document.
 *
 * The result is deliberately path-less and dirty: it is a *conversion*, not a
 * file Monoleaf can save back over. Saving prompts for a .md name (seeded from
 * the PDF's title metadata), so the original PDF is never at risk of being
 * overwritten, and closing without saving warns like any other unsaved work. */
async function importPdf(path: string) {
  try {
    const imported = await invoke<PdfImport>("import_pdf_as_markdown", {
      path,
    });
    loadIntoEditor(imported.markdown, null, imported.suggestedName);
    setDirty(true);
  } catch (err) {
    await showError(err);
  }
}

/** Load a document by path into THIS editor: Markdown is read as-is, PDF is
 * converted.
 *
 * A PDF cannot be chosen through Open — Import is its own command — but the
 * dispatch belongs here anyway, because importing several PDFs at once spawns a
 * window per file and each one is seeded with nothing but a path. This is the
 * single place that knows a path ending in .pdf means "convert", so the child
 * window needs no special payload. */
async function loadPath(path: string) {
  if (isPdfPath(path)) {
    await importPdf(path);
    return;
  }
  try {
    const content = await invoke<string>("read_file", { path });
    loadFromDisk(content, path);
  } catch (err) {
    // A refused network path is a setting the user can reverse, so offer it and
    // retry once rather than reporting a dead end.
    if (await offerNetworkPaths(err)) {
      try {
        loadFromDisk(await invoke<string>("read_file", { path }), path);
        return;
      } catch (retryErr) {
        await showError(retryErr);
        return;
      }
    }
    await showError(err);
  }
}

/** Convert one or more PDFs, each into its own new document.
 *
 * Separate from Open on purpose: a PDF is not a Monoleaf document that can be
 * opened and saved back, it is a format converted into one. Keeping the two
 * commands apart is what makes that visible — Open offers Markdown, Import
 * offers PDF, and what Import produces is an unsaved document with a suggested
 * name rather than a file with a path. */
async function importPdfFile() {
  const selection = await open({ filters: IMPORT_FILTERS, multiple: true });
  if (selection === null) return;
  const paths = Array.isArray(selection) ? selection : [selection];
  for (let i = 0; i < paths.length; i++) {
    // Same rule as Open: reuse this window only for the first file, and only
    // if it is still blank; every other conversion gets its own window.
    if (i === 0 && isPristineBlank()) await importPdf(paths[i]);
    else await openWindow({ path: paths[i] });
  }
}

async function openFile() {
  const selection = await open({ filters: MARKDOWN_FILTERS, multiple: true });
  if (selection === null) return;
  const paths = Array.isArray(selection) ? selection : [selection];
  for (let i = 0; i < paths.length; i++) {
    // Reuse this window only for the first file, and only if it's blank;
    // every other file opens in its own window.
    if (i === 0 && isPristineBlank()) await loadPath(paths[i]);
    else await openWindow({ path: paths[i] });
  }
}

// True once an autosave failure has been reported, until a save succeeds. A
// locked or read-only file fails every autosave, one per typing pause, and a
// modal error each time would make the document impossible to edit; the
// recovery snapshot keeps the work safe in the meantime (see
// scheduleAutosaveRecovery).
let autosaveErrorShown = false;

// Saves reach the disk one at a time, in the order they were made (see
// `serialize`), so a Ctrl+S during a slow autosave cannot finish first and
// then be overwritten by the older text. The baseline moves with each write
// inside the queue, so it always describes the write actually happening.
const persist = serialize(async (path: string, contents: string) => {
  // Recorded before writing, not after. The change event our own write
  // causes is judged against this baseline, and it must not be able to
  // arrive first and read as an edit by someone else. Restored if the write
  // fails, since the disk then still holds whatever it held before. A plain
  // restore is enough: in the queue no other save can have moved it since.
  const previousBaseline = diskBaseline;
  diskBaseline = contents;
  try {
    await invoke("write_file", { path, contents });
  } catch (err) {
    diskBaseline = previousBaseline;
    throw err;
  }
});

// True while saveFile is writing. Autosave waits for it rather than starting a
// second write of the same file (see scheduleAutosaveRecovery).
let saveInFlight = false;

/** `autosave` marks a save nobody asked for: its failure is reported once per
 * streak rather than every time, and it never asks about network paths. */
async function saveFile(
  forcePrompt = false,
  autosave = false,
): Promise<boolean> {
  try {
    let path = currentPath;
    if (path === null || forcePrompt) {
      path = await save({
        filters: MARKDOWN_FILTERS,
        defaultPath: currentPath ?? suggestedName ?? "Untitled.md",
      });
      if (path === null) return false;
    }
    // A write is not instant (OneDrive, a virus scanner, or the network-path
    // question below can hold it for seconds) and the user can keep typing
    // meanwhile. Those edits are not in the file, so the document only counts
    // as saved if, afterwards, the editor still holds what was written.
    const written = view.state.doc;
    const contents = serializeDocument(view.state);
    saveInFlight = true;
    try {
      try {
        await persist.run(path, contents);
      } catch (err) {
        // Same offer as on open: saving to a share is the user's call to make,
        // so it is only made when they asked to save. Asked from autosave it
        // would reopen after every typing pause.
        if (autosave || !(await offerNetworkPaths(err))) throw err;
        await persist.run(path, contents);
      }
    } finally {
      saveInFlight = false;
    }
    // Compared by content, so typing and undoing it during the write still
    // counts as saved.
    const upToDate = view.state.doc.eq(written);
    autosaveErrorShown = false;
    const moved = currentPath !== path;
    currentPath = path;
    setCurrentDocumentPath(path);
    // Save As moves the watch to the new file, and the bibliography paths
    // are relative to it.
    syncFileWatch();
    syncReferencesNow();
    // Relative `bibliography:` paths may only now resolve, or resolve to
    // other files: the live view's citations were rendered for the old path.
    if (moved) view.dispatch({ effects: refreshLiveCitations.of(null) });
    // A document saved for the first time (or saved-as to a new directory)
    // can turn previously unresolvable relative image references into
    // resolvable ones. Same reconfigure toggleRemoteImages uses: an image
    // widget caches its DOM, so a placeholder keeps showing until the
    // decorations are rebuilt.
    view.dispatch({
      effects: liveCompartment.reconfigure(
        liveView ? livePreviewExtensions() : rawViewExtensions,
      ),
    });
    // The document has a real name now, so any imported suggestion is spent.
    suggestedName = null;
    missingOnDisk = false; // written back (or saved elsewhere); refreshed below
    rememberLastFile(path);
    // Edits typed while the write was in flight are not in the file: the
    // document stays unsaved and keeps its snapshot. Nothing to schedule for
    // them, since those edits already scheduled their own autosave/snapshot.
    if (upToDate) {
      dirty = false;
      discardDraft(RECOVERY_KEY); // the file now matches
    }
    refreshTitle();
    return true;
  } catch (err) {
    if (autosave) {
      if (autosaveErrorShown) return false;
      autosaveErrorShown = true;
    }
    await showError(err);
    return false;
  }
}

const actions: Record<string, () => void> = {
  new: () => void newFile(),
  open: () => void openFile(),
  save: () => void saveFile(),
  "save-as": () => void saveFile(true),
  references: () => void openReferencesDialog(),
};

for (const [id, handler] of Object.entries(actions)) {
  document.getElementById(`btn-${id}`)!.addEventListener("click", handler);
}

// --- autosave / crash recovery ---
let autosaveTimer: number | undefined;

// Debounced after edits settle: keep a recovery snapshot of the unsaved work,
// and autosave to the file as well when enabled.
function scheduleAutosaveRecovery() {
  window.clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => {
    if (!dirty) return;
    // Written even when autosave is about to run: the write can fail (file
    // locked, read-only, disk full) and then this is the only other copy. A
    // save that succeeds discards it again. Returns false if storage refused
    // it (over quota); skipping one snapshot is preferable to interrupting
    // the user.
    writeDraft(RECOVERY_KEY, currentPath, serializeDocument(view.state));
    // No autosave while the user is being asked whether to reload a version
    // another program wrote: it would overwrite that version before they have
    // answered. The prompt reschedules this once it closes.
    if (externalChangePrompt) return;
    // Nor while the file is gone: it may have been renamed, and writing the old
    // name back on its own would leave two copies. Saving it again is the
    // user's call; until then the recovery snapshot keeps the work.
    if (autosaveEnabled && currentPath !== null && !missingOnDisk) {
      // A save still writing (a slow disk, or the user's own Ctrl+S): try
      // again after it rather than racing it with a second write.
      if (saveInFlight) scheduleAutosaveRecovery();
      else void saveFile(false, true); // on success clears dirty and snapshot
    }
  }, 1500);
}

function toggleAutosave() {
  autosaveEnabled = !autosaveEnabled;
  localStorage.setItem(AUTOSAVE_KEY, String(autosaveEnabled));
  refreshModeButtons();
  if (autosaveEnabled && dirty && currentPath !== null) void saveFile();
  view.focus();
}

/** Toggling this has to re-render: an image widget caches its DOM, so a blocked
 * one keeps showing its placeholder until the decorations are rebuilt, and page
 * breaks move once images occupy space. */
function toggleRemoteImages() {
  remoteImagesEnabled = !remoteImagesEnabled;
  setRemoteImagesAllowed(remoteImagesEnabled);
  storeRemoteImagePreference(remoteImagesEnabled);
  // Same document, decorations only — as in toggleLiveView. Reconfiguring the
  // compartment rebuilds the image widgets while leaving the document, the
  // undo history and the cursor untouched, which `setState` would discard.
  view.dispatch({
    effects: liveCompartment.reconfigure(
      liveView ? livePreviewExtensions() : rawViewExtensions,
    ),
  });
  refreshModeButtons();
  schedulePagination(50);
  view.focus();
}

function setNetworkPaths(enabled: boolean) {
  networkPathsEnabled = enabled;
  localStorage.setItem(NETWORK_PATHS_KEY, String(enabled));
  pushNetworkPathSetting();
  refreshModeButtons();
}

function toggleNetworkPaths() {
  setNetworkPaths(!networkPathsEnabled);
  view.focus();
}

/**
 * The backend refused a network path. Offer the setting rather than leaving the
 * user at a dead end with no idea what to do about it — the refusal is a policy
 * decision they are allowed to reverse, and the alternative (mapping a drive) is
 * not something most people would think of.
 *
 * Returns true when the setting was just switched on, meaning the caller should
 * retry the operation. COUPLED: the match below is on NETWORK_PATH_REFUSED in
 * src-tauri/src/lib.rs.
 */
async function offerNetworkPaths(err: unknown): Promise<boolean> {
  if (!String(err).includes("Network paths are not supported")) return false;
  const allow = await uiConfirm(
    "This file is on a network share.\n\n" +
      "Opening it makes Windows sign in to that server, which hands it a hash " +
      "of your credentials. Monoleaf does not do that without your say-so.\n\n" +
      "You can switch this off again in Settings. Mapped drives (Z:) are " +
      "unaffected.",
    {
      title: "Network path",
      okLabel: "Allow network paths",
      cancelLabel: "Cancel",
    },
  );
  if (allow) setNetworkPaths(true);
  return allow;
}

function toggleSpellcheck() {
  spellcheckEnabled = !spellcheckEnabled;
  localStorage.setItem(SPELLCHECK_KEY, String(spellcheckEnabled));
  view.dispatch({
    effects: spellcheckCompartment.reconfigure(spellcheckExtensions()),
  });
  refreshModeButtons();
  view.focus();
}

function toggleReopen() {
  reopenLastEnabled = !reopenLastEnabled;
  localStorage.setItem(REOPEN_KEY, String(reopenLastEnabled));
  refreshModeButtons();
  view.focus();
}

// Startup for the MAIN window. Precedence for what the main window shows: a
// file Monoleaf was launched with (double-clicked .md) wins; then a recovered
// draft; then a prompt to reopen the last file. On top of that, since at a fresh launch the
// main window is the only live one, EVERY recovery key is an orphaned draft
// from a crashed/force-closed session: the user is asked once, then the first
// draft (if the main window is otherwise free) restores here and any remaining
// drafts each reopen in their own window — so no window's work is lost.
// --- updates ----------------------------------------------------------------
//
// The webview cannot reach the updater plugin at all — its commands are ACL-gated
// and no capability grants them. Everything here goes through our own commands;
// see the block above the plugin registration in src-tauri/src/lib.rs for why the
// configuration is split the way it is.

/**
 * Whether Monoleaf may check for updates. THREE states, not two: a missing value
 * means the user has not been asked, which is not the same as having said no.
 * Only the missing state offers the consent dialog, and only "yes" ever checks.
 */
const UPDATE_CONSENT_KEY = "monoleaf.update-checks";

function updateConsent(): "yes" | "no" | "unset" {
  const stored = localStorage.getItem(UPDATE_CONSENT_KEY);
  return stored === "yes" || stored === "no" ? stored : "unset";
}

/** What `check_for_update` reports. */
interface UpdateInfo {
  version: string;
  /** The release body, as typed into GitHub — free text, not to be trusted as
   * markup. `null` when the release was published without one. */
  notes: string | null;
}

/** What `download_update` streams over the channel it is given. */
interface DownloadProgress {
  downloaded: number;
  contentLength: number | null;
  done: boolean;
}

const consentDialog = document.getElementById(
  "consent-dialog",
) as HTMLDialogElement;
const consentYes = document.getElementById("consent-yes")!;
const updateBar = document.getElementById("update-bar")!;
const updateText = document.getElementById("update-text")!;
const updateProgress = document.getElementById(
  "update-progress",
) as HTMLProgressElement;
const updateAction = document.getElementById(
  "btn-update-action",
) as HTMLButtonElement;
const updateNotes = document.getElementById(
  "update-notes",
) as HTMLDetailsElement;
const updateNotesBody = document.getElementById("update-notes-body")!;

/** The offer on screen in THIS window, and how far it has got. */
let offeredUpdate: UpdateInfo | null = null;
let updateReadyToInstall = false;
let updateBusy = false;

/**
 * When the last check was made, and the tick that decides whether to make
 * another. `null` until the first check of the session.
 */
let lastUpdateCheckAt: number | null = null;
let recheckTimer: number | undefined;

/**
 * Set for exactly one flush round when the user answers "Don't save" to the
 * install prompt in this window. See `installOfferedUpdate` for why this exists
 * instead of clearing `dirty`, and `setupRecoveryFlush` for what it does.
 */
let flushSuppressedForInstall = false;

/**
 * Ask once, on a first run, whether update checks are allowed.
 *
 * Two answers and no third way out. Escape is blocked because a consent dialog
 * that can be dismissed is worse than useless: dismissal either has to nag again
 * at every launch or be recorded as a silent no, and afterwards nothing can tell
 * which of those the user meant.
 */
function askUpdateConsent(): Promise<"yes" | "no"> {
  return new Promise((resolve) => {
    const blockEscape = (e: Event) => e.preventDefault();
    consentDialog.addEventListener("cancel", blockEscape);
    consentDialog.returnValue = "";
    consentDialog.addEventListener(
      "close",
      () => {
        consentDialog.removeEventListener("cancel", blockEscape);
        // Only the two buttons can close this, so anything else is a browser
        // quirk rather than an answer; treat it as the conservative one.
        resolve(consentDialog.returnValue === "yes" ? "yes" : "no");
      },
      { once: true },
    );
    consentDialog.showModal();
    consentYes.focus();
  });
}

/**
 * How windows tell each other what the user has been offered and what they have
 * done about it.
 *
 * The offer is app-global — Rust holds one `PendingUpdate` for the process — but
 * the bar showing it was per-window, and only the main window ever checked. In a
 * session with a document window open, which is the ordinary way this app gets
 * used, the offer appeared in a window the user might not be looking at and the
 * one they *were* in showed nothing.
 *
 * Every payload carries the label of the window that sent it, and every listener
 * ignores its own: `emit` delivers to all webviews including the sender, so
 * without that the deciding window would immediately re-render from its own
 * broadcast.
 */
const UPDATE_OFFER_EVENT = "update-offer";
const UPDATE_CLEARED_EVENT = "update-cleared";

interface UpdateBroadcast {
  source: string;
  info: UpdateInfo;
}

function hideUpdateBar() {
  updateBar.hidden = true;
  updateProgress.hidden = true;
  updateNotes.hidden = true;
  offeredUpdate = null;
  updateReadyToInstall = false;
}

/**
 * Put an offer on screen in THIS window. Display only — see
 * `announceUpdateOffer` for the one that tells the other windows, and note that
 * the listener below deliberately calls this one, which is what stops a
 * broadcast from echoing.
 */
function showUpdateOffer(info: UpdateInfo) {
  offeredUpdate = info;
  updateReadyToInstall = false;
  updateProgress.hidden = true;
  updateText.textContent = `Monoleaf ${info.version} is available.`;
  updateAction.textContent = "Download";
  updateAction.disabled = false;
  updateAction.hidden = false;

  // `textContent`, never `innerHTML`: this string came off the network, and the
  // one rule that keeps that harmless is that it is never parsed as markup.
  // Re-collapsed on every offer rather than left as the user last had it: a
  // disclosure opened for one version would otherwise still be open when a later
  // check offers the next one, so the bar would arrive at whatever height that
  // body happens to need instead of the one line it is supposed to start at.
  const notes = releaseNotesText(info.notes);
  updateNotesBody.textContent = notes ?? "";
  updateNotes.open = false;
  updateNotes.hidden = notes === null;

  updateBar.hidden = false;
}

/**
 * Show an offer here and in every other window.
 *
 * Called only from the paths that have *decided* to offer, never from the
 * listener. Keeping the decision on this side rather than broadcasting from Rust
 * is what lets a policy that lives in the frontend — consent, and anything later
 * that suppresses an offer — apply once, in the window that made the call,
 * instead of having to be re-implemented in every listener.
 */
function announceUpdateOffer(info: UpdateInfo) {
  showUpdateOffer(info);
  const payload: UpdateBroadcast = { source: windowLabel, info };
  // A failure here costs the other windows their banner and nothing else, so it
  // must not take down the offer in the window that actually found it.
  void emit(UPDATE_OFFER_EVENT, payload).catch(() => {});
}

/**
 * Take the offer down here and in every other window.
 *
 * Dismiss means "not now" for the app, not for one window: the alternative is a
 * bar the user has already dealt with waiting for them behind every other
 * document they had open.
 */
function announceUpdateCleared() {
  hideUpdateBar();
  void emit(UPDATE_CLEARED_EVENT, { source: windowLabel }).catch(() => {});
}

/**
 * Listen for what the other windows have decided.
 *
 * Runs in every window, including the main one — the main window is not
 * privileged here, it is just the one that happens to run the startup check.
 */
function setupUpdateSync() {
  void listen<UpdateBroadcast>(UPDATE_OFFER_EVENT, (event) => {
    if (event.payload.source === windowLabel) return;
    // Not while this window is mid-download or mid-install: its bar is showing
    // progress that another window's offer would overwrite, and the offer is for
    // the same update it is already busy installing.
    if (updateBusy || updateReadyToInstall) return;
    showUpdateOffer(event.payload.info);
  }).catch(() => {});

  void listen<{ source: string }>(UPDATE_CLEARED_EVENT, (event) => {
    if (event.payload.source === windowLabel) return;
    if (updateBusy || updateReadyToInstall) return;
    hideUpdateBar();
  }).catch(() => {});
}

/**
 * Adopt an offer that was made before this window existed.
 *
 * The broadcast above only reaches windows that are already open, so a document
 * window opened by double-clicking a `.md` an hour into the session would
 * otherwise be the one window with no idea. This asks Rust what is already on
 * offer; it contacts nothing, so a window opening can never cause a network
 * request.
 */
async function adoptPendingUpdate() {
  if (updateConsent() !== "yes") return;
  const info = await invoke<UpdateInfo | null>("get_pending_update").catch(
    () => null,
  );
  if (info !== null) showUpdateOffer(info);
}

/**
 * The one place a check happens. `userInitiated` decides who hears about
 * failures: a click is owed an answer, including "nothing to install", while an
 * automatic check that finds no network stays silent rather than teaching people
 * to dismiss whatever Monoleaf says.
 *
 * It now also decides whether a skipped version is honoured. An automatic check
 * respects the skip, because that is what the user asked for. A click does not:
 * "Check for updates" is a question about right now, and answering "you are up
 * to date" when an update exists and is merely declined would be a lie — the one
 * thing this bar cannot afford to be.
 */
async function checkForUpdate(userInitiated: boolean) {
  // Stamped before the request, not after: a check that hangs until the 20s
  // manifest timeout has still been made, and stamping on the way out would let
  // every failed check re-arm the next tick to fire immediately.
  lastUpdateCheckAt = Date.now();
  try {
    const info = await invoke<UpdateInfo | null>("check_for_update", {
      userInitiated,
    });
    if (info !== null) {
      if (!userInitiated && isVersionSkipped(info.version)) {
        // check_for_update just repopulated PendingUpdate in Rust regardless of
        // the skip, so it has to be discarded again here — otherwise a window
        // opened after this point would adopt it via get_pending_update with no
        // skip check of its own, and the declined version would reappear.
        void invoke("discard_pending_update").catch(() => {});
        return;
      }
      // Cleared before showing, never after: once this version is in the bar,
      // storage saying it was declined would contradict the screen, and the next
      // automatic check would hide it again with nothing to explain why.
      clearSkippedVersion();
      announceUpdateOffer(info);
    } else if (userInitiated) {
      await uiAlert(`Monoleaf ${await getVersion()} is the latest version.`, {
        title: "No update available",
      });
    }
  } catch (err) {
    if (userInitiated) await showError(err);
  }
}

async function downloadOfferedUpdate() {
  if (offeredUpdate === null || updateBusy) return;
  const version = offeredUpdate.version;
  updateBusy = true;
  updateAction.disabled = true;
  updateText.textContent = `Downloading Monoleaf ${version}…`;
  updateProgress.hidden = false;
  updateProgress.value = 0;

  const progress = new Channel<DownloadProgress>();
  progress.onmessage = (message) => {
    if (message.contentLength !== null && message.contentLength > 0) {
      updateProgress.max = message.contentLength;
      updateProgress.value = message.downloaded;
    } else {
      // No Content-Length: an indeterminate bar is honest, a full one is not.
      updateProgress.removeAttribute("value");
    }
  };

  try {
    await invoke("download_update", { onProgress: progress });
    updateReadyToInstall = true;
    updateProgress.hidden = true;
    updateText.textContent = `Monoleaf ${version} is ready to install. Monoleaf will close and reopen.`;
    updateAction.textContent = "Install and restart";
  } catch (err) {
    // Reported in the bar rather than a dialog: a failed download interrupts
    // nothing and costs nothing to retry.
    updateProgress.hidden = true;
    updateText.textContent = `Monoleaf ${version} could not be downloaded: ${String(err)}`;
    updateAction.textContent = "Try again";
  } finally {
    updateBusy = false;
    updateAction.disabled = false;
  }
}

async function installOfferedUpdate() {
  if (offeredUpdate === null || !updateReadyToInstall || updateBusy) return;

  // THIS window's unsaved work is the user's decision, and it is the same
  // decision closing the window would present, so it uses the same prompt. Every
  // other window is handled by the flush protocol in Rust and is deliberately
  // not prompted: nothing is being asked of those windows, so there is nothing
  // for their users to answer.
  if (dirty) {
    const choice = await promptClose();
    if (choice === "cancel") return;
    if (choice === "save" && !(await saveFile())) return;
    if (choice === "discard") {
      // "Don't save" applies to THIS install attempt, not to the document, so it
      // suppresses one flush round and nothing else. `dirty` is deliberately left
      // alone: clearing it would assert, the moment the install postpones, that a
      // document whose content is nowhere on disk is saved — no title marker, no
      // close guard, no snapshot. That is precisely the state this whole protocol
      // exists to prevent, and it would have been created by the protocol itself.
      // An install that does not happen must leave no trace.
      discardDraft(RECOVERY_KEY);
      flushSuppressedForInstall = true;
    }
  }

  updateBusy = true;
  updateAction.disabled = true;
  // Named for the phase that is actually visible: install_update spends its
  // observable time waiting on every window's flush acknowledgement (up to
  // FLUSH_ACK_TIMEOUT), and the native install + relaunch after that is
  // effectively instantaneous — the process is gone before this could update
  // again. "Installing…" during the wait misread as progress, making the
  // eventual postponement read as an unexplained failure rather than a wait
  // that ran out.
  updateText.textContent = "Saving unsaved windows…";
  try {
    await invoke("install_update");
    // Not reached on success: the installer takes over and the process exits.
  } catch (err) {
    // The suppression covered one attempt, and that attempt is over. Put the
    // snapshot back so the window ends up exactly as it was before the click: an
    // unsaved document, marked unsaved, with a copy in storage.
    if (flushSuppressedForInstall) {
      flushSuppressedForInstall = false;
      writeDraft(RECOVERY_KEY, currentPath, serializeDocument(view.state));
    }
    // Postponement is the expected failure, not an exception: some window could
    // not confirm that its unsaved work is safe. Rust names the window; what the
    // user needs on top of that is what to do about it. The bar stays exactly as
    // it was, so retrying installs the bytes already downloaded.
    updateText.textContent = `${String(err)} Save your work in that window, then try again.`;
    updateAction.textContent = "Install and restart";
  } finally {
    updateBusy = false;
    updateAction.disabled = false;
  }
}

updateAction.addEventListener("click", () => {
  if (updateReadyToInstall) void installOfferedUpdate();
  else void downloadOfferedUpdate();
});
document
  .getElementById("btn-dismiss-update")!
  .addEventListener("click", announceUpdateCleared);

/**
 * "Not this version" — the answer the bar previously had no way to express.
 *
 * Without it the only lasting way to decline a specific version was to switch
 * update checks off, which declines every future version too and says nothing
 * about having done so. Dismiss stays what it was, a hide until the next check.
 *
 * Rust is told as well, for the same reason `toggleUpdateChecks` tells it: an
 * update left sitting in `PendingUpdate` keeps `install_update` armed, so a
 * declined version could still be installed from a stale bar in another window.
 */
function skipOfferedVersion() {
  // Read before `announceUpdateCleared`, which clears `offeredUpdate`.
  const version = offeredUpdate?.version;
  if (version !== undefined) skipVersion(version);
  // Broadcast, not just local: another window may be showing this same offer
  // (via announceUpdateOffer), and skipping here discards it in Rust too — left
  // as a local-only hide, that window would keep a "Download" button wired to an
  // update that no longer exists.
  announceUpdateCleared();
  void invoke("discard_pending_update").catch(() => {});
}

document
  .getElementById("btn-skip-update")!
  .addEventListener("click", skipOfferedVersion);

/**
 * Keep checking while the app stays open.
 *
 * Monoleaf is left running for days, and one check at startup meant a long
 * session got one check on the day it began — so the people who had said yes to
 * being told were the ones least likely to hear anything.
 *
 * The tick is short and the interval is long, deliberately: see `RECHECK_POLL_MS`
 * for why a `setInterval` of a day is the wrong instrument. What arrives here
 * every half hour is a comparison of two numbers that almost always returns.
 *
 * ONE TIMER PER APP, in the main window, matching where the startup check runs.
 * A per-window timer would multiply one app-global question by however many
 * documents happened to be open.
 */
function startPeriodicUpdateChecks() {
  if (!isMainWindow || recheckTimer !== undefined) return;
  recheckTimer = window.setInterval(() => {
    // Re-read rather than captured: consent can be switched off in another
    // window, and this timer would otherwise outlive the permission it needs.
    if (updateConsent() !== "yes") return;
    // Nothing to gain and a race to lose: a check landing mid-download would
    // replace the PendingUpdate the download is about to attach bytes to, and
    // re-offering something already on screen just redraws the bar.
    if (updateBusy || offeredUpdate !== null) return;
    if (!dueForRecheck(Date.now(), lastUpdateCheckAt)) return;
    void checkForUpdate(false);
  }, RECHECK_POLL_MS);
}

function stopPeriodicUpdateChecks() {
  window.clearInterval(recheckTimer);
  recheckTimer = undefined;
}

/**
 * The settings toggle. Renders off while consent is unset, because nothing is
 * being checked in that state.
 */
function toggleUpdateChecks() {
  const next = updateConsent() === "yes" ? "no" : "yes";
  localStorage.setItem(UPDATE_CONSENT_KEY, next);
  refreshModeButtons();
  if (next === "yes") {
    // Checking straight away is the point: the next startup is too late to be
    // evidence that the switch did anything, and a switch with no visible effect
    // reads as broken.
    void checkForUpdate(true);
    startPeriodicUpdateChecks();
  } else {
    // Rust has to forget any downloaded update too, or install-on-click stays
    // armed for a feature the user has just switched off. Broadcast, because a
    // bar left standing in another window would still be able to install the
    // thing this switch just turned off.
    announceUpdateCleared();
    void invoke("discard_pending_update").catch(() => {});
    // Stopped, not left ticking on a consent test. "Off means Monoleaf makes no
    // network request of its own at all" is a promise in the toggle's own
    // tooltip, and the cheapest way to keep it is to have nothing running.
    stopPeriodicUpdateChecks();
  }
  view.focus();
}

/**
 * First run consent, then the single startup check.
 *
 * MODAL ORDER. This runs only after the name prompt and the recovery prompt have
 * both settled (see the startup chain at the end of this file), so the consent
 * dialog can never be stacked on top of either. Consenting falls through to the
 * check below rather than doing its own, which is what keeps the startup check to
 * one call site.
 */
async function startupUpdateFlow() {
  if (!isMainWindow) {
    // Still no consent question and still no check — those stay the main
    // window's job, one per install. What this window does need is whatever is
    // already on offer, which costs no network and no dialog.
    await adoptPendingUpdate();
    return;
  }
  if (updateConsent() === "unset") {
    const answer = await askUpdateConsent();
    localStorage.setItem(UPDATE_CONSENT_KEY, answer);
    refreshModeButtons();
    view.focus();
  }
  if (updateConsent() === "yes") {
    await checkForUpdate(false);
    startPeriodicUpdateChecks();
  }
}

async function startupOpen(nameSettled: Promise<unknown>) {
  const launched = await invoke<string | null>("take_launch_file").catch(
    () => null,
  );

  let drafts = collectRecoveryDrafts();
  if (drafts.length > 0) {
    // Wait for a pending name prompt to close before raising this one — otherwise
    // it stacks on top of an unanswered name dialog. Everything above (the launch
    // file lookup, collecting drafts) still runs without waiting.
    await nameSettled;
    const restore = await uiConfirm(
      drafts.length === 1
        ? `Monoleaf has unsaved changes from your last session (${draftName(drafts[0].path)}). Recover them?`
        : `Monoleaf has ${drafts.length} unsaved documents from your last session. Recover them?`,
      {
        title: "Recover unsaved changes",
        okLabel: "Recover",
        cancelLabel: "Discard",
      },
    );
    // Consume the snapshots either way (recovered below, or discarded).
    //
    // The keys are removed here rather than after the drafts are loaded because a
    // key from the previous session can be *this* window's key, and rewriting it
    // below would then be undone by a later discard. Everything recovered is
    // written straight back under the key of whichever window ends up holding it
    // — see the `writeDraft` calls below.
    for (const d of drafts) discardDraft(d.key);
    if (!restore) drafts = [];
  }

  if (launched) {
    await loadPath(launched);
  } else if (drafts.length > 0) {
    const first = drafts.shift()!;
    loadIntoEditor(first.content, first.path);
    setDirty(true); // still unsaved relative to disk
    // Re-snapshot immediately, under this window's own key. Recovering used to
    // *consume* the only copy: the snapshot was deleted here and the next one was
    // 1500 ms away and debounced behind an edit that might never come, so a
    // document recovered and then left untouched existed nowhere but in memory.
    // A crash, a forced close or a pulled plug in that window lost it — the exact
    // failure recovery exists to prevent, reintroduced by recovery itself. Not an
    // updater problem; it just becomes reachable more often once installing an
    // update ends the process on purpose.
    writeDraft(RECOVERY_KEY, first.path, first.content);
  } else if (reopenLastEnabled) {
    const last = localStorage.getItem(LAST_FILE_KEY);
    if (last !== null) {
      // Same reasoning as the recovery prompt above: don't stack on the name dialog.
      await nameSettled;
      const reopen = await uiConfirm(
        `Reopen your last document (${draftName(last)})?`,
        {
          title: "Reopen last document",
          okLabel: "Reopen",
          cancelLabel: "Start blank",
        },
      );
      if (reopen) {
        try {
          const content = await invoke<string>("read_file", { path: last });
          loadFromDisk(content, last);
        } catch {
          // Moved, deleted, or unreadable — forget it and start blank.
          localStorage.removeItem(LAST_FILE_KEY);
        }
      } else {
        // Declining once means "don't ask again" — same as switching off
        // "Reopen last file" in the menu, so it stays off until turned back on.
        reopenLastEnabled = false;
        localStorage.setItem(REOPEN_KEY, "false");
        refreshModeButtons();
      }
    }
  }

  // Any drafts the main window didn't take reopen in their own windows.
  for (const d of drafts) {
    const label = await openWindow({
      recover: { path: d.path, content: d.content },
    });
    // Same reasoning as the re-snapshot above, one window along: write the draft
    // back before its window has even finished loading, so it is never in flight
    // with no copy on disk. Under the new window's key when there is one; if the
    // window could not be opened, back under the key it came from, which is what
    // makes it show up again at the next launch instead of vanishing.
    writeDraft(label ? recoveryKey(label) : d.key, d.path, d.content);
  }
}

// Startup for a runtime-created window: load whatever the backend queued for it
// (a file to open, or a draft to recover); otherwise it stays blank.
async function startupChild() {
  // No label argument: the backend uses the calling window's own label, so one
  // window cannot drain another's queued payload.
  const raw = await invoke<string | null>("take_window_payload").catch(
    () => null,
  );
  if (raw === null) return;
  let payload: {
    path?: string;
    recover?: { path: string | null; content: string };
  };
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  if (payload.recover) {
    loadIntoEditor(payload.recover.content, payload.recover.path ?? null);
    setDirty(true);
  } else if (typeof payload.path === "string") {
    await loadPath(payload.path);
  }
}

modeButton.addEventListener("click", toggleMode);
flagsButton.addEventListener("click", toggleFlags);
liveButton.addEventListener("click", toggleLiveView);

// --- text style dropdown (Paragraph / Heading 1-3) --------------------------

const styleButton = document.getElementById("btn-style")!;
const STYLE_LABELS = [
  "Paragraph",
  "Heading 1",
  "Heading 2",
  "Heading 3",
  "Heading 4",
  "Heading 5",
  "Heading 6",
];

/** Heading level (0 = paragraph) of the line at the cursor. */
function currentHeadingLevel(): number {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const m = /^ {0,3}(#{1,6}) /.exec(line.text);
  return m === null ? 0 : m[1].length;
}

function refreshStyleButton() {
  styleButton.firstChild!.textContent = STYLE_LABELS[currentHeadingLevel()];
}

styleButton.addEventListener("click", (e) => {
  e.stopPropagation();
  const rect = styleButton.getBoundingClientRect();
  const level = currentHeadingLevel();
  showContextMenu(
    rect.left,
    rect.bottom + 4,
    [0, 1, 2, 3].map((n) => ({
      kind: "item",
      label: STYLE_LABELS[n],
      strong: n === level,
      action: runInEditor(setHeading(n)),
    })),
  );
});

// --- document font (toolbar quick-picker, mirrors the style picker above) --
const fontButton = document.getElementById("btn-font")!;
const fontGlyph = fontButton.querySelector(".font-glyph") as HTMLElement;

function refreshFontButton() {
  const cfg = parsePageConfig(view.state.doc.toString());
  const label =
    DOCUMENT_FONTS.find((f) => f.id === cfg.font)?.label ??
    DOCUMENT_FONTS[0].label;
  // Icon-only button (no visible label, to save toolbar width) — the
  // tooltip is the only always-available disclosure of the current font.
  fontButton.title = `Document font: ${label}`;
  // The glyph itself previews the chosen font, the same way a live document
  // font swap is otherwise only visible in the page card.
  fontGlyph.style.fontFamily = fontStack(cfg.font);
}

// Writes straight through PageConfig, same as Page Setup's dialog — the two
// controls share one field, so they can never disagree with each other.
function chooseFont(id: string) {
  const cfg = parsePageConfig(view.state.doc.toString());
  view.dispatch(setPageConfigSpec(view.state, { ...cfg, font: id }));
  view.focus();
}

fontButton.addEventListener("click", (e) => {
  e.stopPropagation();
  const rect = fontButton.getBoundingClientRect();
  const cfg = parsePageConfig(view.state.doc.toString());
  showContextMenu(
    rect.left,
    rect.bottom + 4,
    DOCUMENT_FONTS.map((f) => ({
      kind: "item",
      label: f.label,
      strong: f.id === cfg.font,
      action: () => chooseFont(f.id),
    })),
  );
});

// --- change case (Word-style picker) ----------------------------------------
const CASE_MODES: { mode: CaseMode; label: string }[] = [
  { mode: "upper", label: "UPPERCASE" },
  { mode: "lower", label: "lowercase" },
  { mode: "title", label: "Title Case" },
  { mode: "sentence", label: "Sentence case" },
];

function caseMenuItems(): MenuItem[] {
  return CASE_MODES.map((c) => ({
    kind: "item",
    label: c.label,
    action: runInEditor(changeCase(c.mode)),
  }));
}

const caseButton = document.getElementById("btn-case")!;
caseButton.addEventListener("click", (e) => {
  e.stopPropagation();
  const rect = caseButton.getBoundingClientRect();
  showContextMenu(rect.left, rect.bottom + 4, caseMenuItems());
});

// --- callout / admonition insert (type picker) ------------------------------
const calloutButton = document.getElementById("btn-callout")!;
calloutButton.addEventListener("click", (e) => {
  e.stopPropagation();
  const rect = calloutButton.getBoundingClientRect();
  showContextMenu(
    rect.left,
    rect.bottom + 4,
    ADMONITION_KINDS.map((k) => ({
      kind: "item",
      label: `${ADMONITIONS[k].icon}  ${ADMONITIONS[k].label}`,
      action: runInEditor(insertAdmonition(k)),
    })),
  );
});

// --- Word-style table size picker -------------------------------------------

const tablePicker = document.getElementById("table-picker")!;
const tpGrid = document.getElementById("tp-grid")!;
const tpLabel = document.getElementById("tp-label")!;
const tpCols = document.getElementById("tp-cols") as HTMLInputElement;
const tpRows = document.getElementById("tp-rows") as HTMLInputElement;
const TP_COLS = 10;
const TP_ROWS = 8;

for (let r = 1; r <= TP_ROWS; r++) {
  for (let c = 1; c <= TP_COLS; c++) {
    const cell = document.createElement("div");
    cell.className = "tp-cell";
    cell.dataset.c = String(c);
    cell.dataset.r = String(r);
    cell.addEventListener("mouseenter", () => {
      tpGrid.querySelectorAll<HTMLElement>(".tp-cell").forEach((el) => {
        el.classList.toggle(
          "on",
          Number(el.dataset.c) <= c && Number(el.dataset.r) <= r,
        );
      });
      tpLabel.textContent = `${c} × ${r} table`;
    });
    cell.addEventListener("click", () => {
      hideTablePicker();
      runInEditor(insertTableSized(c, r))();
    });
    tpGrid.appendChild(cell);
  }
}

function hideTablePicker() {
  tablePicker.hidden = true;
}

// One handler for every table button (there is a copy per tab); the picker
// opens under whichever button was clicked.
for (const btn of document.querySelectorAll<HTMLElement>(
  '[data-tool="table"]',
)) {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!tablePicker.hidden) {
      hideTablePicker();
      return;
    }
    const rect = btn.getBoundingClientRect();
    tablePicker.style.left = `${rect.left}px`;
    tablePicker.style.top = `${rect.bottom + 4}px`;
    tablePicker.style.right = "auto";
    tpLabel.textContent = "Insert table";
    tpGrid
      .querySelectorAll(".tp-cell")
      .forEach((el) => el.classList.remove("on"));
    tablePicker.hidden = false;
  });
}

document.getElementById("tp-insert")!.addEventListener("click", () => {
  const cols = Math.max(1, Math.min(20, Number(tpCols.value) || 3));
  const rows = Math.max(1, Math.min(50, Number(tpRows.value) || 3));
  hideTablePicker();
  runInEditor(insertTableSized(cols, rows))();
});

document.addEventListener("mousedown", (e) => {
  if (tablePicker.hidden) return;
  const target = e.target as HTMLElement;
  if (target.closest('#table-picker, [data-tool="table"]') === null)
    hideTablePicker();
});

// --- clipboard (via the Tauri plugin; the browser API is unreliable here) --

async function clipboardCut() {
  const { from, to } = view.state.selection.main;
  if (from === to) return;
  await writeText(view.state.sliceDoc(from, to));
  view.dispatch({ changes: { from, to }, userEvent: "delete.cut" });
  view.focus();
}

async function clipboardCopy() {
  const { from, to } = view.state.selection.main;
  if (from === to) return;
  await writeText(view.state.sliceDoc(from, to));
  view.focus();
}

/** Menu paste: prefer the clipboard's HTML flavor (converted to markdown),
 * fall back to plain text. */
async function menuPasteRich() {
  const insert = (markdown: string) => {
    const text = toDocumentLineBreaks(view.state, markdown);
    view.dispatch({
      ...view.state.replaceSelection(text),
      userEvent: "input.paste",
      scrollIntoView: true,
    });
    view.focus();
  };
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      let plain = "";
      if (item.types.includes("text/plain")) {
        plain = await (await item.getType("text/plain")).text();
        const tsv = tsvToMarkdownTable(plain);
        if (tsv !== null) return insert(tsv); // spreadsheet grid → GFM table
        // Already markdown source? Paste verbatim (converting would escape it).
        if (looksLikeMarkdown(plain)) return insert(plain);
      }
      if (item.types.includes("text/html")) {
        const html = await (await item.getType("text/html")).text();
        // Only convert genuinely rich HTML; wrapper-only HTML around plain text
        // would be escaped by turndown, so leave it to the plain paste.
        if (htmlHasRichFormatting(html)) return insert(htmlToMarkdown(html));
      }
      if (plain !== "") return insert(plain); // plain text, verbatim
    }
  } catch {
    // Async clipboard unavailable: plain paste below.
  }
  await clipboardPaste();
}

async function clipboardPaste() {
  try {
    const text = await readText();
    if (text !== "") {
      view.dispatch({
        ...view.state.replaceSelection(toDocumentLineBreaks(view.state, text)),
        userEvent: "input.paste",
        scrollIntoView: true,
      });
    }
  } catch {
    // Clipboard empty or non-text: nothing to paste.
  }
  view.focus();
}

const runInEditor = (cmd: StateCommand) => () => {
  cmd({ state: view.state, dispatch: (tr) => view.dispatch(tr) });
  view.focus();
};

const formatButtons: Record<string, () => void> = {
  bold: runInEditor(toggleBold),
  italic: runInEditor(toggleItalic),
  strike: runInEditor(toggleStrikethrough),
  underline: runInEditor(toggleUnderline),
  highlight: runInEditor(toggleHighlight),
  subscript: runInEditor(toggleSubscript),
  superscript: runInEditor(toggleSuperscript),
  math: runInEditor(insertMath),
  ul: runInEditor(toggleBulletList),
  ol: runInEditor(toggleOrderedList),
  task: runInEditor(toggleTaskList),
  quote: runInEditor(toggleQuote),
  "clear-format": runInEditor(clearFormatting),
  "align-left": runInEditor(setAlignment("left")),
  "align-center": runInEditor(setAlignment("center")),
  "align-right": runInEditor(setAlignment("right")),
  "align-justify": runInEditor(setAlignment("justify")),
  code: runInEditor(toggleInlineCode),
  link: () => void editLink(),
  image: () => void insertImage(),
  comment: () => void newComment(),
  comments: toggleCommentsSidebar,
  suggest: toggleTracking,
  accept: runInEditor(acceptAtCursor),
  reject: runInEditor(rejectAtCursor),
  "accept-all": runInEditor(acceptAllChanges),
  "reject-all": runInEditor(rejectAllChanges),
  "next-change": runInEditor(nextChange),
  toc: runInEditor(insertTableOfContents),
  "import-pdf": () => void importPdfFile(),
  export: () => void exportPdf(),
  "export-html": () => void exportHtml(),
  "page-setup": pageSetup,
  "doc-props": openMetaDialog,
  find: () => {
    openSearchPanel(view);
  },
  name: () => {
    toggleSettingsMenu(false);
    void changeName();
  },
  pagination: togglePagination,
  "editor-width": openEditorWidthMenu,
  theme: toggleTheme,
  spellcheck: toggleSpellcheck,
  autosave: toggleAutosave,
  "remote-images": toggleRemoteImages,
  "network-paths": toggleNetworkPaths,
  reopen: toggleReopen,
  updates: toggleUpdateChecks,
  "check-now": () => {
    toggleSettingsMenu(false);
    // Explicitly user-initiated: this is a click, so it reports whatever it
    // finds, including that there is nothing to install. It works even when the
    // startup check is switched off — that switch governs what Monoleaf does on
    // its own, and this is the user asking.
    void checkForUpdate(true);
  },
};

for (const [id, handler] of Object.entries(formatButtons)) {
  document.getElementById(`btn-${id}`)!.addEventListener("click", handler);
}

// Comment lives in both the Edit tab (this copy) and the Review tab (the
// canonical btn-comment); bind the copy to the same handler.
document
  .getElementById("btn-comment-2")
  ?.addEventListener("click", formatButtons.comment);

// --- right-click context menu ----------------------------------------------
// Custom menu in the editor; Shift+right-click passes through to the native
// menu, which is the only place spelling suggestions exist (no web API).

/** Top spelling suggestions for the word at pos, via the native Windows
 * spell checker (same engine and user dictionaries as the OS). */
async function spellingItems(pos: number): Promise<MenuItem[]> {
  const range = view.state.wordAt(pos);
  if (range === null) return [];
  const word = view.state.sliceDoc(range.from, range.to);
  if (word.length < 2 || !/^[\p{L}\p{M}'’-]+$/u.test(word)) return [];
  let suggestions: string[] | null;
  try {
    suggestions = await invoke<string[] | null>("spell_suggest", { word });
  } catch (err) {
    // The command distinguishes "spelled correctly" (null) from "the checker
    // failed" (a rejection). A failure must not be silent, or an unavailable
    // spell checker looks exactly like a document with no misspellings — but it
    // also must not nag, since nothing the user typed is wrong.
    console.error("[monoleaf] spell check unavailable:", err);
    return [];
  }
  if (suggestions === null) return []; // correctly spelled
  const items: MenuItem[] = suggestions.slice(0, 3).map((s) => ({
    kind: "item" as const,
    label: s,
    strong: true,
    action: () => {
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: s },
        userEvent: "input.type",
      });
      view.focus();
    },
  }));
  if (items.length === 0) {
    items.push({ kind: "note", label: "No spelling suggestions" });
  }
  items.push(
    {
      kind: "item",
      label: "Add to dictionary",
      action: () => {
        // Re-judged once the dictionary has it, so its underline goes.
        invoke("spell_add", { word })
          .then(() => recheckWord(view, word))
          .catch(() => {});
        view.focus();
      },
    },
    { kind: "separator" },
  );
  return items;
}

view.dom.addEventListener("contextmenu", (e) => {
  if (e.shiftKey) return;
  e.preventDefault();

  // Word behavior: right-click outside the selection moves the cursor there;
  // inside the selection keeps it.
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos !== null) {
    const sel = view.state.selection.main;
    if (pos < sel.from || pos > sel.to) {
      view.dispatch({ selection: { anchor: pos } });
    }
  }

  void openEditorContextMenu(e, pos);
});

interface ImageInfo extends ImageReference {
  /** Document offsets (ImageReference's are relative to the line). */
  from: number;
  to: number;
}

function imageAt(target: EventTarget | null): ImageInfo | null {
  if (!(target instanceof HTMLElement)) return null;
  const imgEl = target.closest("img.cm-live-image");
  if (imgEl === null) return null;
  const pos = view.posAtDOM(imgEl);
  const line = view.state.doc.lineAt(pos);
  const ref = imageReferenceAt(line.text, pos - line.from);
  if (ref === null) return null;
  return { ...ref, from: line.from + ref.from, to: line.from + ref.to };
}

/** Replace the reference with a sized <img>, or (width null) with the
 * portable markdown form. imageMarkup wraps a destination containing a space
 * or parenthesis in <...>; a bare one would not parse as an image at all. */
function rewriteImage(info: ImageInfo, width: string | null) {
  const insert =
    width === null
      ? imageMarkup(info.src, info.alt)
      : `<img src="${info.src}" alt="${info.alt}" width="${width}">`;
  view.dispatch({
    changes: { from: info.from, to: info.to, insert },
    userEvent: "input.format",
  });
  view.focus();
}

/** Wrap the image's paragraph in a <div align> block. */
function alignImageAt(info: ImageInfo, align: "left" | "center" | "right") {
  view.dispatch({ selection: { anchor: info.from } });
  setAlignment(align)({
    state: view.state,
    dispatch: (tr) => view.dispatch(tr),
  });
  view.focus();
}

function imageMenuItems(target: EventTarget | null): MenuItem[] | null {
  const info = imageAt(target);
  if (info === null) return null;
  const size = (label: string, w: string | null): MenuItem => ({
    kind: "item",
    label,
    strong: info.width === (w ?? ""),
    action: () => rewriteImage(info, w),
  });
  return [
    size("Small (200 px)", "200"),
    size("Medium (400 px)", "400"),
    size("Large (640 px)", "640"),
    size("Full width", "100%"),
    size("Original size", null),
    { kind: "separator" },
    {
      kind: "item",
      label: "Align left",
      action: () => alignImageAt(info, "left"),
    },
    {
      kind: "item",
      label: "Center",
      action: () => alignImageAt(info, "center"),
    },
    {
      kind: "item",
      label: "Align right",
      action: () => alignImageAt(info, "right"),
    },
  ];
}

async function openEditorContextMenu(e: MouseEvent, pos: number | null) {
  const state = view.state;
  const hasSel = !state.selection.main.empty;
  const items: MenuItem[] = [];

  // A right-clicked image gets a menu of its own. Everything else below (the
  // formatting row, Change case, clipboard, the insert entries) acts on the
  // cursor or selection, not on the image under the pointer, so offering it
  // here only buried the image actions one submenu down.
  const imageItems = imageMenuItems(e.target);
  if (imageItems !== null) {
    showContextMenu(e.clientX, e.clientY, imageItems);
    return;
  }

  // Inside a table widget: the table actions join the general menu as a
  // submenu (cell spelling stays on Shift+right-click's native menu).
  const tableItems = tableMenuItems(view, e.target);
  if (tableItems !== null) {
    items.push({ kind: "submenu", label: "Table", items: tableItems });
    items.push({ kind: "separator" });
  } else if (pos !== null) {
    items.push(...(await spellingItems(pos)));
  }

  const region = regionAt(
    parseCritic(state.doc.toString()),
    state.selection.main.head,
  );
  if (region !== null) {
    items.push(
      {
        kind: "item",
        label: "Accept change",
        hint: "✓",
        action: formatButtons.accept,
      },
      {
        kind: "item",
        label: "Reject change",
        hint: "✗",
        action: formatButtons.reject,
      },
      { kind: "separator" },
    );
  }

  items.push(
    {
      kind: "row",
      buttons: [
        {
          html: "<b>B</b>",
          title: "Bold (Ctrl+B)",
          action: formatButtons.bold,
        },
        {
          html: "<i>I</i>",
          title: "Italic (Ctrl+I)",
          action: formatButtons.italic,
        },
        {
          html: "<u>U</u>",
          title: "Underline (Ctrl+U)",
          action: formatButtons.underline,
        },
        {
          html: "<s>S</s>",
          title: "Strikethrough (Ctrl+Shift+X)",
          action: formatButtons.strike,
        },
        {
          html: '<span class="hl-glyph">ab</span>',
          title: "Highlight (Ctrl+Alt+H)",
          action: formatButtons.highlight,
        },
        {
          html: '<span class="script-glyph">x<sub>2</sub></span>',
          title: "Subscript (Ctrl+=)",
          action: formatButtons.subscript,
        },
        {
          html: '<span class="script-glyph">x<sup>2</sup></span>',
          title: "Superscript (Ctrl+Shift+=)",
          action: formatButtons.superscript,
        },
        {
          html: "&#8730;<i>x</i>",
          title: "Insert equation (Ctrl+M)",
          action: formatButtons.math,
        },
      ],
    },
    { kind: "submenu", label: "Change case", items: caseMenuItems() },
    { kind: "separator" },
    {
      kind: "item",
      label: "Cut",
      hint: "Ctrl+X",
      disabled: !hasSel,
      action: () => void clipboardCut(),
    },
    {
      kind: "item",
      label: "Copy",
      hint: "Ctrl+C",
      disabled: !hasSel,
      action: () => void clipboardCopy(),
    },
    {
      kind: "item",
      label: "Paste",
      hint: "Ctrl+V",
      action: () => void menuPasteRich(),
    },
    {
      kind: "item",
      label: "Paste without formatting",
      hint: "Ctrl+Shift+V",
      action: () => void clipboardPaste(),
    },
    { kind: "separator" },
    {
      kind: "item",
      label: "Link…",
      hint: "Ctrl+K",
      action: formatButtons.link,
    },
    {
      kind: "item",
      label: "Add comment",
      hint: "Ctrl+Shift+M",
      disabled: !hasSel,
      action: formatButtons.comment,
    },
    {
      kind: "item",
      label: "Insert table",
      action: runInEditor(insertTable),
    },
    {
      kind: "item",
      label: "Table of contents (insert / update)",
      action: runInEditor(insertTableOfContents),
    },
    {
      kind: "item",
      label: "Insert page break",
      hint: "Ctrl+Enter",
      action: runInEditor(insertPageBreak),
    },
    { kind: "separator" },
    { kind: "note", label: "More spelling options: Shift+right-click" },
  );

  showContextMenu(e.clientX, e.clientY, items);
}

// Capture-phase, window-level shortcuts so they work regardless of focus and
// run before CodeMirror's own keymap sees the event.
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && !tablePicker.hidden) {
      hideTablePicker();
      return;
    }
    if (e.key === "Escape" && !settingsMenu.hidden) {
      toggleSettingsMenu(false);
      return;
    }
    if (e.key === "Escape" && !referencesPanel.hidden) {
      toggleReferencesPanel(false);
      return;
    }
    if (e.key === "Escape" && !printPreview.hidden) {
      e.preventDefault();
      closePreview();
      return;
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    // Ctrl+Q toggles live/raw ("Quelltext"); Ctrl+E belongs to centering.
    // On macOS Cmd+Q quits the app (handled by the app menu before we see
    // it), so the toggle lives on Cmd+/ there — see MAC_OVERRIDES. No Shift
    // test for "/": on German, French and other layouts "/" is itself a
    // shifted key, so ⌘/ arrives with shiftKey set. (⇧⌘/ on a US layout is
    // the Help-menu key, but it reports "?" and never reaches this branch.)
    if (isMacOS ? key === "/" : key === "q" && !e.shiftKey) {
      e.preventDefault();
      toggleLiveView();
      return;
    }
    // Zoom: Ctrl +/- and Ctrl+0 (Word/browser convention).
    if (key === "=" || key === "+") {
      e.preventDefault();
      setZoom(zoom + 10);
      return;
    }
    if (key === "-") {
      e.preventDefault();
      setZoom(zoom - 10);
      return;
    }
    if (key === "0") {
      e.preventDefault();
      setZoom(100);
      return;
    }
    const action =
      key === "n"
        ? "new"
        : key === "o"
          ? "open"
          : key === "s" && e.shiftKey
            ? "save-as"
            : key === "s"
              ? "save"
              : null;
    if (action) {
      e.preventDefault();
      actions[action]();
    }
  },
  { capture: true },
);

// First, and before either startup path runs: until this listener exists this
// window cannot acknowledge a flush, and Rust declines to install while any
// window is in that state. The registration is an IPC round trip, so the gap
// cannot be closed entirely — only kept as short as possible.
setupRecoveryFlush();
// Before the startup chain, so a check that finishes quickly in the main window
// cannot broadcast its offer into a window that is not listening yet.
setupUpdateSync();
setupWindowControls();
localizeShortcutLabels(); // ⌘ labels on macOS; no-op elsewhere
setupCloseGuard();
// Before the startup chain, which is what opens a file and starts its watch.
setupFileWatch();
setupReferenceWatch();
applyViewClass();
applyZoom();
refreshTitle();
refreshModeButtons();
refreshFromDocText();
refreshReviewButtons();
refreshPageIndicator();
refreshStyleButton();
refreshFontButton();
refreshWordCount();
schedulePagination(500);
view.focus();

// The window starts hidden (see reveal_window in the Rust backend). The page is
// laid out by now, so show it before any of the startup dialogs below open.
void invoke("reveal_window").catch(() => {});

// STARTUP MODALS, IN A DEFINED ORDER.
//
// Three things can raise a modal at startup: the name prompt, the recovery prompt
// inside startupOpen, and the update-consent dialog. They use three different
// <dialog> elements, so nothing stops them stacking at the DOM level — a second
// showModal() simply opens on top of the first. Ordering is imposed here instead.
//
// The name prompt goes first: promptForName's showModal() runs synchronously
// (before startupOpen's first await), so if a name prompt is needed it is already
// open by the time anything else could raise a dialog. startupOpen is still free
// to run its own non-modal work (take_launch_file, collecting recovery drafts,
// loading a launched file) concurrently with it — only its own showModal() calls
// wait on nameSettled, so a pending name prompt never gets a recovery or
// reopen-last prompt stacked on top of it.
//
// Consent goes last, after both of the others have settled. It is the only one
// of the three that is not about the document in front of the user, so it is the
// one that must wait; and asking for permission to talk to the network on top of
// "recover your unsaved work?" would be the worst of the possible orders.
//
// `allSettled`, not `all`: a rejection in either of the first two must not swallow
// the consent question.
const namePrompted: Promise<unknown> = localStorage.getItem(AUTHOR_KEY)?.trim()
  ? Promise.resolve()
  : // First startup: ask for the name once; it signs all comments and replies.
    promptForName().then((name) => {
      if (name !== null) {
        localStorage.setItem(AUTHOR_KEY, name);
        refreshComments();
      }
      view.focus();
    });

// Main window: offer to restore unsaved work from a crashed/forced-closed
// session, then reopen the last document. Other windows: load whatever they
// were opened for (a file, or a draft to recover).
const startupOpened: Promise<unknown> = isMainWindow
  ? startupOpen(namePrompted)
  : startupChild();

void Promise.allSettled([namePrompted, startupOpened]).then(startupUpdateFlow);
