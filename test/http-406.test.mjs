// getJson and a 406 (Not Acceptable): the client asks again at once with its other header profile.
// A local stub server stands in for statsapi.mlb.com; nothing here touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { getJson, stats, PROFILES, resetProfiles } from '../scripts/lib/http.mjs';

/** Start a stub; `handler(req, res, seen)` answers, `seen` collects every request's headers. */
async function withServer(handler, fn) {
  const seen = [];
  const server = createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); handler(req, res, seen); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  resetProfiles();
  try { return await fn(`http://127.0.0.1:${server.address().port}`, seen); } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
}
const json = (res, status, body, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...extra }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
// What a picky edge might refuse: the headers only fetch adds.
const looksLikeFetch = (h) => 'sec-fetch-mode' in h || 'accept-language' in h;

test('default profile: explicit, conservative headers (no "accept-language: *")', async () => {
  await withServer((req, res) => json(res, 200, { ok: true }), async (base, seen) => {
    assert.deepEqual(await getJson(`${base}/a`), { ok: true });
    assert.equal(seen.length, 1);
    const h = seen[0].headers;
    assert.equal(h.accept, 'application/json, text/plain, */*');
    assert.equal(h['accept-language'], 'en-US,en;q=0.9');
    assert.match(h['user-agent'], /^speedy-sports-props\//);
  });
});

test('406: one immediate retry with the minimal profile, no backoff, and the answer is used', async () => {
  await withServer((req, res) => (looksLikeFetch(req.headers) ? json(res, 406, 'Not Acceptable') : json(res, 200, { dates: [1] }, { 'x-requests-remaining': '7' })), async (base, seen) => {
    const before = { ...stats };
    const t0 = Date.now();
    const out = await getJson(`${base}/schedule?sportId=1`, { wantHeaders: true });
    assert.ok(Date.now() - t0 < 450, 'the fallback must not wait for the backoff (>= 500 ms)');
    assert.deepEqual(out.json, { dates: [1] });
    assert.equal(out.headers.get('x-requests-remaining'), '7', 'headers stay readable with .get()');
    assert.equal(seen.length, 2);
    const alt = seen[1].headers;
    assert.equal(alt.accept, '*/*');
    assert.equal(alt['accept-encoding'], 'gzip');
    assert.equal(alt['user-agent'], PROFILES[1].headers['user-agent']);
    for (const k of ['accept-language', 'sec-fetch-mode', 'sec-fetch-site']) assert.ok(!(k in alt), `${k} must not be sent`);
    assert.equal(stats.retries, before.retries, 'not counted as a backoff retry');
    assert.equal(stats.fallbacks, before.fallbacks + 1);
    assert.equal(stats.requests, before.requests + 2);
  });
});

test('406: the profile that worked is remembered for the host (no second 406 round trip)', async () => {
  await withServer((req, res) => (looksLikeFetch(req.headers) ? json(res, 406, '') : json(res, 200, { n: req.url })), async (base, seen) => {
    await getJson(`${base}/one`);
    assert.deepEqual(await getJson(`${base}/two`), { n: '/two' });
    assert.equal(seen.length, 3);
    assert.ok(!looksLikeFetch(seen[2].headers), 'the second call starts on the minimal profile');
  });
});

test('406: a remembered profile that starts being refused falls back the other way', async () => {
  let refuseMinimal = false;
  await withServer((req, res) => (looksLikeFetch(req.headers) !== refuseMinimal ? json(res, 406, '') : json(res, 200, { ok: true })), async (base, seen) => {
    await getJson(`${base}/one`); // learns: minimal
    refuseMinimal = true;
    assert.deepEqual(await getJson(`${base}/two`), { ok: true });
    assert.deepEqual(seen.map((s) => looksLikeFetch(s.headers)), [true, false, false, true]);
  });
});

test('406: the minimal profile reads a gzip body and passes the caller\'s headers along', async () => {
  await withServer((req, res) => (looksLikeFetch(req.headers) ? json(res, 406, '') : json(res, 200, gzipSync(JSON.stringify({ big: 'x'.repeat(5000) })), { 'content-encoding': 'gzip' })), async (base, seen) => {
    const d = await getJson(`${base}/z`, { headers: { 'x-extra': '1' } });
    assert.equal(d.big.length, 5000);
    assert.equal(seen[0].headers['x-extra'], '1');
    assert.equal(seen[1].headers['x-extra'], '1');
  });
});

test('406 from both profiles: one fallback per call, then the normal backoff, then a clear error without the key', async () => {
  const KEY = 'abcdef0123456789';
  await withServer((req, res) => json(res, 406, ''), async (base, seen) => {
    const before = { ...stats };
    await assert.rejects(getJson(`${base}/a?apiKey=${KEY}`, { retries: 1 }), (err) => {
      assert.match(err.message, /failed after 2 attempts: HTTP 406 \(both header profiles refused/);
      assert.ok(!err.message.includes(KEY));
      return true;
    });
    assert.equal(seen.length, 3, 'fetch, minimal (immediate), minimal (after backoff)');
    assert.equal(stats.retries, before.retries + 1);
    assert.equal(stats.fallbacks, before.fallbacks + 1);
  });
});

test('after the fallback, 404 / 401 stay final and 5xx is still retried', async () => {
  let hits = 0;
  await withServer((req, res) => {
    if (looksLikeFetch(req.headers)) return json(res, 406, '');
    if (req.url === '/gone') return json(res, 404, '');
    if (req.url === '/denied') return json(res, 401, 'no');
    return ++hits < 2 ? json(res, 503, '') : json(res, 200, { ok: true });
  }, async (base, seen) => {
    await assert.rejects(getJson(`${base}/gone`), (err) => err.status === 404);
    await assert.rejects(getJson(`${base}/denied`), (err) => err.status === 401);
    assert.equal(seen.length, 4, 'a refused answer teaches nothing: each call tried fetch first');
    assert.deepEqual(await getJson(`${base}/flaky`, { retries: 2 }), { ok: true });
  });
});

test('the minimal profile is cut off by the timeout too', async () => {
  await withServer((req, res) => { if (looksLikeFetch(req.headers)) json(res, 406, ''); /* else: never answers */ }, async (base) => {
    await assert.rejects(getJson(`${base}/slow`, { retries: 0, timeoutMs: 200 }), /failed after 1 attempts/);
  });
});

test('no 406, no fallback: other hosts are asked exactly once', async () => {
  await withServer((req, res) => json(res, 200, { ok: true }), async (base, seen) => {
    const before = stats.fallbacks;
    await getJson(`${base}/a`);
    await getJson(`${base}/b`);
    assert.equal(seen.length, 2);
    assert.equal(stats.fallbacks, before);
    assert.ok(seen.every((s) => looksLikeFetch(s.headers)));
  });
});
