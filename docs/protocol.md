# RemoteVI protocol, version 2

This is the normative spec. The reference implementation is `tools/lib/protocol.mjs` (with `rects.mjs`, `websocket.mjs`, `http.mjs`), the reference server is `tools/mock-server/server.mjs`, and the browser side is `source/Web/index.html`. Test vectors are in `tests/vectors/`.

Version 2 replaces version 1's per-control model (layout, `set`, overlays, QOI tiles). The panel is a picture going one way and raw mouse and keyboard events going the other. Everything LabVIEW draws is shown as drawn, and everything a local user can click can be clicked remotely.

## 1. HTTP endpoints

Every share has a random **access token** (32 hex digits from the operating system's secure random number generator, or one the caller chose). Every request carries it as the query parameter `t`; the link a share hands out is `http://<host>:<port>/?t=<token>`.

| Request | Response |
|---|---|
| `GET /?t=<token>` or `GET /index.html?t=<token>` | the browser client, one self-contained HTML file |
| `GET /ws?t=<token>` with a WebSocket upgrade (RFC 6455, version 13) | `101`, then the session below |
| `GET /ws?t=<token>` without an upgrade | `426` |
| `/`, `/index.html` or `/ws` without the token or with a wrong one | `403` |
| a WebSocket upgrade whose `Origin` host differs from `Host` | `403` |
| any other path | `404` |

The token is compared in constant time (`tokenOk()` in `tools/lib/http.mjs`, `RemoteVI Token Check.vi`, `tests/vectors/http.json` → `tokens`): the first `t=` parameter, its value up to the next `&`, equal length and every character equal. The client reads `t` from its own address and appends it to `/ws`. Static responses carry the headers in [security.md](security.md#response-headers) and close the connection.

**Landing page** (RemoteVI Server.exe only): a separate port (default 8088, the next free one when that is in use) with a token of its own answers `GET /?t=<token>` with a page that links every running share of the application (`landingPage()` in `tools/lib/server-app.mjs`, `tests/vectors/server-app.json`), `403` without the token and `404` for anything else.

## 2. Session

```
client                                   server
  │  WebSocket upgrade  ────────────────►  │
  │  ◄──────────────── "title <VI name>"   │  text
  │  ◄──────────────── "viewonly 0|1"      │  text
  │  ◄──────────────── "origin <x> <y>"    │  text, where the panel starts in the frame
  │  ◄──────────────── "tips [...]"        │  text, tip strips of the controls
  │  ◄──────────────── "splitters [...]"   │  text, splitter bars the client drags
  │  ◄──────────────── FRAME seq 1         │  whole frame
  │  "a 1" ────────────────────────────►   │  ack after painting
  │  "m 513 120 45 1" ─────────────────►   │  input, any time
  │  ◄──────────────── FRAME seq 2 …       │  only what changed
```

There is no handshake beyond the WebSocket upgrade. A client may send input as soon as the socket is open. Every session starts from nothing: a new session gets an OVERLAY only while a popup is open, so a client drops what the previous session showed (popups, windows, tips, splitter bars) when that one ends, and acks a frame only on the session it came from.

## 3. Server → client

### 3.1 FRAME (binary message)

All integers are big-endian.

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | magic `0x52` (`R`) |
| 1 | u8 | message type `1` = FRAME |
| 2 | u32 | `seq`, 1 for the first frame of a session, then +1 per frame |
| 6 | u16 | frame width in pixels |
| 8 | u16 | frame height in pixels |
| 10 | u16 | rect count *n* |
| 12 | *n* × rect | |

Each rect:

| Offset | Type | Field |
|---|---|---|
| 0 | i16 | x of the top-left corner in the frame |
| 2 | i16 | y |
| 4 | u32 | length *L* of the PNG |
| 8 | *L* bytes | a PNG image; its own header carries width and height |

The client resizes its canvas to the frame size when it changes, then draws each PNG at (x, y). The first frame of a session, and any frame after a size change, covers the whole frame.

**The frame** is the published front panel window below its title bar: its client area, which in LabVIEW holds the menu bar (LabVIEW draws it itself, also a custom run-time menu bar; measured: `GetMenu` is NULL, `GetMenuBarInfo` fails), the toolbar, the panel and the panel's scrollbars, exactly as the window shows them. The panel area starts at `origin` (§3.3) inside it. A minimized window keeps its last frame until it is restored.

**Which rects:** the server splits the frame into a grid of 64 × 64 tiles (edge tiles clipped), compares the capture with the one this client was last sent, and merges the dirty tiles of each tile row into one rect, spanning the first to the last dirty tile of that row. See `dirtyRects()` and `tests/vectors/rects.json`. A client must not depend on this; any set of rects is valid.

### 3.2 OVERLAY (binary message)

The LabVIEW popups that are open over the panel: ring/enum menus, right-click menus and their submenus, combo-box lists, graph-palette popups. Not tip strips: those travel as text (`tips`, §3.3). Each OVERLAY **replaces** the previous one; an empty list clears it. The server sends one whenever the popups or their pixels change, outside flow control (they are small and rare), and sends the current one to a client that connects while a popup is open.

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | magic `0x52` |
| 1 | u8 | message type `2` = OVERLAY |
| 2 | u16 | popup count *n* |
| 4 | *n* × rect | same layout as FRAME rects (§3.1): x, y, length, PNG |

x and y are relative to the frame origin and **may lie outside the frame**, for example a context menu that overflows the right or bottom edge. The client draws the popups over the canvas, unclipped, and sends input on them with the same frame coordinates, which may be negative or beyond the frame size. Popups are listed bottom-most first, so later entries are drawn on top. `encodeOverlay()`, `tests/vectors/frame.json` → `overlays`.

### 3.3 Text messages

One command word, a space, and an argument. Clients ignore commands they don't know.

| Message | Meaning |
|---|---|
| `title <name>` | name of the published VI, for display |
| `viewonly 0` / `viewonly 1` | whether the server ignores this client's input |
| `windows <json>` | the application's other windows (dialogs, native file dialogs, subVI panels): see §7 |
| `tips <json>` | the tip strips of the panel's visible controls (those of every pane, of the selected tab page, cluster elements and the controls of a VI shown in a subpanel; inner controls first, so the first entry under the pointer is the one to show): a JSON array of `{"x":..,"y":..,"w":..,"h":..,"text":".."}` in that field order, the control's bounds in frame coordinates and its tip strip text; controls without a tip strip are left out, `tips []` means none. Sent on connect and whenever the list changed. The server reads it with the window geometry (every 500 ms), never while a popup or a modal window is open, so the list may lag a moved control by that much. The text is an ASCII-only JSON string literal (`\uXXXX` escapes; `tipsMessage()` and `jsonString()` in `tools/lib/protocol.mjs`, `tests/vectors/text.json`). The client shows the text itself, styled like a LabVIEW tip strip, once the pointer has rested on the control for 500 ms, and hides it on a click, a key, the wheel, an open popup or when the pointer leaves the control. LabVIEW shows its own tip strips only while it is the foreground application, which a remotely operated machine usually is not. |
| `origin <x> <y>` | where the panel starts inside the frame. The frame shows the whole front panel window below its title bar (menu bar, toolbar, panel, scrollbars), so the panel usually starts below the menu bar and toolbar. Sent on connect (with the greeting, before the first FRAME) and whenever it changes (the server reads it every 500 ms with the window geometry: `Front Panel Window:Panel Bounds` minus the frame origin). It is information only: all coordinates of the protocol are frame coordinates. |
| `splitters <json>` | the splitter bars of the panel, which the client drags itself (§4.5): a JSON array of `{"id":..,"x":..,"y":..,"w":..,"h":..,"vertical":true\|false,"min":..,"max":..}` in that field order. `id` is the bar's index in the list; `x, y, w, h` the bar in frame coordinates; `min` and `max` the range of the bar's left edge (vertical bar) or top edge (horizontal bar) in frame coordinates - the area the splitter divides and the end of the panel area; LabVIEW also keeps its own minimum pane sizes. `splitters []` means none. Sent on connect and whenever it changed; read with the tips (every 500 ms and right after a move, never while a popup or a modal window is open). `splittersMessage()` in `tools/lib/protocol.mjs`, `tests/vectors/text.json` → `splitters`. |

## 4. Client → server (text messages)

ASCII, single spaces, decimal integers. Anything malformed is **ignored**, not fatal (`parseInput()`, `tests/vectors/input.json`).

| Message | Meaning |
|---|---|
| `a <seq>` | frame `seq` has been painted |
| `m <msg> <x> <y> <wParam>` | mouse message `msg` at frame pixel (x, y) |
| `k <msg> <wParam> <lParam>` | keyboard message `msg` |
| `x <id>` | close window `id` (§7), like its title bar's close button; `x 0` closes the shared window itself, when it has a close box (`WS_SYSMENU`): the frame is the window below its title bar, so the client draws that title bar with the close button above the frame. The server posts `WM_SYSCOMMAND` `SC_CLOSE`, exactly what the close box sends (a LabVIEW VI then gets its Panel Close? event); without a close box nothing happens |
| `s <id> <pos>` | move splitter bar `id` (§3.3) so that its left edge (vertical bar) or top edge (horizontal bar) is at frame coordinate `pos` (§4.5); `id` not negative |

`msg`, `wParam` and `lParam` are **Win32 window-message values**. The server posts them to the panel's native window as they are. Only the server translates coordinates.

### 4.1 Mouse

| `msg` | Name | Sent on |
|---|---|---|
| 512 (0x200) | `WM_MOUSEMOVE` | pointer move, at most once per animation frame |
| 513 / 514 | `WM_LBUTTONDOWN` / `UP` | left button |
| 515 | `WM_LBUTTONDBLCLK` | second press of a double click, instead of DOWN (the server posts it as DOWN, see below) |
| 516 / 517 / 518 | `WM_RBUTTON…` | right button, likewise |
| 519 / 520 / 521 | `WM_MBUTTON…` | middle button, likewise |
| 522 (0x20A) | `WM_MOUSEWHEEL` | wheel; high word of `wParam` is the signed delta, ±120 per notch |

`wParam` carries the `MK_*` flags: `MK_LBUTTON 1`, `MK_RBUTTON 2`, `MK_SHIFT 4`, `MK_CONTROL 8`, `MK_MBUTTON 16`.

Server side (`translateInput()` in `tools/lib/input.mjs`, `tests/vectors/translate.json`): screen point = (frame origin on screen) + (x, y), where the frame origin is the top-left of the window's client area (`ScreenToClient(hWnd)` of the screen point 0,0; `geo.panelX/panelY`, the name is historical). Menu bar, toolbar and scrollbars are inside the client area, so a click on any of them is an ordinary client-area click: a click on a menu bar title opens its menu (an `LVMenuWnd` popup, driven like every other menu, see below), a click on a scrollbar arrow or a drag of its thumb scrolls the panel (measured). `lParam = (y << 16) | (x & 0xFFFF)` of either:

* **client** coordinates: hover moves and button-downs;
* **screen** coordinates: moves and the button-up while LabVIEW *tracks* a press. LabVIEW tracks, and then holds the mouse capture, for latched buttons, sliders, text selection, graph drags and the like, and reads posted moves and the button-up as screen coordinates while it does (measured with the input-injection spike, see git history). A switch-when-pressed boolean does not track: its button-up must be in client coordinates, or LabVIEW loses it and behaves as if the button were still held (measured). So the server does not guess from the button state; before translating it asks Windows whether LabVIEW's UI thread holds the mouse capture (`GetGUIThreadInfo` → `hwndCapture`, `RemoteVI Mouse Captured.vi`), which it can, because the previous message has been handled by then (§4.4);
* **screen** coordinates: `WM_MOUSEWHEEL`, as Windows defines it.

**Double clicks** are posted as a second button-down: `WM_LBUTTONDBLCLK`, `WM_RBUTTONDBLCLK` and `WM_MBUTTONDBLCLK` become `WM_LBUTTONDOWN`, `WM_RBUTTONDOWN` and `WM_MBUTTONDOWN`. LabVIEW's panel window class has no `CS_DBLCLKS`, so Windows never sends it the DBLCLK messages; LabVIEW detects the double click itself from two downs, and it ignores a posted DBLCLK (measured: a listbox Double Click event fires for down-up-down-up, never for down-up-DBLCLK-up). The client keeps sending DBLCLK, so a server for a window class that does want it can post it unchanged.

**While a popup is open**, LabVIEW hit-tests clicks with the real cursor position against the popup window's real position and ignores posted coordinates. The server never moves the host cursor, and it no longer moves LabVIEW's menus either: a menu is operated with keys posted to the panel window, which holds the mouse capture while a menu is open (`VK_DOWN`/`VK_UP` move the highlight, `VK_RETURN` chooses the highlighted item or opens its submenu, `VK_RIGHT` opens a submenu, `VK_LEFT` closes one; measured). The server finds the menu under the client's point, moves the highlight onto the row under it - capturing the menu after each key and looking for the Windows highlight colour (`GetSysColor(COLOR_HIGHLIGHT)`) down its middle column - and then acts:

* `WM_MOUSEMOVE` (no longer dropped): the highlight follows the pointer, like local hover; moves are coalesced to the latest position and applied once per server loop iteration. After 400 ms on one item the server presses `VK_RIGHT`, which opens that item's submenu, as a local hover does - but only when the item shows a submenu arrow (the strip at the right end of the highlighted band holds a pixel that is not the highlight colour): in a menu of the panel's menu bar `VK_RIGHT` on an item without a submenu opens the next menu bar menu (measured). On a parent menu while a submenu is open, nothing happens on the item that opened it; on another item the submenu is closed with `VK_LEFT` once the pointer has rested there 300 ms, and the parent's highlight follows.
* Button-down: submenus above the clicked menu are closed with `VK_LEFT`, the highlight is moved onto the row and `VK_RETURN` is pressed (nothing is chosen on a separator or a disabled item). The matching button-up is not posted. A button-up on a menu is never posted, so the release of the click that opened a menu chooses nothing.
* A popup that shows no highlight and takes no keys - the plot legend's colour picker and line width popup (both `LVMenuWnd`), graph palette popups - is clicked with the mouse: only that window is moved by the offset that puts the clicked point under the real cursor, the button message is posted with the real cursor position in `lParam`, and the window is moved back right after; a button-down and its button-up are each handled that way. No probe key is posted into a window without the menu background colour (`COLOR_MENU`): a key spoils the colour picker's next click (measured).
* A click outside every popup is not posted: the server closes all popups (`WM_CANCELMODE`, sent).

Every popup therefore stays where LabVIEW put it, a submenu opens beside its parent exactly as on the host, and OVERLAY positions are the popups' real positions relative to the frame. The wheel is still dropped while a popup is open. Frames keep coming while a popup is open (the window is drawn with `PrintWindow`).

**Tip strips** (window class `LVTipStrip`) are neither a popup in the sense above nor part of the OVERLAY: input stays in normal mode while one is shown, so the remote pointer's next move hides it as on the host (measured: a posted move off the control closes it). LabVIEW shows a tip strip for posted hover moves, but only while it is the foreground application (measured), so the client shows the texts of the `tips` message itself (§3.3), and a LabVIEW tip strip the remote pointer raised is hidden on the host.

### 4.2 Keyboard

| `msg` | Name | Sent for |
|---|---|---|
| 256 / 257 | `WM_KEYDOWN` / `WM_KEYUP` | non-character keys: Enter, Tab, Backspace, Esc, arrows, Home/End, PgUp/PgDn, Insert/Delete, F1–F12, Shift, Ctrl |
| 258 | `WM_CHAR` | printable characters (the character code), and Ctrl+A…Z as codes 1–26 |

Printable characters go as `WM_CHAR` so the result doesn't depend on the host's keyboard layout. `lParam` for key messages is repeat count 1, bit 24 for extended keys, and bits 30–31 set on key-up.

Server side, a `WM_KEYDOWN`/`WM_KEYUP` whose `lParam` has no scan code (bits 16–23 zero, as the client sends it) gets the key's set-1 scan code, as a real keyboard delivers it (`SCAN_CODES` and `keyLParamWithScan()` in `tools/lib/input.mjs`; the listed keys and Shift/Ctrl/Alt have the same scan code in every layout). Measured: with a posted Shift and a posted Right arrow both at scan code 0, LabVIEW lost the arrow; with either scan code set, Shift+Right arrived.

Server side, each `WM_CHAR` is posted as `WM_KEYDOWN(0xE8)`, `WM_CHAR`, `WM_KEYUP(0xE8)`. A bare posted `WM_CHAR` right after a non-character key is dropped by LabVIEW, and a key-down of the character's own key would make LabVIEW's message loop produce the character twice. VK `0xE8` produces no character.

### 4.3 Allowed messages

The server posts only the messages listed in 4.1 and 4.2 (`ALLOWED_MESSAGES`) and drops everything else. A client can never send `WM_CLOSE`, `WM_DESTROY`, `WM_COMMAND` or similar.

### 4.4 Delivery: one message at a time, modifiers in the key state

Two things a posted message does not carry, so the server supplies them (`RemoteVI Post Input.vi`, `RemoteVI Service Client.vi`):

* **Pacing.** LabVIEW drops and reorders key messages that arrive in a burst: twelve posted Backspace key-downs became one, and the character a key-down generates landed behind characters posted after it (measured). So the server posts the next message only after LabVIEW has handled the previous one: after each post it sends `WM_NULL` to the panel window twice (`SendMessageTimeoutW`, 500 ms each, `RemoteVI Wait Input Handled.vi`). A sent message is delivered the next time the thread looks into its queue, before any posted one, so the second round trip returns after the posts have been handled. Sent messages are also handled inside LabVIEW's modal loops, so this cannot deadlock. A hover move (`WM_MOUSEMOVE` without a button held) is posted without this wait: nothing depends on it having been handled, and at up to 60 moves per second the waits held the server back. While a popup is open the same wait follows each key the server posts to a menu.
* **Modifier keys.** LabVIEW reads Shift, Ctrl and Alt of every mouse and key event with `GetKeyState`, and posted messages do not update the key state Windows keeps per thread (measured: a posted Shift-click and a posted Ctrl+A arrived without modifiers, the posted `MK_SHIFT` and `VK_SHIFT` key-down notwithstanding). The server keeps per client which modifiers the remote user holds (`trackModifiers()` in `tools/lib/input.mjs`, `RemoteVI Track Modifiers.vi`, vectors in `translate.json` → `modifiers`): a `WM_KEYDOWN`/`WM_KEYUP` of `VK_SHIFT`/`VK_CONTROL`/`VK_MENU` or their left/right variants sets/clears the bit, a mouse message carries Shift and Ctrl in `MK_SHIFT`/`MK_CONTROL`. Whenever that set changes it is written into the key state of LabVIEW's UI thread before the message is posted: `GetKeyboardState` + `SetKeyboardState`, both called **in LabVIEW's UI thread** (a thread's key state can only be read and written by that thread), bit `0x80` of the generic and the left key, the right key released (`RemoteVI Set Modifier Keys.vi`). This changes nothing outside LabVIEW's UI thread: not the physical keyboard, not `GetAsyncKeyState`, not other programs; the next real input LabVIEW receives replaces it. It is not written while a popup is open (the popup's modal loop holds the UI thread); the change is written with the first message after the popup closes. A client that disconnects with modifiers written releases them.

Mouse-path popup clicks (popups that take no keys) additionally wait until the popup is 350 ms old (since the server first saw it): LabVIEW ignores a click on a ring menu that arrives within about 250 ms of opening it (measured with posted messages: 200 ms ignored, 250 ms chosen). Keys to a menu need no such wait (measured: `VK_DOWN` worked 70 ms after a menu appeared).

### 4.5 Splitter bars

LabVIEW moves a splitter bar only while it tracks the real mouse: a posted button-down on a bar starts no drag (no mouse capture), and neither a key state with `VK_LBUTTON` set nor `WM_SETCURSOR` changes that (measured on LabVIEW 2025). The host cursor is never moved, so the client drags the bars itself: a press on a bar listed in `splitters` (a few pixels of slack across a thin bar) is not sent; the client shows a line that follows the pointer within `min..max` and sends `s <id> <pos>` on release (Escape cancels). The server keeps the move (`RemoteVI Splitter Request.vi`) and, as soon as no popup and no modal window is open, sets `{LV.Splitter} Position` to its current value plus `pos` minus the bar's edge in the last `splitters` message (`RemoteVI Apply Splitter.vi`), then reads the bars and tips again and sends what changed. The panes scale and scroll as after a local drag.

## 5. Flow control

A client acks each frame **after painting it**. The server sends a new frame to a client only while that client has fewer than **2** unacknowledged frames. A slow client or network therefore gets fewer, fresher frames, never a backlog. Each client is diffed against what *it* was last sent, so clients of different speeds don't hold each other back.

**Keep-alive.** A client counts as heard from whenever any of its bytes arrive - acks, input, pongs. A static panel sends no frames, so a client may send nothing for minutes; one that has been silent for **15 s** gets a WebSocket ping (opcode 9, empty payload, at most one per 15 s), which a browser answers with a pong by itself. One silent for **45 s** is closed without a close frame, which frees its slot (§6): a phone that slept or a network that vanished closes no connection, and without this eight of them would have kept every later browser out with `503`. `keepAlive()` in `tools/lib/websocket.mjs`, `tests/vectors/websocket.json` → `keepAlive`; `RemoteVI Client Liveness.vi`, `RemoteVI Keep Alive.vi`.

**Departures.** A client that goes away (any reason) leaves nothing behind (`RemoteVI Client Departures.vi`):

* Shift, Ctrl and Alt it held are released (§4.4).
* A mouse button it held - a press whose release never came, LabVIEW tracking it with the mouse capture - is released by what the press was on, as if the client had sent a move and the button-up (`RemoteVI Client Departures.vi`; the server keeps each client's last press and pointer position, `RemoteVI Client Pointer.vi`):
  * a **Boolean** is released outside: a move and the button-up at frame point (-10000, -10000), far outside the window, as a local user cancels a press by dragging off it. A latched button does not fire then, and the next click of another user is not swallowed (measured: without a release the next click anywhere fired the latched button and was lost; a button-up outside without the move, or `WM_CANCELMODE`, fired it too);
  * **anything else** - a slide, a knob, a scrollbar, a graph cursor, an empty place - is released in place, at the client's last point, so it keeps the value the client left it at (measured on the complex fixture: the old release outside sent the slide to its lower end and the knob to an arbitrary value; now both keep the value of the client's last move, and a press without a move keeps the value of the press).

  Which control it was comes from VI Server (`RemoteVI Control At Point.vi`: the controls `RemoteVI Read Tips.vi` finds - every pane, the selected tab page, cluster elements, the VI in a subpanel - converted to frame coordinates) for a VI of the server's own LabVIEW, only while no popup and no modal window is open. Otherwise - a window of another process, also one reached over VI Server, a failed read, a busy UI thread - the pointer decides: moved since the press (a drag) in place, not moved outside. Not while a popup is open.
* When the **last** client leaves while popups it opened are still open (hidden on the host), the server closes them (`WM_CANCELMODE`, sent): an invisible menu would keep LabVIEW's UI thread in its loop and swallow the local user's next click.

## 6. Limits

| Limit | Value | Action |
|---|---|---|
| Client WebSocket payload | 64 KiB | close `1009` |
| Unmasked client frame, RSV bits, unknown opcode, fragmented or oversized control frame | – | close `1002` |
| Binary or fragmented client data message | – | close `1008` |
| Concurrent clients | 8 | `503` on upgrade |
| Client silent (no byte received) | 15 s / 45 s | ping / connection closed (§5) |

## 7. Other windows: dialogs, file dialogs, subVI panels

A VI is more than its front panel. It opens LabVIEW dialogs (One/Two/Three Button Dialog, Prompt User, error dialogs), native Windows dialogs (file and folder selection, message boxes) and front panels of subVIs that open in their own window. A remote user must see and operate them, or the application gets stuck waiting for an answer nobody can give.

**Which windows.** Visible top-level windows of the LabVIEW process that belong to the published application, other than the published panel itself and popups (§3.2): windows owned by the published panel or by another listed window, every window that appears while the published panel is disabled (that is, a modal dialog is up), front panels of running VIs that open while it is enabled (an application's floating or subVI windows), and native dialogs (`#32770`) of the process. IDE windows (Project Explorer, block diagrams, other VIs being edited) are not listed.

**`windows <json>`** (text message) lists them, front-most first, whenever the set, a title, a position, a size or the state changes. `windows []` means none.

```json
[{"id": 5113012, "title": "Proceed?", "x": 211, "y": 140, "w": 320, "h": 132,
  "modal": true, "active": true, "closable": true}]
```

| Field | Meaning |
|---|---|
| `id` | stable for the window's lifetime (the server uses the HWND) |
| `title` | the window's caption; a window without one is listed with its owner's caption (LabVIEW's Two Button Dialog has none and is owned by LabVIEW's hidden frame window, so it reads `LabVIEW`) |
| `x`, `y` | top-left of the window's **client area** (including its own menu bar), in main-frame coordinates; may be negative or beyond the main frame |
| `w`, `h` | client area size; the same as its WINDOW FRAME size |
| `modal` | the published panel is disabled while this window is up |
| `active` | it has the keyboard; the client draws it as the front window |
| `closable` | the window has a close box; `x <id>` is allowed |

**WINDOW FRAME** (binary message, type 3) carries a window's picture, with the same dirty-rectangle encoding as FRAME:

| Offset | Type | Field |
|---|---|---|
| 0 | u8 | magic `0x52` |
| 1 | u8 | message type `3` = WINDOW FRAME |
| 2 | u32 | window `id` |
| 6 | u32 | `seq`, shared with FRAME: the client acks it with `a <seq>` the same way |
| 10 | u16 | width |
| 12 | u16 | height |
| 14 | u16 | rect count *n* |
| 16 | *n* × rect | as in §3.1 |

The first WINDOW FRAME of a window, and any after a size change, covers it completely.

**Input.** Mouse messages stay in main-frame coordinates; a listed window occupies its `x, y, w, h` there. The server routes a mouse message to the front-most window under the point (popups first, then windows in list order, then the panel) and converts it into that window's client coordinates. A client that lets the user drag a window to another place on screen converts pointer positions back, so the server always receives host-layout coordinates. Keyboard messages go where the host's keyboard would send them: to the front-most `modal` window if one is listed, else to the window that received the last button-down, else to the panel. So Enter or Escape answer a dialog right after it opened, as they would locally. `x <id>` posts `WM_SYSCOMMAND` with `SC_CLOSE` to a listed, closable window - what its title bar's close button sends, so the window closes as it would locally (a native dialog cancels); it is never sent to the published panel. A bare `WM_CLOSE` is not used: posted to LabVIEW's Two Button Dialog it destroyed the window while the dialog function kept waiting for an answer, which hung the calling VI (measured on LabVIEW 2025).

**Client presentation** (`source/Web/index.html`): the shared window gets an HTML title bar above the frame (its title and a close button, `x 0`, hidden for a view-only client). Popups that open past the right or bottom edge of the view - a submenu opening to the right, a menu near the edge - are brought into view: the view scrolls so the popups and the point they open from move together, and when scrolling cannot show them whole it zooms out until they fit; the zoom returns when the popups close (the PNG sizes in the OVERLAY give their extent). Each other window is a floating box above the panel with an HTML title bar (caption, close button when `closable`) and its frame below, scaled like the panel. While a `modal` window is listed, the panel is dimmed and takes no input, as it does on the host. Title bars can be dragged to move a window out of the way on the client only; a window list in the top bar brings a window to the front. On narrow screens windows open centered and fitted to the width.
