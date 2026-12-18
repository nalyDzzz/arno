# Arno design

This is the visual and interaction direction for the Arno UI. The frontend follows it; when the code has to depart from it, change this file in the same commit.

- Tokens: [`tokens.css`](tokens.css). Copy it into `src/styles/` unchanged, and use token names in CSS Modules instead of raw values.
- Mockup: [`mockup.html`](mockup.html). Open it straight from disk, with no server. It covers the reader window, the start screen and the Organize grid, in light and dark.

## 1. Principles

1. **The page comes first.** People keep documents open all day. All the chrome together (title bar plus toolbar) is 84px tall, and nothing floats over the page unless the user opened it (find bar, menus) or it's a short-lived toast.
2. **Quiet chrome.** Neutral surfaces, monochrome icons and one accent color. The accent marks only what's selected, focused, active or primary. If everything were tinted, the accent would stop meaning anything.
3. **Native on Windows 11.** Segoe UI Variable, Mica behind the tab strip, 4px control radius and 8px overlay radius, Fluent motion curves, real Windows caption buttons with Snap Layouts. It should feel like Explorer, Terminal and Notepad do today, not like a web page in a frame.
4. **Stable geometry.** View controls (page, zoom, find) stay in the same place in every mode, and only the mode's own tools change. Switching modes never moves the page.
5. **Keyboard parity.** Everything you can click is reachable and operable from the keyboard. Shortcuts match what people already know from browsers and other PDF readers.
6. **One signature mark.** Selection is always shown by a short accent pill: under the active mode, under a toggled tool, at the edge of the current outline entry. Apart from the tab joining the toolbar, it's the only decorative device in the chrome, so people learn it once.
7. **Honest states.** Searching shows progress, failures say what happened and what to do next, unsaved work is visible on its tab, and a destructive action comes with undo.

## 2. Main window

```
┌────────────────────────────────────────────────────────────────────────────────┐
│ ╭─────────────────╮╭──────────────╮ +           (drag area)        ─   ▢   ✕ │ 40  title bar (Mica)
│ │ Retrofit study ✕││ Lease 4B   • │                                            │     active tab joins the toolbar
├─┴─────────────────┴┴──────────────┴────────────────────────────────────────────┤
│ ▥  [Read|Annotate|Organize] │ mode tools…          ↑↓ [3] of 24  − 100% +  ⌕ ⋯ │ 44  toolbar
├──────────┬─────────────────────────────────────────────────────────────────────┤
│ ▦  ≡     │                                          ╭ find bar ──────────────╮ │
│ ┌────┐   │            ┌──────────────────────┐      │ ⌕ retrofit  3/14 ˄ ˅ ✕ │ │
│ │    │ 1 │            │                      │      ╰────────────────────────╯ │
│ └────┘   │            │        page          │                                 │
│ ┌────┐   │            │                      │                                 │
│ │▓▓▓▓│ 2 │            │                      │                                 │
│ └────┘   │            └──────────────────────┘                                 │
│ sidebar  │                  canvas (desk grey)                                  │
│ 216      │                                                                     │
└──────────┴─────────────────────────────────────────────────────────────────────┘
```

Regions from the top: **title bar** (tabs and caption buttons), **toolbar**, then the **sidebar** (optional, resizable) beside the **canvas**. A **right panel** (comments, assistant) can open on the far side of the canvas. There is no status bar: page and zoom live in the toolbar, which leaves the bottom edge for the page.

### 2.1 Title bar: custom, with the tabs in it

**Decision:** the window is created with `decorations: false`, and Arno draws its own title bar with the document tabs in it, the way Edge, Windows Terminal and Explorer do.

**Why:** a native title bar plus a tab strip under it would cost a 32px row that carries nothing but the window title, and the title is already on the active tab. The tabs-in-title-bar pattern is now standard on Windows 11, so it reads as native. Reclaiming that row matters most on 1366×768 and 1280×800 laptops, which are common among the people Arno is for.

**What native behavior it has to keep** (acceptance criteria for the implementation spike):

| Behavior | Requirement |
|---|---|
| Move | Empty title bar area and gaps between tabs drag the window (`data-tauri-drag-region`, or WebView2 `app-region: drag`; see below). |
| Maximize | Double-click on the drag area toggles maximize. Drag to the top edge snaps. Aero Shake works. |
| System menu | Right-click on the drag area and Alt+Space open the Windows system menu (Restore, Move, Size, Minimize, Maximize, Close). |
| Resize | Resize from every edge and corner. Keep `shadow: true` (the default for undecorated windows in Tauri 2), which also gives Windows 11 its 1px border and rounded corners. |
| Caption buttons | Minimize, Maximize/Restore, Close at the right: 46×40px each. Glyphs come from the system font `Segoe Fluent Icons` (U+E921, U+E922, U+E923 restore, U+E8BB), with `Segoe MDL2 Assets` as fallback, so they match other apps exactly. Hover fill is `--color-fill-hover`; Close hover is `--color-danger-fill` with a white glyph. |
| **Snap Layouts** | Hovering Maximize for about half a second opens the Snap Layouts flyout, and Win+Z works. |
| Inactive window | Mica drops to its solid fallback by itself. Tab text and caption glyphs switch to `--color-text-secondary`. |
| Touch | Caption buttons stay 46px wide; the drag area works with touch. |
| Maximized | No resize border; the content reaches the screen edge; the caption buttons sit flush top-right (Fitts's law). |

**Snap Layouts takes deliberate work.** Windows shows the flyout only when the top-level window answers `WM_NCHITTEST` with `HTMAXBUTTON` for the point under the cursor. With `decorations: false`, the WebView2 child window covers the client area and takes every mouse message, so by default the flyout never appears. The options, in order of preference:

1. **WebView2 non-client regions.** Turn on `CoreWebView2Settings.IsNonClientRegionSupportEnabled` and mark regions in CSS with `app-region`. `drag` makes WebView2 report `HTCAPTION`, which brings the system menu, double-click and snap along at no cost. Newer WebView2 SDKs extend `CoreWebView2NonClientRegionKind` beyond caption to minimize, maximize and close. If the SDK that wry links against exposes this, the caption buttons can stay HTML and still get Snap Layouts. The spike has to confirm which kinds the bundled SDK and runtime support.
2. **Native hit-test shim.** Subclass the top-level window procedure (Rust, `windows` crate), place a transparent non-WebView child window over the 138×40 caption-button rectangle, and return `HTMINBUTTON`, `HTMAXBUTTON` or `HTCLOSE` from it. The web layer still draws the buttons; hover and pressed states come in as events from the shim. This is more code, and fully native.
3. **Fallback.** [`tauri-plugin-decorum`](https://github.com/clearlysid/tauri-plugin-decorum) (MIT) opens the flyout by sending Win+Z on hover. It's acceptable as a stopgap, but it doesn't reproduce Windows' timing or keyboard behavior exactly.

If none of the three meets the criteria, ship the **native title bar** with the tab strip as the first row of the client area. Every layout dimension is a token, so this is a configuration change, not a redesign. macOS later uses `titleBarStyle: "Overlay"`, with the traffic lights on the left and the tabs starting at 80px.

**Outcome (2026-12-17): option 1 for the drag area, option 2 for the caption buttons.** wry 0.58 hosts WebView2 in windowed mode, where only the caption region kind works. `app-region: drag` makes the empty title bar report `HTCAPTION`, but the caption buttons can't report minimize, maximize or close. Arno uses [`tauri-plugin-frame`](https://crates.io/crates/tauri-plugin-frame) (MIT): a transparent native child window over the maximize button answers `HTMAXBUTTON` and sends hover, press and click to the web title bar, which draws all three buttons. Checked on Windows 11 24H2 with `WM_NCHITTEST` probes and real input. Maximize answers `HTMAXBUTTON`, the empty title bar answers `HTCAPTION`, and tabs and the other buttons stay client area. Double-click, clicking Maximize/Restore, the system menu (right-click and Alt+Space) and Win+Z all work; Win+Z opens the Snap Layouts flyout under Arno's maximize button. The hover flyout wasn't seen, because the test machine has "Show snap layouts when I hover over a window's maximize button" turned off. Check it on a machine with that setting on before release.

**Mica:** in Tauri 2 set `transparent: true` and `windowEffects: { effects: ["mica"] }`. Only the title bar is transparent, so Mica shows through; every other region paints an opaque token color. `--color-titlebar` is the solid fallback used when Mica isn't available.

### 2.2 Tabs

- Height 32px, sitting on the bottom edge of the 40px title bar, so there's 8px of drag area above them. Width runs from 120 to 240px and shrinks evenly as tabs are added. Past the minimum, the strip scrolls horizontally, with a "list all tabs" button.
- **Active tab:** `--color-chrome` fill with 8px top corners, joined with no seam to the toolbar below it, so it reads as "this document's controls". Label is `--color-text`, semibold.
- **Inactive tabs:** transparent on Mica, `--color-text-secondary`, a 1px divider between tabs (hidden next to the active or hovered tab), and `--color-fill-hover` on hover.
- **Content:** file name without `.pdf`, ellipsized in the middle so the distinguishing end stays visible (`Lease agreem…Unit 4B`). A close button (24px, `x` icon) shows on the active and hovered tabs. On other tabs its space stays reserved but empty, so labels don't shift. The full path is in the tooltip.
- **Unsaved changes:** an 8px dot in the close button's slot, which becomes the close button on hover (the VS Code convention).
- **Loading:** a 16px spinner before the label while the document opens.
- **Error:** a `circle-alert` icon in `--color-danger`. The tab body explains the problem (see 2.9).
- Middle-click closes a tab. Dragging reorders; dragging out to a new window comes later. `+` opens a Start tab.
- The tab list has `role="tablist"`: Left/Right move between tabs and Delete closes the focused one.

### 2.3 Toolbar and modes

The toolbar is 44px high, `--color-chrome`, with a 1px `--color-border-subtle` bottom edge. It has three zones:

```
[▥] [ Read | Annotate | Organize ] │ ‹mode tools, left-aligned›          ‹save›  ‹view controls› [⋯]
 └ sidebar toggle   └ mode switch                                          └ stable across modes
```

**Modes** are views of the same document, not separate windows. They're switched with a segmented control of text labels (Alt+1, Alt+2, Alt+3; Alt+4 for Edit later). The mode belongs to the tab, so each tab remembers its own. Switching modes keeps the scroll position, zoom and selection. The page doesn't move: only the tool zone changes, with a 167ms cross-fade. Organize replaces the canvas with the page grid and scrolls it to the current page. The sidebar hides in Organize, because the grid already shows every page; the sidebar toggle is disabled there, and the sidebar comes back when you leave Organize.

Mode tools start right after the mode switch and are left-aligned, so their position doesn't depend on the window width. The toolbar is always one row, from the 640px minimum window width up. When space runs out, items give way in this order: the page arrows, "of N", the mode's Undo and Redo, the zoom minus and plus buttons, then the mode labels shrink to icons with tooltips, then mode tools move into the `⋯` overflow from the right end (the active tool stays), and last the zoom box. In Organize the selection count and the thumbnail slider give way before the mode labels. What moves into `⋯` is listed at the top of that menu, in toolbar order, so every action stays reachable.

| Mode | Tools (left zone) | Right zone |
|---|---|---|
| **Read** | Select text / Hand (segmented, V / H), Rotate view (`rotate-cw`), Page layout menu (single page, continuous, two-page spread, cover page), Dark pages toggle | Page indicator, zoom, Find, `⋯` |
| **Annotate** | Highlight (split button: click applies, chevron opens color), Underline, Strikeout, Note, Pen, Shapes (split: rectangle, ellipse, line, arrow), Text box, Signature. Then a **tool options** group for the active tool: color swatches, stroke width, opacity. Then Undo, Redo. | Save (when dirty), page, zoom, Find, `⋯` |
| **Organize** | Insert (split: blank page, pages from file, images), Rotate left, Rotate right, Duplicate, Delete, Extract, Split. Undo, Redo. Actions apply to the selected pages and are disabled when nothing is selected. | Save (when dirty), selection count ("3 of 24 selected"), thumbnail size slider (96–320px), `⋯` |
| **Edit** (phase 4) | Edit text, Add text, Add image, Redact (mark), Apply redactions (danger), OCR page | Save, page, zoom, Find, `⋯` |

The **Save** text button shows up in the right zone only while the document has unsaved changes. It's a quiet sign that there's something to save. Ctrl+S works at all times.

**Quick annotate without changing modes:** selecting text in Read mode shows a small floating bar above the selection: Copy, Highlight (last-used color, with a chevron), Underline, Strikeout, Add note, and later Ask assistant. Most people highlight while they read, so they shouldn't have to switch to Annotate mode to do it. The bar is a flyout (`--shadow-flyout`, `--radius-md`), it closes when the selection clears, and Tab moves into it.

**AI assistant** (phase 5) is a **panel, not a mode**, since you ask about a document while reading, annotating or editing it. A toggle in the right zone (`message-square-text` icon, label "Assistant") opens a 360px panel on the right of the canvas. The panel header always names where text goes ("Answers from Claude via Anthropic API", or "Local model: llama3 via Ollama"). Actions the assistant proposes (highlight, comment, fill form, redact) appear as cards with Apply and Dismiss, and nothing changes in the document until the user applies one.

**`⋯` (More) menu:** Open… (Ctrl+O), Open recent ▸, Save as… (Ctrl+Shift+S), Print… (Ctrl+P), Show in folder, Document properties (Ctrl+D), Theme ▸ (System, Light, Dark), Settings (Ctrl+,), Keyboard shortcuts (Ctrl+/), About Arno.

### 2.4 Sidebar

- Toggle with the toolbar button or F4. Default width 216px; resizable from 168 to 400px by dragging its right edge (the cursor changes, a 1px accent line shows on hover, and Left/Right arrows resize the focused splitter). The width is remembered per app, and whether it's open is remembered per tab.
- **Header (40px):** a segmented control of icons with tooltips: Thumbnails (`layout-grid`), Outline (`list-tree`), and later Comments (`message-square`) and Attachments (`paperclip`). The Outline icon is disabled with the tooltip "This document has no outline" when `hasOutline` is false. Views without content still appear, so the layout doesn't jump between documents.
- **Thumbnails:** one column; the page box is 120px wide at the page's aspect ratio, centered, with the page label (caption, secondary) under it and 12px between items. The current page gets a 2px `--color-accent` outline offset by 2px and an accent semibold label. Hover gets `--color-fill-hover` behind the item. Unrendered pages are plain white boxes with the page shadow and no shimmer. Click goes to the page; Up/Down move focus; Enter goes to the page. Rendering is background priority (see ARCHITECTURE).
- **Outline:** a tree of 28px rows, 16px indent per level, chevrons to expand, ellipsized titles with the full title in a tooltip. The entry containing the current page is marked with an accent bar on its left edge. Keyboard follows the WAI-ARIA tree pattern (Right expands, Left collapses or goes to the parent, Enter goes to the destination, `*` expands siblings).

### 2.5 Find bar

- Ctrl+F opens a **floating bar** anchored to the canvas's top-right corner, 8px below the toolbar and 16px from the scrollbar. It's 360px wide, `--color-overlay`, `--radius-md`, `--shadow-flyout`. It covers the page margin rather than pushing the page down, so opening it never moves the text you're reading.
- Contents: search icon, input ("Find in document"), result count ("3 of 14", caption, tabular numerals), Match case toggle (`Aa`), Whole word toggle, Previous (`chevron-up`), Next (`chevron-down`), Close (`x`).
- Searching starts as you type (debounced 150ms) and runs as a background engine job. While it runs, a 2px indeterminate-then-determinate progress line runs along the bar's bottom edge, and the count reads "3 of 14+". No results: the count reads "No results" in `--color-danger`, and the input border turns danger.
- Hits on the page: all hits are `--color-find-hit`; the current hit is `--color-find-hit-current` with a 1px `--color-find-hit-current-outline`. The canvas scrolls just far enough to show the current hit with 25% of the viewport as margin, and doesn't recenter on every step. Hit positions also show as 2px ticks next to the vertical scrollbar.
- Enter / F3 go to the next hit, Shift+Enter / Shift+F3 to the previous one. Esc closes the bar, leaves the current hit selected as a text selection, and returns focus to the canvas. Reopening the bar selects the previous query.

### 2.6 Page indicator and zoom

```
[↑][↓] [  3 ] of 24        [−] [ 100% ▾ ] [+]
```

- **Page indicator:** a 48px input showing the current page and "of N". If the document has page labels, the input shows the label and the suffix becomes "(3 of 24)". Ctrl+G focuses it with the text selected; typing a number or label and pressing Enter jumps, and Esc restores the current page. Up/Down buttons move to the previous and next page. The current page is the one whose area covers the viewport's vertical center.
- **Zoom:** minus and plus buttons step through presets (10, 25, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 300, 400, 800, 1600%). Between them is an editable combobox: type "135" and press Enter. The dropdown lists Fit width, Fit page and Actual size, then the presets. When a fit mode is active, the box shows the computed percentage and the dropdown marks the fit mode with a check. Ctrl+wheel and pinch zoom around the pointer (ARCHITECTURE); keyboard zoom keeps the viewport center fixed.

### 2.7 Page canvas

| | Light | Dark |
|---|---|---|
| Desk (`--color-canvas`) | `#E1E4E8`, a cool mid-light grey: white paper stands out without a hard edge, and nothing on it is as bright as the page | `#1B1C1F`, dark enough that the page reads as the only light thing, without being black |
| Page | white, square corners, `--shadow-page` (1px contact ring, 1px and 4px soft shadows) | same; the shadow ring turns black at 50% so the page edge holds on a dark desk |
| Gap between pages | 16px (`--page-gap`); 8px between the two pages of a spread | same |
| Padding to canvas edge | 24px; pages center horizontally; when a page is wider than the viewport it aligns to the left padding and scrolls horizontally | same |

- **Dark pages (optional view setting):** View > Dark pages (in the Read toolbar and `⋯`), off by default. It's stored per app, not per document, and works in either theme. Version 1 applies `--page-invert-filter` (`invert(0.88) hue-rotate(180deg)`) to the page bitmap only. White paper becomes `#1F1F1F`, black text becomes `#E0E0E0`, and the hue rotation keeps highlight colors close to their real hue. Overlays (text selection, find hits, annotation handles) are drawn outside the filter so they keep their true colors. Known limitation: photos invert too. A later engine improvement is PDFium's `FPDF_RenderPageBitmapWithColorScheme_Start`, which recolors text and paths but leaves images untouched; check whether `pdfium-render` exposes it.
- **Scrollbars:** use the WebView2 default with `scrollbar-color`, which gives Windows 11 overlay-style thin bars. Don't hand-roll scrollbars.
- **Cursor:** I-beam over text, arrow elsewhere, and the hand (`grab`/`grabbing`) in Hand mode or while holding Space.
- **Links on the page:** pointer cursor plus a tooltip with the destination ("Go to page 12", or the URL). External links ask for confirmation first, in a small dialog showing the full URL.

### 2.8 Start screen

The start screen shows in a **Start tab**: at launch without a file, from `+` / Ctrl+T, and when the last document closes. The window doesn't close when you close the last document. Opening a file from a Start tab replaces that tab, like browser navigation. The toolbar is hidden on Start.

```
  ▣ Arno

  [ Open file… ]   Or drop PDFs anywhere in this window.

  Recent                                        [⌕ Filter recent files ]
  ─────────────────────────────────────────────────────────────────────
  ▯  Retrofit study 2026          D:\Reports\Energy        Today, 09:41    📌
  ▯  Lease agreement Unit 4B      C:\Users\…\Documents     Yesterday       ⋯
  ▯  Invoice 2026-118             C:\Users\…\Downloads     12 Dec
```

- The content column is left-aligned, at most 880px wide, and starts 48px from the left and top of the content area.
- **Open file…** is the only primary (accent) button. Dropping files anywhere in the window shows a full-window drop overlay: a 2px dashed accent outline inset 8px, with the text "Drop to open" (and "Drop to open 3 files" for several).
- **Recent list:** 48px rows with a 32×40 first-page thumbnail (cached), the file name (body, semibold), folder (caption, secondary, ellipsized in the middle), last opened (relative up to 7 days, then a date) and page count. Pinned files sit in their own group above the rest. Hover and focus reveal Pin and More (Open, Show in folder, Copy path, Remove from list). Clicking a row opens the file. Files that no longer exist show dimmed with "File not found" and a Remove action.
- **Empty state:** "Files you open will show up here." No illustrations.
- Later phases add a second group of quick actions under Open (Combine files, Images to PDF), as text buttons, not cards.

### 2.9 Password dialog and in-tab errors

- An encrypted file opens a **tab-modal dialog**: it dims and blocks only that tab's content, so other tabs keep working. It's 440px wide and focus lands in the password field.
  - Title: "Password required". Body: "*Lease agreement Unit 4B.pdf* is protected. Enter its password to open it."
  - Password input with a show/hide toggle (`eye` / `eye-off`, 24px, inside the field).
  - Wrong password: the field gets a danger border, the message "That password is incorrect." under it, and the text is selected so the user can retype. No shake animation.
  - Buttons: **Open** (primary, disabled while the field is empty) and **Cancel**, which closes the tab. Enter submits and Esc cancels.
  - Passwords are never stored or logged.
- **Can't open the file** (`invalidPdf`, `fileNotFound`, `io`): the tab shows a centered message in the canvas instead of a dialog. Title "Arno couldn't open this file", one line of reason derived from the error code (for example "The file is damaged or isn't a PDF."), and the buttons Try again and Close tab.

### 2.10 Toasts

- Bottom-center of the content area, 16px above the bottom edge, at most 360px wide. `--color-overlay`, `--radius-md`, `--shadow-toast`. At most three are stacked, newest at the bottom.
- Anatomy: an optional status icon (success, danger), one line of text (two at most), an optional single action (text button: "Undo", "Show in folder"), and a close button.
- Info and success toasts dismiss after 5s; the timer pauses on hover or focus. Error toasts stay until dismissed. Toasts never take focus. They're announced through an `aria-live` region (`polite`; `assertive` for errors). F6 reaches the toast region.
- Use toasts to confirm actions that happened ("Saved", "3 pages deleted · Undo"). Never put the only route to essential information in a toast.

### 2.11 Context menus

Menus are `--color-overlay`, `--radius-md`, 4px inner padding, `--shadow-flyout`, with a 1px `--color-border-overlay` edge. Items are 32px: a 16px icon (optional, but if one item in a group has an icon, keep the column), the label, and the shortcut right-aligned in secondary text. Separators are 1px with 4px margin. Submenus open on hover after 300ms, or with Right. Shift+F10 and the Menu key open the context menu for the focused element, or at the text selection.

| Target | Items |
|---|---|
| Page, with a text selection | Copy · Highlight ▸ (colors) · Underline · Strikeout · Add note · ― · Ask assistant (phase 5) · ― · Select all |
| Page, no selection | Select all · Go to page… · Rotate view ▸ · Zoom ▸ · ― · Print… · Document properties |
| Link | Open link / Go to page N · Copy link address |
| Annotation | Edit / Open note · Color ▸ · Properties · ― · Delete |
| Tab | Close · Close other tabs · Close tabs to the right · ― · Reopen closed tab · Copy path · Show in folder |
| Thumbnail (Read) | Go to page · Rotate view · Print page… |
| Thumbnail (Organize) | Rotate left · Rotate right · Duplicate · Insert blank page before / after · Extract… · ― · Delete |
| Outline item | Go to · Expand all · Collapse all |
| Recent file | Open · Pin / Unpin · Show in folder · Copy path · ― · Remove from list |

### 2.12 Organize grid

- Thumbnails 176px wide by default (slider from 96 to 320px, also Ctrl+wheel). Gap 24px horizontally and 32px vertically, with the page number caption under each. The grid uses `--color-surface`, and centers on wide windows with the rows left-aligned.
- **Selection:** click selects one page, Ctrl+click toggles, Shift+click selects a range, Ctrl+A selects all. A selected page gets a 2px accent outline offset by 4px, an `--color-accent-subtle` tile behind it, and a 20px accent check badge at its top-right corner.
- **Hover** shows a compact action pill at the top of the thumbnail: Rotate left, Rotate right, Delete (24px buttons on `--color-overlay`).
- **Reorder:** drag a selection; it lifts with `--shadow-drag` and a count badge when it holds more than one page. A 2px accent insertion bar shows where it will land. Keyboard: Ctrl+Left/Right moves the selection one position. Every change is undoable, and Delete shows "N pages deleted · Undo".
- Rotation is visible right away (the thumbnail turns with a 250ms standard ease).

## 3. Keyboard shortcuts

These match browsers and common PDF readers. Single-letter tool keys work only in their mode and never while a text field has focus. A shortcuts sheet (Ctrl+/) lists them all.

| Action | Shortcut | Matches |
|---|---|---|
| Open file | Ctrl+O | all readers |
| New Start tab | Ctrl+T | browsers |
| Close tab | Ctrl+W, Ctrl+F4 | browsers, Acrobat |
| Reopen closed tab | Ctrl+Shift+T | browsers |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+PgDn / Ctrl+PgUp | browsers |
| Go to tab 1–8 / last tab | Ctrl+1…8 / Ctrl+9 | browsers |
| Save / Save as | Ctrl+S / Ctrl+Shift+S | all |
| Print | Ctrl+P | all |
| Document properties | Ctrl+D | Acrobat |
| Find | Ctrl+F | all |
| Next / previous hit | F3 or Enter / Shift+F3 or Shift+Enter | browsers, Acrobat |
| Close find | Esc | all |
| Go to page | Ctrl+G, Ctrl+Shift+N | Foxit, SumatraPDF / Acrobat |
| Next / previous page | PgDn / PgUp; Right / Left when the page fits the viewport | all |
| Scroll a screen | Space / Shift+Space | browsers |
| First / last page | Home / End, Ctrl+Home / Ctrl+End | all |
| Back / forward (after link jumps) | Alt+Left / Alt+Right | browsers, Acrobat |
| Zoom in / out | Ctrl+Plus (Ctrl+=) / Ctrl+Minus, Ctrl+wheel | browsers |
| Reset zoom (default: fit width) | Ctrl+0 | browsers |
| Toggle fit page / fit width | Ctrl+\ | Edge |
| Rotate view clockwise / counter | Ctrl+Shift+Plus / Ctrl+Shift+Minus | Acrobat |
| Toggle sidebar | F4 | Acrobat |
| Full screen / read mode | F11; Esc exits | browsers |
| Read / Annotate / Organize / Edit | Alt+1 / Alt+2 / Alt+3 / Alt+4 | Arno |
| Select text tool / Hand tool | V / H (Read); hold Space for temporary hand | design tools |
| Copy | Ctrl+C | all |
| Select all (text on page; pages in Organize) | Ctrl+A | all |
| Undo / redo | Ctrl+Z / Ctrl+Y, Ctrl+Shift+Z | all |
| Annotate tools | H highlight, U underline, K strikeout, N note, P pen, R rectangle, O ellipse, L line, A arrow, T text box, S signature, Esc back to select | Arno |
| Organize | Delete removes selected pages; R / Shift+R rotate right / left; Ctrl+Left / Ctrl+Right move selection | Arno |
| Move focus between regions | F6 / Shift+F6 (title bar → toolbar → sidebar → canvas → panel → toasts) | Windows, browsers |
| Context menu | Shift+F10, Menu key | Windows |
| Settings | Ctrl+, | common |
| Keyboard shortcuts | Ctrl+/ | common |

Conflict notes: Ctrl+1…9 belong to tabs, as in browsers, so Acrobat's Ctrl+1 / Ctrl+2 (actual size / fit width) aren't bound; Actual size is in the zoom dropdown. Browsers use Ctrl+G for "find next"; Arno follows the PDF-reader meaning (go to page), and F3 and Enter cover find next. Don't use Ctrl+Alt combinations for anything: on AltGr layouts they type characters.

## 4. Accessibility

- **Contrast:** text at least 4.5:1 against its actual background, in both themes. Large text (≥18.66px semibold) and non-text indicators that identify a control (input borders, toggle track, focus ring, selected outline, icons in toolbar buttons) at least 3:1. The token comments record the measured ratios. Disabled controls are exempt, but don't rely on disabled text to convey anything.
- **Focus:** every focusable element shows a visible ring on `:focus-visible`: a 2px `--color-focus` outline with a 1px `--color-focus-inner` halo between it and the control (`outline: 2px solid var(--color-focus); outline-offset: 1px; box-shadow: 0 0 0 1px var(--color-focus-inner)`), following the control's radius. Never remove an outline without a replacement. Large regions (the canvas, the Organize grid, the thumbnail list) are focusable too; they show a lighter ring, 1px of `--color-focus` inset 1px, because a 2px ring around the whole page area is louder than anything inside it. When Arno moves focus to a region itself (a page jump from the page box, Esc from the page box, zoom box, find bar or a form field), it shows no ring until focus leaves; Tab or F6 into the region shows the light ring.
- **Keyboard reach:** roving tabindex inside composite widgets (toolbar, tab list, segmented controls, thumbnail list, outline tree, Organize grid), so Tab moves between regions and arrow keys move within them. F6 cycles regions. Dialogs trap focus and give it back to the invoker on close. Menus follow the WAI-ARIA menu pattern, including type-ahead.
- **Screen readers:** the text layer is real DOM text in reading order. Every icon-only button has an accessible name matching its tooltip. Page changes announce "Page 3 of 24" politely, debounced to settled scroll. Find results announce "3 of 14 results". Toggle buttons use `aria-pressed`; mode and sidebar switches use `role="radiogroup"` or tabs.
- **Pointer targets:** at least 24×24px (WCAG 2.2 AA); toolbar controls are 32px.
- **Forced colors (High Contrast):** use system colors via `forced-colors: active`. Keep the outlines that carry state (selected, current page, focus) as real borders or outlines, not background tints alone. `tokens.css` maps the focus ring to `Highlight`.
- **Reduced motion:** `tokens.css` collapses every duration to 1ms and `--motion-distance` to 0 under `prefers-reduced-motion: reduce`. Smooth scrolling for page jumps becomes instant.
- **Text size:** the UI respects the Windows text-scaling setting (WebView2 zoom factor); layouts must hold at 150% text scale without clipping. Never fix a control's width to its English label; let it grow with the text.
- Never use color alone: unsaved has a dot and is in the tab's accessible name ("Lease agreement, unsaved changes"); find "no results" also has text.

## 5. Motion

Motion answers an action and shows what changed. Nothing moves on its own.

| What | Duration | Easing | How |
|---|---|---|---|
| Hover, press color | `--duration-fast` (83ms) | linear | background/color only |
| Tooltip | 167ms fade in, after a 500ms delay (0 when moving between toolbar buttons) | decelerate | opacity only |
| Menu, flyout, find bar open | 167ms | decelerate | opacity + 8px travel (`--motion-distance`) from the anchor side |
| Close of any overlay | 83ms | accelerate | opacity only |
| Sidebar, right panel open/close | 250ms | standard | width; the canvas reflows once at the end, never page by page mid-animation |
| Dialog | 250ms | decelerate | opacity + scale 0.96→1; backdrop fade |
| Toast in / out | 250ms / 167ms | decelerate / accelerate | translateY 8px + opacity |
| Mode switch | 167ms | linear | cross-fade of the tool zone; Organize grid fades in over 333ms |
| Page jump (outline, thumbnail, go to page) | instant | — | Jumps are instant; long smooth scrolls across hundreds of pages waste time. Wheel and keyboard scrolling use native smooth scrolling. |
| Zoom | instant re-layout | — | low-resolution bitmap scaled until the sharp render arrives; no animated zoom |
| Organize rotate / reorder | 250ms | standard | transform; other items slide to their new slots (FLIP) |

Never animate the page canvas for decoration. No skeleton shimmer, no bounce, no spring overshoot.

## 6. Components

Common to all controls: `--radius-sm`, height `--size-control` (32px) unless noted, `--font-size-body`, a 16px icon (18px in the toolbar), and the focus ring from section 4. Transitions use `--duration-fast`. **Disabled** always means: `--color-text-disabled` for text and icon, no hover or press response, `cursor: default`, and still focusable inside composite widgets so screen readers can find it (`aria-disabled`).

| Component | Rest | Hover | Active (pressed) | Focus | Disabled | Selected / on |
|---|---|---|---|---|---|---|
| **Icon button** (toolbar, 32×32; small 24×24 in inputs, tabs, find bar) | transparent, `--color-icon` | `--color-fill-hover` | `--color-fill-pressed` | ring | disabled colors | toggles (`aria-pressed`): `--color-fill-selected` + `--color-accent` icon, plus a 3px × 12px accent pill centered under the icon in the toolbar |
| **Text button**, secondary | `--color-control`, 1px `--color-border`, `--color-text` | `--color-control-hover` | `--color-fill-pressed` over control, text secondary | ring | `--color-control-disabled`, disabled text | — |
| **Text button**, primary | `--color-accent`, `--color-text-on-accent`, semibold | `--color-accent-hover` | `--color-accent-pressed` | ring | `--color-control-disabled`, disabled text | — |
| **Text button**, subtle (toolbar "Save", toast actions) | transparent, `--color-accent-text` | `--color-fill-hover` | `--color-fill-pressed` | ring | disabled text | — |
| **Split button** | two hit areas in one 4px-radius group: action (32px) and chevron (16px wide), with a 1px divider that appears on hover | each half hovers on its own | per half | ring per half (both are tab stops inside the toolbar's roving group) | both halves | the action half follows icon-button "on"; a 4px-tall color bar under the icon shows the tool's current color |
| **Segmented control** (mode switch, sidebar views, Select/Hand). Windows 11 SelectorBar style: no track, items sit directly on the chrome | items transparent; text labels `--color-text-secondary`, icon items `--color-icon` | item `--color-fill-hover`, text `--color-text` | item `--color-fill-pressed` | ring on the item | item disabled colors | text items: `--color-text`, semibold (width reserved so labels never shift) and a 3px × 16px accent pill 2px above the bottom edge; icon items: `--color-fill-selected` + accent icon + a 3px × 12px pill. Only one item is selected, and the group is a radiogroup with arrow-key navigation; the pill slides between items in 167ms |
| **Tab** | see 2.2 | `--color-fill-hover` | `--color-fill-pressed` | ring inset 2px | — | joined to the toolbar, semibold |
| **Tooltip** | `--color-overlay`, 1px `--color-border-overlay`, `--radius-sm`, caption text, padding 4×8px, `--shadow-tooltip`; label plus shortcut in secondary ("Find  Ctrl+F"); 8px from the anchor, below in the toolbar and above at the bottom edge | — | — | shows on keyboard focus too | shows on disabled items, explaining why | — |
| **Menu item** (32px, padding 0 12px, inside a 4px-padded menu) | transparent | `--color-fill-hover` | `--color-fill-pressed` | the keyboard-highlighted item uses the hover fill (no ring inside menus) | disabled colors | checkable items show `check` at the left; radio items a 6px dot |
| **Text input** (32px; 24px inline variant in toolbar page box) | `--color-control`, 1px `--color-border`, plus a 1px `--color-border-strong` bottom edge (Windows 11) | `--color-control-hover` | — | bottom edge becomes 2px `--color-accent`; no outer ring (the native Windows input convention) | `--color-control-disabled`, no bottom accent | invalid: border and bottom edge `--color-danger`, message below in danger caption |
| **Toggle switch** (40×20 track, 12px knob) | off: 1px `--color-border-strong` track, knob `--color-text-secondary` | track `--color-fill-hover` | knob widens to 14px | ring around the track | disabled colors | on: track `--color-accent`, knob `--color-text-on-accent` on the right |
| **Slider** (Organize size, stroke width, opacity) | 4px track `--color-border-strong`, filled part `--color-accent`, 20px thumb `--color-control` with a 1px border and a 12px accent center | thumb center grows to 14px | center shrinks to 10px | ring on the thumb | disabled colors | — ; arrow keys step, PgUp/PgDn step ×10; the value shows in a tooltip while dragging |
| **Color swatch** (20px circle in 32px target) | fill color, 1px inset `--swatch-border` | 32px `--color-fill-hover` behind | `--color-fill-pressed` behind | ring around the 32px target | 40% opacity | 2px `--color-text` ring with 2px gap; the swatch row is a radiogroup with arrow-key navigation |
| **Dialog** (440px, `--color-overlay`, `--radius-md`, `--shadow-dialog`) | title subtitle-size semibold; body body-large; padding 24px; button row right-aligned on `--color-chrome` footer, 16px padding, primary rightmost | — | — | first field or primary button gets focus; trap | — | — |
| **Toast** | see 2.10 | the close button appears on hover or focus | — | ring on action and close | — | — |
| **Sidebar list item** (outline row 28px, recent-file row 48px) | transparent | `--color-fill-hover` | `--color-fill-pressed` | ring inset 1px | disabled text | `--color-accent-subtle` fill; current-location rows also get a 3px × 16px accent bar on the left edge |
| **Thumbnail item** | page box with `--shadow-page`, label caption secondary | `--color-fill-hover` tile behind (padding 8px, `--radius-sm`) | `--color-fill-pressed` tile | ring around the tile | 40% opacity (e.g. pages excluded from a print range) | current page: 2px accent outline at 2px offset, accent semibold label. Organize-selected: accent-subtle tile + outline + check badge |

**Icons:** use `lucide-react` with `absoluteStrokeWidth` and `strokeWidth={1.5}`. Sizes: 16px in tabs, menus, sidebar and inputs; 18px in the toolbar; 20px on the start screen. Icons are `--color-icon`, turn accent only in on/selected states, and are never multicolored, except the annotation color bar and the danger state.

## 7. Copy

- Sentence case everywhere ("Find in document", not "Find In Document").
- Name actions by what they do, and keep the name through the whole flow: the button says "Delete pages", the toast says "3 pages deleted".
- Errors say what happened and what to do next. No apologies, no "Oops".
- Shortcuts in tooltips use Windows notation: Ctrl+Shift+S.

## 8. Decisions log

| Decision | Why |
|---|---|
| Custom title bar with tabs, Snap Layouts required | Saves a 32px row; native pattern on Windows 11; fallback to native title bar if Snap Layouts can't be made to work. |
| Modes switched by a text segmented control at the toolbar's left; view controls fixed at the right | Modes are concepts best named in words; fixed view controls mean muscle memory survives a mode change. |
| Assistant is a panel, not a mode | You ask about a document while doing something else with it. |
| Quick-annotate bar on text selection in Read mode | Highlighting while reading is the most common annotation and shouldn't need a mode switch. |
| Accent "Arno ink" `#136A78` light / `#5FC3D1` dark | A calm blue-green, like fountain-pen ink. It sets Arno apart from Windows default blue and Acrobat red, and doesn't clash with the yellow and orange used for find hits and highlights. AA for text in both themes. |
| Compact density: 40 + 44px of chrome, 32px controls, 13px UI text | Productivity tool used all day on laptop screens; still meets 24px target minimum. |
| Pages stay white in dark theme; inversion is an opt-in view setting | The document's colors are the document; inverting changes meaning of images and color-coded content. |
| Find bar floats over the canvas corner | Opening find never moves the text being read. |
| No status bar | Page and zoom are in the toolbar; the bottom edge belongs to the page. |
| Keep "Arno ink" as the accent; "follow Windows accent color" may come later as a setting | A fixed accent keeps the find-hit and highlight colors predictable. |
| Snap Layouts via `tauri-plugin-decorum` (or similar) is acceptable; if no approach is reliable, use the native title bar | Native window behavior matters more than the saved row. |
| Ctrl+1–9 switch tabs; Ctrl+G is go to page | Browser tab habits are stronger than Acrobat's zoom shortcuts; every PDF reader uses Ctrl+G for go to page. F3 / Shift+F3 and Enter in the find bar cover find next. |
| v1 dark-page inversion also inverts images | It is opt-in; selective recoloring of text and vector content can come later from the engine. |
| Print uses the Windows print dialog first | Cheapest path to working printing; a Arno print preview can come later. |
| Closing the last document leaves the window open on the Start tab | A reader is often kept open between documents; Ctrl+W on Start closes the window. |
| Snap Layouts through `tauri-plugin-frame` (option 2 in 2.1), with `app-region: drag` for the drag area (2026-12-17) | wry's windowed WebView2 supports only the caption region kind, so the maximize button needs a native window that answers `HTMAXBUTTON`. The plugin is small and MIT-licensed, and the buttons stay HTML. Verified by hit-test probes, Win+Z and the system menu. The hover flyout still has to be seen on a machine with that Windows setting on. |
| Fit width and Fit page use the widest and tallest page | With mixed page sizes, fitting the current page would change the zoom on every page turn. Fitting the largest keeps one zoom for the whole document and never crops a page. |
| Space: a tap scrolls a screen when released; holding Space and dragging pans | Section 3 gives Space two jobs (scroll a screen, temporary hand). Deciding on release lets both work. |
| A lone Alt press is swallowed | In the frameless window a lone Alt becomes `SC_KEYMENU`, and Windows' menu mode stalls the web view until the next key. Arno has no menu bar. Alt+Space and Alt+1 still work. |
| Ctrl+W on a Start tab closes the window only when it is the only tab; otherwise it closes that tab | Closing a stray Start tab shouldn't take the open documents with it. |
| The tab-modal password dialog dims the tab's toolbar too | The toolbar belongs to the tab and has nothing to act on until the file opens. Other tabs and the title bar stay live. |
| Recent rows are 52px with a 32×44 thumbnail, as in the mockup (2.8 says 48px and 32×40) | The mockup's thumbnail is closer to the shape of Letter and A4 pages. |
| The `⋯` menu shows Theme as three radio items instead of a submenu, and leaves out Open recent, Save as and Print until they exist | No submenu component yet, and a menu shouldn't offer commands that do nothing. Dark pages is in it, as 2.7 says. |
| Annotate, Organize and Find are shown disabled until those features land | The toolbar keeps its designed shape, so it doesn't rearrange as features arrive. |
| Find is live; its toolbar button shows pressed while the bar is open (2026-12-17) | The button and Ctrl+F do the same thing, and the pressed state says where the bar went. |
| The Outline view stays in the sidebar header, disabled with "This document has no outline", rather than hidden | As 2.4 says: the header doesn't change shape between documents. (The phase 1 brief asked to hide it.) |
| Before a current hit is chosen the count reads "14+ found"; Enter and F3 don't wrap while the search runs | The engine searches from the first page, so the first hit at or after the reader's page may arrive late. Wrapping to page 1 while later hits are still coming would jump away from the reader. |
| No results colors the find bar's border and focus ring | The input has no border of its own; the bar is its visible box. |
| Ctrl+F starts from selected page text when it fits on one line | As in browsers: select a word, press Ctrl+F, the search is already running. |
| Find ticks use `--color-find-tick` (`#E8A200`, from the mockup), the current one `--color-find-hit-current-outline` | 2px marks need a stronger color than the translucent hit fill. |
| Context menus: Rotate view and Zoom are header groups, not submenus; annotation items, Print and Ask assistant appear with their features | Menu has no submenus yet, and a menu shouldn't offer commands that do nothing. |
| A drag that starts on a link selects text; a click follows the link | Link areas cover their own text. Without this, text under a link couldn't be selected, and a drag across it opened the link. |
| The Open link dialog shows the normalized URL with its host (punycode for IDN) on its own line, and refuses links with control or bidi characters | The dialog must show exactly what will open; look-alike and reordered text could make it lie. |
| In the outline, a lone top entry starts expanded; a folded current entry marks its nearest visible ancestor | A book with one root would otherwise show a single row. The accent bar should always be visible. |
| Squiggly is a variant in the Underline split button; Signature is a split button whose menu lists saved signatures (with previews), Create signature, Create initials and Manage (2026-12-17) | Squiggly is a standard markup the engine writes, and it is an underline. Signatures need a place to choose between saved ones without a dialog. |
| Annotate tool options are one style button: the current color as a swatch with a chevron, opening a popover with color, opacity, line width and font size, whichever the tool or selected annotation has. Items that don't fit move into `⋯` by priority (2.3) (2026-12-18) | The inline swatch row and the separate style menu didn't fit: at 1440px with the sidebar open the last swatch wrapped below the toolbar. One button keeps the toolbar's width the same for every tool, and measured overflow keeps one row at every width without fixed breakpoints. |
| A locked or foreign annotation's style options give the reason in their tooltip and, when clicked, in a toast (2026-12-17) | Principle 7: a control that can't act says why instead of doing nothing. |
| Forms fill in Read mode, with a notice line under the toolbar: "This document has fields you can fill in", Highlight fields, Reset form and Flatten form…; the same items are in `⋯` (2026-12-17) | The design doesn't specify form UI. Filling is reading-adjacent, and the notice line pattern (2.9) already exists; it also carries XFA and permission messages. |
| Choosing a comment in the Comments panel switches to Annotate mode and selects the annotation there (2026-12-17) | Selection, handles and the properties popover live in Annotate mode. |
| Error toasts may run to four lines (2.10 says two at most) (2026-12-17) | An error says what to do next and stays until dismissed; at two lines the "what to do" part was cut off. Info and success toasts keep two lines. |
| Organize is live. Its jobs and stamps (Merge files…, Images to PDF…, Export pages as images…, Add watermark…, Add header or footer…, Add page numbers…, Remove stamps…) are in `⋯`, shown only in Organize; Extract and Split stay in the toolbar (2026-12-17) | 2.3 lists Extract and Split for the toolbar and gives the rest no place. `⋯` already holds the less frequent document commands, and the toolbar keeps its designed shape. |
| The page grid is an ARIA grid (rows and cells, one tab stop that moves with focus) (2026-12-17) | Up and Down move by rows, so screen readers should announce rows and columns, not a flat list. |
| In the grid, arrows select the page they reach; Ctrl+arrows move focus only; Space selects and Ctrl+Space toggles the focused page; Ctrl+Home and Ctrl+End select the first and last page; Enter and double-click open the page in Read mode; Esc clears the selection (2026-12-17) | Section 3 names only Delete, R, Shift+R and Ctrl+Left/Right. These follow the file-explorer grid pattern; Ctrl+Left/Right are taken by moving pages, so Ctrl+Up/Down/PgUp/PgDn give the focus-only moves. |
| The thumbnail size slider steps by 8px; PgUp and PgDn on it step by 80px (2026-12-17) | 2.12 gives the range, not the step. 8px steps keep arrow keys useful across 96–320px. |
| After Delete nothing is selected and focus goes to the page after the deleted ones; inserted and duplicated pages become the selection (2026-12-17) | Keeping a selection after Delete would make a second Delete remove pages nobody chose. New pages are the ones a reader acts on next (move, rotate, delete). |
| Find is hidden in Organize; Ctrl+F switches to Read and opens Find. The sidebar toggle stays in place but inert, with "The page grid already shows every page" (2026-12-17) | The grid has no text to highlight hits on. An inert toggle keeps the toolbar from moving between modes (principle of fixed view controls). |
| A signed document asks once per open document before its first page change ("Change a signed document?"); a certified document is always refused, with the reason in the tooltip and a toast (2026-12-17) | Asking on every change trains people to click through. A certification forbids page changes outright, so there is nothing to confirm. |
| The restricted-document notice names page changes ("…don't allow you to add, remove or move pages") when only assembly is refused (2026-12-17) | The general text didn't say which tools are off or why. |
| The removed-content warning ("What you removed can still be recovered from the saved file…") stays until the document closes; it can't be dismissed (2026-12-17) | It is a privacy warning about the file on disk; dismissing it doesn't make it untrue. "Save clean copy" joins it when qpdf lands. |
| Job progress is one toast per job with Cancel, shown after 400ms and updated at most every 100ms; it turns into the result (with Show in folder) or the error (2026-12-17) | Most jobs finish before 400ms; a toast that flashes is noise. One toast per job keeps the three-toast limit for the outcome. |
| Stamp dialogs preview on the current page (or the first page stamped), drawn by Arno over the engine's render using the engine's geometry; text is limited to Western European letters (2026-12-17) | The engine has no preview command, and its built-in font covers WinAnsi only; the dialog says so before Add instead of failing after. |
| Up, down and remove buttons in the Merge and Images to PDF file lists have no tooltips (2026-12-17) | Hidden tooltips still overflow a scrolling list and showed scrollbars for three files. The icons are the usual ones and have accessible names. |
| Region focus is a 1px inset ring, and focus that Arno moves to a region shows none (2026-12-18) | Pressing Enter in the page box put a 2px ring around the whole page area. The 1px ring keeps at least 3:1 against the desk and the page, so keyboard users still see it (WCAG 2.4.7, 1.4.11). Focus the app moved after a key press is already known to the reader. |
