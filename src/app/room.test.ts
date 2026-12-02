/**
 * The client half of the room: frames, presence, and what a reload keeps.
 * All pure; the socket is `useRoom.ts` and is not under test here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PRESET_ORIGINS } from "../data/places.ts";
import {
  describePresence,
  deviceToken,
  formatAgo,
  formatRemaining,
  gateStep,
  initialRoom,
  joinFrame,
  presenceOf,
  readSocketFrame,
  recallSelf,
  REJOIN_AFTER_HIDDEN_MS,
  shouldRejoin,
  reduceRoom,
  rememberSelf,
  setupFrame,
  settleFrame,
  spinFrame,
  wireOrigin,
  type KeyStore,
  type RoomState,
  type SideSetup,
} from "./room.ts";
import { isDeviceToken, mintDeviceToken, mintRoomId, normaliseRoomId } from "./room-id.ts";
import { customOrigin } from "./session.ts";

const CARYTOWN = PRESET_ORIGINS.find((origin) => origin.id === "carytown")!;

const side = (over: Partial<SideSetup> = {}): SideSetup => ({
  origin: { id: "carytown" },
  budgetMinutes: 30,
  roundTrip: true,
  floorMinutes: 10,
  edgeOnly: false,
  climb: "any",
  kind: "any",
  vibes: ["river"],
  weatherAware: true,
  locked: false,
  ...over,
});

const bytes = (fill: number) => (length: number) => new Uint8Array(length).fill(fill);

// ------------------------------------------------------------------- ids

test("a room id is eight Crockford characters the relay accepts", () => {
  const id = mintRoomId(bytes(0xff));
  assert.equal(id, "ZZZZZZZZ");
  assert.equal(normaliseRoomId(id.toLowerCase()), id);
  assert.equal(normaliseRoomId("8XK2M4PI"), null, "I is not in the alphabet");
  assert.equal(normaliseRoomId("8XK2M4P"), null);
});

test("a room id survives the punctuation a linkifier drags into the link", () => {
  assert.equal(normaliseRoomId("8xk2m4p9."), "8XK2M4P9");
  assert.equal(normaliseRoomId("8XK2M4P9)"), "8XK2M4P9");
  assert.equal(normaliseRoomId("8XK2M4P9!),"), "8XK2M4P9");
  assert.equal(normaliseRoomId("8XK2M4P9X"), null, "a ninth character is not punctuation");
  assert.equal(normaliseRoomId(".8XK2M4P9"), null);
});

test("a device token fits the relay's bound", () => {
  const token = mintDeviceToken(bytes(0x00));
  assert.equal(token.length, 22);
  assert.ok(isDeviceToken(token));
  assert.ok(isDeviceToken(mintDeviceToken(bytes(0xfb))), "base64url, no + or /");
});

// ---------------------------------------------------------------- frames

test("the join frame is what the relay expects first", () => {
  assert.deepEqual(JSON.parse(joinFrame("8xk2m4p9", "tok-aaaaaaa")), {
    t: "join",
    room: "8xk2m4p9",
    token: "tok-aaaaaaa",
  });
});

test("a setup frame round-trips through the reader", () => {
  const frame = readSocketFrame(setupFrame(side({ locked: true, climb: "easy", kind: "detour" })));
  assert.ok(frame !== null && frame.t === "setup");
  assert.equal(frame.side.origin, CARYTOWN, "a preset resolves to its own entry");
  assert.equal(frame.side.budgetMinutes, 30);
  assert.equal(frame.side.locked, true);
  assert.equal(frame.side.climb, "easy");
  assert.equal(frame.side.kind, "detour");
  assert.deepEqual(frame.side.vibes, ["river"]);
  assert.equal(frame.side.originOutOfBounds, false);
});

test("a pin crosses at full precision and lands as a literal name", () => {
  const mine = customOrigin({ lat: 37.5407012, lng: -77.4360987 });
  assert.deepEqual(wireOrigin(mine), { lat: 37.5407012, lng: -77.4360987 });
  const frame = readSocketFrame(setupFrame(side({ origin: wireOrigin(mine) })));
  assert.ok(frame !== null && frame.t === "setup");
  assert.equal(frame.side.origin?.lat, 37.5407012);
  assert.equal(frame.side.origin?.id, "partner");
  assert.equal(frame.side.origin?.name, "their start");
});

test("an unshared or refused origin never becomes one", () => {
  const unshared = readSocketFrame(setupFrame(side({ origin: null })));
  assert.ok(unshared !== null && unshared.t === "setup");
  assert.equal(unshared.side.origin, null);

  const elsewhere = readSocketFrame(setupFrame(side({ origin: { lat: 40.712, lng: -74.006 } })));
  assert.ok(elsewhere !== null && elsewhere.t === "setup");
  assert.equal(elsewhere.side.origin, null);
  assert.equal(elsewhere.side.originOutOfBounds, true);

  const unknown = readSocketFrame(setupFrame(side({ origin: { id: "nowhere" } })));
  assert.ok(unknown !== null && unknown.t === "setup");
  assert.equal(unknown.side.origin, null);
});

test("a setup frame with garbage in it is dropped, not guessed", () => {
  const text = setupFrame(side()).replace('"c":"any"', '"c":"vertical"');
  assert.equal(readSocketFrame(text), null);
  assert.equal(readSocketFrame("not json"), null);
  assert.equal(readSocketFrame("[]"), null);
  assert.equal(readSocketFrame(JSON.stringify({ t: "setup", b: "30" })), null);
  const vibes = readSocketFrame(setupFrame(side()).replace('["river"]', '["park","bogus","river"]'));
  assert.ok(vibes !== null && vibes.t === "setup");
  assert.deepEqual(vibes.side.vibes, ["river", "park"], "app order, unknowns gone");
});

test("spin and settle carry one field each", () => {
  assert.deepEqual(readSocketFrame(spinFrame("shiplock")), { t: "spin", winnerId: "shiplock" });
  assert.equal(readSocketFrame(JSON.stringify({ t: "spin", p: "" })), null);
  assert.deepEqual(readSocketFrame(settleFrame(true)), { t: "settle", aborted: true });
  assert.deepEqual(readSocketFrame(settleFrame(false)), { t: "settle", aborted: false });
});

test("the relay's own frames read", () => {
  assert.deepEqual(readSocketFrame('{"t":"joined","peers":1,"expiresInMs":100}'), {
    t: "joined",
    peers: 1,
    expiresInMs: 100,
  });
  assert.deepEqual(readSocketFrame('{"t":"peer","connected":true}'), { t: "peer", connected: true });
  assert.deepEqual(readSocketFrame('{"t":"full"}'), { t: "full" });
  assert.deepEqual(readSocketFrame('{"t":"closed"}'), { t: "closed" });
  assert.equal(readSocketFrame('{"t":"joined"}'), null);
});

// -------------------------------------------------------------- presence

const T0 = 1_700_000_000_000;

function run(events: Parameters<typeof reduceRoom>[1][]): RoomState {
  return events.reduce(reduceRoom, initialRoom);
}

test("a first join alone is waiting; a partner arriving is here", () => {
  const alone = run([{ type: "joined", peers: 1, expiresInMs: 1000, nowMs: T0 }]);
  assert.equal(presenceOf(alone), "waiting");
  assert.equal(alone.expiresAt, T0 + 1000);
  assert.equal(alone.joins, 1);

  const together = reduceRoom(alone, { type: "peer", connected: true, nowMs: T0 + 5 });
  assert.equal(presenceOf(together), "here");
  assert.equal(describePresence(together, T0 + 5), "they're here.");
});

test("a partner who leaves is away, dated from when they went", () => {
  const state = run([
    { type: "joined", peers: 2, expiresInMs: 1000, nowMs: T0 },
    { type: "peer", connected: false, nowMs: T0 + 60_000 },
  ]);
  assert.equal(presenceOf(state), "away");
  assert.equal(describePresence(state, T0 + 60_000), "last seen just now.");
  assert.equal(describePresence(state, T0 + 5 * 60_000), "last seen 4 min ago.");
});

test("joining with a partner already there is here, not waiting", () => {
  const state = run([{ type: "joined", peers: 2, expiresInMs: 1000, nowMs: T0 }]);
  assert.equal(presenceOf(state), "here");
  assert.equal(state.peerEverSeen, true);
});

test("a lost transport is reconnecting and keeps their side", () => {
  const theirs = readSocketFrame(setupFrame(side()));
  assert.ok(theirs !== null && theirs.t === "setup");
  const state = run([
    { type: "joined", peers: 2, expiresInMs: 1000, nowMs: T0 },
    { type: "partnerSetup", side: theirs.side },
    { type: "lost" },
  ]);
  assert.equal(presenceOf(state), "reconnecting");
  assert.equal(state.partner?.budgetMinutes, 30, "held, dimmed, not dropped");
  const back = reduceRoom(state, { type: "joined", peers: 2, expiresInMs: 900, nowMs: T0 + 100 });
  assert.equal(presenceOf(back), "here");
  assert.equal(back.joins, 2, "the rejoin re-asserts this side's setup");
});

test("every partner arrival is counted, even one the relay reports without a departure first", () => {
  // A phone back from the background rejoins on a fresh socket before the relay
  // has noticed the old one die: the relay replaces it and says `peer true` again.
  // The new page knows nothing of this side, so this side must re-send.
  const first = run([
    { type: "joined", peers: 1, expiresInMs: 1000, nowMs: T0 },
    { type: "peer", connected: true, nowMs: T0 + 1 },
  ]);
  const again = reduceRoom(first, { type: "peer", connected: true, nowMs: T0 + 2 });
  assert.equal(again.peerConnected, true);
  assert.equal(again.peerArrivals, first.peerArrivals + 1);

  const gone = reduceRoom(again, { type: "peer", connected: false, nowMs: T0 + 3 });
  assert.equal(gone.peerArrivals, again.peerArrivals, "a departure is not an arrival");
});

const gate = (over: Partial<Parameters<typeof gateStep>[0]> = {}) =>
  gateStep({ gated: true, locked: true, theirsLocked: true, presence: "here", theirSpinInFlight: false, ...over });

test("under the lock gate the main button locks first, then waits, then spins", () => {
  // The phone sheet hides anything below the main button, so locking has to be it.
  assert.equal(gate({ gated: false, locked: false, theirsLocked: false, presence: "waiting" }), "spin", "no gate outside a two-sided room");
  assert.equal(gate({ locked: false, theirsLocked: false }), "lock");
  assert.equal(gate({ locked: false }), "lock", "their lock does not stand in for yours");
  assert.equal(gate({ theirsLocked: false }), "wait");
  assert.equal(gate(), "spin");
});

test("a gated spin needs both sides on the line, or one screen would land alone", () => {
  // Their last `locked` is held through a drop, so it cannot be the only check.
  assert.equal(gate({ presence: "reconnecting" }), "reconnecting");
  assert.equal(gate({ presence: "away" }), "away");
  assert.equal(gate({ presence: "closed" }), "away");
  assert.equal(gate({ locked: false, presence: "reconnecting" }), "lock", "a lock is local and re-sent on rejoin");
});

test("a gated spin waits out their unsettled one, which the relay would drop it behind", () => {
  // Their page went quiet mid-reel: this side's follower reel landed, theirs never settled.
  assert.equal(gate({ theirSpinInFlight: true }), "wait");
});

test("coming back rejoins on a fresh socket unless the relay closed this page out", () => {
  // A socket that died while the page was hidden can still read OPEN.
  assert.equal(shouldRejoin({ final: false, socketOpen: true, hiddenMs: REJOIN_AFTER_HIDDEN_MS }), true);
  assert.equal(shouldRejoin({ final: false, socketOpen: true, hiddenMs: 200 }), false, "a glance away keeps the socket");
  assert.equal(shouldRejoin({ final: false, socketOpen: false, hiddenMs: 0 }), true);
  assert.equal(shouldRejoin({ final: false, socketOpen: true, hiddenMs: Infinity }), true, "the network came back");
  // Two tabs of one browser would otherwise take the seat from each other forever.
  assert.equal(shouldRejoin({ final: true, socketOpen: false, hiddenMs: Infinity }), false);
});

test("a policy close is final; a lost transport after it does not reconnect", () => {
  for (const type of ["full", "closed", "replaced"] as const) {
    const state = run([{ type: "joined", peers: 1, expiresInMs: 1000, nowMs: T0 }, { type }, { type: "lost" }]);
    assert.equal(state.status, type);
    assert.equal(presenceOf(state), type);
  }
});

test("reset forgets the last room entirely", () => {
  const state = run([{ type: "joined", peers: 2, expiresInMs: 1000, nowMs: T0 }, { type: "reset" }]);
  assert.deepEqual(state, initialRoom);
});

test("remaining and ago read as a person would say them", () => {
  assert.equal(formatRemaining(11 * 3_600_000 + 40 * 60_000), "11h 40m");
  assert.equal(formatRemaining(2 * 3_600_000), "2h");
  assert.equal(formatRemaining(7 * 60_000), "7m");
  assert.equal(formatRemaining(30_000), "under a minute");
  assert.equal(formatRemaining(-5), "under a minute");
  assert.equal(formatAgo(90 * 60_000), "1 h ago");
});

// ------------------------------------------------------------ the device

function store(): KeyStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

test("a device token is minted once and kept", () => {
  const kept = store();
  let minted = 0;
  const mint = () => `token-${++minted}xxxx`;
  assert.equal(deviceToken(kept, mint), "token-1xxxx");
  assert.equal(deviceToken(kept, mint), "token-1xxxx");
  assert.equal(deviceToken(null, mint), "token-2xxxx", "no store still yields a token");
});

test("a remembered start comes back as the same origin, by kind", () => {
  const kept = store();
  rememberSelf(kept, "8XK2M4P9", CARYTOWN);
  assert.equal(recallSelf(kept, "8XK2M4P9", customOrigin), CARYTOWN);

  rememberSelf(kept, "8XK2M4P9", customOrigin({ lat: 37.541, lng: -77.436 }));
  const pin = recallSelf(kept, "8XK2M4P9", customOrigin);
  assert.equal(pin?.id, "custom");
  assert.equal(pin?.lat, 37.541);

  assert.equal(recallSelf(kept, "OTHER123", customOrigin), null, "consent is per room");
  kept.map.set("walk.room.8XK2M4P9", JSON.stringify({ id: "custom", lat: 40.7, lng: -74 }));
  assert.equal(recallSelf(kept, "8XK2M4P9", customOrigin), null, "a stored pin is still bounds-checked");
});
