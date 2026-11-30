// Keep-alive and departures against the reference server (docs/protocol.md section 5), with short intervals.
// The LabVIEW server does the same with 15 s / 45 s (Server/RemoteVI Keep Alive.vi, Client Departures.vi).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';

import { startServer } from '../../tools/mock-server/server.mjs';
import { keepAlive, PING_INTERVAL_MS, SILENCE_LIMIT_MS } from '../../tools/lib/websocket.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let srv;
before(async () => { srv = await startServer({ port: 0, fps: 30, log: () => {}, pingMs: 150, limitMs: 600 }); });
after(() => srv.close());

/** A client that completes the upgrade and then neither reads nor answers anything: a vanished phone. */
function deadClient() {
  return new Promise((resolve) => {
    const s = net.connect(srv.port, '127.0.0.1');
    const st = { s, closed: false, bytes: Buffer.alloc(0) };
    s.on('connect', () => s.write(`GET /ws?t=${srv.token} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nUpgrade: websocket\r\n`
      + 'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    s.on('data', (d) => { st.bytes = Buffer.concat([st.bytes, d]); if (st.bytes.includes('\r\n\r\n')) resolve(st); });
    s.on('close', () => { st.closed = true; });
    s.on('error', () => {});
  });
}

function wsClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws?t=${srv.token}`);
  const c = { ws, closed: null };
  ws.onclose = (e) => { c.closed = e.code; };
  return new Promise((r) => { ws.onopen = () => r(c); });
}

test('keep-alive vectors: ping after 15 s of silence at most every 15 s, close after 45 s', () => {
  const v = JSON.parse(fs.readFileSync(new URL('../vectors/websocket.json', import.meta.url), 'utf8'));
  assert.equal(PING_INTERVAL_MS, 15000);
  assert.equal(SILENCE_LIMIT_MS, 45000);
  for (const k of v.keepAlive) assert.deepEqual(keepAlive(k.silentMs, k.sincePingMs), { ping: k.ping, dead: k.dead }, JSON.stringify(k));
  assert.equal(v.pingFrame, '8900');
});

test('a client that stops reading and answering is closed and its slot freed; an idle browser stays', async () => {
  const idle = await wsClient();              // answers pings by itself, sends nothing else
  const dead = await deadClient();
  await sleep(250);
  assert.ok(dead.bytes.includes(Buffer.from([0x89, 0x00])), 'the silent client was pinged');
  await sleep(900);
  assert.equal(dead.closed, true, 'closed after the silence limit');
  assert.equal(idle.closed, null, 'the idle client that answers pings is still connected');
  idle.ws.close();
  dead.s.destroy();
});

test('a client that leaves while pressing is released by control type; the last one closes a popup', async () => {
  const a = await wsClient();
  a.ws.send('m 513 60 171 1');                // press on the Gain slider: LabVIEW tracks it
  a.ws.send('m 512 120 171 1');               // drags it
  await sleep(100);
  const gain = srv.panel.state.gain;
  let n = srv.posted.length;
  a.ws.close();
  await sleep(150);
  let after = srv.posted.slice(n);
  assert.deepEqual(after.map((p) => p.msg), [0x200, 0x202], 'a move and the button-up are posted after it left');
  assert.deepEqual(after.map((p) => p.lParam & 0xffff), [120, 120], 'a slider is released in place, at the last point');
  assert.equal(srv.panel.state.gain, gain, 'the slider keeps the value the client left it at');
  assert.equal(srv.panel.dragging, null, 'nothing is left tracking');
  const p = await wsClient();
  p.ws.send('m 513 60 55 1');                 // press on the Pump On button
  p.ws.send('m 512 63 55 1');
  await sleep(100);
  n = srv.posted.length;
  p.ws.close();
  await sleep(150);
  after = srv.posted.slice(n);
  assert.deepEqual(after.map((q) => (q.lParam << 16) >> 16), [-10000, -10000], 'a Boolean is released far outside');
  const b = await wsClient();
  b.ws.send('m 516 300 120 2');               // right click: a popup opens
  await sleep(100);
  assert.ok(srv.panel.popup, 'the popup is open');
  b.ws.close();
  await sleep(150);
  assert.equal(srv.panel.popup, null, 'the last client left: the popup is closed');
});
