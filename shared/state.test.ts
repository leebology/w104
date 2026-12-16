import { describe, expect, it, test } from "vitest";
import { DEFAULT_DURATION_SEC, DEFAULT_ROUND_COUNT } from "./categories";
import { DEFAULT_MODE } from "./gamemodes";
import { REVEAL_TIMING } from "./revealtiming";
import { countdownScreen, createRoom, currentRound, matchComplete, preRoundPhase, toRoomState } from "./state";
import type { Room } from "./state";

/** A room with every server-only field non-empty, so stripping is observable. */
function fullRoom(): Room {
  return {
    ...createRoom("PLUM", 1000),
    hostId: "host",
    players: [{
      id: "p0", name: "P0", emoji: "🐙",
      ready: true, connected: true, teamId: null,
    }],
    phase: { name: "playing", endsAt: 31_000 },
    category: "Bands",
    settings: {
      mode: DEFAULT_MODE, roundCount: 3, durationSec: 45, teamCount: 0, categorySource: "stock",
    },
    history: [],
    lastActivityAt: 2000,
    entries: { p0: [{ text: "Adele", at: 1500, by: "p0" }] },
    kicked: ["p1"],
  };
}

describe("toRoomState", () => {
  /**
   * The exact key set, not a spot check: this is the privacy boundary, and a
   * field added to Room later must fail here rather than quietly ride along in
   * every broadcast.
   */
  test("publishes exactly the public keys", () => {
    const state = toRoomState(fullRoom(), 9000);
    expect(Object.keys(state).sort()).toEqual([
      // Withheld until `authorsRevealed` flips — see `toRoomState`'s pool
      // mapping — but the flag itself is not a secret.
      "authorsRevealed",
      // This match's eight, which both voting grids render. No more secret
      // than the tally beside it.
      "ballot",
      "category",
      "code",
      "configuring",
      // Public — it drives the writing state on the TV and says nothing
      // about the text; the text itself (`drafts`) stays server-only.
      "cursors",
      "history",
      "hostId",
      // The running order. Every countdown names the next round from it.
      "lineup",
      // Public on purpose: every screen showing the round timer has to know it
      // is held, or it counts down to a deadline the server stopped
      // maintaining and sits on 0:00. It leaks nothing — the pause is already
      // visible as a timer that is not moving.
      "paused",
      "phase",
      "players",
      // Public with authorship nulled until `authorsRevealed` — see
      // `toRoomState`'s `publicPool` mapping.
      "pool",
      // Public on purpose as well: the phones build the reveal's schedule from
      // this too, and a cadence the TV kept to itself would be a room watching
      // two different reveals.
      "revealLineMs",
      "serverTime",
      "settings",
      // Derived from `drafts`/`cursors` at the boundary — see the "creating
      // phase's privacy boundary" tests below.
      "slotStates",
      "teams",
      // Public on purpose too, and for the same shape of reason: a debug view
      // refresh has to remount the screen on every phone, not only on the TV.
      "viewNonce",
      "votes",
    ]);
  });

  test("strips the server-only fields", () => {
    const state = toRoomState(fullRoom(), 9000);
    expect(state).not.toHaveProperty("entries");
    expect(state).not.toHaveProperty("lastActivityAt");
    expect(state).not.toHaveProperty("kicked");
    expect(state).not.toHaveProperty("drafts");
    expect(state).not.toHaveProperty("deal");
  });

  test("preserves the public fields and stamps the server clock", () => {
    const room = fullRoom();
    const state = toRoomState(room, 9000);
    expect(state).toEqual({
      code: "PLUM",
      hostId: "host",
      players: room.players,
      phase: { name: "playing", endsAt: 31_000 },
      category: "Bands",
      settings: {
        mode: DEFAULT_MODE, roundCount: 3, durationSec: 45, teamCount: 0, categorySource: "stock",
      },
      history: [],
      votes: {},
      ballot: [],
      lineup: [],
      teams: [],
      configuring: false,
      paused: null,
      viewNonce: 0,
      revealLineMs: REVEAL_TIMING.LINE_INTERVAL,
      cursors: {},
      pool: null,
      authorsRevealed: false,
      slotStates: {},
      serverTime: 9000,
    });
  });

  test("leaves the room it was given untouched", () => {
    const room = fullRoom();
    toRoomState(room, 9000);
    expect(room.entries.p0).toHaveLength(1);
    expect(room.kicked).toEqual(["p1"]);
  });

  test("votes are broadcast — the TV renders the tally for the whole room", () => {
    const room = { ...createRoom("PLUM", 1000), votes: { p0: { song: 2 } } };
    expect(toRoomState(room, 1000).votes).toEqual({ p0: { song: 2 } });
  });
});

describe("createRoom", () => {
  test("starts with nobody kicked", () => {
    expect(createRoom("PLUM", 1000).kicked).toEqual([]);
  });

  test("starts on the default settings with no rounds played", () => {
    const room = createRoom("PLUM", 1000);
    // Read from the constants rather than written out: this pins that a fresh
    // room starts on the *declared* defaults, which is the invariant. What
    // those numbers should be is `shared/categories.ts`'s business.
    expect(room.settings).toEqual({
      mode: DEFAULT_MODE,
      roundCount: DEFAULT_ROUND_COUNT,
      durationSec: DEFAULT_DURATION_SEC,
      teamCount: 0,
      categorySource: "stock",
    });
    expect(room.history).toEqual([]);
  });
});

describe("derived match helpers", () => {
  const view = (rounds: number, played: number) => ({
    settings: {
      mode: DEFAULT_MODE, roundCount: rounds, durationSec: 30, teamCount: 0,
      categorySource: "stock" as const,
    },
    history: Array.from({ length: played }, () => ({ category: "woman", places: {} })),
  });

  test("the current round is one past the rounds already banked", () => {
    expect(currentRound(view(3, 0))).toBe(1);
    expect(currentRound(view(3, 2))).toBe(3);
  });

  test("a match completes once history holds every round", () => {
    expect(matchComplete(view(3, 2))).toBe(false);
    expect(matchComplete(view(3, 3))).toBe(true);
    expect(matchComplete(view(1, 1))).toBe(true);
  });

  test("the pre-round phase is the lobby only before the first round", () => {
    expect(preRoundPhase(view(3, 0))).toBe("lobby");
    expect(preRoundPhase(view(3, 1))).toBe("standings");
  });

  test("countdownScreen tells the two round-one countdowns apart", () => {
    const base = createRoom("PLUM", 1000);
    expect(countdownScreen({
      ...base, phase: { name: "countdown", endsAt: 2000, to: "voting" },
    })).toBe("lobby");
    expect(countdownScreen({
      ...base, phase: { name: "countdown", endsAt: 2000, to: "playing" },
    })).toBe("voting");
    expect(countdownScreen({
      ...base,
      phase: { name: "countdown", endsAt: 2000, to: "playing" },
      history: [{ category: "song", places: {} }],
    })).toBe("standings");
  });
});

describe("the creating phase's privacy boundary", () => {
  it("strips drafts and the deal, and derives slot states in their place", () => {
    const room = createRoom("JADE", 0);
    room.players = [
      { id: "p0", name: "A", emoji: "🐝", ready: false, connected: true, teamId: null },
      { id: "p1", name: "B", emoji: "🦊", ready: false, connected: true, teamId: null },
    ];
    room.settings = { ...room.settings, categorySource: "custom" };
    room.phase = { name: "creating", endsAt: 1000 };
    room.drafts = { p0: ["smells", ""], p1: ["", ""] };
    room.cursors = { p0: 1, p1: 0 };
    room.deal = { p0: [{ cardIds: ["c1", "c2", "c3"] }] };

    const state = toRoomState(room, 0);
    expect("drafts" in state).toBe(false);
    expect("deal" in state).toBe(false);
    // Nothing anywhere in the payload may contain what somebody typed.
    expect(JSON.stringify(state)).not.toContain("smells");
    expect(state.slotStates.p0).toEqual(["done", "writing"]);
    expect(state.slotStates.p1).toEqual(["writing", "empty"]);
  });

  it("carries no slot states outside the creating phase", () => {
    const room = createRoom("JADE", 0);
    room.drafts = { p0: ["secret"] };
    expect(toRoomState(room, 0).slotStates).toEqual({});
  });
});

describe("the pool's authorship boundary", () => {
  // Task 6 covers `publicPool` nulling authorship in isolation, and covers
  // `toRoomState` stripping `drafts`/`deal` from a room whose `pool` is null.
  // Neither exercises the two together: a real pool, with real author ids,
  // carried through `toRoomState`. This is the gap — a leaked author id plus
  // the public vote tally is enough to deduce who voted for what.
  it("nulls every card's authorId until authorsRevealed, even with a real pool", () => {
    const room = createRoom("JADE", 0);
    room.players = [
      { id: "p0", name: "A", emoji: "🐝", ready: false, connected: true, teamId: null },
      { id: "p1", name: "B", emoji: "🦊", ready: false, connected: true, teamId: null },
    ];
    room.settings = { ...room.settings, categorySource: "custom" };
    room.phase = { name: "voting", endsAt: 1000 };
    room.pool = [
      { id: "c0", text: "smells", authorId: "p0", slot: 0 },
      { id: "c1", text: "noises", authorId: "p1", slot: 0 },
    ];
    room.deal = { p0: [{ cardIds: ["c0", "c1"] }] };
    room.authorsRevealed = false;

    const state = toRoomState(room, 0);
    expect(state.pool!.map((c) => c.authorId)).toEqual([null, null]);

    // Revealed only once the flag flips — the reveal this feature exists for.
    room.authorsRevealed = true;
    const revealed = toRoomState(room, 0);
    expect(revealed.pool!.map((c) => c.authorId).sort()).toEqual(["p0", "p1"]);
  });
});
