# Changelog

## 0.1.1 - first public preview

RemoteVI shows a LabVIEW front panel in any web browser, pixel-accurate, and lets you operate it from there: an alternative to LabVIEW Remote Panels, written in G, without the NI Web Server.

This is a **preview**: it works and is tested (below), but its API and look may still change. Feedback and issues are welcome.

### Requirements

* Windows, LabVIEW 2020 or newer, **64-bit**.
* VIPM to install the package; it installs the dependencies IG HTTP Utils, IG WebSocket Stream and IG Stream Base with it.
* The example applications (`RemoteVI Demo.exe`, `RemoteVI Server.exe`) need the LabVIEW 2020 Run-Time Engine (64-bit).

### What it does

* **Three ways to share:** `RemoteVI Start.vi` in your own code (palette **RemoteVI**), **Tools » RemoteVI » Share in Browser** without code, or the stand-alone **RemoteVI Server.exe** with a landing page and a command line.
* **The whole window:** menu bar (custom run-time menus too), toolbar, scrollbars, ring and context menus, tip strips, LabVIEW and native dialogs, subVI panels and floating windows.
* **Input like at the machine:** clicks, drags, wheel, typing, Shift/Ctrl/Alt, splitter dragging; event structures fire and latched buttons latch. The host's own mouse and keyboard are never touched.
* **Browser:** 1:1, Fit and Width scaling, zoom, fullscreen, touch (tap, long press, pinch).
* **Several shares** per LabVIEW, one port each; **view only**; status API and status panel (clients, frame rate, data rate, latency).
* **Other processes:** a window of any program can be shared through Win32; a LabVIEW-built application with VI Server enabled gets full features.

### Tested

164 Caraya assertions; LabVIEW integration suites through the browser path (fixture 24 of 24, complex application UI 20 of 20); the same suites against built executables in another process; LabVIEW 2020 and 2026.

### Known limits

* Windows only.
* RemoteVI Server's window is laid out from generic controls (round buttons); window titles with characters outside the system code page show `?`.
* RemoteVI Server.exe does not yet ship the hooks library, so it shares other built applications through Win32 only (no modifiers, tip strips or splitter dragging there). Sharing from your own LabVIEW or application is unaffected.
* Remotely opened menus flash on the host for about 0.1 s.
* .NET/ActiveX containers and combo boxes are untested.
* More in the README, section *Known limits*.

### Security

Every share has a random access token in its link and listens on this computer only unless you choose *whole network*. Traffic is plain HTTP and the token is part of the URL: on anything but a trusted network, put a TLS reverse proxy in front. Read `docs/security.md` before sharing on a network, and before enabling VI Server in a built application.
