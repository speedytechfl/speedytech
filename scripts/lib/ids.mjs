// Stable identifiers for the prediction ledger and the research archive.
// All are deterministic hashes of what they name, so a re-run produces the same id and
// nothing is ever counted twice.
//
//   event-market  em_…  one player, one stat, one game              (league, game, player, market)
//   offer         of_…  one platform's line on that event-market    (event-market, platform, line)
//   prediction    pr_…  the frozen first record of an offer         (offer, hour it was first recorded)
//   snapshot      sn_…  one later observation of a prediction       (prediction, time, what it showed)
//
// The same player-market hung by a sportsbook and four apps is ONE event-market with five
// offers: statistics count the event-market once (see firstPredictions in archive.mjs).
import { createHash } from 'node:crypto';

const h = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** The hour a record was first written, UTC: "2026-12-20T18". Re-runs inside the hour give the same id. */
export const timeBucket = (iso) => new Date(iso).toISOString().slice(0, 13);

export const eventMarketId = ({ league, gameId, playerId, marketKey }) => `em_${h(`${league}|${gameId}|${playerId}|${marketKey}`)}`;
export const offerId = (em, platform, line) => `of_${h(`${em}|${platform ?? 'unknown'}|${line}`)}`;
export const predictionId = (offer, recordedAt) => `pr_${h(`${offer}|${timeBucket(recordedAt)}`)}`;
export const snapshotId = (prediction, at, body = '') => `sn_${h(`${prediction}|${at}|${body}`)}`;

/** The prediction id of a ledger row (league, game, player, market, platform, line, record hour). */
export function playPredictionId(p) {
  const em = eventMarketId(p);
  return predictionId(offerId(em, p.platform ?? p.book ?? null, p.line), p.recordedAt);
}
