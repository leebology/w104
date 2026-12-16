import { ordinal } from "../ordinal";
import { LINEUP_TIMING } from "../../shared/revealtiming";
import type { LineupSlot } from "../../shared/voting";

const FIRST_BADGE_MS = LINEUP_TIMING.RANKINGS + LINEUP_TIMING.CLEAR;
const FIRST_LIT_MS = FIRST_BADGE_MS + LINEUP_TIMING.BADGES;

/**
 * The rounds a vote card earned: "1ST ROUND" and so on. More than one only
 * when a custom pool is shorter than the match. They pop in round order, then
 * the first round's alone lights up.
 */
export function RoundBadges({ lineup, pick }: { lineup: LineupSlot[]; pick: string }) {
  const step = LINEUP_TIMING.BADGES / Math.max(1, lineup.length);
  return (
    <span className="round-badges">
      {lineup.map((slot, i) =>
        slot.pick === pick ? (
          <span
            key={i}
            className={i === 0 ? "round-badge round-badge--first" : "round-badge"}
            // One delay per animation: the pop, then the first one's light.
            style={{ animationDelay: `${FIRST_BADGE_MS + i * step}ms, ${FIRST_LIT_MS}ms` }}
          >
            {ordinal(i + 1)} round
          </span>
        ) : null,
      )}
    </span>
  );
}
