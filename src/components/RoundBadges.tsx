import { ordinal } from "../ordinal";
import type { LineupSlot } from "../../shared/voting";

/* The closed board holds still, then reflows at 3s; the badges land after it,
   one round at a time, and have to be done well inside the countdown. */
const FIRST_BADGE_MS = 3600;

const badgeStep = (rounds: number) => Math.min(700, 2400 / Math.max(1, rounds));

const badgeDelay = (round: number, rounds: number) =>
  FIRST_BADGE_MS + round * badgeStep(rounds);

/** When the last badge has landed, so the card can name round one without
    giving the order away ahead of the animation. */
export const lineupRevealedMs = (rounds: number) => badgeDelay(rounds, rounds);

/**
 * The rounds a vote card earned: "1ST ROUND" and so on. More than one only
 * when a custom pool is shorter than the match.
 */
export function RoundBadges({ lineup, pick }: { lineup: LineupSlot[]; pick: string }) {
  return (
    <span className="round-badges">
      {lineup.map((slot, i) =>
        slot.pick === pick ? (
          <span
            key={i}
            className="round-badge"
            style={{ animationDelay: `${badgeDelay(i, lineup.length)}ms` }}
          >
            {ordinal(i + 1)} round
          </span>
        ) : null,
      )}
    </span>
  );
}
