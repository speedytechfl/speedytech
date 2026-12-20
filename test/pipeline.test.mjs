// Pipeline safety: network helpers, The Odds API credit budget, state kept between runs,
// and the checks that run before the site is published.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getJson, redact, backoffMs, etDate, readJson, writeJson, pool } from '../scripts/lib/http.mjs';
import { dayAllowance, canSpend, rollBudget, mergeBudgets, updateLines, loadBudget, makeTeamMatcher, makeTeamOf, sanitizeDfs, RESERVE } from '../scripts/lib/oddsapi.mjs';
import { ledgerTotal, ledgerGraded, pickLedger, ledgerLoss, ledgerHash, checkLeague, findSecret } from '../scripts/lib/ledger.mjs';
import { verifySite } from '../scripts/verify.mjs';
import { buildHistory, PART_DAYS } from '../scripts/lib/build.mjs';
import { normalizeEvent } from '../scripts/lib/espn.mjs';

const KEY = 'k3yk3yk3yk3yk3yk3yk3yk3yk3yk3y00';
const tmp = () => mkdtemp(join(tmpdir(), 'pipe-'));

// ---------------------------------------------------------------------------
// http
// ---------------------------------------------------------------------------
async function withServer(handler, fn) {
  const hits = [];
  const srv = createServer((req, res) => { hits.push(req.url); handler(req, res, hits.length); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`, hits); } finally { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); }
}

test('redact: a key in a URL never survives into a message', () => {
  assert.equal(redact(`GET https://x/y?apiKey=${KEY}&regions=us failed`), 'GET https://x/y?apiKey=***&regions=us failed');
  assert.equal(redact(`a?api_key=${KEY}`), 'a?api_key=***');
  assert.equal(redact(null), '');
});

test('getJson: a server error is retried, then succeeds', async () => {
  await withServer((req, res, n) => { if (n === 1) { res.statusCode = 503; res.end('busy'); } else { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); } }, async (base, hits) => {
    assert.deepEqual(await getJson(`${base}/a`, { retries: 2 }), { ok: true });
    assert.equal(hits.length, 2);
  });
});

test('getJson: a broken body (not JSON) is retried and reported without the key', async () => {
  await withServer((req, res) => res.end('<html>oops</html>'), async (base, hits) => {
    await assert.rejects(getJson(`${base}/a?apiKey=${KEY}`, { retries: 1 }), (err) => { assert.match(err.message, /failed after 2 attempts: not JSON/); assert.ok(!err.message.includes(KEY)); return true; });
    assert.equal(hits.length, 2);
  });
});

test('getJson: 404 and 401 are final (no retry) and never show the key', async () => {
  await withServer((req, res) => { res.statusCode = req.url.startsWith('/gone') ? 404 : 401; res.end('{"message":"no"}'); }, async (base, hits) => {
    await assert.rejects(getJson(`${base}/gone?apiKey=${KEY}`), (err) => { assert.equal(err.status, 404); assert.ok(!err.message.includes(KEY)); return true; });
    await assert.rejects(getJson(`${base}/denied?apiKey=${KEY}`), (err) => { assert.equal(err.status, 401); assert.ok(!err.message.includes(KEY)); return true; });
    assert.equal(hits.length, 2);
  });
});

test('getJson: a server that never answers is cut off by the timeout', async () => {
  await withServer(() => { /* never responds */ }, async (base) => {
    const t0 = Date.now();
    await assert.rejects(getJson(`${base}/slow`, { retries: 0, timeoutMs: 200 }), /failed after 1 attempts/);
    assert.ok(Date.now() - t0 < 3000);
  });
});

test('backoff grows, honours Retry-After, and is capped', () => {
  assert.ok(backoffMs(0) >= 500 && backoffMs(0) < 800);
  assert.ok(backoffMs(3) >= 4000 && backoffMs(3) < 4300);
  assert.equal(backoffMs(0, '5') >= 5000, true);
  assert.equal(backoffMs(0, '600'), 20000);
  assert.ok(backoffMs(1, 'soon') < 1300); // unreadable header: plain backoff
});

test('pool keeps order and one failure rejects the batch (callers catch per league)', async () => {
  assert.deepEqual(await pool([3, 1, 2], 2, async (x) => x * 2), [6, 2, 4]);
  await assert.rejects(pool([1, 2], 2, async (x) => { if (x === 2) throw new Error('boom'); return x; }), /boom/);
});

test('writeJson is atomic and readJson falls back on a missing or broken file', async () => {
  const dir = await tmp();
  await writeJson(join(dir, 'a', 'b.json'), { x: 1 });
  assert.deepEqual(await readJson(join(dir, 'a', 'b.json')), { x: 1 });
  await writeFile(join(dir, 'bad.json'), '{"x":');
  assert.equal(await readJson(join(dir, 'bad.json')), null);
  assert.equal(await readJson(join(dir, 'none.json'), 7), 7);
});

// ---------------------------------------------------------------------------
// Clocks and time zones
// ---------------------------------------------------------------------------
test('sports days are US Eastern: late games after midnight UTC stay on their day, in winter and summer', () => {
  assert.equal(etDate(new Date('2026-12-21T01:20:00Z')), '2026-12-20'); // Sunday night football, 8:20 pm ET
  assert.equal(etDate(new Date('2026-12-21T04:59:59Z')), '2026-12-20'); // 11:59 pm EST
  assert.equal(etDate(new Date('2026-12-21T05:00:00Z')), '2026-12-21'); // midnight EST
  assert.equal(etDate(new Date('2026-07-05T03:59:59Z')), '2026-07-04'); // 11:59 pm EDT
  assert.equal(etDate(new Date('2026-07-05T04:00:00Z')), '2026-07-05'); // midnight EDT
  assert.equal(etDate(new Date('2026-12-31T23:00:00Z'), 1), '2027-01-01'); // offset across the year
  // The hour that does not exist (spring forward) and the hour that happens twice (fall back).
  assert.equal(etDate(new Date('2026-03-08T06:59:00Z')), '2026-03-08');
  assert.equal(etDate(new Date('2026-03-08T07:30:00Z')), '2026-03-08');
  assert.equal(etDate(new Date('2026-11-01T05:30:00Z')), '2026-11-01');
  assert.equal(etDate(new Date('2026-11-01T06:30:00Z')), '2026-11-01');
});

test('normalizeEvent: reads a scoreboard event, and survives missing pieces', () => {
  const teams = { AAA: { id: '1' }, BBB: { id: '2' } };
  const ev = { id: 9, date: '2026-12-21T01:20Z', season: { type: 2 }, status: { type: { state: 'post', completed: true, name: 'STATUS_FINAL' } },
    competitions: [{ competitors: [{ homeAway: 'home', team: { abbreviation: 'AAA', id: 1 }, score: '24' }, { homeAway: 'away', team: { abbreviation: 'BBB', id: 2 }, score: '17' }] }] };
  const g = normalizeEvent(ev, teams);
  assert.deepEqual([g.id, g.home, g.away, g.hs, g.as, g.final, g.state, g.odds], ['9', 'AAA', 'BBB', 24, 17, true, 'post', null]);
  assert.equal(normalizeEvent({ id: 1 }, teams), null); // no competition
  assert.equal(normalizeEvent({ id: 1, competitions: [{ competitors: [] }] }, teams), null); // no teams
  assert.equal(normalizeEvent({ ...ev, competitions: [{ competitors: [ev.competitions[0].competitors[0], { homeAway: 'away', team: { abbreviation: 'NFC', id: 99 } }] }] }, teams), null); // all-star side
  // Postponed: not final, so it never enters the season's finished games.
  assert.equal(normalizeEvent({ ...ev, status: { type: { state: 'post', completed: false, name: 'STATUS_POSTPONED' } } }, teams).final, false);
});

// ---------------------------------------------------------------------------
// The Odds API credit budget
// ---------------------------------------------------------------------------
const SUN = Date.parse('2026-12-20T15:00:00Z'); // Sunday, 10 am ET
const at = (iso) => Date.parse(iso);

test('day allowance: the arithmetic in the README', () => {
  // Dec 20 (Sun) to Dec 31: weights 5+1+1+1+2+1+1+5+1+1+1+2 = 22.
  assert.equal(dayAllowance(411, SUN), Math.floor(((411 - 20) * 5) / 22)); // 88
  assert.equal(dayAllowance(411, SUN), 88);
  assert.equal(dayAllowance(411, at('2026-12-21T15:00:00Z')), Math.floor((391 * 1) / 17));
  // A full month from the 1st: Dec 2026 has 4 Sundays and 5 Thursdays -> 31 + 4*4 + 5*1 = 52.
  assert.equal(dayAllowance(500, at('2026-12-01T15:00:00Z')), Math.floor((480 * 1) / 52));
  // Last day of the month: everything above the reserve, nothing more.
  assert.equal(dayAllowance(100, at('2026-12-31T15:00:00Z')), 80);
  assert.equal(dayAllowance(20, SUN), 0);
  assert.equal(dayAllowance(5, SUN), 0);
  assert.equal(dayAllowance(NaN, SUN), 0);
});

test('budget cannot run the month dry: spend every day\'s full allowance and the reserve is still there', () => {
  for (const [y, m] of [[2026, 11], [2027, 0], [2027, 1], [2028, 1]]) {
    let left = 500;
    const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    for (let d = 1; d <= days; d++) {
      const now = Date.UTC(y, m, d, 15);
      const b = { day: new Date(now).toISOString().slice(0, 10), spent: 0, remaining: left, remainingAt: now, pulled: {} };
      while (canSpend(b, 4, now)) { b.spent += 4; b.remaining -= 4; }
      assert.ok(b.spent <= dayAllowance(left, now));
      left = b.remaining;
      assert.ok(left >= RESERVE, `day ${d}: ${left}`);
    }
    assert.ok(left >= RESERVE && left < RESERVE + 4 * days); // and it does get used
  }
});

test('canSpend: unknown balance allows one game only; force skips the daily cap but not the reserve', () => {
  const b = { day: '2026-12-21', spent: 0, remaining: null, remainingAt: 0, pulled: {} };
  const mon = at('2026-12-21T15:00:00Z');
  assert.equal(canSpend(b, 4, mon), true);
  assert.equal(canSpend({ ...b, spent: 4 }, 4, mon), false);
  const known = { ...b, remaining: 400 };
  // Monday: 394 at the start of the day -> floor(374/17) = 22.
  assert.equal(canSpend({ ...known, spent: 16, remaining: 378 }, 4, mon), true);
  assert.equal(canSpend({ ...known, spent: 20, remaining: 374 }, 4, mon), false);
  assert.equal(canSpend({ ...known, spent: 20, remaining: 374 }, 4, mon, { force: true }), true);
  assert.equal(canSpend({ ...known, remaining: 23 }, 4, mon, { force: true }), false);
});

test('budget state: a new day clears the spend, a new month forgets the balance, two copies merge safely', () => {
  const b = { day: '2026-12-20', spent: 40, remaining: 300, remainingAt: SUN, pulled: { nfl: '2026-12-20' } };
  assert.equal(rollBudget(b, SUN + 3600000).spent, 40);
  const next = rollBudget(b, at('2026-12-21T15:00:00Z'));
  assert.deepEqual([next.day, next.spent, next.remaining], ['2026-12-21', 0, 300]);
  assert.equal(rollBudget(b, at('2027-01-01T00:30:00Z')).remaining, null); // quota reset: learn it again
  assert.deepEqual(rollBudget(null, SUN), { day: '2026-12-20', spent: 0, remaining: null, remainingAt: 0, pulled: {} });
  // The cache copy was lost and restored from an older run; the published copy knows more.
  const merged = mergeBudgets({ day: '2026-12-20', spent: 8, remaining: 340, remainingAt: SUN - 7200000, pulled: {} }, b, SUN);
  assert.deepEqual(merged, { day: '2026-12-20', spent: 40, remaining: 300, remainingAt: SUN, pulled: { nfl: '2026-12-20' } });
  assert.deepEqual(mergeBudgets(null, null, SUN).pulled, {});
});

const history = () => ({
  teams: { AAA: { abbr: 'AAA', name: 'Alpha Aces', short: 'Aces' }, BBB: { abbr: 'BBB', name: 'Beta Bears', short: 'Bears' }, CCC: { abbr: 'CCC', name: 'Gamma Cats', short: 'Cats' } },
  groups: { all: { players: [{ id: '1', n: 'Quarter Back', t: 'AAA' }, { id: '2', n: 'Wide Out', t: 'BBB' }, { id: '3', n: 'Moved Man', t: 'CCC' }] } },
});
const hdr = (o) => ({ get: (k) => (k in o ? String(o[k]) : null) });
const event = (id, start) => ({ id, commence_time: start, home_team: 'Alpha Aces', away_team: 'Beta Bears' });
const over = (description, point) => ({ name: 'Over', description, point });
const odds = (id, start, outcomes = [over('Quarter Back', 215.5)]) => ({ ...event(id, start), bookmakers: [{ key: 'prizepicks', title: 'PrizePicks', markets: [{ key: 'player_pass_yds', outcomes }] }] });
/** A fake Odds API: `events` for the list, 4 credits per game, balance in the headers. */
function fakeApi({ events, balance = 500, fail = {}, outcomes }) {
  const api = { calls: [], balance };
  api.fetch = async (url) => {
    api.calls.push(url);
    if (/\/events\?/.test(url)) return { json: events, headers: hdr({ 'x-requests-remaining': api.balance }) };
    const id = url.match(/events\/([^/]+)\/odds/)[1];
    if (fail[id]) throw fail[id];
    api.balance -= 4;
    const e = events.find((x) => x.id === id);
    return { json: { ...odds(id, e.commence_time, outcomes), home_team: e.home_team, away_team: e.away_team }, headers: hdr({ 'x-requests-remaining': api.balance, 'x-requests-last': 4 }) };
  };
  return api;
}

test('no key: the last pull is kept while its games are upcoming, labelled with its age, and nothing is fetched', async () => {
  const cache = await tmp();
  const pulledAt = SUN - 5 * 3600000;
  await writeJson(join(cache, 'oddsapi', 'nfl.json'), { fetchedAt: pulledAt, lines: [], dfs: [
    { g: 'all', pid: '1', m: 'passYds', apps: [{ app: 'PrizePicks', lines: [215.5] }], start: '2026-12-20T18:00:00Z', teams: ['AAA', 'BBB'] },
    { g: 'all', pid: '2', m: 'rec', apps: [{ app: 'Underdog', lines: [4.5] }], start: '2026-12-20T14:30:00Z', teams: ['AAA', 'BBB'] }, // already kicked off
  ] });
  const before = await readFile(join(cache, 'oddsapi', 'nfl.json'), 'utf8');
  const r = await updateLines('nfl', history(), cache, {}, { now: SUN, fetchJson: async () => { throw new Error('must not fetch'); } });
  assert.equal(r.dfs.length, 1);
  assert.equal(r.dfs[0].pid, '1');
  assert.equal(r.updatedAt, new Date(pulledAt).toISOString());
  assert.equal(r.source, 'The Odds API');
  assert.match(r.note, /last pull/);
  assert.equal(await readFile(join(cache, 'oddsapi', 'nfl.json'), 'utf8'), before); // state untouched
  // Once every game has started there is nothing left to show, and nothing is invented.
  const later = await updateLines('nfl', history(), cache, {}, { now: at('2026-12-20T19:00:00Z') });
  assert.deepEqual([later.dfs.length, later.source, later.updatedAt, later.note], [0, null, null, null]);
  // Never had a pull: empty and quiet.
  const none = await updateLines('nba', history(), await tmp(), {}, { now: SUN });
  assert.deepEqual([none.dfs, none.lines, none.source, none.note], [[], [], null, null]);
});

test('with a key: one pull per Eastern day, not before 9 am ET, and later runs that day cost nothing', async () => {
  const cache = await tmp();
  const api = fakeApi({ events: [event('e1', '2026-12-20T18:00:00Z'), event('e2', '2026-12-20T21:25:00Z')] });
  const env = { ODDS_API_KEY: KEY };
  // 8:30 am ET: too early.
  let r = await updateLines('nfl', history(), cache, env, { now: at('2026-12-20T13:30:00Z'), fetchJson: api.fetch });
  assert.equal(api.calls.length, 0);
  // 10 am ET: pulls both games (8 credits).
  r = await updateLines('nfl', history(), cache, env, { now: SUN, fetchJson: api.fetch });
  assert.equal(api.calls.length, 3);
  assert.equal(r.dfs.length, 2);
  assert.equal(r.remaining, 492);
  assert.equal(r.updatedAt, new Date(SUN).toISOString());
  assert.deepEqual(r.dfs[0].teams, ['AAA', 'BBB']);
  assert.ok(api.calls.every((u) => u.includes(`apiKey=${KEY}`))); // the key goes to the API and nowhere else
  assert.ok(!JSON.stringify(r).includes(KEY));
  // Ten minutes later, and again that evening: no calls at all.
  r = await updateLines('nfl', history(), cache, env, { now: SUN + 600000, fetchJson: api.fetch });
  r = await updateLines('nfl', history(), cache, env, { now: at('2026-12-21T02:00:00Z'), fetchJson: api.fetch }); // 9 pm ET, a new UTC day
  assert.equal(api.calls.length, 3);
  assert.equal(r.dfs.length, 0); // both games have started: their lines are gone, not stale
  const b = await loadBudget(cache, SUN + 600000);
  assert.deepEqual([b.spent, b.remaining, b.pulled.nfl], [8, 492, '2026-12-20']);
  // Next morning it pulls again.
  await updateLines('nfl', history(), cache, env, { now: at('2026-12-21T15:00:00Z'), fetchJson: api.fetch });
  assert.equal(api.calls.length, 4); // events list only: no games in the window
  // 9 am ET in summer is 13:00 UTC (daylight time), not 14:00.
  const summer = fakeApi({ events: [] });
  const c2 = await tmp();
  await updateLines('mlb', history(), c2, env, { now: at('2026-07-05T12:30:00Z'), fetchJson: summer.fetch });
  assert.equal(summer.calls.length, 0);
  await updateLines('mlb', history(), c2, env, { now: at('2026-07-05T13:05:00Z'), fetchJson: summer.fetch });
  assert.equal(summer.calls.length, 1);
});

test('with a key: the day cap skips later games, keeps their earlier lines, and says so', async () => {
  const cache = await tmp();
  const mon = at('2026-12-21T15:00:00Z'); // Monday: floor((120-20)*1/17) = 5 -> one game
  const events = [event('e1', '2026-12-22T00:00:00Z'), event('e2', '2026-12-22T01:00:00Z'), event('e3', '2026-12-22T03:00:00Z')];
  await writeJson(join(cache, 'oddsapi', 'nba.json'), { fetchedAt: mon - 86400000, lines: [], dfs: [
    { g: 'all', pid: '2', m: 'rec', apps: [{ app: 'Underdog', lines: [4.5] }], start: events[2].commence_time, ev: 'e3', teams: ['AAA', 'BBB'] },
    { g: 'all', pid: '1', m: 'passYds', apps: [{ app: 'Old', lines: [1.5] }], start: events[0].commence_time, ev: 'e1', teams: ['AAA', 'BBB'] },
  ] });
  const api = fakeApi({ events, balance: 120 });
  const r = await updateLines('nba', history(), cache, { ODDS_API_KEY: KEY }, { now: mon, fetchJson: api.fetch });
  assert.equal(api.calls.length, 2); // events list + the soonest game
  assert.equal(api.balance, 116);
  assert.match(r.note, /1 of 3 games pulled today, 2 skipped/);
  assert.ok(r.dfs.some((d) => d.ev === 'e3' && d.apps[0].app === 'Underdog')); // not re-pulled: kept
  assert.ok(!r.dfs.some((d) => d.apps[0].app === 'Old')); // re-pulled: replaced
  // A forced manual pull the same day takes the rest, down to the reserve.
  const f = await updateLines('nba', history(), cache, { ODDS_API_KEY: KEY, ODDS_API_FORCE: '1' }, { now: mon + 60000, fetchJson: api.fetch });
  assert.equal(api.balance, 104);
  assert.equal(f.note, null);
});

test('with a key: a vanished game or a dropped connection costs one game, not the whole pull', async () => {
  const cache = await tmp();
  const gone = Object.assign(new Error('404 https://api/x?apiKey=***'), { status: 404 });
  const api = fakeApi({ events: [event('e1', '2026-12-20T18:00:00Z'), event('e2', '2026-12-20T18:00:00Z'), event('e3', '2026-12-20T21:00:00Z')], fail: { e1: gone, e2: new Error('fetch failed') } });
  const r = await updateLines('nfl', history(), cache, { ODDS_API_KEY: KEY }, { now: SUN, fetchJson: api.fetch });
  assert.equal(r.dfs.length, 1);
  assert.equal(r.dfs[0].ev, 'e3');
  assert.match(r.note, /2 game\(s\) could not be pulled/);
  assert.equal((await loadBudget(cache, SUN)).spent, 8); // e2 is counted as spent (unknown), e1 is not
});

test('with a key: a rejected key or an exhausted month stops at once, keeps the last pull, and the key never reaches a file', async () => {
  const cache = await tmp();
  await writeJson(join(cache, 'oddsapi', 'nfl.json'), { fetchedAt: SUN - 86400000, lines: [], dfs: [{ g: 'all', pid: '1', m: 'passYds', apps: [{ app: 'PrizePicks', lines: [215.5] }], start: '2026-12-20T18:00:00Z', teams: ['AAA', 'BBB'] }] });
  const denied = async (url) => { throw Object.assign(new Error(`401 ${url}: {"message":"bad key ${KEY}","error_code":"OUT_OF_USAGE_CREDITS"}`), { status: 401 }); };
  let r = await updateLines('nfl', history(), cache, { ODDS_API_KEY: KEY }, { now: SUN, fetchJson: denied });
  assert.equal(r.dfs.length, 1);
  assert.match(r.note, /used up/);
  assert.equal(r.remaining, 0);
  let calls = 0;
  r = await updateLines('nfl', history(), cache, { ODDS_API_KEY: KEY }, { now: SUN + 600000, fetchJson: async () => { calls++; throw new Error('x'); } });
  assert.equal(calls, 0); // backs off for an hour instead of hammering every run
  const broken = async (url) => { throw new Error(`GET ${url} failed after 5 attempts: boom`); };
  const c2 = await tmp();
  r = await updateLines('nba', history(), c2, { ODDS_API_KEY: KEY }, { now: SUN, fetchJson: broken });
  assert.match(r.note, /Odds API error/);
  for (const f of ['nba.json', 'budget.json']) assert.ok(!(await readFile(join(c2, 'oddsapi', f), 'utf8')).includes(KEY));
  assert.ok(!JSON.stringify(r).includes(KEY));
  // The API answering with something that is not a list of games is an error, not an empty slate.
  const c3 = await tmp();
  r = await updateLines('nba', history(), c3, { ODDS_API_KEY: KEY }, { now: SUN, fetchJson: async () => ({ json: { message: 'changed' }, headers: hdr({}) }) });
  assert.match(r.note, /not a list/);
  assert.equal((await loadBudget(c3, SUN)).pulled.nba, undefined); // will try again later
});

test('a lost cache does not double-spend: the published copy of the budget says today is done', async () => {
  const cache = await tmp(); // fresh runner, nothing restored
  const api = fakeApi({ events: [event('e1', '2026-12-20T18:00:00Z')] });
  const mirror = { day: '2026-12-20', spent: 52, remaining: 359, remainingAt: SUN - 3600000, pulled: { nfl: '2026-12-20' } };
  const r = await updateLines('nfl', history(), cache, { ODDS_API_KEY: KEY }, { now: SUN, fetchJson: api.fetch, budgetMirror: mirror });
  assert.equal(api.calls.length, 0);
  assert.equal(r.remaining, 359);
});

// ---------------------------------------------------------------------------
// Team names and rosters across feeds
// ---------------------------------------------------------------------------
test('team names: every real NFL, NBA and MLB team matches under the spellings other feeds use', () => {
  const mk = (rows) => Object.fromEntries(rows.map(([abbr, name, short]) => [abbr, { abbr, name, short }]));
  const nba = makeTeamMatcher(mk([['LAC', 'LA Clippers', 'Clippers'], ['LAL', 'Los Angeles Lakers', 'Lakers'], ['NY', 'New York Knicks', 'Knicks'], ['POR', 'Portland Trail Blazers', 'Trail Blazers'], ['PHI', 'Philadelphia 76ers', '76ers'], ['GS', 'Golden State Warriors', 'Warriors']]));
  assert.equal(nba('Los Angeles Clippers'), 'LAC'); // the one that was being lost
  assert.equal(nba('LA Clippers'), 'LAC');
  assert.equal(nba('Los Angeles Lakers'), 'LAL');
  assert.equal(nba('LA Lakers'), 'LAL');
  assert.equal(nba('Portland Trail Blazers'), 'POR');
  assert.equal(nba('Philadelphia 76ers'), 'PHI');
  assert.equal(nba('NY Knicks'), 'NY');
  assert.equal(nba('Seattle SuperSonics'), null);
  assert.equal(nba(''), null);
  const nfl = makeTeamMatcher(mk([['LAC', 'Los Angeles Chargers', 'Chargers'], ['LAR', 'Los Angeles Rams', 'Rams'], ['NYG', 'New York Giants', 'Giants'], ['NYJ', 'New York Jets', 'Jets'], ['WSH', 'Washington Commanders', 'Commanders'], ['SF', 'San Francisco 49ers', '49ers'], ['LV', 'Las Vegas Raiders', 'Raiders']]));
  assert.deepEqual(['Los Angeles Chargers', 'LA Chargers', 'Los Angeles Rams', 'LA Rams', 'New York Giants', 'NY Jets', 'Washington Commanders', 'San Francisco 49ers', 'Las Vegas Raiders'].map(nfl), ['LAC', 'LAC', 'LAR', 'LAR', 'NYG', 'NYJ', 'WSH', 'SF', 'LV']);
  const mlb = makeTeamMatcher(mk([['ATH', 'Athletics', 'Athletics'], ['AZ', 'Arizona Diamondbacks', 'D-backs'], ['BOS', 'Boston Red Sox', 'Red Sox'], ['CWS', 'Chicago White Sox', 'White Sox'], ['LAD', 'Los Angeles Dodgers', 'Dodgers'], ['LAA', 'Los Angeles Angels', 'Angels'], ['NYY', 'New York Yankees', 'Yankees'], ['NYM', 'New York Mets', 'Mets'], ['STL', 'St. Louis Cardinals', 'Cardinals'], ['TOR', 'Toronto Blue Jays', 'Blue Jays']]));
  assert.deepEqual(['Oakland Athletics', 'Athletics', 'Sacramento Athletics', 'Arizona Diamondbacks', 'Boston Red Sox', 'Chicago White Sox', 'LA Dodgers', 'Los Angeles Angels', 'NY Mets', 'New York Yankees', 'Saint Louis Cardinals', 'St Louis Cardinals', 'Toronto Blue Jays'].map(mlb),
    ['ATH', 'ATH', 'ATH', 'AZ', 'BOS', 'CWS', 'LAD', 'LAA', 'NYM', 'NYY', 'STL', 'STL', 'TOR']);
  // Two teams with the same nickname: the nickname alone decides nothing.
  const twins = makeTeamMatcher(mk([['A', 'North Kings', 'Kings'], ['B', 'South Kings', 'Kings']]));
  assert.equal(twins('West Kings'), null);
  assert.equal(twins('South Kings'), 'B');
});

test('the team files on disk: every team has a name and a nickname the matcher can use', async () => {
  for (const lg of ['nfl', 'nba', 'mlb']) {
    const h = await readJson(new URL(`../site/data/${lg}.json`, import.meta.url).pathname);
    if (!h) continue; // no data in this checkout
    const match = makeTeamMatcher(h.teams);
    for (const t of Object.values(h.teams)) {
      assert.equal(match(t.name), t.abbr, `${lg} ${t.name}`);
      assert.equal(match(t.name.replace(/^LA /, 'Los Angeles ')), t.abbr, `${lg} ${t.name} (Los Angeles spelling)`);
      assert.equal(match(t.name.replace(/^Los Angeles /, 'LA ')), t.abbr, `${lg} ${t.name} (LA spelling)`);
    }
  }
});

test('a pulled game with "Los Angeles Clippers" keeps both teams on its entries', async () => {
  const h = { teams: { LAC: { abbr: 'LAC', name: 'LA Clippers', short: 'Clippers' }, IND: { abbr: 'IND', name: 'Indiana Pacers', short: 'Pacers' } }, groups: { all: { players: [{ id: '1', n: 'Quarter Back', t: 'LAC' }] } } };
  const api = fakeApi({ events: [{ id: 'e1', commence_time: '2026-12-21T03:30:00Z', home_team: 'Los Angeles Clippers', away_team: 'Indiana Pacers' }] });
  const r = await updateLines('nba', h, await tmp(), { ODDS_API_KEY: KEY, ODDS_API_MARKETS_NBA: 'player_points' }, { now: SUN, fetchJson: async (u, o) => { const x = await api.fetch(u, o); if (x.json.bookmakers) x.json.bookmakers[0].markets[0].key = 'player_points'; return x; } });
  assert.equal(r.dfs.length, 1);
  assert.deepEqual(r.dfs[0].teams, ['LAC', 'IND']);
  assert.equal(r.note, null);
});

test('a line for a player who is on neither team in that game is left out, and counted', async () => {
  // "Moved Man" is on CCC per the roster, but an app still lists him in AAA @ BBB.
  const api = fakeApi({ events: [event('e1', '2026-12-20T18:00:00Z')], outcomes: [over('Quarter Back', 215.5), over('Moved Man', 40.5)] });
  const r = await updateLines('nfl', history(), await tmp(), { ODDS_API_KEY: KEY }, { now: SUN, fetchJson: api.fetch });
  assert.deepEqual(r.dfs.map((d) => d.pid), ['1']);
  assert.match(r.note, /1 line\(s\) left out: the player is not on either team/);
});

test('stored entries are repaired: a missing opponent is filled in, a player on neither team is dropped', () => {
  const teamOf = makeTeamOf({ groups: { all: { players: [
    ...['i1', 'i2', 'i3'].map((id) => ({ id, t: 'IND' })), ...['c1', 'c2', 'c3', 'c4'].map((id) => ({ id, t: 'LAC' })), { id: 'kc', t: 'KC' }, { id: 'nyg', t: 'NYG' },
  ] } } });
  const e = (pid, teams, start = 'T1') => ({ g: 'all', pid, m: 'pts', apps: [], start, teams });
  const { dfs, dropped } = sanitizeDfs([
    ...['i1', 'i2', 'i3', 'c1', 'c2', 'c3', 'c4'].map((id) => e(id, ['IND'])), // an old pull that lost the Clippers
    e('nyg', ['NYG', 'CLE'], 'T2'), e('kc', ['NYG', 'CLE'], 'T2'), // signed elsewhere since: not in this game
    e('unknown', ['NYG', 'CLE'], 'T2'), // no roster information: kept
    e('i1', ['IND'], 'T3'), // a different game with nothing to infer from: left alone
  ], teamOf);
  assert.equal(dropped, 1);
  assert.ok(!dfs.some((d) => d.pid === 'kc'));
  assert.deepEqual(dfs.filter((d) => d.start === 'T1').map((d) => d.teams.join('@')), Array(7).fill('IND@LAC'));
  assert.deepEqual(dfs.find((d) => d.start === 'T3').teams, ['IND']);
  assert.ok(dfs.some((d) => d.pid === 'unknown'));
});

test('current team: today\'s roster wins over the team of his last game, and a non-active status is carried', () => {
  const rowOf = (team) => ({ g: 'all', id: 'S', name: 'Signed Elsewhere', team, side: 1, pos: 'RB', st: 0, s: { rushYds: 30 } });
  const base = { season: { label: '2026', state: 'in-season' }, teams: { NYG: {}, KC: {}, SEA: {} }, games: [{ id: 'g', date: '2026-12-13T21:25Z', type: 2, home: 'NYG', away: 'SEA', hs: 1, as: 0, rows: [rowOf('NYG')] }] };
  const p = (h) => h.groups.all.players[0];
  assert.equal(p(buildHistory('nfl', base)).t, 'NYG'); // no roster: last game
  const moved = p(buildHistory('nfl', { ...base, currentTeams: { S: 'KC' }, rosterStatus: { S: 'Practice Squad' } }));
  assert.deepEqual([moved.t, moved.rs], ['KC', 'Practice Squad']);
  assert.equal(p(buildHistory('nfl', { ...base, currentTeams: { S: 'XXX' } })).t, 'NYG'); // a team we do not know: ignored
  assert.equal(p(buildHistory('nfl', { ...base, currentTeams: { S: 'KC' } })).rs, undefined);
});

// ---------------------------------------------------------------------------
// Track record kept between runs
// ---------------------------------------------------------------------------
const row = (key, result = 'pending') => ({ key, result });
const ledger = (plays, daily = {}, generatedAt = '2026-12-20T12:00:00Z') => ({ generatedAt, plays, daily, entries: [], summary: { overall: {} } });

test('ledger total counts listed rows plus folded rows, so it can only grow', () => {
  const t = ledger([row('a'), row('b', 'win')], { '2026-12-01': { nfl: { all: [3, 2, 1, 1, 0, 0, 0, 0], 'k:lean': [3, 2, 1, 1, 0, 0, 0, 0] } }, '2026-10': { nba: { all: [10, 5, 0, 0, 0, 0, 0, 0] } } });
  assert.equal(ledgerTotal(t), 2 + 7 + 15);
  assert.equal(ledgerGraded(t), 23);
  assert.equal(ledgerTotal(null), -1);
  assert.equal(ledgerTotal({ plays: 'x' }), -1);
});

test('restore picks the copy with the most history, whichever place it comes from', () => {
  const cache = ledger([row('a')]);
  const branch = ledger([row('a'), row('b')], {}, '2026-12-19T12:00:00Z');
  const site = ledger([row('a', 'win'), row('b')], {}, '2026-12-19T12:00:00Z');
  assert.equal(pickLedger([{ from: 'cache', ledger: cache }, { from: 'branch', ledger: branch }, { from: 'site', ledger: null }]).from, 'branch');
  assert.equal(pickLedger([{ from: 'cache', ledger: cache }, { from: 'branch', ledger: branch }, { from: 'site', ledger: site }]).from, 'site'); // same size, more graded
  assert.equal(pickLedger([{ from: 'cache', ledger: null }, { from: 'branch', ledger: { broken: true } }]), null);
  assert.equal(pickLedger([{ from: 'cache', ledger: ledger([]) }]).from, 'cache'); // an empty ledger is still a ledger
});

test('guard: a run that would lose history is caught', () => {
  const before = ledger([row('a'), row('b', 'win')], { '2026-12-01': { nfl: { all: [1, 1, 0, 0] } } });
  assert.equal(ledgerLoss(before, ledger([row('a'), row('b', 'win'), row('c')], before.daily)), null); // grew
  assert.equal(ledgerLoss(before, ledger([row('a')], { '2026-12-01': { nfl: { all: [2, 1, 0, 0] } } })), null); // b folded
  assert.match(ledgerLoss(before, ledger([])), /holds 0 picks, the previous one held 4/);
  assert.match(ledgerLoss(before, null), /missing or unreadable/);
  assert.match(ledgerLoss(before, ledger([row('z'), row('b', 'win')], before.daily)), /ungraded pick\(s\) disappeared \(first: a\)/);
  assert.equal(ledgerLoss(null, ledger([])), null); // first run
});

test('ledger hash ignores the rebuild time and changes with the picks', () => {
  const a = ledger([row('a')]), b = ledger([row('a')], {}, '2026-12-20T12:10:00Z');
  assert.equal(ledgerHash(a), ledgerHash(b));
  assert.notEqual(ledgerHash(a), ledgerHash(ledger([row('a', 'win')])));
  assert.equal(ledgerHash(null), 'none');
});

// ---------------------------------------------------------------------------
// Pre-publish checks
// ---------------------------------------------------------------------------
const teams30 = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`T${i}`, { abbr: `T${i}` }]));
const goodHistory = () => ({ league: 'nfl', teams: teams30, games: [{ id: '1' }], groups: { all: { stats: [], players: [{ id: '1' }] } } });
const goodLive = () => ({ slate: [], injuries: [], lines: { lines: [], dfs: [] } });

test('checkLeague: sound files pass; empty, hollow or reshaped files do not', () => {
  assert.deepEqual(checkLeague('nfl', goodHistory(), goodLive()), []);
  assert.match(checkLeague('nfl', null, goodLive())[0], /missing or unreadable/);
  assert.match(checkLeague('nfl', { ...goodHistory(), games: [] }, goodLive())[0], /no games/);
  assert.match(checkLeague('nfl', { ...goodHistory(), groups: { all: { players: [] } } }, goodLive())[0], /no players/);
  assert.match(checkLeague('nfl', { ...goodHistory(), teams: {} }, goodLive())[0], /too few teams/);
  assert.match(checkLeague('nfl', goodHistory(), null)[0], /-live.json is missing/);
  assert.match(checkLeague('nfl', goodHistory(), { slate: {}, injuries: [], lines: { lines: [], dfs: [] } })[0], /no slate list/);
  assert.match(checkLeague('nfl', goodHistory(), { slate: [], injuries: [] })[0], /no lines lists/);
});

test('findSecret: the key itself, or any key-shaped URL parameter', () => {
  assert.equal(findSecret('{"note":"fine apiKey=*** ok"}', [KEY]), null);
  assert.equal(findSecret(`{"note":"${KEY}"}`, [KEY]), 'a secret value');
  assert.equal(findSecret('GET https://x/y?apiKey=abcdef0123456789', []), 'an API key in a URL');
  assert.equal(findSecret('short', ['abc']), null); // too short to be a real secret: ignored
});

async function makeSite({ meta, files = {} }) {
  const site = await tmp();
  await mkdir(join(site, 'data'));
  for (const f of ['index.html', 'app.js', 'app.css']) await writeFile(join(site, f), 'x');
  if (meta) await writeFile(join(site, 'data', 'meta.json'), JSON.stringify(meta));
  for (const [name, body] of Object.entries(files)) await writeFile(join(site, 'data', name), typeof body === 'string' ? body : JSON.stringify(body));
  return site;
}
const NOWISH = at('2026-12-20T15:00:00Z');
const metaOk = (leagues) => ({ generatedAt: '2026-12-20T14:55:00Z', leagues });

test('verifySite: a complete site passes', async () => {
  const site = await makeSite({ meta: metaOk({ nfl: { ok: true, games: 1 } }), files: { 'nfl.json': goodHistory(), 'nfl-live.json': goodLive(), 'track.json': ledger([]) } });
  const r = await verifySite(site, { secrets: [KEY], now: NOWISH });
  assert.deepEqual(r.errors, []);
  assert.equal(r.leagues, 1);
  assert.equal(r.warnings.length, 2); // nba and mlb have no data yet: a warning, not a failure
});

test('verifySite: a failed league with its last good files still publishes, with a warning', async () => {
  const site = await makeSite({ meta: metaOk({ nfl: { ok: false, error: 'ESPN down', games: 1 } }), files: { 'nfl.json': goodHistory(), 'nfl-live.json': goodLive(), 'track.json': ledger([]) } });
  const r = await verifySite(site, { secrets: [], now: NOWISH });
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /update failed \(ESPN down\); publishing its last good data/.test(w)));
});

test('verifySite: refuses an empty site, a league whose files are gone, a broken file, a missing track record, a leaked key', async () => {
  let r = await verifySite(await makeSite({}), { secrets: [], now: NOWISH });
  assert.ok(r.errors.some((e) => /meta.json is missing/.test(e)) && r.errors.some((e) => /no league has usable data/.test(e)));
  // The page would offer NFL (meta lists games) but its file was lost on a cache miss.
  r = await verifySite(await makeSite({ meta: metaOk({ nfl: { ok: false, games: 211 }, nba: { ok: true, games: 1 } }), files: { 'nba.json': { ...goodHistory(), league: 'nba' }, 'nba-live.json': goodLive(), 'track.json': ledger([]) } }), { secrets: [], now: NOWISH });
  assert.ok(r.errors.some((e) => /nfl.json is missing/.test(e)));
  r = await verifySite(await makeSite({ meta: metaOk({ nfl: { ok: true, games: 1 } }), files: { 'nfl.json': '{"games":[', 'nfl-live.json': goodLive(), 'track.json': ledger([]) } }), { secrets: [], now: NOWISH });
  assert.ok(r.errors.some((e) => /nfl.json is missing or unreadable/.test(e)));
  r = await verifySite(await makeSite({ meta: metaOk({ nfl: { ok: true, games: 1 } }), files: { 'nfl.json': goodHistory(), 'nfl-live.json': goodLive() } }), { secrets: [], now: NOWISH });
  assert.ok(r.errors.some((e) => /track.json is missing/.test(e)));
  const leaky = { ...goodLive(), lines: { lines: [], dfs: [], oddsApi: { note: `Odds API error: 404 https://api.the-odds-api.com/v4/x?apiKey=${KEY}` } } };
  r = await verifySite(await makeSite({ meta: metaOk({ nfl: { ok: true, games: 1 } }), files: { 'nfl.json': goodHistory(), 'nfl-live.json': leaky, 'track.json': ledger([]) } }), { secrets: [KEY], now: NOWISH });
  assert.ok(r.errors.some((e) => /nfl-live.json contains a secret value: refusing to publish/.test(e)));
  r = await verifySite(await makeSite({ meta: metaOk({ nfl: { ok: true, games: 1 } }), files: { 'nfl.json': goodHistory(), 'nfl-live.json': leaky, 'track.json': ledger([]) } }), { secrets: [], now: NOWISH });
  assert.ok(r.errors.some((e) => /an API key in a URL/.test(e))); // caught even when the checker is not told the key
});

// ---------------------------------------------------------------------------
// Participation lists reach the history file (recent games only)
// ---------------------------------------------------------------------------
test('buildHistory: recent NFL games carry who played without a stat and who sat; old games do not', () => {
  const now = at('2026-12-21T12:00:00Z');
  const rowOf = (id) => ({ g: 'all', id, name: id, team: 'AAA', side: 1, pos: 'QB', st: 1, s: { passYds: 200 } });
  const game = (id, date, part) => ({ id, date, type: 2, home: 'AAA', away: 'BBB', hs: 1, as: 0, rows: [rowOf('Q')], part });
  const old = new Date(now - (PART_DAYS + 1) * 86400000).toISOString();
  const part = () => ({ v: 2, at: 1, teams: { AAA: { p: ['Q', 'W'], x: ['B'], s: ['Q'], u: [] }, BBB: { p: [], x: [], s: [], u: [] } } });
  const h = buildHistory('nfl', { season: { label: '2026', state: 'in-season' }, teams: { AAA: {}, BBB: {} }, now,
    games: [game('old', old, part()), game('new', '2026-12-20T18:00Z', part()), game('unknown', '2026-12-20T21:00Z', null), game('legacy', '2026-12-20T22:00Z', { zero: ['W'], dnp: ['B'] })] });
  assert.equal(h.games[0].np, undefined);
  assert.equal(h.games[0].rc, 1); // the roster was read, whatever the game's age
  assert.deepEqual(h.games[1].np, { z: ['W'], x: ['B'] });
  assert.equal(h.games[2].np, undefined); // roster unavailable: the grader will say "not confirmed"
  assert.equal(h.games[2].rc, undefined);
  assert.equal(h.games[3].rc, undefined); // the older record shape counted not-dressed players as played: not trusted
  assert.deepEqual(h.participation.unknown, ['unknown', 'legacy']);
});
