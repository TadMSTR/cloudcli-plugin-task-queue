import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateUpgrade, allowedOrigins } from '../ws-guard.ts';

const ALLOWED = ['http://cloudcli.example:3001', 'http://localhost:3001', 'http://127.0.0.1:3001'];

// ── The regression this suite exists for ─────────────────────────────────
// v0.4.0 rejected a loopback peer that sent no Origin. That is exactly what
// CloudCLI's own plugin WS proxy sends (the `ws` client omits Origin by
// default), so every connect was 403'd for three weeks. If this test ever
// goes red, the tab has gone dead again.

test('loopback peer with no Origin is accepted — this is CloudCLI\'s own proxy', () => {
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const d = evaluateUpgrade(peer, undefined, ALLOWED);
    assert.equal(d.allow, true, `peer ${peer} must be accepted with no Origin`);
  }
});

test('loopback peer with an empty-string Origin is accepted', () => {
  // Node gives undefined for an absent header, but a header present-and-empty
  // must not be treated as a mismatch against a non-empty allowlist.
  assert.equal(evaluateUpgrade('127.0.0.1', '', ALLOWED).allow, true);
});

test('loopback peer with an allowed Origin is accepted', () => {
  for (const origin of ALLOWED) {
    assert.equal(evaluateUpgrade('127.0.0.1', origin, ALLOWED).allow, true, origin);
  }
});

test('loopback peer with a present-but-wrong Origin is refused', () => {
  const d = evaluateUpgrade('127.0.0.1', 'http://evil.example', ALLOWED);
  assert.equal(d.allow, false);
  assert.match(d.reason ?? '', /origin not allowed/);
});

test('a wrong Origin is refused even when it is a prefix of an allowed one', () => {
  // Guards against a startsWith/includes-style relaxation.
  const d = evaluateUpgrade('127.0.0.1', 'http://localhost:3001.evil.example', ALLOWED);
  assert.equal(d.allow, false);
});

test('non-loopback peer is refused outright, even with a good Origin', () => {
  for (const peer of ['192.168.1.50', '10.0.0.1', '::ffff:192.168.1.50', '2001:db8::1']) {
    const d = evaluateUpgrade(peer, 'http://localhost:3001', ALLOWED);
    assert.equal(d.allow, false, `peer ${peer} must be refused`);
    assert.match(d.reason ?? '', /non-loopback peer/);
  }
});

test('non-loopback peer with no Origin is refused', () => {
  // The peer check must run first — otherwise the missing-Origin acceptance
  // above would hand a remote client an open socket.
  const d = evaluateUpgrade('192.168.1.50', undefined, ALLOWED);
  assert.equal(d.allow, false);
  assert.match(d.reason ?? '', /non-loopback peer/);
});

test('an unknown peer address is refused', () => {
  // req.socket.remoteAddress is optional in Node's types; a destroyed socket
  // reports undefined. Fail closed.
  const d = evaluateUpgrade(undefined, undefined, ALLOWED);
  assert.equal(d.allow, false);
  assert.match(d.reason ?? '', /non-loopback peer/);
});

test('allowedOrigins includes CLOUDCLI_ORIGIN when set and drops it when not', () => {
  assert.deepEqual(
    allowedOrigins({ CLOUDCLI_ORIGIN: 'http://forge.example:3001' } as NodeJS.ProcessEnv),
    ['http://forge.example:3001', 'http://localhost:3001', 'http://127.0.0.1:3001'],
  );
  assert.deepEqual(
    allowedOrigins({} as NodeJS.ProcessEnv),
    ['http://localhost:3001', 'http://127.0.0.1:3001'],
  );
  // An empty value must not enter the list — '' would then match a header
  // that is present and empty on a *non*-loopback... and more practically it
  // is a meaningless allowlist entry.
  assert.deepEqual(
    allowedOrigins({ CLOUDCLI_ORIGIN: '' } as NodeJS.ProcessEnv),
    ['http://localhost:3001', 'http://127.0.0.1:3001'],
  );
});

// ── HTTP Host check (NE-22) ─────────────────────────────────────────────────

import { loopbackHost } from '../ws-guard.ts';

test('loopbackHost accepts the loopback names at this port, as the proxy sends them', () => {
  for (const h of ['127.0.0.1:43210', 'localhost:43210', 'LOCALHOST:43210', '[::1]:43210']) {
    assert.equal(loopbackHost(h, 43210), true, h);
  }
});

test('loopbackHost refuses a rebound hostname, another port, a bare name and no Host', () => {
  for (const h of [
    'evil.example:43210',        // DNS rebinding: the page's own hostname
    '127.0.0.1.evil.example:43210',
    '127.0.0.1:43211',           // another loopback port
    '127.0.0.1',                 // no port
    'localhost',
    '',
    undefined,
    '127.0.0.1:43210 ',
    '0.0.0.0:43210',
  ]) {
    assert.equal(loopbackHost(h, 43210), false, String(h));
  }
});

test('before listen (port 0) nothing matches', () => {
  assert.equal(loopbackHost('127.0.0.1:0', 0), true, 'the literal still parses');
  assert.equal(loopbackHost('127.0.0.1:43210', 0), false);
});

import fs from 'node:fs';

test('server.ts checks the Host before routing any request or upgrade', () => {
  const src = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf-8');
  const handler = src.indexOf('const server = http.createServer(');
  const firstRoute = src.indexOf("if (pathname === '/health'", handler);
  const hostCheck = src.indexOf('if (!loopbackHost(req.headers.host, ownPort()))', handler);
  assert.ok(handler > 0 && hostCheck > handler && hostCheck < firstRoute, 'Host check precedes every route');
  const upgrade = src.indexOf("server.on('upgrade'");
  const upgradeCheck = src.indexOf('if (!loopbackHost(req.headers.host, ownPort()))', upgrade);
  assert.ok(upgrade > 0 && upgradeCheck > upgrade && upgradeCheck < src.indexOf('evaluateUpgrade(', upgrade));
});

// ── crossSiteRefusal: CodeRabbit CR-04 (task-queue-plugin-qol-2026-12) ──────

import { crossSiteRefusal } from '../ws-guard.ts';

const SITE_ALLOWED = ['https://cloudcli.example', 'http://localhost:3001'];

test('crossSiteRefusal passes what the CloudCLI proxy sends', () => {
  // The proxy forwards the browser's application/json (or defaults to it) and no Origin.
  assert.equal(crossSiteRefusal('POST', 'application/json', undefined, SITE_ALLOWED), null);
  assert.equal(crossSiteRefusal('POST', 'application/json; charset=utf-8', undefined, SITE_ALLOWED), null);
  assert.equal(crossSiteRefusal('POST', 'Application/JSON', undefined, SITE_ALLOWED), null);
  assert.equal(crossSiteRefusal('GET', undefined, undefined, SITE_ALLOWED), null);
  assert.equal(crossSiteRefusal('POST', 'application/json', 'http://localhost:3001', SITE_ALLOWED), null);
});

test('crossSiteRefusal refuses a simple-request POST a page can send without a preflight', () => {
  for (const ct of [undefined, '', 'text/plain', 'text/plain;charset=UTF-8',
    'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x',
    'application/jsonx', 'text/plain; x=application/json']) {
    assert.notEqual(crossSiteRefusal('POST', ct, undefined, SITE_ALLOWED), null, String(ct));
  }
});

test('crossSiteRefusal refuses any method from an Origin not on the allowlist', () => {
  for (const method of ['GET', 'POST']) {
    assert.notEqual(crossSiteRefusal(method, 'application/json', 'https://evil.example', SITE_ALLOWED), null);
    assert.notEqual(crossSiteRefusal(method, 'application/json', 'null', SITE_ALLOWED), null);
  }
});

// IV-123: the pure functions are tested above; this pins that server.ts calls them, in the
// right place, with the values that make them mean anything. server.ts listens at import
// time, so this reads its source, as the Host-check test above does.
test('server.ts refuses cross-site requests after the Host check and before any route', () => {
  const src = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf-8');
  const handler = src.indexOf('const server = http.createServer(');
  const hostCheck = src.indexOf('if (!loopbackHost(req.headers.host, ownPort()))', handler);
  const call = src.indexOf('crossSiteRefusal(', handler);
  const firstRoute = src.indexOf("if (pathname === '/health'", handler);
  assert.ok(hostCheck > handler && call > hostCheck && call < firstRoute, 'cross-site check sits between the Host check and the routes');
  const args = src.slice(call, src.indexOf(');', call));
  for (const a of ['req.method', "req.headers['content-type']", 'req.headers.origin', 'allowedOrigins()']) {
    assert.ok(args.includes(a), `crossSiteRefusal gets ${a}`);
  }
});

test('the start route checks for a live run on the full task id before launching', () => {
  const src = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf-8');
  const route = src.indexOf("const startMatch = pathname.match(");
  const live = src.indexOf('liveRunRefusal(startMatch[1], running?.record ?? null, pidAlive)', route);
  const refusalUse = src.indexOf('if (refusal) {', route);
  const launch = src.indexOf('launchSession(', route);
  assert.ok(route > 0 && live > route && live < refusalUse && refusalUse < launch, 'live-run refusal precedes the launch');
});
