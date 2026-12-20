// Pick'em entry builder rules. Pure functions, no DOM, no dependencies.
// A leg: { playerId, player, team, opp, gameId, marketKey, market, line, side, pos }

export const ENTRY_SIZE = 6;
export const MIN_TEAMS = 2;
const PASS_CATCH = new Set(['recYds', 'rec', 'targets', 'recLong', 'recTD', 'anyTD', 'rushRecYds']);
const QB_PASS = new Set(['passYds', 'passTD', 'passCmp', 'passAtt', 'passRushYds']);

/**
 * Add a leg. One leg per player: a second prop for the same player replaces the first.
 * Returns { legs, error } - error is set (and legs unchanged) when the entry is full.
 */
export function addLeg(legs, leg, size = ENTRY_SIZE) {
  const i = legs.findIndex((l) => l.playerId === leg.playerId);
  if (i >= 0) { const next = legs.slice(); next[i] = leg; return { legs: next, replaced: true, error: null }; }
  if (legs.length >= size) return { legs, replaced: false, error: `An entry holds ${size} players. Remove one first.` };
  return { legs: [...legs, leg], replaced: false, error: null };
}

/** What still stops this entry from being placed. Empty list = ready. */
export function entryProblems(legs, size = ENTRY_SIZE, minTeams = MIN_TEAMS) {
  const out = [];
  const players = new Set(legs.map((l) => l.playerId));
  if (players.size !== legs.length) out.push('The same player is in the entry twice.');
  if (legs.length < size) out.push(`${legs.length} of ${size} picks chosen — add ${size - legs.length} more.`);
  if (legs.length > size) out.push(`Too many picks: ${legs.length}, the entry holds ${size}.`);
  const teams = new Set(legs.map((l) => l.team));
  if (legs.length >= 2 && teams.size < minTeams) out.push(`All picks are from one team. Pick'em apps need players from at least ${minTeams} teams.`);
  return out;
}

/**
 * Picks that tend to win or lose together. Pick'em payouts assume independent legs, so
 * these are worth knowing: correlated legs make the entry swingier, opposed legs fight each other.
 */
export function correlationNotes(legs) {
  const notes = [];
  const byGame = new Map();
  for (const l of legs) { if (!l.gameId) continue; if (!byGame.has(l.gameId)) byGame.set(l.gameId, []); byGame.get(l.gameId).push(l); }
  for (const g of byGame.values()) {
    if (g.length < 2) continue;
    const teams = [...new Set(g.map((l) => l.team))];
    notes.push({ kind: 'game', text: `${g.length} picks ride on the same game (${teams.join(' / ')}): ${g.map((l) => l.player).join(', ')}. One odd game script moves all of them.` });
    for (const t of teams) {
      const mine = g.filter((l) => l.team === t);
      for (const side of ['over', 'under']) {
        const same = mine.filter((l) => l.side === side);
        // A quarterback and his own receiver get the more specific note below instead.
        const stack = same.length === 2 && same.some((l) => l.pos === 'QB' && QB_PASS.has(l.marketKey)) && same.some((l) => l.pos !== 'QB' && PASS_CATCH.has(l.marketKey));
        if (same.length >= 2 && !stack) notes.push({ kind: 'team', text: `${same.map((l) => l.player).join(' and ')} are ${t} teammates both on the ${side}: they tend to hit or miss together.` });
      }
      for (const q of mine.filter((l) => l.pos === 'QB' && QB_PASS.has(l.marketKey))) {
        for (const r of mine.filter((l) => l.playerId !== q.playerId && PASS_CATCH.has(l.marketKey))) {
          if (q.side === r.side) notes.push({ kind: 'stack', text: `${q.player} ${q.side} + his receiver ${r.player} ${r.side}: a linked pair — ${r.player}'s catches are ${q.player}'s passing numbers.` });
          else notes.push({ kind: 'against', text: `${q.player} ${q.side} but his receiver ${r.player} ${r.side}: these two picks pull against each other.` });
        }
      }
    }
  }
  return notes;
}

/** The export shape used by the picks/ files. */
export function exportEntries(entries, { slate = '', source = '', note = '', created = new Date().toISOString() } = {}) {
  return {
    created, slate, source, note,
    entries: entries.filter((e) => e.legs.length).map((e) => ({
      name: e.name, theme: e.theme || '', risk: correlationNotes(e.legs).map((n) => n.text).join(' '),
      legs: e.legs.map((l) => ({ player: l.player, playerId: l.playerId, team: l.team, opp: l.opp, gameId: l.gameId, marketKey: l.marketKey, market: l.market, line: l.line, side: l.side, seasonHit: l.seasonHit, l5Hit: l.l5Hit, reasons: l.reasons || [], confidence: l.confidence ?? null })),
    })),
  };
}

export function entriesMarkdown(doc) {
  const out = [`# ${doc.slate || 'Entries'}`, '', `Created ${doc.created}. ${doc.note}`.trim(), ''];
  for (const e of doc.entries) {
    out.push(`## Entry ${e.name}`, '');
    if (e.theme) out.push(e.theme, '');
    out.push('| # | Player | Team | Opp | Stat | Line | Side | Season over | L5 over |', '|---|---|---|---|---|---|---|---|---|');
    e.legs.forEach((l, i) => out.push(`| ${i + 1} | ${l.player} | ${l.team} | ${l.opp || ''} | ${l.market} | ${l.line} | ${l.side.toUpperCase()} | ${String(l.seasonHit || '').replace(' over', '')} | ${String(l.l5Hit || '').replace(' over', '')} |`));
    out.push('');
    e.legs.forEach((l, i) => out.push(`${i + 1}. **${l.player} ${l.side.toUpperCase()} ${l.line} ${l.market}.** ${(l.reasons || []).join(' ')}`.trim()));
    if (e.risk) out.push('', `**Linked picks:** ${e.risk}`);
    out.push('');
  }
  return out.join('\n');
}
