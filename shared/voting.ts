import { RANDOM_CATEGORY } from "./categories";
import { seededRng } from "./rng";
import type { MatchSettings, PlayerId, RoundSummary } from "./state";

/**
 * Every player's votes. Counts, not a set: stacking several votes on one
 * category to push its odds is the whole strategic move. A nested Record
 * rather than a Map because Durable Object storage serializes as JSON and a
 * Map comes back empty.
 */
export type VoteMap = Record<PlayerId, Record<string, number>>;

/**
 * How many votes each player gets. One less than the round count, floored at
 * one — a single-round match still has a category to choose.
 */
export function voteBudget(settings: Pick<MatchSettings, "roundCount">): number {
  return Math.max(1, settings.roundCount - 1);
}

/** How many of their budget this player has spent. */
export function votesSpent(row: Record<string, number> | undefined): number {
  if (!row) return 0;
  let total = 0;
  for (const n of Object.values(row)) total += n;
  return total;
}

/** Total votes per category across every player. Zero-count keys are dropped. */
export function tallyVotes(votes: VoteMap): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of Object.values(votes)) {
    for (const [category, n] of Object.entries(row)) {
      if (n > 0) out[category] = (out[category] ?? 0) + n;
    }
  }
  return out;
}

/**
 * Integer percentages that sum to exactly 100, by largest remainder. Used by
 * the closed host screen, where three numbers that read 33/33/33 would be a
 * visible bug.
 *
 * Remainder ties break by pool order so the same votes always produce the same
 * screen. Without it the result would still be stable across renders (`sort`
 * has been stable since ES2019), but it would depend on insertion order —
 * i.e. on who voted first — rather than being a fixed property of the votes.
 */
export function voteShares(
  votes: VoteMap,
  /**
   * Remainder tie-break order — this match's votable ballot, or the custom
   * pool's own card ids. Required rather than defaulted now that the ballot is
   * per-match: a default would have been a *different* room's ballot, which
   * gives every category on this one an index of -1 and floats them all to the
   * front of every tie.
   */
  order: readonly string[],
): Record<string, number> {
  return sharesOf(tallyVotes(votes), order);
}

/**
 * `voteShares` over a tally that has already been taken.
 *
 * Split out because the custom pool needs percentages keyed by a card's *text*
 * rather than by its id — two cards reading "smells" are one thing to the draw
 * (see `mergeBoard`), so they are one entry — and that tally cannot be
 * expressed as a `VoteMap`. The largest-remainder arithmetic is the part that
 * must not be written twice: two roundings of the same votes that disagree by a
 * point would put the TV and the phones on different numbers.
 */
export function sharesOf(
  totals: Record<string, number>,
  order: readonly string[],
): Record<string, number> {
  const entries = Object.entries(totals);
  const sum = entries.reduce((a, [, n]) => a + n, 0);
  if (sum === 0) return {};

  const exact = entries.map(([category, n]) => ({
    category,
    value: (n * 100) / sum,
    order: order.indexOf(category),
  }));

  const out: Record<string, number> = {};
  let assigned = 0;
  for (const e of exact) {
    out[e.category] = Math.floor(e.value);
    assigned += out[e.category];
  }

  const byRemainder = [...exact].sort((a, b) => {
    const diff = (b.value % 1) - (a.value % 1);
    return diff !== 0 ? diff : a.order - b.order;
  });
  for (let i = 0; assigned < 100; i++, assigned++) {
    out[byRemainder[i % byRemainder.length].category] += 1;
  }
  return out;
}

/**
 * Categories already played this match. Derived from history, never stored —
 * same reasoning as `currentRound`: history only grows, and only at
 * `showStandings`, so a stored copy would be a second truth that could drift.
 *
 * Because the draw happens at the whistle and the previous round is banked
 * before then, this list is always complete at the moment it is read.
 */
export function spentCategories(view: { history: readonly RoundSummary[] }): string[] {
  return view.history.map((h) => h.category);
}

/** One round of the match, as decided when voting closed. */
export type LineupSlot = {
  /** The voting option that earned the round: what its badge sits on. */
  pick: string;
  /** What is actually played. Differs from `pick` only for `RANDOM_CATEGORY`. */
  category: string;
};

/**
 * The match's running order. The `rounds` most-voted options are played,
 * **least popular of them first**, so the room's favourite is the last round.
 *
 * Ties, and the options nobody voted for that fill a short list, are ordered at
 * random from `roll`, which the caller supplies so this and `reduce` stay
 * pure.
 *
 * `RANDOM_CATEGORY` competes like any other option; the round it wins is played
 * on an option that did not otherwise make the list.
 */
export function buildLineup({
  options, totals, rounds, spent = [], roll,
}: {
  /** Everything that could be voted for, without duplicates. */
  options: readonly string[];
  /** Votes per option. */
  totals: Record<string, number>;
  /** How many rounds to fill. */
  rounds: number;
  /** Categories already played, which are not played again. */
  spent?: readonly string[];
  /** Uniform [0,1). */
  roll: number;
}): LineupSlot[] {
  const rng = seededRng(`lineup:${roll}`);
  const isSpent = new Set(spent);
  const unplayed = options.filter((o) => !isSpent.has(o));
  // Everything played is a guard rather than a case: the ballot and the pool
  // are both sized to cover the match.
  const available = unplayed.length > 0 ? unplayed : [...options];
  if (available.length === 0 || rounds <= 0) return [];

  // Shuffle, then a stable sort: equal votes keep their shuffled order.
  const ranked = [...available];
  for (let i = ranked.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [ranked[i], ranked[j]] = [ranked[j]!, ranked[i]!];
  }
  ranked.sort((a, b) => (totals[b] ?? 0) - (totals[a] ?? 0));

  const top = ranked.slice(0, rounds);
  // A custom room of one or two can write fewer distinct texts than it plays
  // rounds, so the list goes round again.
  const distinct = top.length;
  while (top.length < rounds) top.push(top[top.length % distinct]!);

  const real = available.filter((o) => o !== RANDOM_CATEGORY);
  const unlisted = real.filter((o) => !top.includes(o));
  const substitutes = unlisted.length > 0 ? unlisted : real;

  return top.reverse().map((pick) => ({
    pick,
    category:
      pick === RANDOM_CATEGORY && substitutes.length > 0
        ? substitutes[Math.floor(rng() * substitutes.length)]!
        : pick,
  }));
}
