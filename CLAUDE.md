# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

w104 is a Jackbox-style party game: players join from their phones, one device
("create lobby") becomes the non-playing shared/TV screen. Everyone races to
list items in a category before a timer runs out; scoring is Boggle rules — a
word scores only if no other player wrote it.

v1 scope is a match of 1–10 rounds, with the host setting round count and a
per-round timer from 15 seconds to 10 minutes. **Out of the box it is three
rounds of three minutes, teams off, built-in categories** — the defaults live
in `shared/categories.ts` and `shared/gamemodes.ts`. The category is no longer
fixed: up front, the room votes once on a ballot of **8 categories drawn per
match from `CATEGORY_POOL`**. When voting closes the most-voted categories
become the running order, **least popular first**, so the favourite is the last
round. This match structure and the voting phase have
landed — see `docs/superpowers/specs/2026-07-26-match-structure-design.md` and
`docs/superpowers/specs/2026-07-26-category-voting-design.md`. The long
product wishlist (`Project W-104.md`, untracked) is deliberately *not* built —
see "Out of scope" in the design specs before adding anything from them.

The host configures the match from two lobby drawers — **Game modes** (left)
and **Game settings** (right). Modes and their settings are declared in
`shared/gamemodes.ts`; adding a gamemode is a catalog change, not a layout
change. See `docs/superpowers/specs/2026-07-27-gamemode-drawers-design.md`.

A match can also be played in **teams**. The Team Count setting (off, or 2–10)
inserts a team-selection phase between the lobby and category voting, gives
each team one shared word list, and scores and places teams rather than
players. Category voting stays individual. See
`docs/superpowers/specs/2026-07-27-teams-design.md`.

## Commands

Requires Node 22 (`.nvmrc`). Two terminals for a working local setup:

```bash
npm run dev:party    # wrangler dev — realtime Worker on 0.0.0.0:8787
```

```bash
npm run dev          # Vite web app on :5173 (binds all interfaces)
```

- `npm test` — Vitest, runs `shared/**/*.test.ts` only (806 tests)
- `npm run test:watch` — watch mode
- `npx vitest run shared/scoring.test.ts` — one file
- `npx vitest run -t "allowedEdits"` — one test/describe by name
- `npm run typecheck` — **two** tsc projects: `tsconfig.json` (src + shared, DOM
  libs) and `tsconfig.worker.json` (party + shared, workers-types). A change to
  `shared/` must typecheck under both.
- `npm run build` — typecheck then `vite build`
- `npm run deploy:party` — `wrangler deploy` (CI does this on merge to `main`)

Manual smoke test: open `?p=1` (creates the lobby, is the TV), `?p=2`, `?p=3`
(join with that code). `?p=` namespaces each tab's localStorage so three tabs
act as three players instead of fighting over one seat — see
`src/net/identity.ts`. Three real phones on the same wifi is the better test;
that needs `VITE_PARTYKIT_HOST` set to the machine's LAN IP (`.env.example`,
`HOSTING.md`).

## Architecture

Two independently deployed pieces: a React SPA (Vercel) and a PartyServer
Worker (Cloudflare). One SQLite Durable Object per room; **the room code *is*
the DO name**, so there is no registry or lookup table.

```
shared/   pure game logic — no DOM, no Cloudflare runtime, fully unit-tested
party/    server.ts — thin DO shell: persist, broadcast, schedule alarms
src/      React client — net/room.ts socket store + screens/{host,player}
```

`middleware.ts` at the root is the fourth thing, and it is not part of either
deployment's code: it is Vercel Routing Middleware that password-gates every
**non-production** document request, because Hobby's own Deployment Protection
allows one external user and so cannot guard a staging site people are meant to
play on. It returns on line one when `VERCEL_ENV === "production"`, treats a
missing `STAGING_PASSWORD` as no gate at all (the call `JOIN_LIMITER` makes),
and imports nothing — returning `undefined` is the pass-through, which is what
keeps `@vercel/functions` and its 126 packages out of a six-dependency project.
It is named in `tsconfig.json`'s `include` so `npm run typecheck` covers it;
the one file that can lock everybody out of a deployment is the wrong one to
leave unchecked. See "The password gate" in `HOSTING.md`.

**It is also the only reason this repo's TypeScript version matters to Vercel,
and why `typescript` is held at `^5.9.3`.** A middleware file is the one thing
Vercel compiles itself — `@vercel/node` builds it, and on the CLI version their
build image currently runs (58.1.0) that compile drives the TypeScript *API*
and dies on TypeScript 7 with `Cannot read properties of undefined (reading
'readFile')`. CLI 59 shells out to the `tsc` executable and is fine, so this is
a rollout window rather than a permanent incompatibility: when their builders
reach 59, the pin can go. Nothing else in the repo cares — Vite transpiles
through esbuild and `tsc` only ever typechecks. Two more traps live in that
file's own comments, both of which cost a deploy each to find: a `/** */` block
inside `config` fails Vercel's static analyser with `Unhandled type:
"ColonToken"`, and a bare package name in `tsconfig.json`'s `types` cannot be
resolved from the temp directory Vercel compiles in.

`shared/rng.ts` is the one seeded generator, in a module of its own because its
two callers sit on opposite sides of the codebase: the reveal, which needs the
*same* deal on a replay, and `balanceTeams`, which needs a different one on every
press. `shared/reveal.ts` re-exports it, so its existing import sites are
unchanged.

The layering is the point: **all game rules live in `shared/`** so they test in
milliseconds. `party/server.ts` is plumbing only. If you find yourself writing a
rule inside the Durable Object, it belongs in `shared/reduce.ts` instead.

Two subsystems hang off the Worker:

- **The D1 score archive** — on no game path at all. `shared/archive.ts` maps
  `Room`/`Results` to row shapes (pure, so the `shared/**/*.test.ts` glob covers
  it); `party/archive.ts` is the only file that touches the `DB` binding;
  `migrations/` holds the schema. Every call goes through `ctx.waitUntil()` in
  try/catch that logs and swallows — **the archive is allowed to lose data, the
  game is not allowed to notice.** The game never reads it back.
- **The debug menu** (`src/components/DebugPanel.tsx`) — five sections. Two of
  them, experiment flags and free-tier usage (`party/usage.ts` behind
  `/debug/usage`), mutate no room: a flag is local to one device and the worst
  it does is change what that device sends (`flush-on-timeout` gates whether a
  half-typed word is submitted at the whistle, and is off by default). The other
  three **deliberately mutate a live
  room** — the round controls (pause, skip, auto-fill), the view jumper, and the
  bot bench — and are therefore host-only and enforced server-side. See "Debug
  menu" below.

Each keeps files in `shared/` that are **not** game logic — `shared/archive.ts`,
`shared/usage.ts`, `shared/views.ts`, `shared/bots.ts` — and for the same two
reasons: purity makes them testable under the existing vitest glob, and `party/`
and `src/` are separate tsconfig projects, so a type the client imported from
`party/` would drag the whole Worker into `tsconfig.json`. The archive and usage
files are imported by nothing in the game at all; the debug ones are reached only
through the events they define.

### State flow

The Durable Object is the sole authority. Clients hold a read-only replica,
replaced wholesale on each `state` push; every client action is a *request*.

- `reduce(room, event) -> Room` is a pure state machine (`shared/reduce.ts`).
  Returning the identical object means "no change" — `party/server.ts` and
  `reduce` itself both rely on that identity check, so never return a fresh
  object for a no-op.
- Phase transitions run off DO alarms, not client timers. `nextAlarmAt` serves
  double duty: the current phase deadline, or the idle-reap horizon.
- The pre-round↔countdown edge is *derived* in `settle()`, not commanded —
  anything that changes readiness re-evaluates it. "Pre-round" covers both the
  lobby before round one and the standings screen between rounds, guarded by
  `matchComplete` so readying up on the final standings cannot open a countdown
  for a round that does not exist. `startGame` is legal from lobby, team select,
  voting, and standings, and is still the one exception (host solo-start
  bypasses `MIN_PLAYERS`), and `reduce` skips `settle` for it. From a lobby with
  teams on it opens team select rather than a countdown.
- **`backToLobby` is legal from `playing` and `scoring` as well**, so those two
  screens can carry the same top-right back-out every other host screen does.
  Between them they abandon a round while it is being written and while it is
  being read, which is what a host pressing it is asking for, and that round
  never reaches the D1 archive for free: `maybeArchiveBank` keys off the
  `scoring -> standings` transition and neither of these is one. Both go all the
  way home, teams or not — the one-step-back rule belongs to the phases *before*
  round one, and from a round in progress there is nothing to step back into.
- **`backToLobby` clears `paused`**, for the reason the view jumper does. A hold
  belongs to the phase it was taken in, and one carried into a lobby freezes the
  room with no visible cause: `tick` returns early while it is set, so no
  readiness would ever open a countdown again. Both holdable phases — `playing`
  and `voting` — now have a back-out on screen while the hold is on.
- Voting is bookended by a countdown on both sides, so `countdown` carries a
  `to: "voting" | "playing"`. It is the one phase field that is stored rather
  than derived: two distinct countdowns now sit at `history.length === 0`, so
  there is nothing left to derive the destination from.
- **Opening `voting` clears every ready flag.** `ready` means "waiting in the
  room" before that edge and "votes spent" after it; carried across, the next
  `settle` closes voting before anyone has voted. It happens in exactly one
  place — the tick that opens `voting`. **Opening `scoring` clears them for the
  same reason** — see "The scoring reveal" — as does banking a round.
- **The readiness floor is `MIN_PLAYERS` in the lobby and 1 past it**
  (`readyFloor` in `shared/reduce.ts`). The lobby's floor is the one that is
  really a minimum — nobody's Ready button should start a match they would play
  alone, and the host's Start is the override that says so. Once the match is
  *running* the room is whoever is still in it: with a floor of `MIN_PLAYERS`
  there a solo host-started match could not reach round two, team select would
  not close for the last person standing on a team, and a game four of five
  people walked out of hung on a count it could no longer reach. A countdown
  answers for whichever phase it would fall back to, so the "would this open?"
  and "does it stay open?" halves cannot disagree about the same moment.
- The post-voting countdown is not readiness-cancellable **at all**, and that is
  not about the floor. On that side of the edge `ready` means "votes spent", and
  the 60-second deadline closes voting whether or not anybody spent theirs — so
  a room where one person never voted arrives there already not-ready, and
  tearing the countdown down would drop it through `backPhase` to the *lobby*,
  abandoning the match.
- The server implements `onAlarm()`, **not** `alarm()`. PartyServer's own
  `alarm()` initializes the object then calls `onAlarm()`; overriding `alarm()`
  skips `onStart()` on a cold wake, `this.room` stays null, and the round hangs
  forever.

### Invariants — breaking these is a defect, not a style choice

- **Word lists never enter `RoomState`.** `toRoomState()` in `shared/state.ts`
  is the privacy boundary: it strips `entries`, `lastActivityAt`, `kicked`.
  A player's words reach only their own socket (`yourEntries`), until `scoring`
  ships full `Results` to everyone.
- **No per-player entry counts in broadcasts.** Players must not see how many
  words rivals have. `submitEntry` deliberately does not broadcast.
- **`votes` is the deliberate exception to the broadcast boundary.** Unlike
  `entries`, it rides in `RoomState`: the host TV renders the full tally to the
  room by design, so guarding it would cost per-connection encoding for a
  secret that is already on the wall.
- **Timers broadcast an absolute `endsAt`, never per-second ticks.** Clients
  count down locally against `clockOffset` (`src/net/clock.ts`). Per-second
  broadcasts put a round at the mercy of party wifi.
- **Anything persisted must survive JSON.** DO storage serializes as JSON, so
  `entries` is a `Record` and `kicked` an array — a `Map`/`Set` comes back
  empty. Also add a defaulting fallback in `load()` for any new field, since
  `storage.get<Room>` is an unchecked cast over older stored rooms.
- **Durable Objects must stay on `new_sqlite_classes`** in `wrangler.jsonc`.
  `new_classes` requires a paid Cloudflare plan and breaks deploys.
- **WebSocket Hibernation is on (`static options = { hibernate: true }`), so no
  instance field survives between events.** Anything the `W104` class holds must
  be reloadable in `onStart()` — that is why `room`, `archive` and
  `kickedSessions` are all read from storage there. Adding a `private` field
  with meaningful state and no `onStart()` load is a defect that will look like
  intermittent amnesia rather than a crash. `Connection` state is the exception:
  `setState` serializes into the socket's own attachment, so `ConnState` rides
  with the socket. Hibernation is what keeps Durable Object *duration* off the
  free-tier ceiling — an idle pinned room costs ~83% of a day's allowance on its
  own.
- **Local dev stays plain http.** An https page cannot open a `ws://` socket, so
  no `--local-protocol https`.
- The host is not a player. A natural start *out of the lobby* needs 2+
  *connected* players all ready; the host's Start button force-readies everyone
  and can start solo. Past the lobby the floor is 1 — see `readyFloor`.
- **The round number is derived, never stored.** `currentRound(room)` is
  `history.length + 1`. A stored counter would have to increment when an
  inter-round countdown opens and decrement when it is cancelled; history only
  grows, and only at `showStandings`, so deriving makes a cancel a real no-op.
- **The running order is fixed when voting closes** (`Room.lineup`, built by
  `buildLineup` in `shared/voting.ts` for both pools). The top `roundCount`
  options are played in reverse order of votes; ties and unvoted fills are
  random. It is public: the TV badges each card with its round, and every
  countdown into a round names its category. `room.category` is still only set
  at the whistle. Randomness enters via a `roll` so `reduce` stays pure.
- **`Room.history` holds aggregates only, never words.** It rides in
  `RoomState`, so an `entries` field on `RoundSummary` would leak every past
  round to every socket — the same boundary `toRoomState` exists to hold.
- **The ballot is per match, not per app.** `CATEGORY_POOL` in
  `shared/categories.ts` is everything a stock round can be about; `Room.ballot`
  is the `BALLOT_SIZE` of them this match votes between, drawn by `buildBallot`
  at the tick that opens `voting` and cleared by `backToLobby`. Drawn *there*
  rather than when the countdown opens, for the reason the category itself is
  fixed when voting closes: otherwise cancelling and readying again re-rolls it
  until the room likes the ballot. Two entries are **templates** resolved at
  draw time (a random letter, a random colour), so one slot is a different round
  every match.
- **Everything reads it through `ballotOf(room)`, never `Room.ballot` raw.**
  Three legitimate cases have an empty one — a room stored before the field
  existed, a view jump that lands on a voting screen without passing the edge
  that draws it, and the lobby — and every reader has to answer *something*.
  The fallback is a pure function of the room code, so the server and every
  phone reach the same ballot without it being broadcast first.
- **The ballot is sized `max(BALLOT_SIZE, roundCount)`.** A match plays one
  category per round and never repeats, so a ten-round match needs ten.
  Every ordinary match is eight.
- **`random` is on the ballot, never in the pool.** `votableBallot(room)` is
  `ballotOf(room) + RANDOM_CATEGORY`, and only that is what `castVote` accepts,
  what the two voting grids render, what `voteShares` breaks remainder ties by and what
  the archive snapshots. `ballotOf` stays "the things a round can be about", so
  the draw's pool, `spentCategories`, `playedCategories` and the round header
  need no guard against it. **`voteShares`/`sharesOf` no longer default their
  `order`** — a default would have been some *other* room's ballot, which gives
  every category on this one an index of -1 and floats them all to the front of
  every tie. If `random` makes the
  running order, its round is given a category that did not otherwise make it.
- **Settings are validated against the active mode's descriptors, never against
  loose constants.** `shared/gamemodes.ts` is the single source of truth for
  which settings a mode exposes and what their bounds are; `setSettings`
  ignores any key the active mode does not declare, even when the field exists
  on `MatchSettings`.
- **`configuring` holds the countdown; it does not cancel it.** Opening a host
  drawer drops the phase back to `lobby` with **readiness untouched**, so
  closing lets `settle` derive a fresh countdown by itself. This is the exact
  opposite of `cancelStart`, which clears readiness precisely so the countdown
  stays down. The flag is cleared on host disconnect — otherwise a locked phone
  freezes the room until the grace reap.
- **A half-typed word is flushed at the whistle, and its window is `timesup`.**
  The text exists only in the browser, so the phone fires `flushEntry` on
  learning the round ended — a round trip after the alarm that ended it, which
  is why `flushEntry` accepts in `playing` *or* `timesup` where `submitEntry`
  accepts only `playing`. The window closes at the tick that computes
  `Results`; past it the scores exist. `MIN_FLUSH_LEN` is counted on the
  trimmed text as typed, never on the `normalize()` form. Both functions share
  `addEntry` for every other rule, so the duplicate, `MAX_ENTRIES` and
  team-merge checks cannot come to apply on one path and not the other.
  A flushed fragment that outscores the finished word is a known, accepted
  consequence — see §1 of the design.
- **The round's time warnings are derived on every client, never broadcast.**
  `warningsFor` in `shared/roundwarnings.ts` turns the round length into its
  marks; each client counts to them off the deadline it already has, the same
  arrangement the round timer and the reveal schedule use — nothing is sent.
  **They are a phone thing only.** `HostPlaying` renders no band: the TV has
  the clock and the draining bar up for the whole round, so a warning there
  tells the room something it can already see, and it lands over the category
  banner — the one thing that screen exists to show. The phone is where it
  earns its place, head-down with no clock in view, which is also why the
  phone's band holds a second at full opacity before fading
  (`.time-warning--player`) where `.reject-banner` does not. `variant: "host"`
  and `.time-warning--host` are kept but unrendered, so putting it back is one
  line. **The halfway mark is a candidate, not a member of the set** — it
  survives only when it clears the top of the tail by `WARNING_GAP_SEC`, and it
  must be checked *against* the tail rather than merged into it, or a
  15-second round keeps half at 7 and discards the more urgent 10. One
  hand-written test pins that; the property tests cannot, because the buggy
  form yields a single-element list that satisfies all of them.
- **`useRoundWarning` has no round identity of its own, and that is deliberate.**
  It seeds once per mount and relies on `PlayerView` rendering a
  *different component type* per phase, which React unmounts on regardless of
  key — between rounds the phase passes through `timesup`, `scoring`,
  `standings` and `countdown`. Hoisting the band to an overlay above that
  switch, the way the entry input is hoisted, would leave `fired` never
  resetting and warnings dead after round one. `viewNonce` is *not* what
  carries this; it only forces a same-screen debug refresh. Note this means a
  paused round is not a new round — an earlier design keyed on `phase.endsAt`,
  which resume rewrites, and cut a band short every time the host resumed.
- **The band is keyed on its mark, and the key is load-bearing.** Every mark of
  a round fires inside one mount, and `time-warning-fade` is `forwards` — it
  plays once on insertion then holds at zero. A static key
  would flash the first warning and silently update text under an invisible
  node for the rest. Same reason `.reject-banner` is keyed on `rejectedSeq`.

### Room codes and the connect budget

A code is one four-letter word from `CODE_WORDS` (`shared/words.ts`),
uppercased. Four letters because Landing's join control is four single-letter
`[A-Z]` boxes; real words because the code is read off a TV and shouted across
a room. Those two constraints are fixed; the length of the list is not.

- **The list length is a capacity number, not a cosmetic one.** Creation is
  self-guarding — the DO refuses an occupied code, the client rolls another,
  capped at `MAX_CODE_ATTEMPTS` — so a create fails at roughly
  `(live rooms / list length)^6`. At the original 85 words that was ~12% with
  sixty games running. `words.test.ts` floors the list at 600 for that reason;
  the old floor of 64 was what let an 85-word list through review.
- **The floor is slack on purpose, and words get deleted on taste.** A code has
  to survive being shouted across a room, so the list holds no homophones, no
  silent-letter spellings, no words with two pronunciations, no `grey`/`gray`
  variants and no function words — see the header in `shared/words.ts`. Striking
  another word off is a one-line change that needs no thought about anything
  else: nothing indexes into `CODE_WORDS`, and a live room keyed by a word just
  removed keeps working, because a room is found by DO name and never validated
  against this list.
- **No word list solves enumeration — the budget does.** A room's code *is* its
  DO name, so walking the code space enumerates every live lobby, and ~800
  codes is still only ~800 requests. `rateLimited()` in `party/server.ts`
  meters **every** request per client IP — connects, which is what set the
  number, and `/debug/usage`, which shares the counter rather than carrying a
  second `namespace_id` tuned against nothing. Growing `CODE_WORDS` only raises
  the cost of a sweep, it never closes it.
- **`JOIN_LIMITER` is optional in `Env`, and a missing limiter means no
  limiting.** `wrangler dev` requests carry no `CF-Connecting-IP` and an
  environment deployed before the binding existed has none — neither may fail
  closed and take the games down with it.
- **Each environment needs its own `namespace_id`** (1001 production, 1002
  staging). Counters are shared account-wide by that number, so a shared one
  would have phone testing spending the budget of people actually playing.
  Named environments do not inherit `ratelimits`, same as the other bindings.
- The budget sits above what `MAX_PLAYERS` phones behind one household NAT plus
  partysocket's reconnects can need, and far below a walk of the code space. It
  is per Cloudflare location and keyed on address, so it stops enumeration from
  one machine and not from a botnet — an accepted trade, since what a sweep
  yields is joinable lobbies, never word lists (`toRoomState` strips them) and
  never a running game (`onConnect` refuses it).

### Identity, sessions, and kicks

Three distinct ids, easy to confuse:

- `playerId` — UUID in `localStorage`, stable across reloads so a locked phone
  reclaims its seat and its words.

**No two people in a room wear the same avatar, and the server is what says
so.** `shared/avatars.ts` holds the list — moved out of `AvatarPicker.tsx`,
which re-exports it so no import site changed — plus `takenAvatars`,
`avatarAvailable` and `avatarFor`. `join` keeps the requested emoji if it is
free and is dealt a random free one if it is not (which is also the no-choice
case, since a first-time phone arrives carrying a placeholder); `setProfile`
**takes the name and refuses only the emoji**, because the lobby sends the pair
on every keystroke and dropping the whole message over a taken avatar would
make the name field stop working for reasons nobody can see. The picker fades
what is taken and disables it, but that is a courtesy — the boundary is
`reduce`. `avatarFor` seeds off the room code, the player id and the moment, so
`reduce` stays pure without `join` growing a `roll` on the wire, and two phones
joining on the same millisecond are not handed one face. A **disconnected**
player keeps their avatar, the way they keep their seat and their words; a
kicked one releases it. Bots count as wearers — a bot is meant to be
indistinguishable from a player who picked well, which cuts both ways.
**Losing the socket and giving up the seat are different things.** A disconnect
leaves the player in the room, greyed out, so a locked phone reclaims its seat
and its words — which is right for a phone that died and wrong for somebody who
meant to leave. `leaveRoom` is the deliberate version: everything a kick does to
the room, minus the ban, and not host-only since it only ever acts on the
sender. Lobby and its countdown only — walking out mid-match would leave a
half-scored round and a hole in the standings, and closing the tab is still
there for anyone who wants it. **The waiting room is the exception, in every
phase**: that rule is about the damage of leaving a match in progress, and a
latecomer is not in one.

- `session` — fresh per `connect()` call. partysocket reuses the query string
  across its *own* auto-reconnects, so a matching session means "the kicked
  socket is retrying itself" (stay banned) and a new one means "the player came
  back through Landing" (ban lifts).
- `_pk` — partysocket's connection id, **stripped in the Worker fetch handler**
  because it is reused across reconnects and would collide in PartyServer's
  connection map.

A kick is durable for the room's lifetime (`backToLobby` does not clear it) and
is enforced at the connect gate, before `join` can seat anyone.

**`kickedSessions` is persisted, not an instance field**, and hibernation is
why. An absent entry is treated as "still banned" — the safe direction — so an
in-memory copy lost to eviction would leave a kicked player unable to rejoin at
all rather than letting a stale socket slip through. That was already true on a
cold wake before hibernation; it was just rare enough not to notice. Stored as
a `Record<PlayerId, string[]>` because DO storage is JSON and a `Map` of `Set`s
comes back empty.

Known gap, pre-existing: kicking a player who is *already disconnected* records
no sessions, so their next connect finds an empty array, matches nothing, and
lifts the ban immediately.

**The room this device is in is persisted too, and only for a host**
(`getSession` in `src/net/identity.ts`), and `App` seeds its `session` state
from it and reconnects on mount. That is what survives a *discarded page*: a
locked TV keeps its socket and partysocket retries on its own, but a browser is
free to throw the tab away, and a discarded tab comes back as a cold load with
no React state at all — which without this strands a room full of people on a
screen nothing is driving. `RoomStore.connect` also re-dials on
`visibilitychange`/`pageshow`/`online`, because a suspended tab's retry timer
fires late and on a backoff computed while nobody was looking. That re-dial is
within a live page and is untouched by any of this: a locked phone still keeps
its seat and its socket, and only a genuine reload goes to Landing.

- **A player refreshing always lands on Landing, code boxes empty.** The phone
  is the device somebody picks up to join *the next* room, so resuming into the
  last one is the app making that call for them. `SavedSession["role"]` is
  narrowed to `"host"` so a player session is *unwritable* rather than
  written-and-ignored, `getSession` refuses one off an older build's key
  anyway, and `newSession` **clears** on a player join rather than skipping the
  write — a device that hosted and then joined elsewhere would otherwise still
  carry the old host code and reclaim it on the next refresh. Nothing is lost
  by the trip: `playerId` is stable and a disconnect leaves the seat greyed out
  rather than empty, so retyping the same code returns the player to their own
  words.
- **A failed resume is not a failed join.** Nobody typed the code, so
  `no-such-room` sends the device to Landing with the ended banner rather than
  an error beside the code boxes — the trip a host makes when their own room is
  reaped out from under them, which used to be a dead-end `ErrorScreen`. With
  the resume host-only this is now the *only* way `resuming.current` is ever
  true, and the `typed` test in that effect reads correctly either way.
- **A resumed host connect carries no `intent: "create"`,** or a host who slept
  through the reap would silently open a second empty room on the same code. The
  connect gate refuses a `role=host` connect to a room with a different `hostId`
  for the matching reason: `claimHost` would ignore it and leave that device
  parked on a host screen driving nothing.
- Resuming is bounded by a window in `identity.ts`, and that window is only
  about how long *trying* is worth it. The server is the real gate — an
  abandoned room is reaped seconds after its last socket closes.

### Teams

- **The unit of scoring is a `Scorer`, not a `Player`.** `rosterOf(room)` in
  `shared/teams.ts` returns one scorer per player when teams are off and one
  per *non-empty* team when they are on — and it is the only place the "empty
  teams do not score" rule lives, so no render site has to re-check.
- **Membership lives on `Player.teamId`, never on `Team`.** One source of
  truth, so nobody can be on two teams and no member list can desync. A team's
  roster is derived by filtering `players`, which gives it a stable order free.
- **Entries stay keyed by `PlayerId` even in team play.** A team's list is its
  members' lists merged by `at`. Keying by team would have meant a persistence
  migration, a second shape for `toRoomState`, and a special case for a player
  kicked mid-round; this way a kick already scrubs their words.
- **`ready` in the `teams` phase is derived from membership.** `joinTeam` and
  `leaveTeam` own the flag and the `ready` event is rejected there — the same
  arrangement `castVote`/`resetVotes` have during voting. This is why there is
  no unready button: leaving a team *is* the unready.
- **An open team-name editor holds the countdown, exactly as an open host
  drawer holds the lobby's.** `Player.naming` is set on focus and cleared on
  blur, and `settle` refuses to open the `teams` countdown while any *connected*
  player has it. Membership alone would count a player who is mid-rename as
  ready and take the phase out from under the word — the failure `commitDraft`
  avoids in `creating` by making the commit be the ready, which renaming cannot
  do because joining is what readied you. It can only ever hold: a locked phone
  is already outside `everyoneReady`, the host's Continue skips `settle`, and
  the flag clears on disconnect, on `leaveTeam` and at `enterTeams`. **It also
  brakes a countdown already running**, the way leaving a team does: renaming is
  legal throughout team select, countdown included, so without that the phase
  would turn over mid-word five seconds later. Only where `backPhase` is
  `teams`; `naming` is not settable anywhere else. The phone therefore never
  dims its name editor — `countdown-dim` carries `pointer-events: none`, which
  had made it unreachable for exactly the five seconds it was most wanted.
- **A team being renamed wears `TeamNaming`**, above its badge on the TV panels
  and the phone tiles alike. `isBeingNamed` in `shared/teams.ts` derives it from
  *connected* members, the same population the hold counts, so the tag and the
  hold cannot disagree. It is absolutely positioned and the two grids carry its
  clearance in their padding and row gap: a tag that took height would move the
  tile a thumb was already reaching for.
- **Stragglers are auto-assigned at the host's Continue, and again at the tick
  that opens `voting`.** Assigning at Continue is what keeps `ready` honest —
  it means "on a team", and a force-ready over a teamless player is a flag with
  nothing behind it and nothing for them to leave. The countdown stays fully
  cancellable either way: anyone, including someone just placed, can leave and
  have `settle` drop the room back into team select. The tick is the backstop
  for the one case Continue cannot see — readiness counts only *connected*
  players, so a phone that died in team select arrives at the whistle teamless.
- **Switching teams mid-countdown puts the full five seconds back**, in
  `joinTeam` itself. Leaving already stops the count dead (it clears `ready` and
  `settle` drops the room back into team select), but a switch keeps the flag
  set, so without this a change of mind on the last second is carried into
  voting with nobody able to react to it. It cannot be left to `settle`: the
  countdown out of the host's Continue is force-readied, so `settle` has nothing
  to re-derive.
- **Team panels never move on the phone either.** `PlayerTeams` renders the full
  roster of teams in colour order and joining one changes what a tile *says*,
  never where it sits — the tile you tapped is still under your thumb. The name
  editor and the Leave button therefore live in fixed-height slots, or joining
  would resize the grid between them. Every tile carries its members by name as
  well as by face, and your own name is inverted into an ink pill: Bungee has one
  weight, so "bolder" cannot be a `font-weight`, and an accent-filled pill would
  read differently on each of the ten colours.
- **`cancelStart` is rejected on the teams countdown.** It clears readiness so
  `settle` cannot re-open the countdown, which would wedge a room landing back
  in `teams` with everyone still on a team and no way to become ready again.
  `HostTeams` therefore renders no Stop button. It does render **Back to room
  throughout**, countdown included — abandoning team select is a different
  thing from pausing it, so `backToLobby` is legal wherever `inTeamSelect` is.
- **With teams on, `backToLobby` out of `voting` steps back to `teams`,** not
  to the lobby — one step, not all the way home. `enterTeams` keeps the
  existing teams when the count still matches, so the names players typed
  survive the trip; membership does not, which is also what stops `settle`
  closing team select again the instant it opens.
- **A rename never recolours.** `Team.colorIndex` is written once at creation;
  the colour is what the room navigates by.
- **Team panels are fixed-width and wrap; they never rescale.** `.team-grid`
  is `repeat(var(--cols), 228px)`, not `1fr` tracks. Adding a team adds a
  panel — players are aiming at a colour on a TV, and a target that moves when
  somebody else joins is the one thing this screen cannot do. **Height is the
  opposite**: rows are `auto` and a panel grows to hold its whole roster, since
  a list that scrolls inside a panel on a TV is hiding people who are in the
  room looking at it. The grid takes the overflow instead, under
  `align-content: safe center` — plain `center` would put its first row out of
  reach above the scrollport.
- **Auto sort deals everybody, at random, every press.** `balanceTeams` takes a
  `roll` from the caller like the category draw does: it must be able to give a
  different answer to a second press, and `reduce` must stay pure. It no longer
  has a stragglers-only branch — the case it is actually pressed for is six
  people who all piled onto Red, and leaving the ones who chose where they were
  meant it could not fix that. Bots are dealt like anyone else. Order out is
  order in; only `teamId` moves.
- **A team is named by `TeamBadge`, on every screen that shows one.** The
  tilted name tab in the team's accent, overhanging the card's top-left corner
  — team select on the TV and on the phones, the round, and the results. It is
  a component (`src/components/TeamBadge.tsx`) rather than a rule per screen,
  and it sets `--accent` itself so it is correct wherever it is dropped. A card
  that carries one needs `position: relative`, top padding, and **no**
  `overflow: hidden`, or the overhang is shaved off.
- **The accent is never a border.** It rides the badge; the card's ink outline
  stays continuous and one weight on all four sides. A `10px` accent border
  against `3px` sides flares the corners the radius rounds, and `--accent` is
  set inline only for a *team*, so on a solo card the whole border declaration
  resolves invalid and that edge loses its stroke entirely. Every accented
  surface is now on a badge; the standings card was the last holdout and went
  away with the podium rewrite.
- **The shared list reaches teammates by `sendTo`, never `broadcast`.** On an
  accepted entry the server pushes `yourEntries` to that team's connected
  members only — the "no per-player entry counts in broadcasts" boundary is
  untouched — and sends it *before* the `entryAck`, so the authoritative copy
  lands ahead of the message that retires the client's optimistic one.

### Custom categories

The `categorySource` setting (`shared/gamemodes.ts`, a `choice` descriptor) swaps
the built-in `CATEGORIES` list for one the room writes itself. It inserts a
`creating` phase before category voting: everyone fills a quota of numbered
slots, those become a pool of **author-blind** cards, and each player is dealt
`hands` to vote from instead of the whole ballot. All of it lives in
`shared/customCategories.ts`; `shared/reduce.ts` owns the phase.

- **Every rule is arithmetic in one module.** `quotaFor(players, rounds)` says how
  many cards each person writes, `voteBudgetFor()` how many votes they get,
  `exposureFor` how many hands a card appears in. `buildPool` turns drafts into
  cards, `buildDeal` turns the pool into hands, `boardCards`/`customShares`/
  `buildLineup` in `voting.ts` do the board and the running order. Pure, so it tests under the
  existing `shared/**/*.test.ts` glob.
- **`buildDeal`'s exposure is EXACT, not ±1, and no filter may ever be added to
  its walk.** Equal exposure is the only thing making the vote fair — a card seen
  by more people wins more often for no reason anyone chose. The offset walk is
  exact *by construction* whether or not `players - 1` divides the exposure, and
  a filter would break it silently. If a test fails there the walk is wrong; do
  not repair it with a filter. `toHands`'s filters are the within-hand rule and
  its tie-break, and are not on the exposure path.
- **Authorship is secret until it is not.** `publicPool` nulls every `authorId`
  and `toRoomState` strips `drafts` and `deal` outright, so a player's own slots
  and hands reach only their own socket (`yourDrafts`/`yourHands`), exactly as
  `yourEntries` does. `Room.authorsRevealed` flips in **one place** —
  `closeVoting`, on the way out of `voting` — and every authorship affordance on
  every screen is gated on it, never on `authorId !== null`. Before the reveal
  *every* card's author is null, so an ungated "no author" branch labels the
  whole board.
- **`drafts` is top-level on `Room`, not inside the phase.** Losing a phone
  mid-phase must not lose what was typed, and a phase object is replaced on
  every transition. `cursors` and `slotStates` sit beside it; only
  `slotStates` — three states per slot, never text — is broadcast.
- **Both shuffles take a `roll` from the caller, and neither has a default.**
  `closeCreating` runs from `tick` (which carries one) *and* from `settle` (which
  does not), so `settle` derives one via `seedRoll(room.code, now)`. A defaulted
  seed would make the pool order and the deal computable offline and hand
  authorship to anyone who bothered. `reduce` stays pure either way, the same
  arrangement the category draw and `balanceTeams` have.
- **The rules bend at 1–2 players rather than falling back to the stock pool.**
  A room that small cannot satisfy never-own-card, so it does not try. See the
  spec's §3.4 — the design brief's "2 players" row is superseded.
- **Identical texts merge in the running order and at the close — never while voting is
  open.** Two people writing the same category get two cards in the deal, two
  tiles to vote on and two tallies on the open board: the hands are dealt per
  card, and a board that had already merged them would tell the room two people
  matched before anyone had voted, which is an authorship leak. At the close
  they become one card (`mergeBoard`) carrying the summed votes and **a chip per
  author**, so nothing is hidden — the reveal is already up by then, and the room
  learns the more interesting fact that two of them wrote it. The share is
  therefore keyed by text (`customTextShares`), on the TV *and* on the phone's
  recap: the running order sums by text, so a per-card figure reported a
  certainty as two halves of itself. `sharesOf` in `shared/voting.ts` is the
  largest-remainder arithmetic both keyings share — two roundings of the same
  votes that disagreed by a point would put the TV and the phones on different
  numbers.
- **The transition is an animation, not a phase.** `closeCreating` opens `voting`
  directly, so the 1120ms beat is owned by the *entering* screens and clocked off
  `phase.endsAt - VOTING_MS` (`src/transition.ts`). A client mounting mid-beat
  gets a negative CSS `animation-delay` and lands where the clock says instead of
  replaying it.
### The waiting room


Joining is legal in **every** phase now. Past the lobby a newcomer is seated
`waiting`, sits out whatever is running, and is dealt in at the next whistle.
See `docs/superpowers/specs/2026-07-31-waiting-room-design.md`.

- **`Player.waiting` is one optional flag, read through `inWaitingRoom`**
  (`shared/waiting.ts` — types only, so `teams.ts` can import it without a
  cycle). Absent on a room stored before it existed, which reads as seated, so
  it needs no `load()` fallback. `boolean` rather than `isBot`'s `true` literal
  because unlike `isBot` it is *cleared*.
- **Not to be confused with `isWaiting` in `shared/bots.ts`**, which means
  "not the one everybody is waiting on" and is about readiness. Nothing in the
  waiting room is called `isWaiting` for that reason.
- **The seating rule is `seatsNewArrival(room)`: the lobby, plus the one
  countdown that leads out of it.** Everything else waits, and that uniformity
  is what stops a newcomer holding a vote open or moving a team panel under a
  thumb — it costs the common case nothing, because admission is at the
  *whistle* and the whistle into round one is a whistle. Somebody arriving
  during team select or the vote plays round one and misses only the ballot.
  **The lobby's own countdown is the exception, and it is a fix rather than a
  carve-out**: no round has been played and no vote cast, so there is nothing to
  disturb, and seating them un-ready lets `settle` stand the countdown down by
  itself on the very next line. Seating them *waiting* put the room in two
  contradictory states — the countdown torn down anyway, while the newcomer's
  phone told them they had missed the start of a match that had not begun.
  Scoped by `backPhase`, so with teams on it answers `teams` and they wait; the
  count into round one is excluded by `to`, because the vote has happened, that
  countdown is not readiness-cancellable, and nothing could stand it down.
- **Inertness is four filters at the four places the rules already live.**
  `everyoneReady` drops them from `active` (both halves at once: not counted
  toward `readyFloor`, never asked whether they are ready); `rosterOf` drops
  them from the scorers, which is also where "empty teams do not score" lives;
  `submitEntry` refuses them; and `ready`/`castVote` are rejected. Everything
  downstream — the reveal, `placeRound`, `computeStandings`, `driverOf`, the
  archive — is then correct without knowing this exists. `membersOf` is
  deliberately *not* filtered: it is display truth, and the team tiles want to
  show a latecomer who has picked.
- **The writing phase is the sharpest case of that.** `quotaOfRoom` counts
  *seated* players, and it is the only way anything asks: the server sizes what
  it will accept by it and three screens size what they draw by it, so a phone
  counting one more person than the server does would draw a slot that cannot be
  written. Counting the waiting room would move everybody's quota the moment
  somebody walked in — slots appearing under a thumb mid-word, and
  `hasWrittenAll` silently un-readying whoever had finished. `writeSlot`,
  `moveCursor` and `clearDraft` all refuse a latecomer, and `closeCreating`
  builds the pool and the deal from `writersOf` alone: an author who never wrote
  would put house cards under their name in the authorship reveal, and a hand
  nobody can spend costs every card in it its exposure.
- **`admitWaiting` runs at the `countdown -> playing` tick and nowhere else**,
  beside the category draw and for the same reason: admitting when the countdown
  *opens* would have to be undone when it is cancelled. At the whistle, a
  cancelled countdown is a genuine no-op and a team picked during the count still
  gets you in — **the card is not the deadline, the whistle is.** Two conditions,
  both about honesty: connected, and on a live team when teams are on.
- **Nothing places a latecomer on a team.** `assignStragglers` and
  `balanceTeams` both skip them, and so does `startGame`'s force-ready. Their
  pick is theirs; without one they are simply not admitted. `joinTeam` from the
  waiting room also does **not** re-stamp a running countdown — a latecomer who
  could extend it repeatedly could stop the match — and `setTeamName` stays
  team-select-only.
- **The flag is cleared by `backToLobby` and by the view jumper**, which admits
  on every target but `lobby`: a jump is a teleport, not a promise.
- **`RoomChip` carries the waiting strip itself**, the `TeamBadge` arrangement,
  so it is correct wherever the chip is dropped rather than being a rule six host
  screens have to remember. One arrival gets a face and a name, two or more get
  faces only — five names would compete with the room code, which is the one
  thing in that corner that must not move. A hollow badge means "no team yet",
  which is the host's only view of what is holding somebody out.
- **The waiting room carries the name field and the avatar picker**, because it
  is the *only* screen a latecomer sees before they are dealt in — they never
  pass through the lobby, so without it they would play their first round as
  whatever name and random face they arrived with. It sits below the team
  picker: with teams on, picking one is what gets you into the round and this is
  optional tinkering while you wait. `.player-waiting__stage` scrolls, which no
  other locked phone screen does — ten team tiles plus a 200px profile card has
  nowhere else to go, so the box asks for the scroll rather than the page.
- **`PlayerWaiting` renders ahead of `PlayerView`'s phase switch** — a waiting
  player is not on the room's screen at all. It has **no Ready button**, which
  is the design: the countdown that admits them was opened by the seated
  players' readiness on their own account, and a latecomer able to un-ready out
  of it could hold the match open indefinitely. The team grid is
  `src/components/TeamGrid.tsx`, shared with `PlayerTeams`.
- **The archive re-emits the game-start rows at each bank**, seated players
  only. `word.player_id` has a foreign key onto `player`, D1 enforces it, and
  those rows were written once at match start — so a latecomer's words would
  have failed their whole chunk. Every statement there is already idempotent,
  which is the property being spent; seated-only is because `participation` is
  `DO NOTHING` and a row written before admission would freeze a null team.

### Debug menu

Mostly off every game path — the Usage section is deletable without the game
noticing. Three sections are the exception: **Debug**, **Views** and **Bots** are
the only things outside normal play that mutate a live room, and all three are
host-only and enforced on the server. **Experimental is a fourth, in part**: its
on/off switches are local to the device, but the reveal-speed slider is not and
cannot be — see `Room.revealLineMs` below.

The Debug section holds the round controls.

- **Its three controls are host-only, enforced on the server.** `debugPause`
  and `debugSkip` are rejected in `shared/reduce.ts`; `debugFill` is rejected in
  `party/server.ts`. The panel also disables the buttons for non-hosts, but
  **that is a courtesy, not the boundary** — the panel renders in production, so
  the server assumes the buttons are missing.
- **Hold and skip cover `playing` *and* `voting` — `isHoldable` is the list.**
  Those are the two phases running a deadline a room can still be *deciding*
  against; the countdown and `timesup` are short fixed screens on their way
  somewhere. Auto-fill is `playing` alone, because it writes words. Every screen
  showing a holdable deadline must pass `room.paused` as `useRemaining`'s third
  argument — both voting screens do — or the clock runs to 0:00 under a phase
  that is merely stopped.
- **`Room.paused` holds the milliseconds remaining, not the moment of
  pausing.** `phase.endsAt` is absolute and a pause must survive an arbitrary
  wait; resuming is `endsAt = now + paused`. While it is non-null `phase.endsAt`
  is stale by design, so `tick` returns early and every client timer reads the
  banked figure through `useRemaining`'s third argument instead of counting to
  a dead deadline.
- **A held round falls back to the ordinary idle horizon**, not a longer
  paused-specific one. `alarmOutcome` answers a stale room with `touch` while
  anyone is connected, so the people in the room keep it alive and an abandoned
  paused room reaps like any other.
- **`debugSkip` moves the deadline to now rather than transitioning itself**,
  so the round ends down the exact path a natural expiry takes — scoring, the
  archive write and the standings hand-off cannot drift from the real one.
- **Auto-fill loops `submitEntry`** rather than writing `entries` directly, so
  phase, duplicates-within-a-scorer, `MAX_ENTRIES` and the team-merged list all
  still apply. `fillWordsFor` in `shared/debug.ts` deals from a shared sub-pool
  so the lists *deliberately overlap* — independent draws would leave nothing
  for the Boggle rule to strike through.

**The view jumper** (`shared/views.ts`, the Views section) puts the whole room —
TV and phones — on any screen, and jumping to the screen already showing is the
panel's refresh button.

- **`VIEWS` is the catalog and the gate.** It is not the same list as
  `Phase["name"]`: `countdown` renders two different screens, so it appears twice
  and `currentView` tells them apart. `to` off the wire is checked with `isViewId`
  — an unknown id would fall off the end of `jumpTo`'s switch and return
  `undefined` as a `Room`.
- **A jump is not a phase transition.** `jumpTo` builds the target phase and
  leaves `history`, `settings` and `votes` alone — the point is to look at one
  screen without losing the state that makes it worth looking at. It is host-only
  and legal from **every** phase; a legal-phase list would be a jumper that could
  not reach most of what it lists.
- **`debugJump` is the second event `reduce` skips `settle` for.** Readiness is
  *forced* for a countdown target and *cleared* for every untimed one, and both
  halves are load-bearing: `settle` would tear down a countdown on a room below
  `MIN_PLAYERS`, and a fully-ready room arriving at `lobby`/`voting`/`scoring`
  would settle straight back out of the screen the jump just asked for.
- **`Room.viewNonce` is the remount key, and it rides in `RoomState` on
  purpose.** `HostView` and `PlayerView` key their phase screen on it, so a bump
  restarts CSS animations *and* screen-local state. Re-stamping the phase clock
  is not enough — `HostScoring` holds the swap, podium and footer in local state
  seeded at mount. It is public for the same reason FAST FORWARD is: a refresh
  the TV kept to itself would leave the phones on a reveal the room has been
  taken back to the start of.
- **The two views made of a round are stood up by `party/server.ts`, not
  `reduce`.** `jumpToView` chains `playing` → `fillEveryList` → `scoring`,
  because writing `entries` is the one mutation `reduce` deliberately does not
  own. Standings additionally requires an empty `history` before it synthesizes,
  or every refresh press would bank another round and the match would grow one
  per press.
- **Synthetic rounds stay out of the D1 archive for free.** `maybeArchiveBank`
  reads the `before` captured at the top of `onMessage`, and a room that
  synthesized its own round was not on `scoring` then. A jump out of a *real*
  results screen into standings banks and archives like any other.

**The bot bench** (`shared/bots.ts`, the Bots section) dresses the room with up
to 20 placeholder players, named for the fellowship, so one person at one laptop
can see a crowded screen.

- **Bots are inert, and `isWaiting` is the whole of that rule.** A bot is always
  counted as waiting and never counted toward `everyoneReady`'s floor, so it can
  neither hold a countdown down nor make a room startable that would not have
  started without it. Every "n of m ready" readout on a screen goes through the
  same predicate, so a bot never reads as the holdout.
- **They are `Player`s, deliberately.** `isBot?: true` is optional and absent on
  every real player, which is what keeps it off the persistence-migration list.
  Everything downstream — `rosterOf`, the reveal grid, the podium, auto-fill —
  treats a bot as a seat with no special case, and that is the feature.
- **`MAX_BOTS` is 20 and bots hold no seat against the cap.** The join gate
  counts humans only, in `reduce` *and* at the connect gate, so a room dressed
  with twenty of them still takes real phones. Twenty was once "double
  `MAX_PLAYERS`"; that reading died when the cap went to 30, and the bench
  deliberately did not follow it — the layouts it exists to look at all break
  by ten, and `BOT_ROSTER` is exactly twenty names long, so raising it means
  writing more. The panel says which layouts are over their design limit rather
  than leaving it to look like a bug.
- **`debugBots` sets the population absolutely, and is *not* exempt from
  `settle`** — it needs no exemption, because inert scenery gives `settle`
  nothing to open or tear down. Trimmed bots take their `entries` with them, the
  same rule a kick follows.
- **`seatBots` runs at `enterTeams`, and touches bots only.** Team select is for
  humans picking; a placeholder has nothing to pick with, and an empty panel is
  the one thing that screen is dressed to avoid.

**The reveal-speed slider** (`Room.revealLineMs`, the Experimental section) sets
how many milliseconds the scoring reveal spends per line.

- **It is room state, and that is not a convenience.** Every phone builds the
  same schedule the TV does and strikes each word on the same beat, so a cadence
  one device kept to itself would put the room on two different reveals — the
  same reasoning that puts FAST FORWARD and `viewNonce` in `RoomState`. It is
  therefore host-only and rejected in `shared/reduce.ts` like its siblings, and
  it is the one control in Experimental that is not local to the device.
- **The column pause rides the cadence rather than staying fixed.** At a sixth
  of the default interval a full second between columns stops being a beat the
  eye follows and becomes the whole reveal.
- **`clampLineMs` guards it at every door** — the event, the schedule and
  `load()`. It is the denominator of every step in `timeOf`, so an undefined or
  a zero would land every line on the same millisecond.
- **`REVEAL_TIMING` now lives in `shared/revealtiming.ts`**, re-exported by
  `shared/reveal.ts` so no import site changed. Same arrangement as
  `shared/rng.ts` and for the same reason: `shared/state.ts` needs the default
  cadence to seed the field, and it cannot import `reveal.ts` without closing a
  cycle through `scoring.ts`.
- **Read the cadence back off `RevealSchedule.lineMs`, not off the constant.**
  `HostScoring` paces one beat after the last line, and that beat has to be the
  same length as the ones before it.

The rest is off every game path, and deletable without the game noticing.

- **`GET /debug/usage` on the Worker, live in every environment including
  production.** It was staging-only at first; that hid the only numbers worth
  watching behind a branch deploy. The endpoint is consequently public and
  unauthenticated, which is an accepted trade — it serves account-level usage
  counts, never tokens or room state. `handleUsage` in `party/server.ts` is
  where a gate goes if that changes; the client's `debugEnabled()` is a button,
  not a boundary. **Unauthenticated is not unmetered**: it sits behind
  `rateLimited` with every other path, because an exempt route that spends
  seven GraphQL queries per `?fresh=1` is a way to burn the account's daily
  request allowance — the one the games run on — without joining a room.
- **The triangle is hidden on the production hostnames, and `?debug=1` is the
  way back in** (`debugEnabled()` in `src/net/usage.ts`, unlock flag in
  `localStorage`, `?debug=0` to clear). The hatch is not an afterthought: this
  gate *was* a hostname allowlist once and was deleted precisely because the
  production numbers are the only ones worth watching and reading them meant
  deploying a branch. Hiding it is about the TV in front of a room, so hiding
  it from *that* screen while leaving it one query string away from the laptop
  driving the room is the whole of what was wanted. The route stays open in
  every environment either way — a hidden button closes nothing, which is also
  why every mutating control stays host-only and server-enforced.
- **`ENVIRONMENT` gates nothing** and is the only `var` left. It is the label in
  the panel footer, so a tab open against the wrong Worker is obvious.
- **Every figure in the panel reads the same from every environment.** Nothing
  is scoped to the Worker serving it: the Workers query is unfiltered and
  grouped by `scriptName`, so both deployed scripts are always listed and
  staging usage is checkable from production and vice versa. Durable Object and
  D1 counters are account-wide outright — a match played on staging moves
  production's bars.
- **The Workers allowance is per *account*, not per script.** 100,000/day
  across everything deployed, which is why that section leads with the account
  total and the per-script rows are a breakdown of it. Two independent bars at
  60% each would look survivable while being 120% of one allowance.
- `WORKER_SCRIPTS` in `party/usage.ts` mirrors the `name` fields in
  `wrangler.jsonc`. Renaming a Worker without updating it shows that script as
  permanently idle rather than as an error.
- **Local dev generates no Cloudflare analytics at all.** `wrangler dev` never
  reaches the edge, so nothing you do locally moves any bar. The Workers
  section says so rather than leaving it to be discovered.
- **One GraphQL request per metric, each with its own try/catch.** Cloudflare's
  analytics schema is discovered by introspection rather than published field
  by field, so a field name in `party/usage.ts` may be wrong. Batched, one bad
  name returns no data at all and the panel goes blank with no clue why; split,
  it nulls one bar and prints the error on it.
- **Vercel has no usage API on Hobby.** The panel shows the ceilings and links
  to the dashboard rather than inventing a number. `vercelService()` is the
  only place that changes if Vercel ever ships one.
- The panel deliberately ignores the design tokens for colour and shape: it is
  ink-on-ink with a teal rule because anything wearing the game's gold-and-cream
  buttons reads as a game control.

See "The debug usage panel" in `HOSTING.md` for the API token setup.

### Client

`src/net/room.ts` is a single `RoomStore` singleton exposed via
`useSyncExternalStore`; screens read `useRoom()` and call `roomStore.send(...)`.
Entries render optimistically and reconcile on `entryAck` (a 30s round cannot
wait on a round trip); `seq` is present only while an entry is unacked.

**Every countdown in the game is one card** (`src/components/GetReady.tsx`), on
the TV and on the phones, with no exceptions left — the phone's custom-ballot
close was the last screen wearing the old `.get-ready` plaque, which made the
count a room reads from furthest away the one drawn smallest, and that class is
gone (its CSS had already gone with team select, so that one screen was drawing
an unstyled line). The lobby's
count into the vote, the one after voting closes, the one out of team select,
the one between rounds and the one a latecomer is admitted on are the same
moment, so they are the same
object: the gold plaque, the teal tab overhanging its top-left corner naming
where it leads, and — on the host screens that can stop it — a Stop button. No
caption: the Ready button that opened the count is still under the player's thumb
and still says Not ready, and a five-second card is not read. It is normally
**posed over** the screen it interrupts
rather than replacing it, and whatever it is posed over wears `countdown-dim`.
Which parts dim is stated per screen and is not incidental: the phones keep their
Ready button lit through the count, because un-readying is the room's brake on
it, and team select dims its panels on both devices but not the Leave button or
the host's Auto sort, which stay legal through the count.

**The card counts five real seconds and then says START** (`shared/countdown.ts`).
`COUNTDOWN_MS` is set by the lead-in clip, not by the design, so the phase is
longer than the count — and the two ways of reconciling that are both wrong. A
card counting whole seconds of the phase opens on whatever the file's length
rounds up to (8, at 7.4s) and changes what the room chants every time somebody
swaps the music; a card stretching five steps across the phase holds each for
~1.48s, which is what shipped first and which a room chanting along falls out of
step with by about two numerals. So the count is five seconds, exactly, and
`START_HOLD_MS` — the tail the count does not cover — is held on **START**, with
the caption hidden rather than unmounted so the card keeps its height. The count
runs first and the whistle lands on START: the numbers are the part a room needs
warning from. `countdownFace` returns `number | "start"`, clamped at the top so
clock skew cannot flash a 6, and the card never shows 0 because past the count
there is START. **`GetReady` therefore takes the deadline, not a number**, and
works its own face out through `useCountdownFace` — eleven screens render it, and
a screen doing its own arithmetic is a screen that can get it wrong.
`useRemaining` is whole seconds of the phase and is deliberately not what feeds
it; the voting screens still use it for their own clock, which is a real seconds
clock.

**The countdown out of the vote is longer than the others**, by
`LINEUP_REVEAL_MS`: the results play first (rankings, the rest slide off, round
badges, "1ST ROUND" lights) and `GetReady` stays hidden until `COUNTDOWN_MS` is
left. `LINEUP_TIMING` in `shared/revealtiming.ts` is the schedule, and
`ClosedBoard` positions the cards for it.

**The closed category vote is the one screen the card is laid out on rather than
posed over** (`.host-voting__countdown`), and it is the exception that states the
rule. Everywhere else the card interrupts furniture the room has already read.
There it would cover the only thing on screen worth reading — the winning
categories, or the "no one voted" line outright — and that screen exists for
five seconds precisely so the room can read it. So the two share the height and
nothing dims: `.host-voting__stage` takes everything under the header and spaces
the pair with `space-around`, both sized to their content. **The reveal is the
one that gives** — eleven surviving categories want more height than a 720p TV
has, so the top row drops its 206px basis and the card's band never shrinks. A
card told to shrink does not: its height is padding and a 150px numeral, so only
the box gets smaller and the card hangs off the bottom of the screen. The phone's
copy of that screen stays posed: it is a locked never-scrolling screen with a
personal recap on it, and there is no height to share.

**Every host screen's back-out lives top-right, as `HostExit`** — a cream
outline on the field, deliberately not a `.btn`. Gold with a hard shadow means
"go forward" in this app, so the footer carries exactly one forward action and
the button that abandons the phase is never beside it. The round marker is
**omitted** on team select and voting: both only happen at `history.length ===
0`, so `HostHeader`'s `round` is optional.

**The room's mute rides on the exit's left**, as `MuteButton` inside `HostExit`
— the `RoomChip`/`TeamBadge` arrangement, so the pair is one piece of corner
furniture that is correct wherever the corner is drawn rather than a line eight
host screens each have to remember. It is host-only by construction, like the
music itself: `useMusic` is called from `HostView` alone, so a phone has
nothing to mute and there is no per-device check to get wrong. The **final
standings is the one screen with no exit** — the match is over — so it renders
`MuteButton` on its own; that is the only place the two are apart.
`music.setMuted` sets `muted` on the elements rather than dropping the volume,
because every fade and hand-off writes `volume` and a mute expressed there
would be overwritten by the next scene change. It persists in `localStorage`:
the device is a TV in a room, and a host who muted it before the guests arrived
should not have it come back on at the next reload.

**It is a closed ✕ that opens into its words on hover**, and the label is the
button's `aria-label` either way — which is the whole reason the collapse is
safe. There is no pointer on a TV, so on the device this screen is usually
being *watched* on the ✕ is all there is; the words are for the laptop it is
being *driven* from. `active` holds it open and filled while the dialog it
opened is up, because a dialog whose opener has collapsed behind it has no
visible subject. The ✕ is **drawn, not typed**: `--display` has one weight, so
a glyph cannot be made heavier, and its side bearings sit it a pixel or two up
and left of a circle that makes exactly that obvious.

**The lobby's Close room is `pinned` and wears no ✕** — the one exit that never
collapses. Everything else in that corner backs out of a phase into a room that
is still there; this ends the room itself, and it is the control a host who has
never seen this screen needs to find without hovering anything.

**Every back-out that ends a game asks first, as `HostBackToRoom`** — the
button and its `ConfirmDialog` in one component, because the question is the
same on all four screens that carry it. Two deliberately do not:

- **The final standings**, where the match is already over. Nothing is running
  to end, and the footer's gold button does the same thing unguarded.
- **"Back to teams"**, the voting screen's back-out *with teams on*. That steps
  to team select rather than home (see `backToLobby`), so no round is lost and
  the only casualty is a tally nobody has acted on. Warning that the game will
  end would be warning about something that does not happen.

Closing the room from the lobby keeps its own dialog rather than this one:
`endGame` kicks everybody out of the room itself, which is a different and
larger thing than ending the game inside it.

**The room chip leads the header and the screen's own title takes the far end.**
The join instruction is the one thing on a TV that has to be in the same corner
every time — somebody walking in reads that corner and nothing else — so no
screen gets to lead with its own name. The standings had it the other way round,
on the screen a room sits in front of longest. The final board is the exception
that proves it: the match is over, there is nobody left to join, and it leads
with the MATCH OVER plaque instead.

**The standings are a staircase, and a step's height is keyed to `place`, not
to its column index** (`src/components/Podium.tsx`). That is what makes two
tied scorers stand at exactly the same height with no special case, and it is
why the ramp is a table of *percentages* rather than the design's pixels: the
TV owns whatever viewport it is given, and fixed heights either float on a
1080p screen or overrun a 720p one. Ordering is strictly by rank left to right
— 1st is always leftmost, never a centred podium, because this board runs to
ten and a centred one only orders its first three. It keeps a `final` prop —
the design's "one component, two states" — even though the only caller passes
it: the state→shape mapping below is a one-line decision in one place, and
leaving both branches standing is what keeps it reversible. The inter-round
countdown is **posed over** the dimmed board rather than replacing it, and
names the round but never the category — there is no category to name until
the whistle.

**Which shape is up is fixed by the state, not chosen.** Between rounds the TV
renders `StandingsList` — full-width rows carrying place, name, readiness and
the running total, the shape a room argues over. At match end it renders
`Podium`. There is deliberately no setting for this: the two screens do
different jobs, and a host toggle only ever puts the wrong one up. Both read
the same `computeStandings` array in the same order, so **nothing about
placement or ties may depend on which is showing.**

**A round pays out inverted, and the highest total wins.** First takes a point
for every scorer *that round had* and last always takes exactly one, so a round
is worth more the bigger the room and a total only ever grows. The size comes
from the round's own `places` record, never from the room as it now stands — a
player who joined for round three must not reprice round one — and a shared
place shares its payout while the places a tie skips are simply never awarded.
`Standing.badges` stays a list of *places*, deliberately: what a place was worth
depends on how big its round was, so a strip of payouts would say what the room
was worth rather than what the scorer did. This inverts the golf scoring the
match-structure spec describes; that document is now historical on this point.

`StandingsList` runs full width to five scorers and **splits into two columns
from six**, filled *down* the first column before the second so reading order
stays 1st to last. That is why it is a `grid` with `grid-auto-flow: column` and
a row-track list built in the component: the leader's row is taller only in the
single-column board, because with two columns row one is shared with whoever
sits at the top of column two. It carries no per-round chips — the podium's
badge strip is where a whole match is itemised — but it does carry `last`, what
the round just played paid, immediately left of the total. That is the one piece
of arithmetic a room between rounds actually asks for.

**Readiness on the standings board is a marker per row, never a tally.** The
footer's "n of m READY" is gone: a count says how many are left when what the
host wants is *which*. A ready row wears the mark, a waiting one wears nothing,
and a part-ready *team* is the single exception that still gets a number. It is
also why banking a round readies the bots (`readyBots` in `shared/bots.ts`) —
`isWaiting` already excused them, but under a per-row marker a bot with a blank
chip reads as the holdout. That is cosmetic by construction: the flag it sets
was already true to every rule that reads it.

**There is one ready marker in the app and it is the lobby's**
(`src/components/ReadyMark.tsx`). The same tag is worn by the lobby pill, the
standings row, the podium's mid-match state and the results card — it had been
drawn three different ways for one fact, and a host reading the room off a TV
should not have to learn a second shape for it halfway through a match. It
carries an ink outline the lobby's did not need, because only there does it sit
on gold; everywhere else the ground is cream. Sizing is the host screen's to set
(the leader's row takes a step up, the split board a step down), the drawing is
not. **Its predicate is `isWaiting`, never `player.ready` alone** — a bot never
readies, and a readout that disagreed with the rules would report scenery as the
holdout.

**The results card shows readiness where RANK used to be, and dropping RANK is
the point rather than a side effect.** Readying up on that screen is what banks
the round, so the room's answer belongs on the card that is asking; the rank was
already said twice by the time it meant anything — the columns re-order into it
and the top three take a medal. The slot is always rendered, holding the tag or
nothing: `id-card__head` is `flex: 0 0 auto` above a list that takes the rest, so
a line that came and went would push a whole column of words down the instant
somebody readied, mid-reveal, on the screen built not to move under the eye.

**"About the game" is one body of copy in three containers**
(`src/components/About.tsx`). The prose and the credits live in `AboutContent`
and nowhere else; Landing, `HostLobby` and `PlayerLobby` each own only how it
arrives on screen. Three things about it are load-bearing:

- **`WIDE_ABOUT` in `Landing.tsx` mirrors a media query in `style.css`, and
  the two must agree.** The link reads it to decide which gesture it is: wide
  and landscape, it raises a flag and CSS slides the pair sideways; anything
  else, there *is* no flag — the panel is already the second pane of a
  scroll-snapping column and the link only scrolls to it. That is the whole of
  "swipe up and down to show and hide it"; nothing listens for a gesture. So
  the panel is always mounted on Landing — rendering it only when open would
  leave a phone with nothing to scroll to.
- **The host panel is a push, not a `Drawer`.** A drawer is an overlay over a
  lobby that keeps its exact sizing, which is right for the settings and wrong
  here: the room is still joining, so nothing may be covered. `.host-shell`
  makes the lobby a flex child that narrows. It sends **no `setConfiguring`** —
  reading the credits is not configuring the match, and holding the countdown
  down for it would stop a room that is ready to play. It is also the one
  panel that is **always mounted**: closed it is parked off the left edge on a
  negative `margin-left` of exactly its own width, and animating that margin is
  what makes the slide and the lobby's resize one transition rather than a
  slide beside a snap. Hence `--about-host-w` lives on the shell — the width
  and the parked margin are derived from it and must not disagree — and hence
  the panel carries right padding: the card's 6px offset shadow falls outside
  the card box, and with no room for it inside the panel the lobby, which
  paints after, covers it. **On a phone hosting a room (≤600px) the lobby
  leaves instead of narrowing** — there is no width to squeeze it into — and
  that is one declaration, `flex: 0 0 100%` on the lobby, not a second
  animation: at full basis the panel's arrival pushes it out of the shell's
  `overflow: hidden` on the same margin.
- **On the player lobby scrolling back to the top is a close**, which is why
  the effect keeps an `armed` ref. The container sits at scroll top for the
  frame between the state flip and the programmatic scroll leaving it, and an
  unguarded listener reads that as "scrolled back" and shuts what had not
  opened. `.about-pane--player`'s `min-height: 100%` does two jobs: opening
  lands the panel's *top* edge at the top of the frame rather than dropping to
  the bottom of the scroll, and there is always something left to scroll, so
  there is always a way back. That panel is the only one that **fades**, so it
  outlives the flag that opened it — `leaving` keeps it mounted for exactly
  `ABOUT_FADE_MS`, which is **mirrored by `aboutFade` in style.css**. A
  stylesheet that disagreed would either cut the fade off or leave a fully
  transparent panel holding the scroll box open behind it.

**The panel's one link out is `/privacy`, and that page is a promise about the
schema.** `public/privacy/index.html` is a standalone static file, not a screen:
it opens in its own tab, it has to scroll — which the app's stylesheet forbids
everywhere, rightly, since a phone screen has a Ready button pinned to the
bottom of it — and it must not break when the app does. It carries its own copy
of the design tokens for that reason, and sets its headings in the fallback
stack rather than duplicating a 40KB font asset with no update path.
**`migrations/0001_create_archive.sql` and `shared/archive.ts` are what it
describes**, and both carry a pointer back to it: a column that captures
something new about a person makes that page untrue, so it changes in the same
commit. `PlayerMeta` is the live example — the page tells players their browser
details and country are not stored, which is true only because nothing passes
`meta`.

**Its URL is `/privacy` on both hosts, and neither host gives that for free.**
Vite hands `public/` to sirv with extension resolution off, so in dev only the
exact `/privacy/index.html` matches and `/privacy` falls through the HTML
fallback — which looks in the project root, never in `public/` — to the SPA
fallback, which serves the game. That is a broken link that renders as the
landing page rather than as a 404, so it looks like the link did nothing. The
`privacyPage()` plugin in `vite.config.ts` rewrites the path for the dev
server; `vercel.json` pins the same mapping in production rather than trusting
Vercel to resolve a directory index. Both exist because the page is meant to be
*sent to somebody*, and a URL that only works with `/index.html` on the end is
not one.

`TRACKS` in that file is the one place in the audio system where **the
filename matters**: `src/audio/tracks.ts` globs the folders precisely so a
track can be swapped by dragging a file in, and a swap that does not also
update `TRACKS` leaves the wrong attribution on screen. A missing `by`/`from`
renders nothing rather than a placeholder — an unverified credit does not
discharge a licence obligation.

Screens are a pure `switch` on `room.phase.name` in `HostView`/`PlayerView`.
Both have an explicit `ReactElement` return type — **that annotation is what
makes tsc flag an unhandled phase**; deleting a `default` branch alone does not
(no `noImplicitReturns` in this repo).

The text input in `PlayerView` lives outside every phase screen and is moved
with CSS rather than unmounted. iOS only opens the keyboard from a real gesture
and drops it when the focused element disappears, so the "Ready up" tap is the
only chance to have a keyboard up when `playing` begins off a timer. Do not
move that input into a phase-specific screen, and keep it out of a `<form>`
(triggers Safari's AutoFill bar).

**What puts it onstage is "am *I* in this round", never "is a round on".**
`PlayerView`'s `playing` is `phase === "playing" && !waiting`, and the overlay
class, both focus effects, the tap-to-reclaim listener, the reject banner and
the input's own `tabIndex`/`aria-hidden` all hang off that one boolean. The
distinction is invisible until somebody is in the waiting room and then it is
the whole screen: `offstage` is only `opacity: 0`, so a phase-only test leaves a
latecomer with a live focused field over their waiting screen — keyboard up, and
the reclaim handler taking focus back on every tap, which is every tap they need
to pick a team with. `submitEntry` would refuse the words anyway; that is the
back stop, not the fix.

### Music

One track per **scene** — `sceneFor(room)` in `shared/music.ts` is the only
mapping from phase to music, and the scene ids *are* the folder names under
`src/audio/`. Adding one is a folder plus a case; there is no manifest.

- **Naming the same scene twice is how a track carries across a screen change.**
  `play()` is idempotent on the scene id, so continuity is expressed in
  `sceneFor` and nowhere else. That is what makes the round's music one unbroken
  piece across `voting`, the countdown and `playing` — three phases, one name,
  no restart at either seam.
- **The countdown clip is a lead-in, not a sting, and the round-one countdown is
  the one that does not get it** — the track it would lead into is already
  playing by then. **Its hand-off is scheduled off the clip's own duration**,
  never off the phase change: the phase turns over on a server alarm, which is
  near enough for a screen and nowhere near enough for a bar of music.
- **The join fires `HANDOFF_LEAD_MS` early, on purpose.** Starting a second
  `HTMLAudioElement` costs an audio callback or two even fully buffered, so a
  join aimed at the last sample lands after it — and a hole in a piece of music
  reads as a stutter where a few ms of overlap is inaudible. The bias spends the
  latency on the side nobody hears. `ended` remains the backstop for a clip
  whose metadata has not loaded.
- **`COUNTDOWN_MS` is therefore set by the audio**, and must not be shorter than
  the clip in `src/audio/countdown/`. It is the one place a file somebody
  dragged into a folder couples to the server; `LEAD_CLIP_MS` in
  `shared/music.ts` records the measured length and `shared/music.test.ts` fails
  if the two disagree. Rounded up, never trimmed to fit — the overshoot is
  inaudible, a shortfall clips the last bar.
- **A scene is either a bed or a cue, and that decides two things.** What an
  *empty folder* means: an empty bed is silence, an empty cue is no cue at all —
  nothing is interrupted and whatever is playing carries on. Both standings
  screens are cues for exactly that reason, so leaving `midgame_standings/` or
  `endgame_standings/` empty keeps the results music going with no opt-out to
  set. And how a track *arrives*: **a cue cuts the outgoing track dead, a bed
  crossfades.** A cue has an attack to land on a moment, and 400ms of the last
  track over its first bar is two songs at once rather than a transition.
- **The media lives in `src/audio/<scene>/`, not in `public/`, and the filename
  never matters.** `src/audio/tracks.ts` runs one `import.meta.glob` over every
  scene folder, so replacing a track is a drag and a delete. A `public/` file
  can only be reached by a literal path, which is the rename this arrangement
  exists to avoid. Every scene is independently optional, and the game plays
  with none of them.
- **A folder may hold both encodings of one track.** Ogg is preferred where the
  browser plays it (an MP3's encoder padding is an audible tick on every loop);
  Safari plays no Ogg at all, so an ogg-only folder would be silence there.
- **It is host-only, and `useMusic` being called from `HostView` alone is the
  whole of that rule.** A phone never mounts that component, so there is no
  per-device check to get wrong.
- **A view jump is a teleport, not a transition, and gets none of the continuity
  rules.** `useMusic` passes `viewNonce` — bumped by `debugJump` and by nothing
  else — and a change to it cuts everything and starts the target scene clean.
  Without that, jumping from a round to the standings leaves the *round's* music
  under them, because an empty `midgame_standings/` correctly says "keep what
  you have" and the jumper never went through the reveal that made that true.
  It is a dependency of the effect as well as an argument, so jumping to the
  screen already showing — the panel's refresh — restarts the music too.
- **The cancel is told apart by where it lands, not by a flag.** A countdown
  that runs its course moves the room on to the round's music; one somebody
  un-readies out of arrives back at the very scene it interrupted, and that one
  waits `MUSIC_RESUME_DELAY_MS` and restarts from the top. `interrupted`
  deliberately outlives the hand-off — between the clip ending and the card
  coming down a cancel is still a cancel — and is dropped when the *phase*
  catches up, which is the no-op `play()` at the top of the method.
- **The player is imperative and outside React** (`src/audio/music.ts`), for the
  reason the scroll mirror is: an `HTMLAudioElement`'s job is to survive
  re-renders, and the only question that matters is whether two strings differ.
  Volume ramps are `setInterval`, not an `AudioContext` — 400ms of arithmetic
  does not need a second audio graph kept alive across a hibernating tab.
- **The round's track is constructed at the lobby, not at the countdown.** The
  hand-off is only instant if the file is already in memory when the lead ends;
  one that starts downloading on that event arrives well after the beat it was
  meant to land on. `begin()` warms it while there is time to spare.
- **A refused `play()` re-arms rather than giving up.** Creating a lobby is a
  gesture on this very page, but a host *resuming* a room after a refresh or a
  discarded tab arrives with no gesture on record — and that is the device the
  room is listening to.

### The scoring reveal

`HostScoring` plays a round's results as three frames — deal in, reveal line by
line, swap into final order. Every visible thing derives from **one integer**,
`step`, against a schedule built once in `shared/reveal.ts`: which words are out,
which are struck, whose emoji trails them, what each UNIQUE reads, what rank each
card ends on. Rules to keep:

- **`step` is derived from `scoring.startedAt`, not from a chain of timers.**
  `useRevealStep` (`src/reveal.ts`) counts lines off the server clock, the same
  arrangement the round timer uses and for the same reason. That is what lets
  **`PlayerScoring` run the identical reveal on every phone** — it builds the
  same schedule from the same arguments and strikes each word on the beat the TV
  does. Nothing about the reveal is ticked over the wire, and the two schedules
  must not drift: `playerOrder`/`lineOrder`/seed **and `lineMs`** are the same in
  both screens, which is why the cadence is room state and not a preference.
- **The trail is `scorerMark`, shared by both screens.** A rival player is their
  own face; a rival team is a bare swatch in its accent — the colour is what the
  room navigates teams by, and it identifies one in less room than its name did.
  Nothing rides inside the swatch: a team's list is shared, so *which member*
  typed the duplicate is not the question a struck word asks. The TV and the
  phone must draw the same trail or two people are looking at one word and
  counting different rivals — which is why **the trail has a size floor and does
  not scale with the word.** `--word-size` is 15px on the TV and 19px on the
  phone, so trailing it by 4px put the faces at 11px on the screen read from
  furthest away. It is identity, not prose. The swatch is `1em` of the trail for
  the same reason, and the trail's line box is 1.3 rather than 1: emoji draw well
  outside the em box, and a clip box exists to cut the strip off when it is too
  long, never to shave the tops off the faces.
- **The host can strike any list; a player can strike only their own.** Same
  `selfStrike` event, with the host naming a scorer (`scorerId`) — honoured for
  the host alone, ignored from anyone else. The host is reading the round out to
  the room off the TV, and "that is not a real one" has to be sayable about a
  word that is not yours. The host holds no seat, so a host who names nobody
  marks nothing rather than falling through to somebody's list, and a duplicate
  is refused from either of them.
- **FAST FORWARD is room state (`scoring.skipped`), not a local jump.** A skip
  the TV kept to itself would leave the phones crawling through lines the room
  has already been shown.
- **The scroll mirror is the one thing in the app that deliberately ticks over
  the wire.** Once the reveal is over, a player's scroll on their own list
  drives their column on the TV. There is no schedule to derive live human
  input from, so the traffic is real and the rate is capped instead — 250ms
  plus a settle send, against a 100,000/day *account-wide* DO ceiling. It rides
  a host-directed fast path in `party/server.ts`, above the
  reduce/persist/broadcast tail: a scroll position is not game state, must not
  survive a refresh, and exactly one socket wants it. **Nothing about it enters
  `Room` or React state** — `roomStore.onColumnScroll` is a plain listener and
  `HostScoring` writes `scrollTop` onto the nodes directly, because a 4Hz value
  in that render tree is ten columns of two hundred rows re-rendering four
  times a second.
- **A column's driver is derived per message, never claimed.** `driverOf`
  (`shared/mirror.ts`) is the first **connected, human** member in roster
  order. Human is load-bearing: bots are `connected: true`, so a bot seated by
  `seatBots` would otherwise lead a roster and own a column it can never drive.
  Deriving rather than storing is what makes a disconnect hand the column over
  with nothing watching for it.
- **The two ends of the mirror are gated at different instants, on purpose.**
  The phone sends from `step >= lastStep`; the TV buffers and applies from
  `rankStage === 2`. In between it is finishing its own auto-scroll and flying
  the measured swap. Buffering rather than dropping is what makes the gap
  invisible.
- **The phone shows the whole list from the first frame; only the *bad news*
  arrives over time.** It is your own list and you know what is on it. So
  `PlayerScoring` ignores `RowView.revealed` and reads only `struck`/`alsoShown`,
  and its strike delay is zero — the hold exists so a word on the TV never
  *appears* pre-struck, and here it has been on screen all along.
- **Readying up on the results screen banks the round.** `settle` treats
  `scoring` like `standings`: everyone ready advances with no host action, and
  the host's Standings button still overrides a half-ready room. This is why the
  `timesup -> scoring` tick clears every ready flag — carried over from the round
  just played, `settle` would bank the round before anyone read a word of it. The
  archive write is therefore keyed off the `scoring -> standings` *transition*
  (`maybeArchiveBank`), never off one trigger.
- **Every flash's alternating parity comes from an ordinal, never from a step.**
  `cardView` reports `strikeCount`/`flinchCount` and `rowView` reports
  `popCount` for exactly this: two strikes an even number of steps apart share a
  step parity, so a class keyed on the step does not change, the animation never
  re-fires and the flash is silently missed. The UNIQUE stat skips the trick
  altogether — it is **keyed on `strikeCount` so React remounts it**, which
  restarts the blink by definition. The card's dip cannot do that (a remount
  would drop its scroll position and its measured rect), so it keeps the A/B
  pair.

- **The scoring → standings wipe is an animation, not a phase**, the same as
  the creating → voting beat — but with **no timestamp to hang off**, because
  `standings` is untimed and `bankRound` broadcasts no zero for it. So it is
  local to the host that watched the change happen, and any other way onto that
  screen (refresh, view jump, reconnect) gets the settled board. Nothing is out
  of step: no phone plays it. `src/scoringleave.ts` holds the timings.
- **`HostView` arms it during render, and keeps `HostScoring` in a slot of its
  own.** An effect runs a frame after the phase push, so the results screen
  would unmount for that frame and come back as a *new* element — replaying its
  deal-in on the way out. The two child positions in that Fragment are load
  bearing: position 0 is the results screen whether it is the live phase or on
  its way out, so React holds the DOM and the cards that leave are the cards the
  room was looking at. `leaveUntil` is a deadline rather than a boolean for the
  reason `Room.paused` banks milliseconds.
- **The wipe animates the card, never the column.** The frame-3 swap holds a
  `transform` on the column with `forwards`; a second animation on that property
  there fights it for the position the card leaves from. It staggers on
  `--leave-rank` (rank order — where the cards actually are by then), not
  `--deal-rank`.
- **Nothing is stored per row and nothing is diffed.** A rule that needs its own
  piece of state belongs in `shared/reveal.ts` as a derivation.
- **A row is struck once any partner is already on screen.** Back-checking falls
  out of that with nothing watching for it, and `struckAt` is never earlier than
  the row's own step, so a word never appears pre-struck.
- **`flinchAt` is back-check strikes only** — the active card does not flinch at
  its own words.
- **The strike partners are re-derived here, not carried on `ScoredEntry`.**
  `alsoBy` keeps scorer ids, and the reveal needs the matching *rows*, because a
  word strikes at the step another column lands it. Re-clustering with the same
  `normalize`/`isMatch` leaves the wire format and the stored `Room` alone.
- **The frame-3 swap is measured, never calculated.** The DOM stays in deal
  order; columns are translated by `getBoundingClientRect` deltas, so the grid's
  arithmetic is not duplicated in the driver.
- **The marquee is measured too, and must not use `container-type`** — that
  zeroes an element's intrinsic width and collapses a shrink-to-fit team badge.
  `src/marquee.ts` re-measures on `document.fonts.ready`, because Bungee lands
  after first paint and a mount-only measurement says "it fits".

## Docs

- `docs/superpowers/specs/2026-07-25-w104-mvp-design.md` — the design spec:
  decisions, rationale, failure-handling table. Read before non-trivial changes.
- `docs/superpowers/specs/2026-07-26-match-structure-design.md` — the match
  structure spec: host-set round count/timer, the standings phase, placement
  scoring. Supersedes the single-round scope in the MVP spec above. **Its golf
  direction is historical** — the payout is inverted now and the highest total
  wins; see "Which shape is up" above.
- `docs/superpowers/specs/2026-07-26-category-voting-design.md` — the category
  voting spec: the 10-category pool, vote budget, the weighted draw, spent
  categories. Supersedes the fixed `"woman"` category assumed by the MVP spec
  above.
- `docs/superpowers/specs/2026-07-27-teams-design.md` — the teams spec: the
  `teamCount` setting, the team-selection phase, shared word lists, and
  scorer-generic scoring and standings.
- `docs/superpowers/specs/2026-07-27-gamemode-drawers-design.md` — the gamemode
  and settings drawers: the catalog, descriptor-driven validation, and the
  countdown hold.
- `docs/superpowers/specs/2026-07-26-ok-name-one-ui-design.md` — the design
  system as first absorbed: tokens, shape constants, the never-scroll rule.
- `docs/superpowers/specs/2026-07-28-marquee-2a-design.md` — the second design
  handoff, covering the lobby, team select and category voting: the gold-band
  rule, top-right back-outs, the close-room confirmation, inset drawers, and
  the revised team accents. Read with `docs/design/2026-07-27-v1-screens-handoff.md`,
  which is the brief it answers.
- `docs/superpowers/specs/2026-07-28-score-persistence-design.md` — the D1
  archive: schema, where the writes happen, and the rule that the game never
  reads it back. Implemented (§14 steps 1–4); the write path has not yet been
  exercised by a real match, which is step 5.
- `docs/superpowers/specs/2026-07-29-freetier-debug-panel-design.md` — the
  debug menu. §§1–11 are the usage half: the `/debug/usage` route, why one
  GraphQL request per metric, the per-account Workers allowance, why Vercel is
  a link rather than a bar. **§12 is the round controls** — pause, skip,
  auto-fill, experiment flags, and why each is host-only. Implemented. **§6 is
  historical on its client half** — the triangle is hidden on the production
  hostnames again, with `?debug=1` as a per-device unlock; the route it reads is
  still live everywhere.
- `docs/superpowers/specs/2026-07-29-host-scoring-reveal-design.md` — the host
  results screen and its three-frame reveal: the merged card, the derive-from-one-
  integer schedule, the strike/back-check rule, the measured swap, the podium and
  the guarded footer swap. Read with `design_handoff_host_scoring_reveal/README.md`,
  which is the brief it answers. Implemented.
- `docs/superpowers/specs/2026-07-30-scroll-mirror-design.md` — the scroll
  mirror: the fraction unit and why not a row index, `driverOf`, the
  host-directed fast path and its request budget, the two gates. Implemented.
- `docs/superpowers/specs/2026-07-30-custom-categories-design.md` — the custom
  pool: the `categorySource` setting, the writing phase, the quota and vote
  arithmetic, the exact-exposure deal, the privacy boundary, and what the rules
  do at 1–2 players (§3.4, which supersedes the design brief's "2 players" row).
  §11 is the deliberate out-of-scope list — read it before adding anything.
- `docs/design/2026-07-30-custom-categories-brief.md` — the design handoff those
  screens answer, and **the authority on every value in them**: §1b the creation
  TV, §1c the 1120ms transition, §1d the custom board and the authorship reveal,
  §1e the phone. The plan defers to it rather than restating the numbers.
- `docs/design/2026-07-30-custom-categories-traps.md` — the short list of things
  that have actually bitten this feature, headed by "the one that will definitely
  bite you". Worth reading before writing CSS here.
- `docs/superpowers/specs/2026-07-31-waiting-room-design.md` — the waiting
  room: joining past the lobby, what a waiting player is inert in, admission at
  the whistle, picking a team while waiting, the host strip and the phone
  screen. Implemented; §14 records what changed on the way.
- `docs/superpowers/specs/2026-07-31-timer-entry-flush-design.md` — flushing a
  half-typed entry when the round timer expires: the 5-character floor, the
  `timesup` grace window, and why the buffer is not staged on the server.
  Implemented.
- `docs/superpowers/specs/2026-07-31-round-time-warnings-design.md` — the round
  time warnings: how the mark set is derived from the round length, why nothing
  rides on the wire, and the rules that make each mark fire exactly once.
  Implemented. **§3 is historical on two points** — it says pause needs no code
  and that the fired set is keyed on `endsAt`; the shipped hook keys on nothing
  and seeds per mount, because resume rewrites `endsAt`. See the invariants
  above for what actually ships.
- `docs/superpowers/plans/2026-07-25-w104-mvp.md` — historical implementation
  plan. Fully executed; its code blocks and numbers are *not* current. Its
  "Deviations discovered during implementation" section is accurate and useful.
- `HOSTING.md` — deploy/CI runbook, staging environment, LAN phone testing.

## Workflow

Branch off `main`, open a PR. CI (`.github/workflows/ci.yml`) runs typecheck,
tests, build — on PRs into **either** long-lived branch, since merging to
`staging` deploys the Worker people are testing against. Merges to `main`
deploy production (Vercel for the app, GitHub Actions → `wrangler deploy` for
the Worker).

**The deploy workflow re-runs those three commands itself, in the same job as
`wrangler deploy`.** CI answers a pull request; this answers the *push*, so it
also covers a commit that reached a deployed branch without one — a direct
push, or a PR merged past a red run because the branch has no protection rule
requiring it. Splitting the check into its own workflow would report the
failure while the deploy raced ahead anyway, which is the thing being
prevented. A red CI run does not block a merge on its own: that takes a branch
protection rule naming the check.

**Every PR bumps the version.** Vite's `define` substitutes `package.json`'s
`version` as `__APP_VERSION__`, which renders in Landing's corner and in the
debug panel's footer — so on a deployed URL it is the only way to tell a fresh
page from a cached one. Bump it in **three** places, all kept in sync:
`package.json`, `package-lock.json`'s top-level `version`, and the matching one
under `packages: { "": ... }`.

Two long-lived branches: `main` (production, `www.oknameone.com`) and `staging`
(`staging.oknameone.com` + the `w104-staging` Worker). **PRs no longer deploy
the Worker** — they used to, which meant any open PR overwrote the shared
staging Worker and changed what people testing on phones were talking to. Merge
to `staging` to test a `party/` change or to get a URL three phones can type.
Vercel still previews every PR, pointed at the staging Worker.

Named Wrangler environments do not inherit `durable_objects` bindings, so
`env.staging` repeats them.

Commits here stage explicit paths — never `git add -A`, so the untracked
working note `Project W-104.md` stays untracked.
