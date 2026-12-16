import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { prefersReducedMotion } from "../reveal";
import { LINEUP_TIMING } from "../../shared/revealtiming";

export type BoardCard = {
  key: string;
  /** Made the running order, so it stays when the rest leave. */
  finalist: boolean;
  /** Its share of the vote, which sets its width while the rankings are up. */
  share: number;
  node: ReactNode;
};

/** Added to every share, so a card with no votes can still be read. */
const BASE_WEIGHT = 10;
const GAP = "12px";

/** Where each of `weights` sits, filling rows of at most `perRow` cards. */
function place(weights: number[], perRow: number): { style: CSSProperties; row: number }[] {
  const rows = Math.max(1, Math.ceil(weights.length / perRow));
  const size = Math.ceil(weights.length / rows);
  return weights.map((weight, i) => {
    const row = Math.floor(i / size);
    const mates = weights.slice(row * size, (row + 1) * size);
    const total = mates.reduce((a, b) => a + b, 0);
    const col = i - row * size;
    const before = mates.slice(0, col).reduce((a, b) => a + b, 0);
    const free = `(100% - ${mates.length - 1} * ${GAP})`;
    return {
      row,
      style: {
        left: `calc(${free} * ${before / total} + ${col} * ${GAP})`,
        width: `calc(${free} * ${weight / total})`,
      },
    };
  });
}

/**
 * The closed vote's cards, strongest first. They hold as ranked, then everything
 * that missed the running order slides off to the right and the finalists even
 * out into the space.
 *
 * Positioned rather than flexed so that both moves can be transitions on the
 * same nodes: nothing is unmounted, so nothing jumps.
 */
export function ClosedBoard({ cards }: { cards: BoardCard[] }) {
  const [reduced] = useState(prefersReducedMotion);
  const [cleared, setCleared] = useState(reduced);
  useEffect(() => {
    if (reduced) return;
    const t = setTimeout(() => setCleared(true), LINEUP_TIMING.RANKINGS);
    return () => clearTimeout(t);
  }, [reduced]);

  const ranked = place(cards.map((c) => c.share + BASE_WEIGHT), 6);
  const finalists = cards.filter((c) => c.finalist);
  const evened = place(finalists.map(() => 1), 5);
  const rankedRows = (ranked.at(-1)?.row ?? 0) + 1;
  const evenedRows = (evened.at(-1)?.row ?? 0) + 1;
  // Constant through both layouts, so the countdown card below never moves.
  const rows = Math.max(rankedRows, evenedRows);

  return (
    <div className="closed-board" style={{ "--rows": rows } as CSSProperties}>
      {cards.map((card, i) => {
        const settled = cleared && card.finalist;
        const at = settled ? evened[finalists.indexOf(card)]! : ranked[i]!;
        // A layout with fewer rows than the box sits in the middle of it.
        const used = settled ? evenedRows : rankedRows;
        return (
          <div
            key={card.key}
            className={
              "closed-board__slot" +
              (cleared && !card.finalist ? " closed-board__slot--gone" : "")
            }
            style={{ ...at.style, "--row": at.row + (rows - used) / 2 } as CSSProperties}
          >
            {card.node}
          </div>
        );
      })}
    </div>
  );
}
