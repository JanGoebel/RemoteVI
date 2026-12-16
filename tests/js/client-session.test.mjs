// The browser client's session handling, run in Node with a minimal DOM stand-in: what a
// connection showed goes away with it, a frame without a picture is still acked, and an
// ack always goes back on the connection its frame came from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { encodeFrame, encodeOverlay, encodeWindowFrame, windowsMessage } from '../../tools/lib/protocol.mjs';

const html = fs.readFileSync(new URL('../../source/Web/index.html', import.meta.url), 'latin1');
const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));

/** Just enough of an element for the client: children, classes, styles, listeners. */
class El {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.style = {}; this.dataset = {}; this.parent = null;
    this.width = 0; this.height = 0; this.clientWidth = 800; this.clientHeight = 600; this.scrollLeft = 0; this.scrollTop = 0;
    this.textContent = ''; this.hidden = false; this.value = ''; this.listeners = {}; this.parts = new Map();
    const set = new Set();
    this.classList = { add: (...c) => c.forEach((x) => set.add(x)), remove: (...c) => c.forEach((x) => set.delete(x)),
      contains: (c) => set.has(c), toggle: (c, on = !set.has(c)) => { if (on) set.add(c); else set.delete(c); return on; } };
  }
  get childElementCount() { return this.children.length; }
  append(...c) { for (const e of c) { e.parent = this; this.children.push(e); } }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((e) => e !== this); }
  querySelector(sel) { if (!this.parts.has(sel)) this.parts.set(sel, new El()); return this.parts.get(sel); }
  querySelectorAll() { return []; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener() {}
  setAttribute() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  scrollIntoView() {}
  focus() {}
  blur() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }; }
  getContext() { return { drawImage() {}, fillRect() {}, clearRect() {} }; }
  set innerHTML(_) {}
}

function load(opts = {}) {
  const els = new Map();
  const byId = (id) => { if (!els.has(id)) els.set(id, new El()); return els.get(id); };
  const sockets = [];
  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(s) { if (this.readyState !== 1) throw new Error('send on a socket that is not open'); this.sent.push(s); }
    close() { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => this.onclose?.({ code: 1006 })); }
    open() { this.readyState = 1; this.onopen?.(); }
    text(s) { this.onmessage?.({ data: s }); }
    binary(buf) { this.onmessage?.({ data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) }); }
  }
  const timers = [];
  const bitmaps = [];
  const winListeners = {}, docListeners = {};
  const g = {
    document: {
      getElementById: byId, createElement: (t) => new El(t), querySelectorAll: () => [],
      addEventListener: (t, f) => (docListeners[t] ??= []).push(f), hidden: false,
      body: new El('body'), documentElement: new El('html'), activeElement: null, title: '',
    },
    location: { protocol: 'http:', host: '127.0.0.1:8088', search: '?t=0123' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} },
    localStorage: { getItem: () => null, setItem() {} },
    getComputedStyle: () => new Proxy({}, { get: () => '0px' }),
    requestAnimationFrame: (f) => setTimeout(f, 0),
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
    clearTimeout() {}, setInterval: () => 0,
    // decoding takes a moment, as in a browser, so a frame can still be painting when its connection ends
    createImageBitmap: async (blob) => {
      if (!blob.size) throw new Error('The source image could not be decoded.');
      await new Promise((r) => setTimeout(r, 5));
      const b = { close() {} }; bitmaps.push(b); return b;
    },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    fetch: async () => { if (opts.page === null) throw new TypeError('Failed to fetch'); return { status: opts.page ?? 200, ok: (opts.page ?? 200) === 200 }; },
    URLSearchParams, Blob, Option: class { constructor(t, v) { this.text = t; this.value = v; } }, WebSocket: FakeWebSocket,
    performance, navigator: {}, innerWidth: 1280, innerHeight: 800, console: { log() {}, error() {}, warn() {} },
    addEventListener: (t, f) => (winListeners[t] ??= []).push(f),
    Math, Number, String, JSON, Promise, Map, Set, Array, Uint8Array, DataView, Error,
  };
  g.window = g;
  vm.runInNewContext(script, g);
  const fire = (listeners, type, ev = {}) => (listeners[type] ?? []).forEach((f) => f(ev));
  return { byId, sockets, timers, bitmaps, g, fireWindow: (t) => fire(winListeners, t), fireDocument: (t) => fire(docListeners, t) };
}

const key = (type, code, k) => ({ type, code, key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, preventDefault() {} });

const png = (w, h) => { const b = Buffer.alloc(33); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const settle = () => new Promise((r) => setTimeout(r, 20));

test('client: popups and dialogs of a connection that ended are not shown after the reconnect', async () => {
  const { byId, sockets, timers } = load();
  const ws = sockets[0];
  ws.open();
  ws.binary(encodeFrame(1, 40, 30, [{ x: 0, y: 0, png: png(40, 30) }]));
  ws.binary(encodeOverlay([{ x: 5, y: 5, png: png(20, 40) }]));
  ws.text(windowsMessage([{ id: 7, title: 'Proceed?', x: 1, y: 1, w: 10, h: 10, modal: true, active: true, closable: true }]));
  await settle();
  assert.equal(byId('overlay').childElementCount, 1, 'the popup is shown');
  assert.equal(byId('windows').childElementCount, 1, 'the dialog is shown');
  assert.ok(byId('wrap').classList.contains('modal'));
  ws.close();
  await settle();
  assert.equal(byId('overlay').childElementCount, 0, 'no popup is left from the old connection');
  assert.equal(byId('windows').childElementCount, 0, 'no dialog is left from the old connection');
  assert.ok(!byId('wrap').classList.contains('modal'), 'the panel takes input again');
  // the reconnect: the server sends no OVERLAY while no popup is open, the screen stays clear
  timers.at(-1).f();
  assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[1].binary(encodeFrame(1, 40, 30, [{ x: 0, y: 0, png: png(40, 30) }]));
  await settle();
  assert.equal(byId('overlay').childElementCount, 0);
  assert.deepEqual(sockets[1].sent, ['a 1']);
});

test('client: a frame without a picture (a panel that is not open yet) is acked, so the stream goes on', async () => {
  const { sockets } = load();
  const ws = sockets[0];
  ws.open();
  ws.binary(encodeFrame(1, 0, 0, [{ x: 0, y: 0, png: Buffer.alloc(0) }]));
  ws.binary(encodeWindowFrame(9, 2, 0, 0, [{ x: 0, y: 0, png: Buffer.alloc(0) }]));
  await settle();
  assert.deepEqual(ws.sent, ['a 1', 'a 2']);
  ws.binary(encodeFrame(3, 40, 30, [{ x: 0, y: 0, png: png(40, 30) }]));
  await settle();
  assert.deepEqual(ws.sent, ['a 1', 'a 2', 'a 3']);
  assert.equal(ws.readyState, 1);
});

test('client: a frame that cannot be painted starts a new connection instead of stalling', async () => {
  const { sockets, timers } = load();
  const ws = sockets[0];
  ws.open();
  ws.binary(Buffer.from([0x52, 9, 0, 0, 0, 0]));   // a message type of a newer server: ignored
  await settle();
  assert.equal(ws.readyState, 1, 'an unknown message type is ignored, not a reason to reconnect');
  ws.binary(Buffer.from([0x52, 1, 0, 0, 0, 1, 0, 40, 0, 30, 0, 1, 0, 0])); // rect header cut off
  await settle();
  assert.equal(ws.readyState, 3, 'the broken session is closed');
  timers.at(-1).f();
  assert.equal(sockets.length, 2, 'and a new one is opened, whose first frame is whole');
});

test('client: a refused connection says why - a full share, a wrong token or a stopped share', async () => {
  for (const [page, want] of [[200, /share is full/], [403, /access token is wrong/], [null, /stopped or cannot be reached/]]) {
    const { byId, sockets, timers } = load({ page });
    sockets[0].close();       // never opened: the upgrade was refused
    await settle();
    assert.match(byId('status').textContent, want, `page answer ${page}`);
    assert.match(byId('status').textContent, /retrying in 0\.3 s/);
    timers.at(-1).f();
    assert.equal(sockets.length, 2, 'and it tries again');
  }
});

test('client: Shift and Ctrl held when the page loses the keyboard are released in LabVIEW', () => {
  const { byId, sockets, g, fireWindow, fireDocument } = load();
  const ws = sockets[0];
  ws.open();
  const panel = byId('panel');
  const down = (code, k) => panel.listeners.keydown.forEach((f) => f(key('keydown', code, k)));
  const up = (code, k) => panel.listeners.keyup.forEach((f) => f(key('keyup', code, k)));
  down('ShiftLeft', 'Shift');
  down('ControlRight', 'Control');
  up('ShiftLeft', 'Shift');
  assert.deepEqual(ws.sent, ['k 256 16 1', 'k 256 17 16777217', 'k 257 16 3221225473']);
  fireWindow('blur');      // Ctrl+Tab: the key-up of Ctrl goes to the other tab
  assert.deepEqual(ws.sent.slice(3), ['k 257 17 3238002689'], 'the Ctrl still held is released, Shift is not sent again');
  fireWindow('blur');
  assert.equal(ws.sent.length, 4, 'nothing is held any more');
  down('ShiftRight', 'Shift');
  g.document.hidden = true;
  fireDocument('visibilitychange');
  assert.deepEqual(ws.sent.slice(4), ['k 256 16 1', 'k 257 16 3221225473'], 'a tab that is hidden releases them too');
});

test('client: a frame of the old connection painted after a reconnect is not acked on the new one', async () => {
  const { sockets, timers } = load();
  const ws = sockets[0];
  ws.open();
  ws.binary(encodeFrame(57, 40, 30, [{ x: 0, y: 0, png: png(40, 30) }]));
  ws.close();               // closes before the frame above has been painted
  await Promise.resolve();
  timers.at(-1).f();
  sockets[1].open();
  await settle();
  assert.deepEqual(sockets[1].sent, [], 'no "a 57" on the new connection');
});
