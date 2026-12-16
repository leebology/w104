import { scoreRound, normalize } from "./scoring";
import type { Results } from "./scoring";
import { clampLineMs, rowKey, withSelfStrikes } from "./reveal";
import { LINEUP_REVEAL_MS } from "./revealtiming";
import { NO_SELF_MARKS, toggleMark } from "./selfstrike";
import { placeRound } from "./standings";
import { matchComplete, preRoundPhase, upNextCategory } from "./state";
import type { Entry, MatchSettings, Player, PlayerId, Room, RoundSummary } from "./state";
import { BALLOT_SIZE, CATEGORIES, ballotOf, buildBallot, votableBallot } from "./categories";
import { avatarAvailable, avatarFor } from "./avatars";
import {
  customEnabled, isGameModeId, isNumericSpec, modeSpec, normalizeChoice, normalizeSetting,
} from "./gamemodes";
import type { CategorySource, ChoiceSettingKey, NumericSettingKey } from "./gamemodes";
import {
  WRITE_MS,
  buildDeal,
  buildPool,
  quotaOfRoom,
  seedRoll,
  writersOf,
  voteBudgetFor,
} from "./customCategories";
import { buildLineup, spentCategories, tallyVotes, voteBudget, votesSpent } from "./voting";
import type { LineupSlot } from "./voting";
import { MAX_TEAM_NAME_LEN, TEAM_COLORS, assignStragglers, balanceTeams, makeTeams, rosterOf, teamsEnabled } from "./teams";
import type { ScorerId, TeamId } from "./teams";
import { MIN_TEAM_COUNT } from "./gamemodes";
import type { ViewId } from "./views";
import { isHuman, isWaiting, readyBots, seatBots, setBotCount } from "./bots";
import { inWaitingRoom, isSeated, seatedPlayers } from "./waiting";

/**
 * How long the Get Ready card is up.
 *
 * **Set by the audio, not by the design.** The countdown plays a lead-in that
 * hands straight over to the round's music (`src/audio/countdown/`), so the
 * card has to stay up long enough for that clip to finish — a shorter phase
 * cuts the music off mid-bar. It was five seconds when nothing was playing over
 * it. **Replacing the lead clip means changing this number**, which is the one
 * piece of coupling between a file somebody drags into a folder and the server;
 * the countdown README says so at the other end.
 *
 * Rounded up from the clip rather than matched exactly: the hand-off to the
 * round's music fires off the clip's own `ended` event, so a little slack here
 * is inaudible, while too little clips the last note.
 *
 * **The card's numerals are not seconds of this.** It always counts five, and
 * the step stretches to fill whatever this is — see `shared/countdown.ts`, and
 * change nothing here to change that number.
 */
export const COUNTDOWN_MS = 7_400;
/** One voting window per match, whatever the round count. */
export const VOTING_MS = 60_000;
export const TIMESUP_MS = 3_000;
export const IDLE_REAP_MS = 15_000;
/**
 * How long a room outlives the host's socket. Tapping Back ends the game at
 * once (see `canEndGame`); this window covers only the involuntary exits — a
 * locked phone, a backgrounded tab, a wifi blip — where killing the room
 * instantly would end everyone's game over a two-second hiccup.
 */
export const HOST_GRACE_MS = 15_000;
export const MAX_ENTRY_LEN = 64;
export const MAX_ENTRIES = 200;
/**
 * The floor for a word submitted *for* a player when the round timer catches
 * them mid-type. Five is where `allowedEdits` already stops offering typo
 * tolerance — below it an entry is too short to guess at — so the flush uses
 * the line the scoring already draws. Counted on the trimmed text as typed,
 * never on the `normalize()` form: "Mr. T" is five characters and flushes.
 */
export const MIN_FLUSH_LEN = 5;
export const MIN_PLAYERS = 2;
/**
 * How many humans a room seats. Bots do not count against it — the join gate
 * filters by `isHuman`, here and at the connect gate in `party/server.ts`.
 *
 * This used to be 10, and the 10 was a *legibility* limit rather than a
 * capacity one: the host results screen lays scorers out as at most two rows
 * of five, and past ten columns the words stop being readable across a room.
 * That layout limit has not moved — `columnsFor` in `HostScoring` still
 * balances into two rows, so a thirty-player room draws fifteen columns and
 * the words on the TV get small. What moved is the decision about which of the
 * two limits the *cap* should be: a party is whoever is in the room, and
 * turning the eleventh person away is worse than a crowded board. Teams are
 * the answer to the crowding — ten teams of three read exactly as ten columns
 * always did.
 *
 * Two things are sized off this and must be re-read if it moves again: the
 * `JOIN_LIMITER` budget in `wrangler.jsonc` (this many phones plus a host can
 * share one address behind household NAT) and `LEAVE_MS` in
 * `src/scoringleave.ts` (the widest board's stagger).
 */
export const MAX_PLAYERS = 30;
/**
 * Re-exported, not re-declared: the bounds now live beside the descriptors
 * that quote them in `shared/gamemodes.ts`. Every existing import site and
 * test keeps working, and the dependency runs one way only.
 */
export {
  MAX_DURATION_SEC, MAX_ROUND_COUNT, MIN_DURATION_SEC, MIN_ROUND_COUNT,
} from "./gamemodes";

export type RoomEvent =
  | { t: "join"; playerId: PlayerId; name: string; emoji: string; now: number }
  | { t: "claimHost"; playerId: PlayerId; now: number }
  | { t: "setProfile"; playerId: PlayerId; name: string; emoji: string; now: number }
  | { t: "ready"; playerId: PlayerId; ready: boolean; now: number }
  | { t: "startGame"; playerId: PlayerId; now: number }
  | { t: "cancelStart"; playerId: PlayerId; now: number }
  | { t: "kick"; playerId: PlayerId; targetId: PlayerId; now: number }
  /**
   * A player giving up their seat, from the lobby. Everything a kick does to
   * the room, minus the ban — they walked out, so they are welcome back — and
   * it is not host-only, since it only ever acts on the sender.
   */
  | { t: "leaveRoom"; playerId: PlayerId; now: number }
  | { t: "disconnect"; playerId: PlayerId; now: number }
  | {
      t: "setSettings";
      playerId: PlayerId;
      /** Only keys the *active mode* exposes are honoured. */
      values: Partial<Record<NumericSettingKey, number>>;
      choices: Partial<Record<ChoiceSettingKey, string>>;
      now: number;
    }
  | { t: "setMode"; playerId: PlayerId; mode: string; now: number }
  | { t: "setConfiguring"; playerId: PlayerId; open: boolean; now: number }
  | { t: "showStandings"; playerId: PlayerId; now: number }
  | { t: "backToLobby"; playerId: PlayerId; now: number }
  | { t: "castVote"; playerId: PlayerId; category: string; now: number }
  | { t: "resetVotes"; playerId: PlayerId; now: number }
  | { t: "joinTeam"; playerId: PlayerId; teamId: TeamId; now: number }
  | { t: "leaveTeam"; playerId: PlayerId; now: number }
  | { t: "setTeamName"; playerId: PlayerId; teamId: TeamId; name: string; now: number }
  | { t: "setTeamNaming"; playerId: PlayerId; naming: boolean; now: number }
  /**
   * The phone publishing which slot it is on. Cheap and frequent; the only
   * thing that drives the writing state on the TV, and it carries no text.
   */
  | { t: "moveCursor"; playerId: PlayerId; slot: number; now: number }
  /**
   * Committing a category. **Committing is readying** — never on keystroke,
   * or the phase could close under a player mid-word.
   */
  | { t: "commitDraft"; playerId: PlayerId; slot: number; text: string; now: number }
  /** Taking one back. Un-readies, which tears down an in-flight close. */
  | { t: "clearDraft"; playerId: PlayerId; slot: number; now: number }
  /**
   * The host's Auto sort. `roll` is a uniform [0,1) from the caller, the same
   * arrangement the category draw uses: the deal has to be random — pressing
   * the button twice must be able to give two answers — while `reduce` stays
   * pure.
   */
  | { t: "balanceTeams"; playerId: PlayerId; roll: number; now: number }
  /**
   * Debug controls, host-only and legal only during `playing`. They exist to
   * make a round inspectable — hold it still, or cut it short — and the host
   * check lives here rather than only in the UI, because a hidden button is
   * not an authorization boundary.
   */
  | { t: "debugPause"; playerId: PlayerId; paused: boolean; now: number }
  | { t: "debugSkip"; playerId: PlayerId; now: number }
  /**
   * Host-only, legal from **every** phase: put the room on the named screen.
   * `roll` is the category draw's, for the one target that needs it. See
   * `jumpTo`.
   */
  | { t: "debugJump"; playerId: PlayerId; to: ViewId; roll: number; now: number }
  /**
   * Host-only, legal from every phase: set the placeholder-bot population to
   * exactly `count` (0..MAX_BOTS). Absolute rather than an add/remove delta so
   * a double-tapped button cannot drift the room away from what the panel is
   * showing. See `shared/bots.ts`.
   */
  | { t: "debugBots"; playerId: PlayerId; count: number; now: number }
  /**
   * Host-only, legal from every phase: set how many milliseconds the scoring
   * reveal spends per line. Room state rather than a local preference because
   * the phones run the same reveal — see `Room.revealLineMs`. Legal from every
   * phase so the slider can be set before the results screen it changes, and
   * dragged while one is running.
   */
  | { t: "debugRevealSpeed"; playerId: PlayerId; lineMs: number; now: number }
  /**
   * Host-only, `scoring` only: land every outstanding strike at once. In state
   * rather than as a client-side control because the phones are watching the
   * same reveal — a skip only the TV knew about would leave them crawling
   * through lines the room has already been shown.
   */
  | { t: "fastForward"; playerId: PlayerId; now: number }
  /**
   * Validation, `scoring` only: a word is struck out by hand, or taken back.
   *
   * A player addresses their own scorer's row and may address no other, which
   * is what the name is about. **The host may address any scorer's**, by naming
   * one in `scorerId` — they are running the room off the TV, and a wrong answer
   * everyone in the room can see is exactly the case the whole mechanic exists
   * for. `scorerId` is honoured for the host alone; from anyone else it is
   * ignored and the sender's own list is used. An index past the end or a word
   * the round already struck is ignored either way. See shared/selfstrike.ts.
   */
  | {
      t: "selfStrike";
      playerId: PlayerId;
      /** Host only; ignored from a player, who always marks their own list. */
      scorerId?: ScorerId;
      index: number;
      struck: boolean;
      now: number;
    }
  /**
   * `roll` is a uniform [0,1) supplied by the caller. Randomness is injected
   * at the edge so `reduce` stays a pure function and the draw is testable
   * against fixed rolls rather than a stubbed global.
   */
  | { t: "tick"; now: number; roll: number };

const mapPlayer = (
  players: Player[],
  id: PlayerId,
  fn: (p: Player) => Player,
): Player[] => players.map((p) => (p.id === id ? fn(p) : p));

/**
 * This room's quota, derived from the live room. Never stored.
 *
 * **Seated players only, and that is load-bearing rather than tidy.** The quota
 * is a function of how many people are writing, so counting the waiting room
 * would change how many slots everybody owns the moment somebody walked in —
 * slots appearing or vanishing under a thumb mid-word, and `hasWrittenAll`
 * silently un-readying a player who had finished. A latecomer is not writing;
 * they are not in this match's pool at all. See `closeCreating`.
 */
function quotaOf(room: Room): number {
  return quotaOfRoom(room);
}

/** Whether every slot this player owns holds something. */
function hasWrittenAll(room: Room, playerId: PlayerId): boolean {
  const quota = quotaOf(room);
  const mine = room.drafts[playerId] ?? [];
  for (let i = 0; i < quota; i++) {
    if ((mine[i] ?? "").trim() === "") return false;
  }
  return true;
}

function writeSlot(room: Room, playerId: PlayerId, slot: number, text: string): Room {
  const quota = quotaOf(room);
  if (!Number.isInteger(slot) || slot < 0 || slot >= quota) return room;
  if (!room.players.some((p) => p.id === playerId)) return room;
  // The waiting room does not write. A latecomer owns no slots — the quota is
  // computed without them — so a draft of theirs would be text nobody asked
  // for, and `buildPool` would then have to decide what to do with an author
  // who is not in the match. The pool is this match's, like the vote.
  if (isWaitingPlayer(room, playerId)) return room;

  const mine = [...(room.drafts[playerId] ?? [])];
  while (mine.length < quota) mine.push("");
  const next = text.trim();
  if (mine[slot] === next) return room;
  mine[slot] = next;

  const drafts = { ...room.drafts, [playerId]: mine };
  const staged: Room = { ...room, drafts };
  return {
    ...staged,
    players: mapPlayer(staged.players, playerId, (p) => ({
      ...p,
      ready: hasWrittenAll(staged, playerId),
    })),
  };
}

/**
 * Readiness counts only connected players. Otherwise one person whose phone
 * died in the lobby would block the game for everyone until they came back.
 *
 * `min` is the floor on how many connected players it takes to be a room at
 * all: MIN_PLAYERS in the lobby and at standings, but 1 during voting — the
 * match has already begun by then, and a host solo-start has to be able to
 * close its own vote.
 *
 * Debug bots are inert on both halves — excluded from the floor, and always
 * counted as waiting. Scenery must neither hold a room down nor make one
 * startable that would not have started without it. See `shared/bots.ts`.
 *
 * **The waiting room is excluded outright**, which is the whole of *its*
 * inertness and gets both halves at once: a latecomer is not counted toward the
 * floor, so they can never make a room startable that would not have started;
 * and they are never asked whether they are ready, so they can neither hold a
 * countdown down nor tear one off the screen. `isWaiting` above is unrelated —
 * it is about readiness, not about this. See `shared/waiting.ts`.
 */
function everyoneReady(room: Room, min: number): boolean {
  const active = room.players.filter((p) => p.connected && isSeated(p));
  return active.filter(isHuman).length >= min && active.every(isWaiting);
}

function openCountdown(
  room: Room,
  now: number,
  to: "creating" | "voting" | "playing",
): Room {
  return { ...room, phase: { name: "countdown", endsAt: now + COUNTDOWN_MS, to } };
}

/** Where a match heads once the room is settled: writing first, if custom. */
function afterLobby(room: Room): "creating" | "voting" {
  return customEnabled(room.settings) ? "creating" : "voting";
}

/**
 * How many connected humans it takes to be a room, for the phase in hand.
 *
 * **MIN_PLAYERS in the lobby, and 1 everywhere past it.** The lobby's floor is
 * the one that is really about a minimum: nobody's Ready button should start a
 * match they would be playing alone, and the host's Start is the deliberate
 * override that says so.
 *
 * Once the match is *running* that floor stops meaning anything and starts
 * costing something. A room is whoever is still in it by then — a solo
 * host-started match could not reach round two at all, a five-player game that
 * four people walked out of hung on a count it could no longer reach, and team
 * select would not close for the last person standing on a team. In every one of
 * those the room genuinely is all ready, which is the only question `settle`
 * asks.
 *
 * A countdown answers for whichever phase it would fall back to, so a lobby
 * countdown still needs MIN_PLAYERS to stay up and the two halves cannot
 * disagree about the same moment.
 */
function readyFloor(room: Room): number {
  const phase = room.phase.name === "countdown" ? backPhase(room).name : room.phase.name;
  return phase === "lobby" ? MIN_PLAYERS : 1;
}

/**
 * Applies host-supplied values, honouring only the keys the *active mode*
 * actually exposes — the wire is not trusted, so a message naming a field this
 * mode does not have is ignored even though the field exists on the type.
 * Returns the identical object when nothing changed, per the no-op rule.
 */
function applySettings(
  settings: MatchSettings,
  values: Partial<Record<NumericSettingKey, number>>,
  choices: Partial<Record<ChoiceSettingKey, string>>,
): MatchSettings {
  let next = settings;
  for (const spec of modeSpec(settings.mode).settings) {
    if (isNumericSpec(spec)) {
      const value = normalizeSetting(spec, values[spec.key], settings[spec.key]);
      if (value !== next[spec.key]) next = { ...next, [spec.key]: value };
    } else {
      const value = normalizeChoice(spec, choices[spec.key], settings[spec.key]);
      if (value !== next[spec.key]) {
        next = { ...next, [spec.key]: value as CategorySource };
      }
    }
  }
  return next;
}

/**
 * Pulls every value the given mode exposes back inside that mode's bounds.
 * Switching modes carries values across rather than resetting them, so a mode
 * with a tighter range must not inherit a number its own stepper cannot reach.
 */
function clampToMode(settings: MatchSettings): MatchSettings {
  let next = settings;
  for (const spec of modeSpec(settings.mode).settings) {
    if (isNumericSpec(spec)) {
      const value = normalizeSetting(spec, settings[spec.key], settings[spec.key]);
      if (value !== next[spec.key]) next = { ...next, [spec.key]: value };
    }
  }
  return next;
}

/**
 * Opens team select: teams for the current count, nobody assigned, and every
 * ready flag cleared.
 *
 * That clear is load-bearing, exactly as the one at the voting edge is:
 * `ready` means "waiting in the room" on the lobby side and "has a team" on
 * this side. Carried across, the next `settle` would see everyone ready and
 * close team select before a single player had picked.
 *
 * The existing teams are kept when the count already matches, which is the
 * case when the host steps *back* here from voting: the names players typed
 * are theirs and must survive the trip. Coming from the lobby there are none
 * to keep — `backToLobby` cleared them — so that path builds fresh.
 */
function enterTeams(room: Room): Room {
  const teams =
    room.teams.length === room.settings.teamCount
      ? room.teams
      : makeTeams(room.settings.teamCount);
  return {
    ...room,
    phase: { name: "teams" },
    teams,
    // Clearing membership is what stops `settle` closing team select the
    // instant it opens; the bots are then put straight back on teams, because
    // a placeholder has nothing to pick with and an empty panel is the one
    // thing this screen is dressed to avoid.
    players: seatBots(
      // `naming` clears with membership: the editor belongs to a team nobody
      // is on any more, and a flag left set from a previous visit would hold
      // the countdown of this one with no editor open anywhere to explain it.
      room.players.map((p) => ({ ...p, ready: false, teamId: null, naming: false })),
      teams,
    ),
  };
}

/**
 * Seats every waiting player the next round can take.
 *
 * Called from exactly one edge — the `countdown -> playing` tick, beside the
 * category draw — and for the same reason that draw lives there. Admitting when
 * the countdown *opens* would have to be undone when it is cancelled, and a
 * two-way write is a state machine with a second copy of the truth in it.
 * Admitting at the whistle makes a cancelled countdown a genuine no-op: the
 * latecomer simply keeps waiting. It also means a team picked *during* the
 * count still gets them in — the card is not the deadline, the whistle is.
 *
 * Two conditions, both about whether putting them in the round is honest:
 *
 * - **Connected.** The waiting room's promise is "you are in the next round". A
 *   phone that is not there arrives as an empty column on the TV and a last
 *   place in the standings for somebody who is not playing, and waiting for the
 *   whistle after this one costs them nothing — they were not playing either
 *   way.
 * - **On a live team, when teams are on.** A shared word list needs somebody to
 *   share it with, and the team is theirs to pick: nothing places a latecomer,
 *   which is why `assignStragglers` and `balanceTeams` both leave them alone.
 *   A null `teamId`, or one naming a team that no longer exists, are both "no
 *   team".
 *
 * Returns the identical object when it admits nobody, per the no-op rule.
 */
function admitWaiting(room: Room): Room {
  const live = new Set(room.teams.map((t) => t.id));
  const needsTeam = teamsEnabled(room.settings);
  let changed = false;
  const players = room.players.map((p) => {
    if (!inWaitingRoom(p) || !p.connected) return p;
    if (needsTeam && (p.teamId === null || !live.has(p.teamId))) return p;
    changed = true;
    return { ...p, waiting: false };
  });
  return changed ? { ...room, players } : room;
}

/**
 * Banks the round on screen into history and moves the room to standings.
 *
 * Two things reach this now — the host's Standings button and everyone readying
 * up on the results screen — so it is a function rather than a branch of
 * `showStandings`. `party/server.ts` keys the archive write off the resulting
 * `scoring -> standings` transition rather than off either trigger, for the
 * same reason.
 *
 * Clearing `ready` is not optional: everyone is still flagged ready from the
 * results screen they just left, and `settle` would fire the next countdown
 * instantly, skipping the standings screen entirely.
 *
 * Clearing `entries` here is the single place the raw word store is emptied —
 * the round is banked into history and the words have already been shown, so
 * nothing reads it again.
 *
 * The bots go back to ready immediately, because the standings board marks
 * readiness per row and a bot is never going to press anything. See
 * `readyBots` — it changes nothing about what `settle` will do.
 *
 * `results` is what both callers must pass through `withSelfStrikes` first: the
 * places banked into history are the ones the room was shown, self-validation
 * included. The marks themselves need no clearing — they live on the phase this
 * leaves behind.
 */
function bankRound(room: Room, results: Results): Room {
  const summary: RoundSummary = {
    category: room.category,
    places: placeRound(results),
  };
  return {
    ...room,
    phase: { name: "standings" },
    history: [...room.history, summary],
    entries: {},
    players: readyBots(room.players.map((p) => ({ ...p, ready: false }))),
  };
}

/**
 * Turns the writing window into a pool and a deal, and opens voting.
 *
 * **Both happen exactly once, here.** House cards do not exist before this
 * call, and the deal is solved in one shot rather than sampled per hand —
 * every card has to be shown to the same number of people or the vote is not
 * fair.
 *
 * No countdown on this edge: the transition between the two screens is an
 * animation, not a phase. See the design brief's §1c.
 */
function closeCreating(room: Room, now: number, roll: number): Room {
  const quota = quotaOf(room);
  // Seated players only, and on both halves of the close. A latecomer authored
  // nothing — `writeSlot` refuses them — so including them would fill their
  // share of the pool with house cards attributed to a person who never wrote
  // one, which is a lie the authorship reveal would tell on the TV. And they
  // must not be in the deal: the deal is the ballot, `castVote` refuses them,
  // and a hand dealt to somebody who cannot spend it costs every card in it its
  // exposure. `quotaOf` counts the same people, so `V = P * q` still holds.
  const playerIds = writersOf(room.players).map((p) => p.id);
  const pool = buildPool(playerIds, room.drafts, quota, CATEGORIES, roll);
  return {
    ...room,
    phase: { name: "voting", endsAt: now + VOTING_MS },
    pool,
    deal: buildDeal(pool, playerIds, quota, roll),
    authorsRevealed: false,
    // `ready` means "votes spent" on the far side of this edge, so the flags
    // and the empty tally have to agree.
    players: unready(room.players),
    votes: {},
  };
}

/**
 * Closing voting hands the clients authorship, and fixes the running order. It
 * is the reveal, so it happens once, on the way out of `voting`, and never on
 * any earlier edge.
 */
function closeVoting(room: Room, now: number, roll: number): Room {
  return {
    ...room,
    // The results play first; the card counts the last `COUNTDOWN_MS`.
    phase: { name: "countdown", endsAt: now + LINEUP_REVEAL_MS + COUNTDOWN_MS, to: "playing" },
    lineup: lineupFor(room, roll),
    authorsRevealed: customEnabled(room.settings) ? true : room.authorsRevealed,
  };
}

/**
 * The match's running order, from whichever pool it is playing. Indexed by
 * round: anything already played leads it, so a list decided mid-match (only a
 * view jump can) still lines up with `history`.
 */
function lineupFor(room: Room, roll: number): LineupSlot[] {
  const spent = spentCategories(room);
  // At least one round, so a jump past the end of the match still draws.
  const rounds = Math.max(1, room.settings.roundCount - room.history.length);
  const tally = tallyVotes(room.votes);
  let options: readonly string[] = votableBallot(room);
  let totals = tally;
  if (customEnabled(room.settings) && room.pool) {
    // Keyed by text: two cards reading the same thing are one category.
    totals = {};
    for (const card of room.pool) {
      totals[card.text] = (totals[card.text] ?? 0) + (tally[card.id] ?? 0);
    }
    options = Object.keys(totals);
  }
  return [
    ...spent.map((category) => ({ pick: category, category })),
    ...buildLineup({ options, totals, rounds, spent, roll }),
  ];
}

/**
 * The round's category. The fallback covers a round with no running order: a
 * view jump that never passed through voting, or a room stored before the
 * order existed.
 */
function drawCategory(room: Room, roll: number): string {
  return (
    upNextCategory(room) ??
    lineupFor(room, roll)[room.history.length]?.category ??
    room.category
  );
}

/**
 * This match's ballot, drawn once at the edge that opens voting.
 *
 * Here rather than when the countdown opens, for the reason the *category* draw
 * happens at the whistle: a cancelled countdown must cost nothing to undo, and
 * a ballot drawn early could be re-rolled by cancelling and readying again
 * until the room liked it. By the time voting opens the room is committed.
 *
 * Seeded from the room code and the moment, neither client-controlled, so
 * `reduce` stays pure and two rooms voting at the same instant still get
 * different ballots.
 */
function drawBallot(room: Room, now: number): string[] {
  return buildBallot(
    `${room.code}:${now}`,
    Math.max(BALLOT_SIZE, room.settings.roundCount),
  );
}

/**
 * The pre-round <-> countdown edge is derived, not commanded: any event that
 * changes readiness re-evaluates it, so un-readying mid-countdown backs out
 * without needing its own case.
 *
 * Three phases can open a countdown now. The lobby opens one *to voting*;
 * voting and standings open one *to a round*.
 */
function settle(room: Room, now: number): Room {
  const phase = room.phase;

  if (phase.name === "lobby") {
    // A drawer open on the host TV holds this edge shut: without it, any
    // event at all — a join, a ready toggle — would fire it while the host is
    // still mid-adjustment.
    if (room.configuring) return room;
    if (!everyoneReady(room, MIN_PLAYERS)) return room;
    return teamsEnabled(room.settings)
      ? enterTeams(room)
      : openCountdown(room, now, afterLobby(room));
  }

  if (phase.name === "teams") {
    // `ready` here means "on a team" — joinTeam and leaveTeam own the flag,
    // the way castVote and resetVotes own it during voting. Everybody on a team
    // is the whole condition, so the countdown opens with no host action; a
    // player who changes their mind leaves their team and stops it dead.
    //
    // `afterLobby`, not a literal "voting": a custom match writes its own pool
    // first, so team select hands off to `creating` instead.
    //
    // Somebody with the name editor open holds this edge shut, the way an open
    // host drawer holds the lobby's: they are "on a team" and so ready by the
    // only measure this phase has, but the phase is still doing something for
    // them. Connected only — a phone locked mid-rename is out of `everyoneReady`
    // already and must not be able to wedge the room from there.
    if (room.players.some((p) => p.connected && p.naming === true)) return room;
    return everyoneReady(room, readyFloor(room))
      ? openCountdown(room, now, afterLobby(room))
      : room;
  }

  if (phase.name === "creating") {
    // `ready` means "every slot committed" here — `commitDraft` and
    // `clearDraft` own the flag, the way `castVote` owns it during voting.
    // Which is why clearing a card tears the close down for free.
    //
    // `settle` has no `roll` on its event — unlike `tick`, nothing here carries
    // one — so the seed comes from `seedRoll`: the room code and this instant,
    // neither client-controlled and both already in hand, rather than a fixed
    // default that would make the pool and the deal computable offline.
    return everyoneReady(room, readyFloor(room))
      ? closeCreating(room, now, seedRoll(room.code, now))
      : room;
  }

  if (phase.name === "voting") {
    return everyoneReady(room, readyFloor(room))
      ? closeVoting(room, now, seedRoll(room.code, now))
      : room;
  }

  if (phase.name === "scoring") {
    // The results screen is the one place `ready` means "seen enough" rather
    // than "waiting". It advances the room the host's Standings button does, so
    // a room that has finished reading does not sit waiting on the TV.
    return everyoneReady(room, readyFloor(room))
      ? bankRound(room, withSelfStrikes(phase.results, phase.selfMarks))
      : room;
  }

  if (phase.name === "standings") {
    if (matchComplete(room)) return room;
    return everyoneReady(room, readyFloor(room))
      ? openCountdown(room, now, "playing")
      : room;
  }

  if (phase.name === "countdown") {
    // The countdown out of voting into round one is deliberately not
    // readiness-cancellable at all. On that side of the edge `ready` means
    // "votes spent", and the 60-second deadline closes voting whether or not
    // anybody spent theirs — so a room where one person never voted arrives
    // here already not-ready, and tearing the countdown down would drop it back
    // through `backPhase` to the *lobby*, abandoning the match.
    if (phase.to === "playing" && room.history.length === 0) return room;
    // Opening the name editor takes the room back to team select, the same
    // brake leaving a team is. Renaming is legal throughout the countdown, so
    // without this the phase would turn over mid-word and take the editor with
    // it — the thing the hold on the `teams` edge exists to prevent, arrived at
    // five seconds later. Only where the fall-back *is* team select: nowhere
    // else is `naming` even settable.
    if (
      backPhase(room).name === "teams" &&
      room.players.some((p) => p.connected && p.naming === true)
    ) {
      return { ...room, phase: backPhase(room) };
    }
    // Every other countdown answers for the phase it would fall back to, so
    // "would this phase have opened it?" and "does it stay open?" cannot
    // disagree. That is what lets a solo running match hold its own countdown
    // for the full five seconds; the lobby's still needs MIN_PLAYERS.
    if (!everyoneReady(room, readyFloor(room))) {
      return { ...room, phase: backPhase(room) };
    }
  }

  return room;
}

/**
 * Written as explicit branches rather than `{ name: preRoundPhase(room) }`
 * because TypeScript will not assign `{ name: "lobby" | "standings" }` to the
 * `Phase` union.
 */
function backPhase(room: Room): Room["phase"] {
  if (
    room.phase.name === "countdown" &&
    (room.phase.to === "voting" || room.phase.to === "creating") &&
    teamsEnabled(room.settings)
  ) {
    // Same derivation as `countdownScreen`: with teams on, a `to: "voting"` or
    // `to: "creating"` countdown can only have come out of team select —
    // `afterLobby` is what a teams-on room's Continue always heads through.
    return { name: "teams" };
  }
  return preRoundPhase(room) === "lobby" ? { name: "lobby" } : { name: "standings" };
}

/**
 * Where the three team actions are legal: team select itself, and the
 * countdown out of it. The countdown case is what lets a player cancel the
 * start by leaving their team — allowing a *switch* in the same window costs
 * nothing extra.
 *
 * `to === "creating"` joins `to === "voting"` here for the same reason it
 * joins it in `backPhase`: a custom match with teams on heads to the writing
 * window through team select exactly as a stock match heads to voting, so the
 * countdown that follows Continue is a team-select countdown either way.
 */
function inTeamSelect(room: Room): boolean {
  if (room.phase.name === "teams") return true;
  return (
    room.phase.name === "countdown" &&
    (room.phase.to === "voting" || room.phase.to === "creating") &&
    teamsEnabled(room.settings)
  );
}

/**
 * Whether somebody arriving *now* is seated into the match or into the waiting
 * room.
 *
 * The lobby, plus the one countdown that leads out of it — the count into the
 * category vote, or into the writing window on a custom match. Nothing else.
 *
 * The countdown case is the exception to an otherwise uniform "not the lobby,
 * so wait" rule, and it is the one place that rule gave the wrong answer rather
 * than a conservative one. That count is the lobby still: no round has been
 * played, no vote has been cast, and there is nothing in progress for a
 * newcomer to disturb — the entire cost of admitting them is that the count
 * stops, which is exactly what should happen. Seated and un-ready is all this
 * has to say; `settle` reads that on the very next line and drops the room back
 * to the lobby by itself, because a countdown answers for the phase it would
 * fall back to. The alternative was the state the room actually reached: the
 * countdown torn down by a player the host could see in the lobby, while that
 * player sat on a waiting-room screen telling them they were in the *next*
 * round of a match that had not started.
 *
 * Scoped by `backPhase`, not by a phase list, so the two halves cannot
 * disagree. With teams on it answers `teams` and a newcomer waits, which is
 * right: team select is a screen the room is acting on, and a panel that moves
 * under a thumb is the thing the uniform rule exists to prevent. The count into
 * round one is excluded by `to`, and deliberately: the vote has happened by
 * then, that countdown is not readiness-cancellable at all, and seating someone
 * into it would put them in a round whose category they had no say in.
 */
function seatsNewArrival(room: Room): boolean {
  const phase = room.phase;
  if (phase.name === "lobby") return true;
  if (phase.name !== "countdown") return false;
  if (phase.to !== "voting" && phase.to !== "creating") return false;
  return backPhase(room).name === "lobby";
}

/** Whether this sender is sitting in the waiting room. */
function isWaitingPlayer(room: Room, playerId: PlayerId): boolean {
  const me = room.players.find((p) => p.id === playerId);
  return me !== undefined && inWaitingRoom(me);
}

/**
 * Where `joinTeam` and `leaveTeam` are legal: team select, and the waiting
 * room in **any** phase.
 *
 * The second is the only thing a latecomer can do to the room, and it is what
 * makes them eligible for the next whistle — with teams on, admission requires
 * a team they chose. `setTeamName` deliberately does *not* use this: a waiting
 * player has not joined the team yet, and renaming one that is mid-match is not
 * theirs to do.
 */
function mayPickTeam(room: Room, playerId: PlayerId): boolean {
  if (inTeamSelect(room)) return true;
  return teamsEnabled(room.settings) && isWaitingPlayer(room, playerId);
}

const unready = (players: Player[]): Player[] =>
  players.map((p) => ({ ...p, ready: false }));

/**
 * The phases the debug menu's hold and skip apply to: the ones that run a
 * deadline the room can still be *deciding* against. Written as a predicate so
 * both events agree on the list and tsc narrows `endsAt` for them.
 */
function isHoldable(
  phase: Room["phase"],
): phase is Extract<Room["phase"], { name: "playing" | "voting" | "creating" }> {
  return phase.name === "playing" || phase.name === "voting" || phase.name === "creating";
}

/**
 * Stands the teams up as team select would have left them: the teams exist and
 * everybody is on one.
 *
 * Everything downstream of team select assumes that, and gets it for free
 * because the only way past team select is through it. A **jump skips that
 * edge**, so a team match dropped straight into a round would otherwise reach
 * `rosterOf` with no teams — and `rosterOf` drops empty ones, so the round
 * would have no scorers at all and the results screen nothing to show.
 *
 * A no-op with teams off, which is why every jump past the lobby can call it
 * unconditionally.
 */
function standUpTeams(room: Room): Room {
  if (!teamsEnabled(room.settings)) return room;
  const teams =
    room.teams.length === room.settings.teamCount
      ? room.teams
      : makeTeams(room.settings.teamCount);
  return { ...room, teams, players: assignStragglers(room.players, teams) };
}

/**
 * Puts the room on the named screen, standing up whatever that screen needs.
 *
 * **A jump is not a transition.** It does not reset the match: history, votes
 * and settings survive, because the point is to look at one screen without
 * losing the state that makes it interesting. What it does do is satisfy each
 * view's own preconditions, since it arrives from anywhere and cannot rely on
 * the edge that normally leads there.
 *
 * Two of those preconditions are load-bearing rather than cosmetic:
 *
 * - **Readiness is cleared for every untimed target** — lobby, team select,
 *   voting, results, standings. Left as it was, the very next event would
 *   `settle` straight back out of the screen the jump just asked for.
 * - **Readiness is *forced* for the countdowns**, and `reduce` skips `settle`
 *   for this event entirely, exactly as it does for `startGame`. `settle`'s
 *   countdown branch tears one down below MIN_PLAYERS, so without both a
 *   countdown jumped to on a quiet room would revert on the next message.
 *
 * The words are not this function's business: `scoring` and `standings` are
 * made of a round that has been typed, and standing that up means writing
 * `entries`, which `reduce` deliberately does not own. `party/server.ts` deals
 * the lists first and then jumps here. See `jumpToView`.
 */
function jumpTo(room: Room, to: ViewId, now: number, roll: number): Room {
  // Cleared on every jump. A held round's `endsAt` is stale by design, so
  // carrying the hold into a phase whose timer nothing can resume would freeze
  // the room with no visible cause.
  //
  // The waiting room is emptied on every jump too, and in both directions: a
  // jump is a teleport, not a promise, and the panel's job is to show the
  // screen as the room would really have it. Jumping to the lobby seats
  // everybody the way `backToLobby` does; jumping anywhere else admits them,
  // and the `standUpTeams` in each branch below then places anyone a team
  // match just took in. Admission here is unconditional rather than
  // `admitWaiting`'s two honest conditions, for the same reason readiness is
  // *forced* for a countdown target: the jumper builds the screen it was asked
  // for and nothing derives its way back out of it.
  const base: Room = {
    ...room,
    paused: null,
    players: room.players.map((p) => (inWaitingRoom(p) ? { ...p, waiting: false } : p)),
  };

  switch (to) {
    case "lobby":
      return { ...base, phase: { name: "lobby" }, players: unready(base.players) };

    case "teams": {
      // Team select does not exist with teams off, so asking for it turns them
      // on. A jump is allowed to move a setting — that is what separates it
      // from a request, which `setSettings` would refuse outside the lobby.
      const settings = teamsEnabled(base.settings)
        ? base.settings
        : { ...base.settings, teamCount: MIN_TEAM_COUNT };
      // `teams: []` forces a rebuild rather than keeping the panels: a jump to
      // team select is a fresh one, and the names typed on the last pass belong
      // to it. `enterTeams` also clears readiness and membership, which is what
      // keeps `settle` from closing team select the instant it opens.
      return enterTeams({ ...base, settings, teams: [] });
    }

    case "countdownToCreating":
    case "countdownToVoting":
    case "countdownToPlaying": {
      const staged = standUpTeams(base);
      return {
        ...staged,
        // Forced, not cleared — see the note above.
        players: staged.players.map((p) => ({ ...p, ready: true })),
        // A jump into a round's countdown never passed through voting, so it
        // has to decide the order the card is about to name.
        ...(to === "countdownToPlaying" && upNextCategory(staged) === null
          ? { lineup: lineupFor(staged, roll) }
          : {}),
        phase: {
          name: "countdown",
          // A round-one countdown is the closed vote, results and all.
          endsAt:
            now + COUNTDOWN_MS +
            (to === "countdownToPlaying" && staged.history.length === 0 ? LINEUP_REVEAL_MS : 0),
          to:
            to === "countdownToCreating"
              ? "creating"
              : to === "countdownToVoting"
                ? "voting"
                : "playing",
        },
        // Matches the `creating` case below: a countdown headed there must not
        // carry over the last close's pool and deal, or a room jumped back to
        // re-write would land its next close atop the previous shuffle's
        // leftovers. `countdownToVoting`/`countdownToPlaying` land on a phase
        // that reads an *existing* pool, so only this target clears it.
        ...(to === "countdownToCreating" ? { pool: null, deal: {} } : {}),
      };
    }

    case "creating": {
      const staged = standUpTeams(base);
      return {
        ...staged,
        phase: { name: "creating", endsAt: now + WRITE_MS },
        players: unready(staged.players),
        drafts: {},
        cursors: {},
        pool: null,
        deal: {},
        authorsRevealed: false,
      };
    }

    case "voting": {
      const staged = standUpTeams(base);
      return {
        ...staged,
        phase: { name: "voting", endsAt: now + VOTING_MS },
        players: unready(staged.players),
        // `ready` means "votes spent" on this side of the edge, so the tally has
        // to start empty or the cleared flags disagree with the votes behind
        // them. The same pairing the `countdown -> voting` tick makes.
        votes: {},
      };
    }

    case "playing": {
      const staged = standUpTeams(base);
      return {
        ...staged,
        // Drawn here for the same reason the whistle draws it: `playing` is the
        // first screen that shows the category, so it is the first that needs
        // one. Weighted by whatever votes the room has, uniform when it has none.
        category: drawCategory(staged, roll),
        phase: { name: "playing", endsAt: now + staged.settings.durationSec * 1_000 },
        // A round starts empty. This is also what makes jumping to `playing`
        // the way to re-run a round from the top, rather than resuming into a
        // list somebody already filled.
        entries: {},
      };
    }

    case "timesup":
      // Entries survive: this is the end of a round, and the scoring screen it
      // falls into three seconds later is made of them.
      return {
        ...standUpTeams(base),
        phase: { name: "timesup", endsAt: now + TIMESUP_MS },
      };

    case "scoring": {
      const staged = standUpTeams(base);
      return {
        ...staged,
        phase: {
          name: "scoring",
          // Re-scored from `entries` rather than carried over from a `scoring`
          // phase already on screen, so a refresh picks up any word dealt since
          // — and so the reveal's schedule is rebuilt from the same input the
          // real transition builds it from.
          results: scoreRound({ scorers: rosterOf(staged), entries: staged.entries }),
          startedAt: now,
          skipped: false,
          // A refresh is a fresh reveal, and the marks belonged to the last one.
          selfMarks: NO_SELF_MARKS,
        },
        players: unready(staged.players),
      };
    }

    case "standings": {
      const staged = standUpTeams(base);
      // Arriving from the results screen banks the round on it, exactly as the
      // host's Standings button does — so the round the room was just shown
      // lands in history and earns its badge, rather than being dropped on the
      // way to the screen that would have displayed it.
      if (staged.phase.name === "scoring") {
        return bankRound(
          staged,
          withSelfStrikes(staged.phase.results, staged.phase.selfMarks),
        );
      }
      // Bots ready straight back up, as they do when a round is banked — the
      // board marks readiness per row, and scenery must not read as the holdout.
      return {
        ...staged,
        phase: { name: "standings" },
        players: readyBots(unready(staged.players)),
      };
    }
  }
}

export function reduce(room: Room, ev: RoomEvent): Room {
  const next = apply(room, ev);
  if (next === room) return room;
  const withTime = { ...next, lastActivityAt: ev.now };
  // `startGame` already decided the countdown transition itself, overriding
  // MIN_PLAYERS as a deliberate host action. Running it back through
  // `settle`'s everyoneReady gate would immediately revert a solo start.
  //
  // `debugJump` is skipped for the same reason and one more: it has just built
  // the exact phase it was asked for, and `settle` exists to derive a phase
  // from readiness. Every countdown it can land on would be torn straight back
  // down on a room below MIN_PLAYERS, which is most rooms a jump is used on.
  return ev.t === "startGame" || ev.t === "debugJump" ? withTime : settle(withTime, ev.now);
}

function apply(room: Room, ev: RoomEvent): Room {
  switch (ev.t) {
    case "claimHost":
      if (room.hostId !== null && room.hostId !== ev.playerId) return room;
      // Clearing `hostGoneAt` is what calls off the grace-period reap their
      // disconnect armed: the host made it back inside the window.
      return { ...room, hostId: ev.playerId, hostGoneAt: null };

    case "join": {
      if (room.players.some((p) => p.id === ev.playerId)) {
        // `...p` carries `waiting` across, so a waiting player's reconnect
        // cannot smuggle them into the round in progress.
        //
        // The emoji is kept if it is still theirs to have and dropped in favour
        // of what they already wear if it is not. A reconnect re-sends whatever
        // is in this device's storage, which may well be an avatar somebody
        // else took while the phone was in a pocket — and a reconnect must
        // never be a way to end up wearing a face that is already in the room.
        return {
          ...room,
          players: mapPlayer(room.players, ev.playerId, (p) => ({
            ...p,
            name: ev.name,
            emoji: avatarAvailable(room.players, ev.playerId, ev.emoji)
              ? ev.emoji
              : p.emoji,
            connected: true,
          })),
        };
      }
      // Bots do not count against the cap. Twenty of them fit on purpose, and
      // a room dressed for a screenshot must not be a room real phones are
      // locked out of. Waiting players *do* count: they hold a real seat and
      // they are in the next round.
      if (room.players.filter(isHuman).length >= MAX_PLAYERS) return room;
      return {
        ...room,
        players: [...room.players, {
          id: ev.playerId,
          name: ev.name,
          // What they asked for if nobody has it, and a random free one if they
          // do — which is also the no-choice case, since a first-time player
          // arrives carrying whatever `App` sent as a placeholder. Assigning
          // rather than seating them under a duplicate is what makes the
          // picker's faded tiles the truth rather than a suggestion.
          emoji: avatarAvailable(room.players, ev.playerId, ev.emoji)
            ? ev.emoji
            : avatarFor(room.players, ev.playerId, room.code, ev.now),
          ready: false, connected: true, teamId: null,
          // The lobby — and the count out of it — seat people into the match;
          // every other phase seats them into the waiting room, where they sit
          // out whatever is running and are dealt in at the next whistle. One
          // predicate rather than a list of phases: what it protects is a room
          // in the middle of something, so a newcomer can never tear down a
          // live countdown, hold a vote open, or move a team panel under
          // somebody's thumb. It costs the common case nothing, because
          // admission is at the *whistle* and the whistle into round one is a
          // whistle — somebody who arrives during team select or the category
          // vote plays round one and misses only the ballot. See
          // `seatsNewArrival` for why the lobby's own countdown is on the
          // other side of that line.
          waiting: !seatsNewArrival(room),
        }],
      };
    }

    /**
     * Name and emoji, from the lobby or the waiting room.
     *
     * **The name always lands; the emoji only if it is free.** They arrive on
     * one event because the lobby sends the pair on every keystroke, and
     * refusing the whole message over a taken avatar would make the name field
     * stop working for reasons the player cannot see. The picker fades what is
     * taken, so a refusal here is either a race between two thumbs or a
     * hand-rolled message — and a faded tile is not a boundary.
     */
    case "setProfile":
      return {
        ...room,
        players: mapPlayer(room.players, ev.playerId, (p) => ({
          ...p,
          name: ev.name,
          emoji: avatarAvailable(room.players, ev.playerId, ev.emoji)
            ? ev.emoji
            : p.emoji,
        })),
      };

    case "ready":
      if (
        room.phase.name !== "lobby" &&
        room.phase.name !== "countdown" &&
        room.phase.name !== "standings" &&
        // Readying on the results screen is what advances it to standings with
        // no host action — see `settle`. Unlike `teams` and `voting`, nothing
        // else here derives the flag, so the plain event owns it.
        room.phase.name !== "scoring"
      ) {
        return room;
      }
      // The waiting room has no Ready button, and a hand-rolled message must
      // not set a flag `settle` would read the moment they are admitted.
      if (isWaitingPlayer(room, ev.playerId)) return room;
      return {
        ...room,
        players: mapPlayer(room.players, ev.playerId, (p) => ({ ...p, ready: ev.ready })),
      };

    case "startGame": {
      if (ev.playerId !== room.hostId) return room;
      // Needs its own guard: `reduce` deliberately skips `settle` for
      // `startGame`, so a countdown opened here would survive the hold.
      if (room.configuring) return room;
      // Legal from the room, from team select, from voting, and from
      // standings between rounds. It always means the same thing: force-ready
      // everyone and move on. Only the destination differs.
      const from = room.phase.name;
      if (from !== "lobby" && from !== "teams" && from !== "voting" && from !== "standings") {
        return room;
      }
      if (from === "standings" && matchComplete(room)) return room;
      // A deliberate host override: unlike the natural everyoneReady path,
      // this can start with just one connected player.
      if (room.players.filter((p) => p.connected).length < 1) return room;
      // From the lobby with teams on, Start means "open team select", not
      // "start the match" — and readiness is cleared, not set, because on the
      // far side of that edge `ready` means "has a team".
      if (from === "lobby" && teamsEnabled(room.settings)) return enterTeams(room);
      // Continue out of team select assigns the stragglers *now* rather than
      // leaving them teamless behind a force-ready that is not true yet.
      // `ready` in this phase means "on a team", and the countdown it opens is
      // still fully cancellable: anyone — including someone just placed here —
      // can leave their team, which clears the flag and has `settle` drop the
      // room back into team select. Assigning here is what gives an auto-placed
      // player something to leave.
      // Force-readies the room, not the waiting room. `ready` on a latecomer
      // is a flag nothing reads and nothing they can clear — `everyoneReady`
      // skips them outright — so setting it would only leave a dishonest value
      // for the next screen to render.
      const forceReady = (p: Player) => (inWaitingRoom(p) ? p : { ...p, ready: true });
      if (from === "teams") {
        return {
          ...room,
          players: assignStragglers(room.players, room.teams).map(forceReady),
          phase: { name: "countdown", endsAt: ev.now + COUNTDOWN_MS, to: afterLobby(room) },
        };
      }
      // A solo host closing voting still hands out authorship the same way a
      // natural close does — `closeVoting` is the one place that flag flips.
      if (from === "voting") {
        return {
          ...closeVoting(room, ev.now, seedRoll(room.code, ev.now)),
          players: room.players.map(forceReady),
        };
      }
      return {
        ...room,
        players: room.players.map(forceReady),
        phase: {
          name: "countdown",
          endsAt: ev.now + COUNTDOWN_MS,
          // Only `lobby` (with teams off — the teams-on lobby returned above)
          // heads for writing or voting; `standings` heads for a round.
          to: from === "lobby" ? afterLobby(room) : "playing",
        },
      };
    }

    case "cancelStart": {
      if (ev.playerId !== room.hostId) return room;
      if (room.phase.name !== "countdown") return room;
      // Cancelling clears everyone's readiness so `settle` cannot re-open the
      // countdown. Landing back in `teams` that would wedge the room: every
      // player is still on a team, and nothing they can do would set `ready`
      // again short of leaving and rejoining. Leaving a team is already the
      // cancel here, so the host screen offers no Stop button either.
      if (backPhase(room).name === "teams") return room;
      const back = backPhase(room);
      // Resets everyone's readiness rather than leaving it as-is: it was
      // solo-start's `startGame` that force-readied everyone, and leaving
      // that in place would have `settle` immediately re-open the countdown
      // this cancel is meant to stop.
      return {
        ...room,
        phase: back,
        players: room.players.map((p) => ({ ...p, ready: false })),
        // Abandoning back to the room abandons the match, and the votes
        // belonged to a match that no longer exists.
        votes: back.name === "lobby" ? {} : room.votes,
        // Only a between-rounds cancel keeps the order: the others step back
        // past the close that decided it.
        lineup: back.name === "standings" ? room.lineup : [],
      };
    }

    case "kick": {
      if (ev.playerId !== room.hostId) return room;
      const { [ev.targetId]: _removed, ...entries } = room.entries;
      // A kicked player's stacked votes must not keep weighting the draw for a
      // round they can no longer play in.
      const { [ev.targetId]: _removedVotes, ...votes } = room.votes;
      // Removing the player is not enough on its own: their socket
      // auto-reconnects and the lobby would re-admit them as a newcomer. The
      // ban is what makes a kick stick, so it outlives the round —
      // `backToLobby` deliberately does not clear it.
      return {
        ...room,
        players: room.players.filter((p) => p.id !== ev.targetId),
        entries,
        votes,
        kicked: room.kicked.includes(ev.targetId)
          ? room.kicked
          : [...room.kicked, ev.targetId],
      };
    }

    case "leaveRoom": {
      // Lobby only, countdown included — that is the one screen the button is
      // on, and the countdown renders it. Walking out mid-match would leave a
      // half-scored round and a standings table with a hole in it; a player
      // who wants out of one closes the tab, which is the disconnect path.
      //
      // **The waiting room is the exception, in every phase.** The rule above
      // is about the damage of leaving a match in progress, and a latecomer is
      // not in one: no words, no votes, no history, nothing to leave a hole in.
      // Giving the seat back also frees a slot under `MAX_PLAYERS`.
      if (
        room.phase.name !== "lobby" &&
        room.phase.name !== "countdown" &&
        !isWaitingPlayer(room, ev.playerId)
      ) {
        return room;
      }
      if (!room.players.some((p) => p.id === ev.playerId)) return room;
      const { [ev.playerId]: _removed, ...entries } = room.entries;
      const { [ev.playerId]: _removedVotes, ...votes } = room.votes;
      // No `kicked` entry: the ban is what makes a *kick* stick against the
      // socket's own reconnect. This player is closing their socket on
      // purpose, and coming back through Landing has to seat them again.
      return {
        ...room,
        players: room.players.filter((p) => p.id !== ev.playerId),
        entries,
        votes,
      };
    }

    case "disconnect":
      return {
        ...room,
        // `naming` goes with the socket for the same reason `configuring` goes
        // with the host's: a flag nobody is left to clear is a flag that only
        // ever holds. `everyoneReady` ignores the disconnected anyway, so this
        // is belt and braces against a reconnect arriving back mid-hold.
        players: mapPlayer(room.players, ev.playerId, (p) => ({
          ...p, connected: false, naming: false,
        })),
        // The host is not a player, so the line above is a no-op for them and
        // nothing else in the room would record that they left. Stamping the
        // moment is what arms the grace-period reap in `alarmOutcome`.
        hostGoneAt: ev.playerId === room.hostId ? ev.now : room.hostGoneAt,
        // A host whose phone locks with a drawer open would otherwise hold the
        // countdown down for everyone until that reap fires.
        configuring: ev.playerId === room.hostId ? false : room.configuring,
      };

    case "setSettings": {
      if (ev.playerId !== room.hostId) return room;
      // Locked once the match starts: changing the round count mid-match
      // would move the finish line under the players.
      if (room.phase.name !== "lobby") return room;
      const settings = applySettings(room.settings, ev.values, ev.choices);
      return settings === room.settings ? room : { ...room, settings };
    }

    case "setMode": {
      if (ev.playerId !== room.hostId) return room;
      if (room.phase.name !== "lobby") return room;
      if (!isGameModeId(ev.mode)) return room;
      if (ev.mode === room.settings.mode) return room;
      return { ...room, settings: clampToMode({ ...room.settings, mode: ev.mode }) };
    }

    case "setConfiguring": {
      if (ev.playerId !== room.hostId) return room;
      if (ev.open === room.configuring) return room;
      // A hold, not a cancel. Readiness is deliberately left untouched, which
      // is the whole mechanism: closing the drawer lets the normal `settle`
      // tail derive a brand-new countdown with no host action and no stored
      // remaining-ms. `cancelStart` clears readiness for the opposite reason —
      // it wants the countdown to stay down.
      // Drawers only ever open on the host *lobby*, so this only ever drops a
      // lobby countdown. The guard stops a hand-rolled message from dropping a
      // teams countdown into a phase whose readiness it cannot restore.
      const phase =
        ev.open &&
        room.phase.name === "countdown" &&
        backPhase(room).name === "lobby"
          ? backPhase(room)
          : room.phase;
      return { ...room, configuring: ev.open, phase };
    }

    case "castVote": {
      if (room.phase.name !== "voting") return room;
      if (!room.players.some((p) => p.id === ev.playerId)) return room;
      // Voting is one window at the top of the match. Somebody who arrived
      // after it opened missed it, and there is nothing to re-open — see the
      // waiting-room spec's non-goals. With custom categories they were also
      // not in the deal, so they hold no hand to vote from either.
      if (isWaitingPlayer(room, ev.playerId)) return room;

      const row = room.votes[ev.playerId] ?? {};

      if (customEnabled(room.settings)) {
        // The hand is the ballot, and *how many hands held this card* is the
        // per-card cap. A hand-rolled socket message is not bound by the UI, so
        // both are checked here rather than trusted: without the first anyone
        // could vote for a card they were never shown, and without the second
        // they could put their whole budget on one card dealt once. The
        // built-in ballot genuinely lets a player stack votes on a category;
        // here you cannot choose to be dealt a card again, so backing it twice
        // is luck rather than a move — see the spec's §4.3. Nothing downstream
        // may treat this tally as a 0/1 flag: a card dealt twice is two votes.
        const hands = room.deal[ev.playerId] ?? [];
        const dealt = hands.filter((h) => h.cardIds.includes(ev.category)).length;
        if (dealt === 0) return room;
        if ((row[ev.category] ?? 0) >= dealt) return room;
      } else if (!votableBallot(room).includes(ev.category)) {
        // This match's eight plus `random`, not the whole `CATEGORY_POOL`: a
        // hand-rolled message must not be able to vote for — and so play — a
        // category the room was never shown.
        return room;
      }

      const budget = customEnabled(room.settings)
        ? voteBudgetFor()
        : voteBudget(room.settings);
      const spent = votesSpent(row);
      if (spent >= budget) return room;
      return {
        ...room,
        votes: {
          ...room.votes,
          [ev.playerId]: { ...row, [ev.category]: (row[ev.category] ?? 0) + 1 },
        },
        // Ready is derived from the budget, never a button — spending the last
        // vote is what readies you, and that is what `settle` closes voting on.
        players: mapPlayer(room.players, ev.playerId, (p) => ({
          ...p, ready: spent + 1 >= budget,
        })),
      };
    }

    case "resetVotes": {
      if (room.phase.name !== "voting") return room;
      if (!room.players.some((p) => p.id === ev.playerId)) return room;
      if (!room.votes[ev.playerId]) return room;
      const { [ev.playerId]: _cleared, ...votes } = room.votes;
      return {
        ...room,
        votes,
        players: mapPlayer(room.players, ev.playerId, (p) => ({ ...p, ready: false })),
      };
    }

    case "joinTeam": {
      if (!mayPickTeam(room, ev.playerId)) return room;
      if (!room.teams.some((t) => t.id === ev.teamId)) return room;
      const me = room.players.find((p) => p.id === ev.playerId);
      if (!me || me.teamId === ev.teamId) return room;
      // Two things below are for participants and not for the waiting room,
      // and both are the difference between a picker and a player.
      const waiting = inWaitingRoom(me);
      // `ready` is derived from membership and set only here and in
      // leaveTeam — the `ready` event is rejected in this phase, exactly as
      // castVote and resetVotes own the flag during voting. It means "on a
      // team" only inside team select; on a waiting player it would be a
      // readiness nothing can un-set and nothing should read.
      const players = mapPlayer(room.players, ev.playerId, (p) => ({
        ...p, teamId: ev.teamId, ready: waiting ? p.ready : true,
      }));
      // A *switch* mid-countdown puts the full five seconds back on the clock.
      // Leaving a team already stops the count dead — it clears `ready` and
      // `settle` drops the room back into team select — but switching keeps
      // the flag set, so without this someone changing their mind on the last
      // second is carried into voting on a team they have just left, with no
      // time for anyone to react to the move.
      //
      // Never for a latecomer: the room is not reacting to their pick, and a
      // waiting player able to extend the countdown — repeatedly — is a waiting
      // player able to stop the match.
      return room.phase.name === "countdown" && !waiting
        ? { ...room, players, phase: { ...room.phase, endsAt: ev.now + COUNTDOWN_MS } }
        : { ...room, players };
    }

    case "leaveTeam": {
      if (!mayPickTeam(room, ev.playerId)) return room;
      const me = room.players.find((p) => p.id === ev.playerId);
      if (!me || me.teamId === null) return room;
      // Clearing `ready` is what makes `settle` tear the countdown back down.
      // Leaving is the unready; there is no separate button for it.
      return {
        ...room,
        players: mapPlayer(room.players, ev.playerId, (p) => ({
          // Leaving takes the editor off screen with the team, so the hold it
          // was holding goes with it — otherwise leaving mid-rename would keep
          // the room in team select with nothing on screen to explain why.
          ...p, teamId: null, ready: false, naming: false,
        })),
      };
    }

    case "setTeamName": {
      if (!inTeamSelect(room)) return room;
      const team = room.teams.find((t) => t.id === ev.teamId);
      if (!team) return room;
      // Members only. Last write wins — a rename race between two teammates
      // is not worth a lock in a party game.
      const me = room.players.find((p) => p.id === ev.playerId);
      if (!me || me.teamId !== ev.teamId) return room;
      const trimmed = ev.name.trim().slice(0, MAX_TEAM_NAME_LEN);
      const name = trimmed === "" ? TEAM_COLORS[team.colorIndex].name : trimmed;
      if (name === team.name) return room;
      // `colorIndex` is deliberately untouched: renaming must never recolour.
      return {
        ...room,
        teams: room.teams.map((t) => (t.id === ev.teamId ? { ...t, name } : t)),
      };
    }

    case "setTeamNaming": {
      if (!inTeamSelect(room)) return room;
      const me = room.players.find((p) => p.id === ev.playerId);
      if (!me) return room;
      // Only a member has an editor to open. Nothing else guards this: the
      // flag holds a countdown and can never open one, so the worst a bogus
      // one does is keep team select up until the host presses Continue.
      if (me.teamId === null && ev.naming) return room;
      // Identity on a no-op, which is what stops a phone that re-focuses its
      // own input rebroadcasting the room.
      if ((me.naming === true) === ev.naming) return room;
      return {
        ...room,
        players: mapPlayer(room.players, ev.playerId, (p) => ({ ...p, naming: ev.naming })),
      };
    }

    case "balanceTeams": {
      if (ev.playerId !== room.hostId) return room;
      if (!inTeamSelect(room)) return room;
      const players = balanceTeams(room.players, room.teams, ev.roll);
      if (players === room.players) return room;
      // A player moved onto a team the same way joinTeam would ready them;
      // a player already on a team just changes colour and stays ready.
      //
      // Sorting *during the countdown* therefore does not stop it, and should
      // not: everyone still has a team, which is all `ready` means here, and
      // anyone unhappy with where they landed can leave — which is the brake,
      // exactly as it is for a switch.
      return {
        ...room,
        players: players.map((p) => (p.teamId !== null ? { ...p, ready: true } : p)),
      };
    }

    case "moveCursor": {
      if (room.phase.name !== "creating") return room;
      if (!room.players.some((p) => p.id === ev.playerId)) return room;
      // Nothing to point at: the waiting room owns no slots. Rejected here as
      // well as in `writeSlot`, so a latecomer cannot leave a cursor sitting on
      // the TV's progress board for a hand they will never write.
      if (isWaitingPlayer(room, ev.playerId)) return room;
      const quota = quotaOf(room);
      if (!Number.isInteger(ev.slot) || ev.slot < 0 || ev.slot >= quota) return room;
      if (room.cursors[ev.playerId] === ev.slot) return room;
      return { ...room, cursors: { ...room.cursors, [ev.playerId]: ev.slot } };
    }

    case "commitDraft": {
      if (room.phase.name !== "creating") return room;
      return writeSlot(room, ev.playerId, ev.slot, ev.text);
    }

    case "clearDraft": {
      if (room.phase.name !== "creating") return room;
      // Goes through the same path a commit does, so un-readying is the same
      // one rule rather than a second copy of it — and `settle` then tears
      // down any close this player's readiness was holding open.
      return writeSlot(room, ev.playerId, ev.slot, "");
    }

    case "showStandings": {
      if (ev.playerId !== room.hostId) return room;
      if (room.phase.name !== "scoring") return room;
      return bankRound(
        room,
        withSelfStrikes(room.phase.results, room.phase.selfMarks),
      );
    }

    /**
     * Lands every outstanding strike at once, on the TV and on the phones
     * together. Sets a flag rather than jumping a stored line count, because
     * there is no stored line count to jump — the reveal is derived from
     * `startedAt`, and this is the one thing that derivation cannot know.
     */
    case "fastForward": {
      if (ev.playerId !== room.hostId) return room;
      if (room.phase.name !== "scoring") return room;
      if (room.phase.skipped) return room;
      return { ...room, phase: { ...room.phase, skipped: true } };
    }

    /**
     * Validation: a word disowned by hand, or taken back.
     *
     * Not host-only — it is the *player's* judgement on the player's own list,
     * and in team play any member may mark the list the team shares. But the
     * host may mark **any** list, by naming its scorer: they are reading the
     * round out to the room off the TV, and "that is not a real one" is a call
     * somebody has to be able to make about a word that is not their own.
     *
     * The two paths are one line apart on purpose. A `scorerId` from a player is
     * not an error to reject, it is simply not honoured — the sender's own
     * scorer is looked up instead, exactly as it always was. And the host holds
     * no seat, so `members.includes(hostId)` matches nothing: a host who sends
     * no `scorerId` marks nothing at all rather than falling through to
     * somebody's list.
     *
     * A duplicate is refused rather than toggled, from either of them. It is
     * already struck by the round's own rule, so striking it would change
     * nothing and restoring it would award back a point nobody had — which is
     * why those rows render inert, and why that is not the boundary.
     */
    case "selfStrike": {
      if (room.phase.name !== "scoring") return room;
      const asHost = ev.scorerId !== undefined && ev.playerId === room.hostId;
      const scorer = room.phase.results.scorers.find((s) =>
        asHost ? s.id === ev.scorerId : s.members.includes(ev.playerId),
      );
      if (!scorer) return room;
      const entry = scorer.entries[ev.index];
      if (entry === undefined) return room;
      if (entry.alsoBy.length > 0) return room;
      const marks = toggleMark(
        room.phase.selfMarks,
        rowKey(scorer.id, ev.index),
        ev.struck,
        ev.now,
      );
      // `toggleMark` hands back the identical object when the row is already
      // the way it was asked for — the no-op contract, not an optimisation.
      if (marks === room.phase.selfMarks) return room;
      return { ...room, phase: { ...room.phase, selfMarks: marks } };
    }

    case "backToLobby": {
      if (ev.playerId !== room.hostId) return room;
      // The round-1 countdown out of voting renders the same `HostVoting`
      // closed reveal with its exit button still on screen (`countdownScreen`
      // gives it the "voting" screen), so the button has to work there too —
      // round 2+'s post-standings countdown does not qualify, since that one
      // renders `HostStandings` with no exit button at all.
      const postVotingCountdown =
        room.phase.name === "countdown" &&
        room.phase.to === "playing" &&
        room.history.length === 0;
      // `inTeamSelect` rather than a bare `=== "teams"`: the host's Back button
      // stays on screen through the countdown out of team select, so it has to
      // work there too. `creating` joins the list for the same reason
      // `voting` is on it: both are one step out from the lobby, not the
      // match's start.
      //
      // `playing` and `scoring` are here because those screens carry the same
      // top-right back-out every other host screen does. Between them they
      // abandon a round while it is being written or while it is being read,
      // which is exactly what a host pressing it is asking for, and the D1
      // archive simply never sees that round: `maybeArchiveBank` keys off the
      // `scoring -> standings` transition, and neither of these is one.
      if (
        room.phase.name !== "standings" &&
        room.phase.name !== "voting" &&
        room.phase.name !== "creating" &&
        room.phase.name !== "playing" &&
        room.phase.name !== "scoring" &&
        !postVotingCountdown &&
        !inTeamSelect(room)
      ) {
        return room;
      }
      // With teams on, Back out of voting, the writing window, or the
      // countdown right after voting is one step, not all the way home: the
      // room returns to team selection. The teams themselves survive —
      // `enterTeams` keeps them when the count still matches — but nobody is
      // on one, which is also what stops `settle` closing team select again
      // the instant it opens. The votes go: they belonged to the voting round
      // being abandoned, and a stale tally must not sit under the team
      // screen. `drafts`/`cursors`/`pool`/`deal` go for the same reason —
      // whatever was written or drawn belonged to the match being abandoned —
      // and `authorsRevealed` goes with the pool it describes, so the flag can
      // never outlive the cards and greet the next pool already revealed.
      if (
        (room.phase.name === "voting" || room.phase.name === "creating" || postVotingCountdown) &&
        teamsEnabled(room.settings)
      ) {
        return {
          ...enterTeams(room),
          votes: {},
          // Goes with the votes it was cast on. The next trip through voting
          // draws a fresh eight, which is what "chosen randomly each game"
          // means — a room stepping back and forward again is a new vote, not
          // a rerun of the one it abandoned.
          ballot: [],
          lineup: [],
          paused: null,
          drafts: {},
          cursors: {},
          pool: null,
          deal: {},
          authorsRevealed: false,
        };
      }
      // Settings survive — the host usually wants the same match again — and
      // so does `kicked`, which is durable for the room's lifetime. The votes
      // and the teams do not: both belonged to the match being abandoned, and
      // the next one rebuilds teams from whatever `teamCount` is by then. Nor
      // does anything written for it — `drafts`/`cursors`/`pool`/`deal` and the
      // `authorsRevealed` flag that describes them reset the same way, for a
      // custom match that never gets replayed as one.
      //
      // `paused` goes with them, for the reason the view jumper clears it: a
      // hold belongs to the phase it was taken in, and one carried into a lobby
      // freezes the room with no visible cause — `tick` returns early while it
      // is set, so nobody's Ready button could ever open a countdown again. All
      // three phases a round can be held in — `playing`, `voting` and the
      // writing window — have a back-out on screen while the hold is on.
      //
      // The waiting room empties too: back in the room there is no match to be
      // outside of, and everyone in it is an ordinary player again.
      return {
        ...room,
        phase: { name: "lobby" },
        players: room.players.map((p) => ({
          ...p, ready: false, teamId: null, waiting: false,
        })),
        entries: {},
        history: [],
        votes: {},
        ballot: [],
        lineup: [],
        teams: [],
        paused: null,
        drafts: {},
        cursors: {},
        pool: null,
        deal: {},
        authorsRevealed: false,
      };
    }

    /**
     * Holds the round — or the vote — where it stands, or lets it go again.
     *
     * Pausing banks the time left; resuming spends it forward from `now`, so
     * an hour spent paused costs the phase nothing.
     *
     * `playing` and `voting`, and nothing else. Those are the two phases with a
     * deadline long enough that a room can be mid-*decision* when it expires,
     * which is the thing worth holding. The countdown and `timesup` are short
     * fixed-length screens on their way somewhere; pausing one buys nothing
     * worth the extra states to reason about.
     */
    case "debugPause": {
      if (ev.playerId !== room.hostId) return room;
      if (!isHoldable(room.phase)) return room;
      if (ev.paused) {
        // Already held — returning a fresh object here would re-bank a
        // shorter remainder every time the button was pressed.
        if (room.paused !== null) return room;
        return { ...room, paused: Math.max(0, room.phase.endsAt - ev.now) };
      }
      if (room.paused === null) return room;
      return {
        ...room,
        phase: { ...room.phase, endsAt: ev.now + room.paused },
        paused: null,
      };
    }

    /**
     * Ends the phase now by moving its deadline to the present rather than
     * transitioning here. The alarm re-arms on persist, `tick` fires, and the
     * phase ends down the exact path a natural expiry takes — so scoring, the
     * archive write and the standings hand-off cannot drift from the real one,
     * and a skipped vote closes into the same countdown the deadline opens.
     *
     * Clears `paused` because a held phase has a stale `endsAt`, and skipping
     * without this would resume it instead of ending it.
     */
    case "debugSkip": {
      if (ev.playerId !== room.hostId) return room;
      if (!isHoldable(room.phase)) return room;
      if (room.paused === null && room.phase.endsAt <= ev.now) return room;
      return { ...room, phase: { ...room.phase, endsAt: ev.now }, paused: null };
    }

    /**
     * Puts the room on any screen at all, from any screen at all.
     *
     * Host-only, like its two siblings, and enforced here rather than only in
     * the panel — this moves every phone in the room, not just the TV.
     *
     * Unlike them it is **not** restricted to `playing`: "jump to a view" with a
     * legal-phase list would be a jumper that could not reach most of what it
     * lists. The phase it lands on is built by `jumpTo`.
     *
     * `viewNonce` is bumped unconditionally, and that is what makes a jump to
     * the view the room is already on — the refresh button — a real change
     * rather than a no-op returning the identical object. See `Room.viewNonce`.
     */
    case "debugJump": {
      if (ev.playerId !== room.hostId) return room;
      return {
        ...jumpTo(room, ev.to, ev.now, ev.roll),
        viewNonce: room.viewNonce + 1,
      };
    }

    /**
     * Dresses the room with placeholder players, or clears them away.
     *
     * Host-only and enforced here, like its siblings. Legal from every phase,
     * because "see what this screen looks like with six players on it" is the
     * entire point and most of those screens are not the lobby.
     *
     * Deliberately *not* exempt from `settle`: bots are inert by construction
     * (`isWaiting`, and excluded from the readiness floor), so there is no
     * countdown for `settle` to open or tear down on their account, and no
     * reason to make this the third special case.
     *
     * A bot on a live results screen is scenery arriving late: `phase.results`
     * was computed when the phase opened and is not recomputed here. Refreshing
     * the view (`debugJump`) is what re-scores the room as it now stands.
     */
    case "debugBots": {
      if (ev.playerId !== room.hostId) return room;
      const players = setBotCount(room.players, ev.count);
      if (players === room.players) return room;
      // Bots trimmed away take their words with them, exactly as a kick does —
      // `scoreRound` clusters by scorer, and a departed bot's list would
      // otherwise keep striking through the words of players still on screen.
      const live = new Set(players.map((p) => p.id));
      const entries = Object.fromEntries(
        Object.entries(room.entries).filter(([id]) => live.has(id)),
      );
      const seated = seatBots(players, room.teams);
      return {
        ...room,
        // A bot dealt onto the standings board arrives ready, the same as one
        // that was already sitting on it when the round banked.
        players: room.phase.name === "standings" ? readyBots(seated) : seated,
        entries,
      };
    }

    /**
     * The reveal's cadence, off the debug slider.
     *
     * Host-only and enforced here, like its siblings — this changes what every
     * phone in the room sees, not just the TV. Clamped on arrival because the
     * figure is the denominator of every step in the reveal's schedule.
     *
     * Not exempt from `settle`, and needs no exemption: it opens and closes
     * nothing, exactly like `debugBots`.
     */
    case "debugRevealSpeed": {
      if (ev.playerId !== room.hostId) return room;
      const lineMs = clampLineMs(ev.lineMs);
      if (lineMs === room.revealLineMs) return room;
      return { ...room, revealLineMs: lineMs };
    }

    case "tick":
      return tick(room, ev.now, ev.roll);
  }
}

/**
 * Deadlines are absolute, so a late alarm still lands in the right phase —
 * `now >= endsAt` rather than an equality check.
 */
function tick(room: Room, now: number, roll: number): Room {
  // A held round's `endsAt` is stale by design, so every deadline comparison
  // below would read as long overdue and end the round the first time an
  // alarm fired. Returning the identical object is the "no change" contract
  // `alarmOutcome` and `party/server.ts` both rely on.
  if (room.paused !== null) return room;
  const phase = room.phase;
  if (phase.name === "countdown" && now >= phase.endsAt) {
    if (phase.to === "voting" || phase.to === "creating") {
      return {
        ...room,
        phase:
          phase.to === "creating"
            ? { name: "creating", endsAt: now + WRITE_MS }
            : { name: "voting", endsAt: now + VOTING_MS },
        // A custom match writes its own and never reads this one. See
        // `drawBallot` for why it is drawn here and not when the count opened.
        ballot: phase.to === "creating" ? room.ballot : drawBallot(room, now),
        lineup: [],
        // Load-bearing, not housekeeping: `ready` means "has a team" on this
        // side of the edge and "votes spent" (or "every slot committed") on
        // the other.
        //
        // The backstop for auto-assignment. The host's Continue already places
        // every straggler, and leaving a team tears the countdown down rather
        // than reaching this tick — but readiness counts only *connected*
        // players, so someone whose phone died in team select can still arrive
        // here without a team.
        players: assignStragglers(room.players, room.teams).map((p) => ({
          ...p, ready: false,
        })),
        votes: {},
        // A fresh writing window starts with nothing written; a fresh voting
        // window has no drafts to carry, so this is a no-op on that edge.
        drafts: phase.to === "creating" ? {} : room.drafts,
        cursors: phase.to === "creating" ? {} : room.cursors,
      };
    }
    return {
      // The whistle is the waiting room's one door, for the reason the draw
      // below happens here rather than earlier: a cancelled countdown must cost
      // nothing to undo. See `admitWaiting`.
      ...admitWaiting(room),
      // Read off the running order fixed at the close of voting.
      category: drawCategory(room, roll),
      phase: { name: "playing", endsAt: now + room.settings.durationSec * 1_000 },
    };
  }
  if (phase.name === "creating" && now >= phase.endsAt) {
    return closeCreating(room, now, roll);
  }
  if (phase.name === "voting" && now >= phase.endsAt) {
    // The global deadline closes voting into the same countdown the other two
    // triggers open, so a round always starts the same way.
    return closeVoting(room, now, roll);
  }
  if (phase.name === "playing" && now >= phase.endsAt) {
    return { ...room, phase: { name: "timesup", endsAt: now + TIMESUP_MS } };
  }
  if (phase.name === "timesup" && now >= phase.endsAt) {
    return {
      ...room,
      phase: {
        name: "scoring",
        results: scoreRound({ scorers: rosterOf(room), entries: room.entries }),
        // The reveal's zero. Every client counts its own lines from here.
        startedAt: now,
        skipped: false,
        selfMarks: NO_SELF_MARKS,
      },
      // Load-bearing, exactly as the clear at the voting edge is: `ready` means
      // "typing this round" on this side of the edge and "seen enough of the
      // results" on the other. Carried across, `settle` would bank the round
      // and skip the whole reveal before anyone had read a word of it.
      players: room.players.map((p) => ({ ...p, ready: false })),
    };
  }
  return room;
}

export type RejectReason =
  | "not-playing" | "empty" | "too-long" | "duplicate" | "limit" | "too-short";

export type SubmitResult = {
  room: Room;
  accepted: boolean;
  reason?: RejectReason;
};

/**
 * Everything an entry must satisfy once a phase gate has let it through.
 * Shared by `submitEntry` and `flushEntry` so the two paths cannot drift: a
 * duplicate check that applied on one and not the other is exactly the gap two
 * copies of these rules would open.
 */
function addEntry(
  room: Room,
  playerId: PlayerId,
  trimmed: string,
  now: number,
): SubmitResult {
  // The sender must be a seated player, and this is not covered by the roster
  // filter below: the scorer lookup falls back to `[playerId]`, so without this
  // a waiting player's socket would have its words accepted into `entries`
  // under its own key — invisible to the reveal, but archived as words in a
  // round they were not in. It answers the same reason a phase mismatch does,
  // because it is the same fact: this player is not in this round.
  //
  // It sits here rather than in `submitEntry` — where it first landed — so
  // that `flushEntry` is gated by it too. A waiting player's half-typed buffer
  // is no more theirs to submit than a finished word would be, and that is
  // exactly the kind of gap a second copy of these rules would open.
  const me = room.players.find((p) => p.id === playerId);
  if (!me || inWaitingRoom(me)) {
    return { room, accepted: false, reason: "not-playing" };
  }
  if (trimmed.length > MAX_ENTRY_LEN) {
    return { room, accepted: false, reason: "too-long" };
  }

  const norm = normalize(trimmed);
  // Punctuation-only survives trim() but normalizes to nothing.
  if (norm === "") return { room, accepted: false, reason: "empty" };

  // The list this entry competes against is the *scorer's*, not the player's:
  // with teams on that is the whole team's merged list, so a word a teammate
  // already wrote is a duplicate and MAX_ENTRIES is a per-team cap. Storage is
  // unchanged — the entry still goes under its own author's key.
  const scorer = rosterOf(room).find((s) => s.members.includes(playerId));
  const own = (scorer?.members ?? [playerId]).flatMap((id) => room.entries[id] ?? []);
  if (own.length >= MAX_ENTRIES) return { room, accepted: false, reason: "limit" };
  if (own.some((e) => normalize(e.text) === norm)) {
    return { room, accepted: false, reason: "duplicate" };
  }

  const mine = room.entries[playerId] ?? [];
  const entry: Entry = { text: trimmed, at: now, by: playerId };
  return {
    room: {
      ...room,
      entries: { ...room.entries, [playerId]: [...mine, entry] },
      lastActivityAt: now,
    },
    accepted: true,
  };
}

/**
 * Kept out of `reduce` because it hands its caller a `SubmitResult` —
 * accepted or not, and why — so `party/server.ts` knows whether to send an
 * `entryAck`; an ordinary `RoomEvent` only ever gets a new `Room` back.
 * `flushEntry` below answers back the same way and is kept out for the same
 * reason. The rules that actually gate an entry — duplicate, `MAX_ENTRIES`,
 * `MAX_ENTRY_LEN` — live in `addEntry`, not here: a third path onto `entries`
 * belongs there too, or it is a second copy of these rules free to drift from
 * the first.
 */
export function submitEntry(
  room: Room,
  playerId: PlayerId,
  text: string,
  now: number,
): SubmitResult {
  if (room.phase.name !== "playing") {
    return { room, accepted: false, reason: "not-playing" };
  }
  const trimmed = text.trim();
  if (trimmed === "") return { room, accepted: false, reason: "empty" };
  return addEntry(room, playerId, trimmed, now);
}

/**
 * The buffer a player still had in the box when the round ended, submitted for
 * them. Separate from `submitEntry` rather than a flag on it, so that being
 * accepted late never becomes something an ordinary submit can ask for.
 *
 * **The window is `timesup`.** The phone cannot fire this until it learns the
 * round is over, which is a round trip after the alarm that ended it — gated on
 * `playing` alone it would refuse every flush it exists for. `timesup` closes
 * at the tick that computes `Results`, so that boundary is the honest one:
 * past it the scores exist and the word is genuinely too late.
 *
 * `at` is `now` and is deliberately not clamped back to the deadline. A flushed
 * word sorts last in the team merge and last in the reveal because it was.
 */
export function flushEntry(
  room: Room,
  playerId: PlayerId,
  text: string,
  now: number,
): SubmitResult {
  if (room.phase.name !== "playing" && room.phase.name !== "timesup") {
    return { room, accepted: false, reason: "not-playing" };
  }
  const trimmed = text.trim();
  if (trimmed.length < MIN_FLUSH_LEN) {
    return { room, accepted: false, reason: "too-short" };
  }
  return addEntry(room, playerId, trimmed, now);
}

/**
 * Whether this player may end the room outright. Host-only, like every other
 * host action — but unlike them it produces no new `Room`, because the room
 * stops existing. It is a predicate rather than a `RoomEvent` for exactly that
 * reason; the Durable Object carries out the teardown.
 */
export function canEndGame(room: Room, playerId: PlayerId): boolean {
  return room.hostId === playerId;
}

/**
 * One alarm serves three jobs: advancing a timed phase, reaping a room nobody
 * came back to, and ending a room whose host walked off.
 */
export function nextAlarmAt(room: Room): number {
  const phase = room.phase;
  // A held round has no deadline to wake for, so the alarm falls back to its
  // other job. That is deliberately the ordinary idle horizon rather than a
  // longer paused-specific one: `alarmOutcome` answers a stale room with
  // `touch` while anyone is still connected, so a paused game is kept alive by
  // the people in it and reaped like any other once they all leave. A room
  // paused and abandoned should not outlive one that was simply abandoned.
  //
  // The `paused` check sits inside the condition rather than in a named
  // boolean above it, because tsc only narrows `phase` through the test it
  // can see here.
  //
  // `creating` was missing from this list until it caused a real, visible bug:
  // without it, the writing phase's alarm was scheduled off the 15s idle-touch
  // horizon instead of its own 60s deadline, and a room with any activity kept
  // resetting `lastActivityAt` and re-arming 15s out. The alarm still fired and
  // still checked the real clock each time — `tick` doesn't trust `nextAlarmAt`,
  // it re-checks `now >= phase.endsAt` — so the phase never hung forever, but it
  // could sit up to ~15s past its own deadline waiting for the next touch-cycle
  // alarm to happen to notice, which read on screen as the writing timer idling
  // at 0:00 before the room moved on to voting.
  const base =
    room.paused === null &&
    (phase.name === "countdown" ||
      phase.name === "voting" ||
      phase.name === "playing" ||
      phase.name === "timesup" ||
      phase.name === "creating")
      ? phase.endsAt
      : room.lastActivityAt + IDLE_REAP_MS;
  if (room.hostGoneAt === null) return base;
  // The host deadline can fall mid-round, before any phase deadline, so it
  // has to be able to pull the alarm earlier — never later.
  return Math.min(base, room.hostGoneAt + HOST_GRACE_MS);
}

/**
 * What a fired alarm means. Since `nextAlarmAt` serves double duty, the
 * handler has to work out which of the two jobs woke it.
 *
 * - `advance` — a phase deadline passed; broadcast the new phase.
 * - `touch`   — nothing to advance and the room is stale, but someone is
 *               still connected, so push the horizon out instead of reaping.
 * - `rearm`   — nothing to do; persist to re-arm the next alarm.
 * - `reap`    — delete the room. Either stale and empty (`expired`) or the
 *               host never came back (`host-left`); the two differ only in
 *               what the closing sockets are told.
 *
 * **Order matters and is the whole point of this function.** A phase deadline
 * must be evaluated before the idle horizon: a round is `DEFAULT_DURATION_SEC`
 * (30s) but the horizon is `IDLE_REAP_MS` (15s), so any round whose players go
 * quiet for its back half looks stale at exactly the moment it is supposed to
 * end. Checking staleness first would swallow the tick that ends the round and
 * defer it to a second, re-armed alarm — the round visibly hangs on "0:00".
 *
 * Lives here rather than in the Durable Object because it is a rule, not
 * plumbing, and because only `shared/` is under test.
 */
export type ReapReason = "expired" | "host-left";

export type AlarmOutcome =
  | { action: "advance"; room: Room }
  | { action: "touch"; room: Room }
  | { action: "rearm" }
  | { action: "reap"; reason: ReapReason };

export function alarmOutcome(
  room: Room,
  now: number,
  /** Whether any socket is still open for this room. */
  hasConnections: boolean,
  /** Uniform [0,1) for the category draw — see the tick event. */
  roll: number,
): AlarmOutcome {
  // Outranks the phase deadline below — the one case that legitimately does.
  // A round with no host behind it has nothing to advance *to*: nobody can
  // start the next one, so finishing this one only strands the players on a
  // results screen that never moves.
  if (room.hostGoneAt !== null && now >= room.hostGoneAt + HOST_GRACE_MS) {
    return { action: "reap", reason: "host-left" };
  }

  const next = reduce(room, { t: "tick", now, roll });
  if (next !== room) return { action: "advance", room: next };

  if (now < room.lastActivityAt + IDLE_REAP_MS) return { action: "rearm" };

  // `lastActivityAt` only moves on state-changing events, so a host sitting in
  // an empty lobby — nobody has joined, nothing to react to — looks exactly
  // like an abandoned room. A live connection means someone is actually still
  // here; bump the clock and let them be.
  if (hasConnections) return { action: "touch", room: { ...room, lastActivityAt: now } };

  return { action: "reap", reason: "expired" };
}
