import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../site/lib/entry.js';

const leg = (id, team, o = {}) => ({ playerId: String(id), player: `P${id}`, team, opp: 'OPP', gameId: `g-${team}`, marketKey: 'recYds', market: 'Receiving Yards', line: 40.5, side: 'over', pos: 'WR', ...o });

test('addLeg: one leg per player, six at most', () => {
  let legs = [];
  for (let i = 1; i <= 6; i++) legs = T.addLeg(legs, leg(i, `T${i}`)).legs;
  assert.equal(legs.length, 6);
  const full = T.addLeg(legs, leg(7, 'T7'));
  assert.ok(full.error); assert.equal(full.legs.length, 6);
  const swap = T.addLeg(legs, leg(3, 'T3', { marketKey: 'rec', line: 4.5 }));
  assert.equal(swap.replaced, true); assert.equal(swap.error, null);
  assert.equal(swap.legs.length, 6); assert.equal(swap.legs[2].marketKey, 'rec');
});

test('entryProblems: size, different players, at least two teams', () => {
  assert.deepEqual(T.entryProblems([1, 2, 3, 4, 5, 6].map((i) => leg(i, `T${i}`))), []);
  assert.equal(T.entryProblems([leg(1, 'A'), leg(2, 'B')]).length, 1); // only "add 4 more"
  const oneTeam = T.entryProblems([1, 2, 3, 4, 5, 6].map((i) => leg(i, 'A')));
  assert.equal(oneTeam.length, 1); assert.match(oneTeam[0], /one team/);
  const dup = T.entryProblems([leg(1, 'A'), leg(1, 'A'), leg(2, 'B'), leg(3, 'C'), leg(4, 'D'), leg(5, 'E')]);
  assert.ok(dup.some((x) => /twice/.test(x)));
});

test('correlationNotes: same game, teammates same side, quarterback stacks', () => {
  assert.deepEqual(T.correlationNotes([leg(1, 'A'), leg(2, 'B')]), []);
  const same = T.correlationNotes([leg(1, 'A', { gameId: 'g1' }), leg(2, 'B', { gameId: 'g1' })]);
  assert.deepEqual(same.map((n) => n.kind), ['game']);
  const mates = T.correlationNotes([leg(1, 'A'), leg(2, 'A')]);
  assert.deepEqual(mates.map((n) => n.kind), ['game', 'team']);
  const opposite = T.correlationNotes([leg(1, 'A'), leg(2, 'A', { side: 'under' })]);
  assert.deepEqual(opposite.map((n) => n.kind), ['game']);
  const qb = leg(9, 'A', { pos: 'QB', marketKey: 'passYds' });
  assert.deepEqual(T.correlationNotes([qb, leg(2, 'A')]).map((n) => n.kind), ['game', 'stack']); // not also a generic teammates note
  assert.ok(T.correlationNotes([qb, leg(2, 'A', { side: 'under' })]).some((n) => n.kind === 'against'));
  // A quarterback's rushing line is not a passing stack.
  assert.ok(!T.correlationNotes([leg(9, 'A', { pos: 'QB', marketKey: 'rushYds' }), leg(2, 'A', { side: 'under' })]).some((n) => n.kind === 'stack' || n.kind === 'against'));
});

test('exportEntries: the picks/ file shape', () => {
  const doc = T.exportEntries([{ name: 'A', legs: [leg(1, 'A', { seasonHit: '10/13 over', l5Hit: '4/5 over', reasons: ['r1'] })] }, { name: 'B', legs: [] }], { slate: 'NFL test', source: 'x', note: 'n', created: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(Object.keys(doc), ['created', 'slate', 'source', 'note', 'entries']);
  assert.equal(doc.entries.length, 1);
  assert.deepEqual(Object.keys(doc.entries[0]), ['name', 'theme', 'risk', 'legs']);
  assert.deepEqual(Object.keys(doc.entries[0].legs[0]), ['player', 'playerId', 'team', 'opp', 'gameId', 'marketKey', 'market', 'line', 'side', 'seasonHit', 'l5Hit', 'reasons', 'confidence']);
  const md = T.entriesMarkdown(doc);
  assert.match(md, /## Entry A/); assert.match(md, /\| 1 \| P1 \| A \| OPP \| Receiving Yards \| 40.5 \| OVER \| 10\/13 \| 4\/5 \|/);
});
