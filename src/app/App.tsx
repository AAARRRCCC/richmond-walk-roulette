import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  CaretDownIcon,
  CaretRightIcon,
  LockIcon,
  ShuffleIcon,
  UsersIcon,
} from "@phosphor-icons/react";
import { Corner, SoundButton, ThemeButton } from "../ui/Corner";
import { Toast } from "../ui/Toast";
import { useTheme } from "./theme";
import { MapCanvas } from "../map/MapCanvas";
import { DialHead, TimeDial } from "../ui/TimeDial";
import { OriginMenu, OriginPicker } from "../ui/OriginPicker";
import { Filters } from "../ui/Filters";
import { ReachReadout, type ReachStatus } from "../ui/ReachReadout";
import { ResultCard, type ResultLine } from "../ui/ResultCard";
import { ConditionsLine } from "../ui/ConditionsLine";
import { DaylightSwitch } from "../ui/DaylightSwitch";
import { PoolList } from "../ui/PoolList";
import { EmptyPoolNotice } from "../ui/EmptyPoolNotice";
import { RoomPanel } from "../ui/RoomPanel";
import { PartnerRail } from "../ui/PartnerRail";
import { TuningPanel } from "../ui/TuningPanel";
import { Sheet, type SheetSnap } from "../ui/Sheet";
import { Page } from "../ui/Page";
import {
  DETOUR_LABELS,
  PLACES,
  PRESET_ORIGINS,
  matchesKind,
  type Origin,
  type Place,
} from "../data/places";
import {
  contains,
  metersBetween,
  pointKey,
  type LngLat,
} from "../lib/geometry";
import {
  MAX_MINUTES,
  NotConfiguredError,
  cachedContour,
  cachedReach,
  fetchReach,
  hasSnapshot,
  isWarm,
  prefetchLadder,
} from "../lib/isochrone";
import { classifyClimb, type ClimbBand } from "../lib/elevation";
import {
  cachedRoute,
  elevationAvailable,
  fetchWalkingRoute,
  prefetchRoutes,
  routeFailed as routeSettledFailed,
} from "../lib/route";
import { formatClock, formatFeet, formatMinutes } from "../lib/format";
import {
  WEATHER_ENABLED,
  cachedWeather,
  holdWeather,
  refreshWeather,
  weatherUnavailable,
} from "../lib/weather";
import {
  CAP_GRID_MINUTES,
  describeWeatherRule,
  deriveWeatherRules,
  toPoolRules,
  weatherCaps,
} from "../lib/weather-rules";
import {
  HOURS_COVERAGE,
  evaluateHours,
  hoursClock,
  hoursFor,
  isOpenEnough,
  quantiseToSlot,
} from "../lib/hours";
import { solarEvents } from "../lib/solar";
import {
  onSoundChange,
  playPress,
  playTap,
  soundOn,
} from "../lib/sound";
import {
  applyShare,
  budgetStep,
  customOrigin,
  dialMaximum,
  dialMinimum,
  initialSession,
  liveLinkQuery,
  outboundFloorMinutes,
  outboundMinutes,
  reduce,
  shareInputFor,
  type Failure,
} from "./session";
import { randomIndex, useSpin } from "./useSpin";
import {
  SHARE_PATH,
  decodeShare,
  roomUrl,
  shareUrl,
  type ShareInput,
} from "./share";
import { describeMeetClause, meetSplit } from "./meet";
import {
  deviceToken,
  forgetSelf,
  gateStep,
  presenceOf,
  recallSelf,
  rememberSelf,
  settleFrame,
  setupFrame,
  SPIN_HOLD_MS,
  spinFrame,
  wireOrigin,
  type PeerFrame,
  type Presence,
  type SideSetup,
} from "./room";
import { mintDeviceToken, mintRoomId } from "./room-id";
import { useRoom } from "./useRoom";
import { useConditions } from "./useConditions";
import { useLocate } from "./useLocate";
import {
  capFromLight,
  describeDeadline,
  describeDusk,
  describeLight,
  fitsInLight,
  type Daylight,
} from "./daylight";
import { arrivalMs, mergeCaps, type TimeCap } from "./conditions";
import { describeResult, walkClauses } from "./announce";
import {
  REASON_COPY,
  conditionsSignature,
  derivePool,
  poolReport,
  suggestFix,
  type PoolConditions,
  type PoolFix,
  type PoolRule,
} from "./eligibility";
import { installDevHooks, setDevRepaint } from "./dev";

if (import.meta.env.DEV) installDevHooks();

/** Where the rail stops being a bottom sheet. Must match the stylesheet. */
const WIDE = "(min-width: 900px)";

/** Route requests for a picked place before the card gives up, and the first backoff. */
const ROUTE_ATTEMPTS = 3;
const ROUTE_BACKOFF_MS = 900;

/** How long Spin waits for the whole pool's routes before opening on a partial reel. */
const ROUTE_WARM_GRACE_MS = 12_000;

/** Destinations the wide route prefetch warms per origin. Under route.ts's cache limit of 200. */
const WIDE_PREFETCH_LIMIT = 90;

/** React 18 has no boolean `inert`; present-means-on. Takes the dimmed rail out of the tab order. */
const inertWhen = (on: boolean): Record<string, string> =>
  on ? { inert: "" } : {};

/** A standalone REASON_COPY sentence folded into the middle of a longer one. */
const asClause = (sentence: string): string =>
  sentence.replace(/\.$/, "").toLowerCase();

const NO_FIX: PoolFix = { kind: "none" };

const randomBytes = (length: number): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(length));

/** `localStorage`, or null where the browser refuses it. */
function keyStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function cachedWalkMinutes(origin: LngLat): Map<string, number> {
  const minutes = new Map<string, number>();
  for (const place of PLACES) {
    const cached = cachedRoute(origin, place);
    if (cached) minutes.set(place.id, cached.durationSeconds / 60);
  }
  return minutes;
}

const describe = (cause: unknown): Failure => ({
  configured: !(cause instanceof NotConfiguredError),
  message:
    cause instanceof Error
      ? cause.message
      : "could not load the reachable area.",
});

export function App() {
  // Restored in the initialiser so the first frame is already the shared walk.
  const [arrival] = useState(() => {
    const link = decodeShare(window.location.search);
    const restored =
      link.room === null
        ? null
        : recallSelf(keyStore(), link.room, customOrigin);
    return { link, restored };
  });
  const [state, dispatch] = useReducer(reduce, initialSession, (base) =>
    applyShare(base, arrival.link, PLACES, PRESET_ORIGINS, arrival.restored),
  );
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  const [filtersOpen, setFiltersOpen] = useState(wide);
  const [snap, setSnap] = useState<SheetSnap>("half");
  const [mirrorOpen, setMirrorOpen] = useState(false);
  const [page, setPage] = useState<
    "filters" | "places" | "origin" | "meet" | null
  >(null);
  /** Where the map's centre pin sits while a start is being placed on a phone. */
  const [pickCenter, setPickCenter] = useState<LngLat | null>(null);
  const emptyNoticeId = useId();
  const dialHeadId = useId();
  const locationNoticeId = useId();
  const spinRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const query = window.matchMedia(WIDE);
    const onChange = (event: MediaQueryListEvent) => {
      setWide(event.matches);
      setFiltersOpen(event.matches);
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  // The contour, route and weather caches are module state; these counters are
  // how a landed fetch reaches React. Separate so a route landing does not
  // rebuild the reach and restart route warming.
  const [, bumpContours] = useReducer((n: number) => n + 1, 0);
  const [, bumpRoutes] = useReducer((n: number) => n + 1, 0);
  const [, bumpWeather] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (import.meta.env.DEV) setDevRepaint(bumpWeather);
  }, []);

  const [, bumpSound] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onSoundChange(bumpSound), []);
  const sound = soundOn();
  const themeName = useTheme();

  const { origin, failure, partner, originChosen } = state;
  const outbound = outboundMinutes(state);
  const meetMode = partner !== null;

  // ---- the room ----------------------------------------------------------
  const roomId = state.room;
  const token = useMemo(
    () => deviceToken(keyStore(), () => mintDeviceToken(randomBytes)),
    [],
  );
  /** True once this device shared its start into the room; the opener consents by starting one. */
  const [consented, setConsented] = useState(arrival.restored !== null);
  /** The budget this side locked in, or null. Locked means it still equals the dial. */
  const [lockedMinutes, setLockedMinutes] = useState<number | null>(null);
  const locked = lockedMinutes === state.budgetMinutes;
  // Filled every render so the socket callback sees the current spin machinery.
  const peerRef = useRef<(frame: PeerFrame) => void>(() => {});
  const { state: room, send } = useRoom({
    room: roomId,
    token,
    onPeer: useCallback((frame: PeerFrame) => peerRef.current(frame), []),
  });
  const theirs = room.partner;

  useEffect(() => {
    if (roomId === null) return;
    dispatch({ type: "partner", origin: theirs?.origin ?? null });
  }, [roomId, theirs?.origin]);

  useEffect(() => {
    if (roomId !== null && consented) rememberSelf(keyStore(), roomId, origin);
  }, [roomId, consented, origin]);

  // Warm every contour the dial can reach. Sequential in meet mode, yours
  // first. Nothing runs before `originChosen`: opening an invite must cost
  // the recipient nothing. Their leg's failure goes to `partnerFailed` so it
  // cannot blank the reader's own answer.
  useEffect(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      if (originChosen) {
        await prefetchLadder(origin, (progress) => {
          if (cancelled) return;
          dispatch({
            type: "warmProgress",
            fraction: progress.done / progress.total,
          });
          bumpContours();
        });
      }
      if (cancelled || partner === null || !originChosen) return;
      try {
        await prefetchLadder(partner, (progress) => {
          if (cancelled) return;
          dispatch({
            type: "partnerWarmProgress",
            fraction: progress.done / progress.total,
          });
          bumpContours();
        });
      } catch (cause: unknown) {
        if (!cancelled)
          dispatch({ type: "partnerFailed", failure: describe(cause) });
      }
    };
    void run().catch((cause: unknown) => {
      if (!cancelled) dispatch({ type: "failed", failure: describe(cause) });
    });
    return () => {
      cancelled = true;
    };
  }, [origin, partner, originChosen]);

  // Cache reads happen per render, unmemoised: the caches are mutable and a
  // dependency array cannot see them.
  const [scrubbing, setScrubbing] = useState(false);
  const conditions = useConditions(origin, state.spinning || scrubbing);

  const report = cachedWeather();
  useEffect(() => {
    refreshWeather(bumpWeather);
  }, [conditions.atMs]);
  useEffect(() => {
    if (holdWeather(state.spinning)) bumpWeather();
  }, [state.spinning]);

  const weather = deriveWeatherRules(report, {
    nowMs: conditions.atMs,
    // The requested budget, not the capped one: feeding the cap back in oscillates.
    budgetMinutes: state.requestedBudgetMinutes,
    dialMinimumMinutes: dialMinimum(state.roundTrip),
    weatherAware: state.weatherAware,
  });

  // Arrival quantised to the half hour, so the pool does not churn every minute.
  const poolArrivalMs = quantiseToSlot(
    arrivalMs(conditions.atMs, outbound * 60),
  );
  const poolClock = hoursClock(poolArrivalMs);
  const poolSun = solarEvents(poolArrivalMs, origin.lat, origin.lng);

  const floorOutbound = outboundFloorMinutes(state);
  const reach = originChosen
    ? cachedReach(origin, outbound, floorOutbound ?? 0)
    : null;
  // Their reach at THEIR budget, and no floor: a floor is about the reader's own walk.
  const partnerOutbound =
    theirs === null
      ? outbound
      : theirs.roundTrip
        ? Math.floor(theirs.budgetMinutes / 2)
        : theirs.budgetMinutes;
  const partnerReach =
    partner === null ? null : cachedReach(partner, partnerOutbound, 0);
  const floorPolygons =
    floorOutbound === null
      ? null
      : (cachedReach(origin, floorOutbound)?.bands.at(-1)?.polygons ?? null);

  // `undefined`: not settled. `"unmeasurable"`: settled with no usable profile.
  const climbOf = (place: Place): ClimbBand | "unmeasurable" | undefined => {
    const cached = cachedRoute(origin, place);
    if (cached === undefined)
      return routeSettledFailed(origin, place) ? "unmeasurable" : undefined;
    if (cached === null || cached.profile === null) return "unmeasurable";
    return classifyClimb(cached.profile.ascentMeters, cached.distanceMeters);
  };
  const climbSettled = PLACES.filter(
    (place) => climbOf(place) !== undefined,
  ).length;

  const cappedTo = dialMaximum(state);
  const appliedBudget = state.budgetMinutes;

  const weatherPoolRules = toPoolRules(weather, {
    appliedBudget,
    climbSignature: `|${climbSettled}`,
    isHilly: (place) => climbOf(place) === "hilly",
    clear: () => dispatch({ type: "toggleWeatherAware" }),
  });

  // Every rule's signature changes exactly when its verdicts could, never per render.
  const rules: readonly PoolRule[] = [
    ...(state.hideClosed
      ? [
          {
            id: "closed",
            reason: "closed",
            active: true,
            clearLabel: "include closed places",
            clear: () => dispatch({ type: "toggleHideClosed" }),
            signature: `${poolClock.slot}|${poolClock.date}`,
            // `unknown` is never excluded; most places carry no schedule.
            excludes: (place: Place) =>
              !isOpenEnough(
                evaluateHours(
                  hoursFor(place.id),
                  poolClock,
                  poolSun,
                  HOURS_COVERAGE,
                ),
              ),
          } satisfies PoolRule,
        ]
      : []),
    ...(state.kind === "any"
      ? []
      : [
          {
            id: "kind",
            reason: "kind",
            active: true,
            clearLabel: "any kind",
            clear: () => dispatch({ type: "kind", kind: "any" }),
            signature: state.kind,
            excludes: (place: Place) => !matchesKind(place, state.kind),
          } satisfies PoolRule,
        ]),
    ...weatherPoolRules,
    ...(state.climb === "any"
      ? []
      : [
          {
            id: "climb",
            reason: "wrong-terrain",
            active: true,
            clearLabel: "any climb",
            clear: () => dispatch({ type: "climb", climb: "any" }),
            signature: `${state.climb}|${climbSettled}`,
            // Deferred: an unmeasured place passes provisionally so the pool
            // does not shrink and grow as routes land.
            deferred: true,
            excludes: (place: Place) => {
              const band = climbOf(place);
              return band !== undefined && band !== state.climb;
            },
          } satisfies PoolRule,
        ]),
  ];

  const poolConditions: PoolConditions = {
    reach,
    partnerReach,
    floorPolygons,
    vibes: state.vibes,
    edgeOnly: state.edgeOnly,
    rules,
  };
  const pool = poolReport(PLACES, poolConditions);
  const candidates = pool.included;
  const candidateKey = pool.includedKey;
  const picked = PLACES.find((place) => place.id === state.pickedId) ?? null;

  // A dial position the warm-up missed. Held until the warm-up reports done
  // so a cold start does not race the snapshot with engine queries.
  const missing = reach === null && state.warmed >= 1;
  useEffect(() => {
    if (!missing || failure) return;
    let cancelled = false;
    fetchReach(origin, outbound, floorOutbound ?? 0)
      .then(() => {
        if (!cancelled) bumpContours();
      })
      .catch((cause: unknown) => {
        if (!cancelled) dispatch({ type: "failed", failure: describe(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [missing, failure, origin, outbound, floorOutbound]);

  // Warm routes for the current pool as soon as its contour lands.
  const warmedNow = useRef("");
  useEffect(() => {
    const key = `${pointKey(origin)}|${candidateKey}`;
    if (candidateKey === "" || warmedNow.current === key) return;
    warmedNow.current = key;
    const wanted = new Set(candidateKey.split(","));
    void prefetchRoutes(
      origin,
      PLACES.filter((place) => wanted.has(place.id)),
      bumpRoutes,
    );
  }, [candidateKey, origin]);

  // Then widen to the nearest places inside the 100-minute contour, capped for
  // the route cache and the rate limiter. A place past the cap loads on pick.
  const widestReady = cachedReach(origin, MAX_MINUTES) !== null;
  const warmedWide = useRef("");
  useEffect(() => {
    const key = pointKey(origin);
    if (!widestReady || warmedWide.current === key) return;
    warmedWide.current = key;
    const outermost = cachedReach(origin, MAX_MINUTES)?.bands.at(-1);
    if (!outermost) return;
    const reachable = PLACES.filter((place) =>
      contains(outermost.polygons, place),
    )
      .map((place) => ({ place, meters: metersBetween(origin, place) }))
      .toSorted((a, b) => a.meters - b.meters)
      .slice(0, WIDE_PREFETCH_LIMIT)
      .map((entry) => entry.place);
    void prefetchRoutes(origin, reachable, bumpRoutes);
  }, [widestReady, origin]);

  // The reel shows only candidates with a drawable route; the winner is still
  // drawn from the full list so loading order cannot bias it.
  const drawable = candidates.filter((place) => cachedRoute(origin, place));

  // Progress counts key on the pool before the climb filter measured anything,
  // so the denominator does not tick down as measurements land.
  const basePool = pool.baseIncluded;
  const settledRoutes = basePool.filter(
    (place) =>
      cachedRoute(origin, place) !== undefined ||
      routeSettledFailed(origin, place),
  ).length;
  const routesPending = basePool.length > 0 && settledRoutes < basePool.length;

  // The grace is keyed per pool, so a new origin or filter set starts its own wait.
  const poolKey = `${pointKey(origin)}|${pool.baseKey}`;
  const [graceOverFor, setGraceOverFor] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(
      () => setGraceOverFor(poolKey),
      ROUTE_WARM_GRACE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [poolKey]);
  const warmGraceOver = graceOverFor === poolKey;

  // With a climb filter on there is no grace: the pool depends on the measurement.
  const routesWarming =
    routesPending && (state.climb !== "any" || !warmGraceOver);
  const reelIsShort = routesPending && warmGraceOver;

  /** Who drew the reel now turning: this side, the other, or nobody. */
  const spinnerRef = useRef<"me" | "them" | null>(null);
  const {
    showing,
    run: runSpin,
    cancel: cancelSpin,
  } = useSpin(
    useCallback(
      (place: Place) => {
        if (spinnerRef.current === "me") send(settleFrame(false));
        spinnerRef.current = null;
        dispatch({ type: "spinEnd", pickedId: place.id });
      },
      [send],
    ),
  );

  const active = state.spinning ? showing : picked;
  const activeRoute = active ? cachedRoute(origin, active) : null;
  const route = activeRoute ?? null;
  const routeLoading = active !== null && activeRoute === undefined;

  const pickedId = picked?.id ?? null;
  const pickedRouteMissing =
    picked !== null && cachedRoute(origin, picked) === undefined;
  const attempt = state.routeAttempt;
  const routeFailed = pickedRouteMissing && attempt >= ROUTE_ATTEMPTS;

  useEffect(() => {
    if (!picked || !pickedRouteMissing || attempt >= ROUTE_ATTEMPTS) return;
    let cancelled = false;
    let timer = 0;
    void fetchWalkingRoute(origin, picked).then(() => {
      if (cancelled) return;
      if (!routeSettledFailed(origin, picked)) {
        bumpRoutes();
        return;
      }
      timer = window.setTimeout(
        () => dispatch({ type: "routeAttempt", attempt: attempt + 1 }),
        ROUTE_BACKOFF_MS * (attempt + 1),
      );
    });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickedId, pickedRouteMissing, origin, attempt]);

  // Their route to the picked place only. A failure here is a dash on the card.
  useEffect(() => {
    if (partner === null || picked === null) return;
    if (cachedRoute(partner, picked) !== undefined) return;
    let cancelled = false;
    fetchWalkingRoute(partner, picked)
      .then(() => {
        if (!cancelled) bumpRoutes();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [partner, picked, state.routeAttempt]);

  const partnerRoute =
    partner !== null && picked !== null ? cachedRoute(partner, picked) : null;
  const split = meetMode
    ? meetSplit({
        yourSeconds: route?.durationSeconds ?? null,
        theirSeconds: partnerRoute?.durationSeconds ?? null,
        roundTrip: state.roundTrip,
      })
    : null;
  const partnerName = partner?.name ?? "their start";

  /** `by` is null for a spin the room never heard about. */
  const startReel = (winner: Place, by: "me" | "them" | null) => {
    spinnerRef.current = by;
    const ready = fetchWalkingRoute(origin, winner).then((winnerRoute) => {
      bumpRoutes();
      return winnerRoute;
    });
    dispatch({ type: "spinStart" });
    // A throw and its landing own the sheet at half.
    if (!wide) setSnap("half");
    runSpin(winner, drawable, ready, origin);
  };

  /** The lock gate (CONTEXT.md): with a partner's start in the room, both sides lock in before a spin. */
  const lockGate = roomId !== null && consented && partner !== null;
  const presence = presenceOf(room);
  /**
   * Their announced spin, until its settle: the relay's lock seen from here.
   * The relay drops it when their transport goes, so a departure or a new
   * arrival of theirs ends it too.
   */
  const [theirSpin, setTheirSpin] = useState<{
    at: number;
    arrivals: number;
  } | null>(null);
  const theirSpinInFlight =
    theirSpin !== null &&
    room.peerConnected &&
    theirSpin.arrivals === room.peerArrivals;
  useEffect(() => {
    if (theirSpin === null) return;
    const timer = window.setTimeout(
      () => setTheirSpin(null),
      Math.max(0, theirSpin.at + SPIN_HOLD_MS - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [theirSpin]);
  const step = gateStep({
    gated: lockGate,
    locked,
    theirsLocked: theirs?.locked ?? false,
    presence,
    theirSpinInFlight,
  });

  const spin = () => {
    if (candidates.length === 0 || drawable.length === 0 || routesWarming)
      return;
    if (step !== "spin") return;
    playPress();
    // Drawn up front and sent before the reel turns, so both screens land on it (#9).
    // Only a gated spin is shared: before both starts are in, there is no pool in common.
    const winner = candidates[randomIndex(candidates.length)]!;
    if (lockGate) send(spinFrame(winner.id));
    startReel(winner, lockGate ? "me" : null);
  };

  useEffect(() => {
    peerRef.current = (frame) => {
      if (frame.t === "settle") setTheirSpin(null);
      if (frame.t === "spin") {
        if (!lockGate) return;
        setTheirSpin({ at: Date.now(), arrivals: room.peerArrivals });
        const winner = PLACES.find((place) => place.id === frame.winnerId);
        if (winner === undefined) return;
        // Theirs was relayed, so theirs won; a reel of ours already turning follows it.
        if (state.spinning) cancelSpin();
        startReel(winner, "them");
        return;
      }
      if (
        frame.t === "settle" &&
        frame.aborted &&
        spinnerRef.current === "them"
      ) {
        spinnerRef.current = null;
        cancelSpin();
        dispatch({ type: "spinCancel" });
      }
    };
  });

  // Abort a spin whose pool changed underneath it. Not one of theirs: its
  // winner came from their pool, and aborting here alone would split the screens.
  const lastKeyRef = useRef(candidateKey);
  useEffect(() => {
    if (lastKeyRef.current === candidateKey) return;
    lastKeyRef.current = candidateKey;
    if (state.spinning && spinnerRef.current !== "them")
      dispatch({ type: "spinCancel" });
  }, [candidateKey, state.spinning]);

  // Layout effect: a frame callback queued before the commit must not land a stale winner.
  // Every way a reel of ours ends short of landing releases the room's spin lock here.
  useLayoutEffect(() => {
    if (state.spinning) return;
    cancelSpin();
    if (spinnerRef.current === "me") send(settleFrame(true));
    spinnerRef.current = null;
  }, [state.spinning, cancelSpin, send]);

  useEffect(() => {
    if (!state.pickingOrigin) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dispatch({ type: "cancelPickOrigin" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.pickingOrigin]);

  const {
    locate: useMyLocation,
    locating,
    permissionHint,
  } = useLocate({
    notice: state.locationNotice,
    onOrigin: useCallback(
      (next: Origin) => dispatch({ type: "origin", origin: next }),
      [],
    ),
    onNotice: useCallback(
      (notice) => dispatch({ type: "locationNotice", notice }),
      [],
    ),
  });

  const moveOrigin = useCallback((at: LngLat) => {
    dispatch({ type: "origin", origin: customOrigin(at) });
  }, []);

  const outer = reach?.bands[reach.bands.length - 1];
  const withinBudget = !picked || !outer || contains(outer.polygons, picked);
  // A cached contour outranks a failure from another dial position.
  const status: ReachStatus = !originChosen
    ? "idle"
    : reach
      ? "ready"
      : failure
        ? failure.configured
          ? "error"
          : "not-configured"
        : "loading";

  const routePending = routeLoading && !routeFailed;
  const pickedVerdict = picked ? (pool.verdicts.get(picked.id) ?? null) : null;

  // Judged against the measured walk, whether or not the before-dark mode is on.
  const walkMinutesNow =
    route === null
      ? null
      : Math.ceil(
          (state.roundTrip
            ? route.durationSeconds * 2
            : route.durationSeconds) / 60,
        );
  const walkFitsLight =
    picked === null || routePending || walkMinutesNow === null
      ? true
      : fitsInLight(conditions.light, walkMinutesNow);

  // On the CAP_GRID, not the dial step, so the ceiling does not fall a minute every minute.
  const lightCapMinutes = state.beforeDark
    ? capFromLight(
        conditions.light,
        state.roundTrip,
        dialMinimum(state.roundTrip),
        CAP_GRID_MINUTES,
      )
    : null;
  const lightCap: TimeCap | null =
    lightCapMinutes === null || conditions.light.events.civilDuskMs === null
      ? null
      : {
          minutes: lightCapMinutes,
          reason: "daylight",
          untilMs: conditions.light.events.civilDuskMs,
        };
  const timeCap = mergeCaps([
    lightCap,
    ...(state.weatherAware ? weatherCaps(weather) : []),
  ]);

  // Not during a throw: a moved cap changes the pool under the reel.
  useEffect(() => {
    if (state.spinning) return;
    dispatch({ type: "timeCap", cap: timeCap });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeCap?.minutes, timeCap?.reason, timeCap?.untilMs, state.spinning]);

  // A scrub belongs to the pick it was made on.
  const [hover, setHover] = useState<{
    pickedId: string | null;
    meters: number | null;
  }>({
    pickedId: null,
    meters: null,
  });
  const hoverMeters = hover.pickedId === state.pickedId ? hover.meters : null;
  const setHoverMeters = (meters: number | null): void =>
    setHover({ pickedId: state.pickedId, meters });

  // The card judges hours at the settled route duration, unquantised, and is
  // allowed to disagree with the pool's half-hour pre-sort.
  const cardArrivalMs = arrivalMs(
    conditions.atMs,
    route?.durationSeconds ?? outbound * 60,
  );
  const pickedHours =
    picked === null
      ? null
      : evaluateHours(
          hoursFor(picked.id),
          hoursClock(cardArrivalMs),
          solarEvents(cardArrivalMs, origin.lat, origin.lng),
          HOURS_COVERAGE,
        );
  const closedByPool =
    pickedVerdict !== null &&
    !pickedVerdict.included &&
    pickedVerdict.reasons.includes("closed");

  const resultLines: readonly ResultLine[] = [
    ...(weather.headline === null
      ? []
      : [
          {
            key: "conditions" as const,
            text: weather.headline,
            tier: "fact" as const,
          },
        ]),
    ...(route !== null && !routePending
      ? [
          {
            key: "light" as const,
            text: `${formatMinutes(state.roundTrip ? route.durationSeconds * 2 : route.durationSeconds)} ${state.roundTrip ? "out and back" : "on foot"} · ${describeLight(conditions.light)}`,
            tier: "fact" as const,
          },
        ]
      : []),
    // Suppressed when the pool already shows a "closed" warning row for this place.
    ...(pickedHours === null || pickedHours.note === null || closedByPool
      ? []
      : [
          {
            key: "hours" as const,
            text: pickedHours.note,
            tier:
              pickedHours.source === "category" ||
              pickedHours.state === "unknown"
                ? ("assumed" as const)
                : ("fact" as const),
          },
        ]),
    {
      key: "handoff",
      text: "other apps measure their own walk time.",
      tier: "assumed",
    },
  ];

  // The one screen-reader line for a result. Empty during a throw, filled once the route settles.
  const announcement = state.spinAborted
    ? "filters changed, spin again."
    : state.spinning || !picked || routePending
      ? ""
      : describeResult([
          state.shared === null ? "" : "shared walk",
          picked.detour === undefined
            ? picked.name
            : `${DETOUR_LABELS[picked.detour]}: ${picked.name}`,
          ...walkClauses(route, routeFailed, state.roundTrip),
          split === null ? "" : (describeMeetClause(split, partnerName) ?? ""),
          withinBudget ? "" : "outside your current time budget",
          route === null
            ? ""
            : route.profile === null
              ? "climb not measured"
              : `${formatFeet(route.profile.ascentMeters)} of climb`,
          walkFitsLight ? "" : "does not fit in the light left",
          pickedHours?.note ?? "",
          weather.headline ?? "",
          pickedVerdict === null ||
          pickedVerdict.included ||
          pickedVerdict.reasons[0] === undefined
            ? ""
            : `not in the pool: ${asClause(REASON_COPY[pickedVerdict.reasons[0]].sentence)}`,
        ]);

  const dialWarm = (minutes: number) => {
    const outboundAt = state.roundTrip ? Math.floor(minutes / 2) : minutes;
    return (
      isWarm(origin, outboundAt) &&
      (partner === null || isWarm(partner, partnerOutbound))
    );
  };

  const shareInput: ShareInput = shareInputFor(state, picked?.id ?? "");

  // This side's settled setup, re-sent on every settle and every (re)join.
  // Not while scrubbing: the room hears settled values only.
  const mySetup: SideSetup = {
    origin: consented ? wireOrigin(origin) : null,
    budgetMinutes: state.budgetMinutes,
    roundTrip: state.roundTrip,
    floorMinutes: state.floorMinutes,
    edgeOnly: state.edgeOnly,
    climb: state.climb,
    kind: state.kind,
    vibes: state.vibes,
    weatherAware: state.weatherAware,
    locked,
  };
  const setupText = setupFrame(mySetup);
  // Also on every arrival of theirs: the relay forwards to a partner who is there, not to one who will be.
  useEffect(() => {
    if (roomId === null || room.status !== "open" || scrubbing) return;
    send(setupText);
  }, [
    roomId,
    room.status,
    room.joins,
    room.peerArrivals,
    scrubbing,
    setupText,
    send,
  ]);

  // The address bar names the room while there is one, and otherwise clears
  // once it stops describing the screen.
  useEffect(() => {
    const here = window.location.pathname + window.location.search;
    if (roomId !== null) {
      const want = `${SHARE_PATH}?r=${roomId}`;
      if (here !== want) window.history.replaceState(null, "", want);
      return;
    }
    if (
      state.shared !== null &&
      liveLinkQuery(state, picked?.id ?? null) === state.shared.linkQuery
    )
      return;
    if (here !== "/") window.history.replaceState(null, "", "/");
  });

  const leaveRoom = (): void => {
    if (roomId !== null) forgetSelf(keyStore(), roomId);
    setConsented(false);
    setLockedMinutes(null);
    dispatch({ type: "leaveMeet" });
  };
  const startRoom = (): void => {
    const id = mintRoomId(randomBytes);
    rememberSelf(keyStore(), id, origin);
    setConsented(true);
    setLockedMinutes(null);
    dispatch({ type: "enterRoom", room: id });
  };

  const picking = state.pickingOrigin;
  // The sheet parks at peek while a pin is being placed.
  const beginPick = (): void => {
    if (!wide) setSnap("peek");
    dispatch({ type: "beginPickOrigin" });
  };
  useEffect(() => {
    dispatch({ type: "frame" });
  }, [roomId]);
  const landing = !wide && (state.spinning || picked !== null);
  const emptyPool = status === "ready" && candidates.length === 0;

  // A weather cap empties the pool by shrinking the contour, not by excluding,
  // so `suggestFix` cannot see it. Measured here the same way: re-derive at the
  // requested budget with the weather rules dropped and count survivors.
  const weatherCapFix = (): PoolFix | null => {
    if (!state.weatherAware || appliedBudget === null) return null;
    if (state.timeCap === null || state.timeCap.reason === "daylight")
      return null;
    const asked = state.requestedBudgetMinutes;
    const uncapped = cachedReach(
      origin,
      state.roundTrip ? Math.floor(asked / 2) : asked,
      floorOutbound ?? 0,
    );
    if (uncapped === null) return null;
    const recovers = derivePool(PLACES, {
      ...poolConditions,
      reach: uncapped,
      rules: rules.filter((rule) => rule.reason !== "weather"),
    }).included.length;
    if (recovers === 0) return null;
    return {
      kind: "drop-cap",
      clearLabel: "ignore the weather",
      clear: () => dispatch({ type: "toggleWeatherAware" }),
      recovers,
      askedMinutes: asked,
      cappedMinutes: appliedBudget,
    };
  };

  const fix: PoolFix = emptyPool
    ? (weatherCapFix() ??
      suggestFix(PLACES, poolConditions, cachedWalkMinutes(origin), {
        roundTrip: state.roundTrip,
        meet:
          partner === null
            ? null
            : {
                you: origin,
                them: partner,
                roundTrip: state.roundTrip,
                floorMinutes: floorOutbound,
                warmed: state.warmed,
                partnerWarmed: state.partnerWarmed,
                contourAt: cachedContour,
              },
      }))
    : NO_FIX;

  const applyFix = (): void => {
    switch (fix.kind) {
      case "drop-rule":
        if (fix.reason === "no-matching-vibe") dispatch({ type: "clearVibes" });
        else if (fix.reason === "not-far-edge")
          dispatch({ type: "toggleEdge" });
        else fix.clear();
        return;
      case "drop-cap":
        fix.clear();
        return;
      case "widen-budget":
      case "widen-to-meet":
        dispatch({ type: "budget", minutes: fix.budgetMinutes });
        return;
      case "lower-floor":
        dispatch({ type: "floor", minutes: 0 });
        return;
      case "no-overlap":
        leaveRoom();
        return;
      case "meet-warming":
        return;
      case "none":
        dispatch({ type: "clearFilters" });
        return;
    }
  };

  // Counts what "Clear filters" clears. Weather and hours are not in it.
  const activeFilters =
    state.vibes.length +
    (state.edgeOnly ? 1 : 0) +
    rules.filter(
      (rule) =>
        rule.active && rule.reason !== "weather" && rule.reason !== "closed",
    ).length;

  const map = (
    <MapCanvas
      origin={origin}
      reach={reach}
      places={PLACES}
      inReachIds={pool.includedIds}
      hoverMeters={hoverMeters}
      pickedId={active?.id ?? null}
      framingKey={state.framingKey}
      route={route}
      pickingOrigin={picking}
      spinning={state.spinning}
      partnerOrigin={partner}
      partnerBand={partnerReach?.bands.at(-1)?.polygons ?? null}
      partnerName={partnerName}
      originVisible={originChosen}
      theme={themeName}
      onPickPlace={(id) => dispatch({ type: "pickPlace", pickedId: id })}
      onMoveOrigin={moveOrigin}
      onMoveEnd={setPickCenter}
    />
  );

  const dial = (
    <TimeDial
      minutes={state.budgetMinutes}
      floorMinutes={state.floorMinutes}
      minimum={dialMinimum(state.roundTrip)}
      maximum={cappedTo}
      capNote={
        cappedTo < MAX_MINUTES
          ? capNote(state.timeCap, cappedTo, conditions.light)
          : undefined
      }
      step={budgetStep()}
      outboundMinutes={outbound}
      roundTrip={state.roundTrip}
      isWarm={dialWarm}
      warming={originChosen}
      warmedFraction={
        meetMode ? (state.warmed + state.partnerWarmed) / 2 : state.warmed
      }
      disabled={picking}
      onChange={(minutes) => dispatch({ type: "budget", minutes })}
      onFloorChange={(minutes) => dispatch({ type: "floor", minutes })}
      onScrub={setScrubbing}
      onCommit={() => dispatch({ type: "frame" })}
      headId={wide ? undefined : dialHeadId}
    />
  );

  const sheetDial = (
    <div className="sheet-dial" {...inertWhen(picking)}>
      <DialHead
        id={dialHeadId}
        minutes={state.budgetMinutes}
        floorMinutes={state.floorMinutes}
        minimum={dialMinimum(state.roundTrip)}
        outboundMinutes={outbound}
        roundTrip={state.roundTrip}
      />
      <div className="segmented" role="group" aria-label="Trip shape">
        <button
          type="button"
          aria-pressed={state.roundTrip}
          onClick={() => {
            if (state.roundTrip) return;
            playTap(true);
            dispatch({ type: "toggleRoundTrip" });
          }}
        >
          round trip
        </button>
        <button
          type="button"
          aria-pressed={!state.roundTrip}
          onClick={() => {
            if (!state.roundTrip) return;
            playTap(true);
            dispatch({ type: "toggleRoundTrip" });
          }}
        >
          one way
        </button>
      </div>
    </div>
  );

  const header = (
    <header className="bar" {...inertWhen(picking)}>
      <span className="dots" aria-hidden="true">
        <i className="dot" />
        <i className="dot" />
      </span>
      <h1 className="title">walk roulette</h1>
      <span className="state">richmond</span>
      {!wide && (
        <div className="bar-actions">
          {roomId === null && status === "ready" && (
            <button
              type="button"
              className="icon-button"
              aria-label="meet someone"
              onClick={() => {
                playTap(true);
                setPage("meet");
              }}
            >
              <UsersIcon size={16} weight="bold" aria-hidden="true" />
            </button>
          )}
          <ThemeButton className="icon-button" />
          <SoundButton className="icon-button" on={sound} />
          <button
            type="button"
            className="icon-button rail-toggle"
            aria-expanded={snap !== "peek"}
            aria-label={snap === "peek" ? "show controls" : "hide controls"}
            onClick={() => {
              playPress();
              setSnap(snap === "peek" ? "half" : "peek");
            }}
          >
            <CaretDownIcon
              size={16}
              weight="bold"
              aria-hidden="true"
              style={
                snap === "peek" ? { transform: "rotate(180deg)" } : undefined
              }
            />
          </button>
        </div>
      )}
    </header>
  );

  const lockIn = (): void => {
    playPress();
    setLockedMinutes(state.budgetMinutes);
  };

  const spinButton = (
    <button
      type="button"
      ref={spinRef}
      className="button is-spin"
      onClick={step === "lock" ? lockIn : spin}
      aria-describedby={emptyPool ? emptyNoticeId : undefined}
      disabled={
        step === "lock"
          ? state.spinning || picking || status !== "ready"
          : !originChosen ||
            step !== "spin" ||
            candidates.length === 0 ||
            drawable.length === 0 ||
            routesWarming ||
            state.spinning ||
            picking ||
            status !== "ready"
      }
    >
      {step === "spin" ? (
        <ShuffleIcon size={18} weight="bold" aria-hidden="true" />
      ) : (
        <LockIcon size={18} weight="bold" aria-hidden="true" />
      )}
      {step === "lock"
        ? `lock in ${state.budgetMinutes} min`
        : step === "wait"
          ? "waiting for them"
          : step === "reconnecting"
            ? "reconnecting…"
            : step === "away"
              ? AWAY_LABEL[presence]
              : state.spinning
          ? "spinning"
          : status === "ready" && routesWarming
            ? state.climb === "any"
              ? `loading routes ${settledRoutes}/${basePool.length}`
              : `measuring climb ${settledRoutes}/${basePool.length}`
            : picked !== null && !wide
              ? "spin again"
              : "spin"}
    </button>
  );

  const roomPanel = roomId !== null && (
      <RoomPanel
        room={room}
        roomUrl={roomUrl(window.location.origin, roomId)}
        origin={origin}
        originChosen={originChosen}
        consented={consented}
        partnerFailure={state.partnerFailure}
        permissionHint={permissionHint}
        locating={locating}
        onStartRoom={startRoom}
        onShareStart={() => setConsented(true)}
        onUseMyLocation={useMyLocation}
        onPickOnMap={beginPick}
        onSelectPreset={(next: Origin) =>
          dispatch({ type: "origin", origin: next })
        }
        onLeave={leaveRoom}
        onNewRoom={() => {
          leaveRoom();
          startRoom();
        }}
      />
  );

  const panel = (
    <div className="panel">
      {!wide && dial}
      {!(roomId !== null && !originChosen && !wide) && (
        <OriginPicker
          origin={origin}
          pickingOrigin={picking}
          locating={locating}
          onSelect={(next) => dispatch({ type: "origin", origin: next })}
          onBeginPickOnMap={beginPick}
          onCancelPickOnMap={() => dispatch({ type: "cancelPickOrigin" })}
          permissionHint={permissionHint}
          onUseMyLocation={useMyLocation}
          onOpenPage={wide ? undefined : () => setPage("origin")}
        />
      )}
      {roomPanel}
      {state.locationNotice && (
        <div className="notice-stack" {...inertWhen(picking)}>
          <p
            id={locationNoticeId}
            className={
              state.locationNotice.tone === "warn" ? "notice is-warn" : "notice"
            }
            role={state.locationNotice.tone === "warn" ? "alert" : "status"}
          >
            {state.locationNotice.message}
          </p>
          {/* Outside the live region: a control inside an assertive region announces inconsistently. */}
          {state.locationNotice.suggest && (
            <button
              type="button"
              className="link-button"
              aria-describedby={locationNoticeId}
              onClick={() => {
                playTap(true);
                if (state.locationNotice?.suggest) {
                  dispatch({
                    type: "origin",
                    origin: state.locationNotice.suggest,
                  });
                }
              }}
            >
              start from {state.locationNotice.suggest.name}
            </button>
          )}
        </div>
      )}

      {origin.id === "me" &&
        !hasSnapshot(origin) &&
        state.warmed < 1 &&
        status !== "error" &&
        status !== "not-configured" && (
          <p className="notice" {...inertWhen(picking)}>
            measuring reach from your start.
          </p>
        )}

      {wide && dial}

      <DaylightSwitch
        checked={state.beforeDark}
        deadline={describeDeadline(conditions.light, state.roundTrip)}
        disabled={picking}
        onToggle={() => dispatch({ type: "toggleBeforeDark" })}
      />

      {status === "not-configured" ? (
        <div className="notice is-setup">
          <strong>the routing engine is not answering.</strong>
          {import.meta.env.DEV ? (
            <p>
              set <code>VALHALLA_URL</code> in <code>.env.local</code> and
              restart the dev server. see <code>valhalla/README.md</code>.
              the server said: {failure?.message}
            </p>
          ) : (
            <p>reach and routes are down. try again later.</p>
          )}
        </div>
      ) : status === "error" ? (
        <p className="notice is-warn" role="alert">
          {failure?.message}
        </p>
      ) : (
        <ReachReadout
          status={status}
          areaSqMeters={reach?.areaSqMeters ?? 0}
          pool={pool}
          filterKey={conditionsSignature(poolConditions)}
          duskNote={status === "ready" ? describeDusk(conditions.light) : null}
          outerMinutes={outer?.minutes ?? outbound}
          commitKey={state.framingKey}
          compact={!wide}
          meet={
            meetMode
              ? {
                  bothCount: pool.included.length,
                  outerMinutes: outbound,
                  partnerWarm: partnerReach !== null,
                }
              : null
          }
        />
      )}

      {status === "ready" && (
        <ConditionsLine
          report={report}
          unavailable={weatherUnavailable()}
          disabled={!WEATHER_ENABLED}
          verdict={weather}
          withdrawn={pool.withdrawn}
          appliedBudget={appliedBudget}
          keptCount={candidates.length}
          describe={describeWeatherRule}
          capMinutes={state.budgetMinutes}
        />
      )}

      {lockGate && locked && (
        <div className="lock-row" {...inertWhen(picking)}>
          <p className="meet-hint" role="status">
            locked in at <strong>{state.budgetMinutes} min</strong>.
            {theirs?.locked ? "" : " waiting for them."}
          </p>
        </div>
      )}

      {wide && spinButton}

      {status === "ready" && roomId === null && wide && (
        <RoomPanel
          room={null}
          roomUrl={null}
          origin={origin}
          originChosen={originChosen}
          consented={false}
          partnerFailure={null}
          permissionHint={permissionHint}
          locating={locating}
          onStartRoom={startRoom}
          onShareStart={() => {}}
          onUseMyLocation={useMyLocation}
          onPickOnMap={() => {}}
          onSelectPreset={() => {}}
          onLeave={() => {}}
          onNewRoom={() => {}}
        />
      )}

      {state.shared !== null &&
        (state.shared.missingPlaceId !== null ||
          state.shared.clampedFromMinutes !== null) && (
          <div className="notice-stack" {...inertWhen(picking)}>
            {state.shared.missingPlaceId !== null && (
              <p className="notice is-warn">
                this link&rsquo;s place is no longer on the map.
              </p>
            )}
            {state.shared.clampedFromMinutes !== null && (
              <p className="notice">
                this link asked for {state.shared.clampedFromMinutes} min; the
                dial goes to {state.budgetMinutes}.
              </p>
            )}
            <button
              type="button"
              className="link-button"
              onClick={() => {
                playTap(true);
                dispatch({ type: "dismissShared" });
              }}
            >
              dismiss
            </button>
          </div>
        )}

      {reelIsShort && !emptyPool && (
        <div className="notice" {...inertWhen(picking)} role="status">
          {drawable.length} of {basePool.length} routes ready.
        </div>
      )}

      {emptyPool && (
        <EmptyPoolNotice
          id={emptyNoticeId}
          fix={fix}
          outerMinutes={outer?.minutes ?? outbound}
          inReach={pool.inReach}
          onFix={applyFix}
          {...inertWhen(picking)}
        />
      )}
    </div>
  );

  const spinSlot = (
    <div className="spin-slot" {...inertWhen(picking)}>
      {state.spinning && showing && (
        <p className="spin-reel" aria-hidden="true">
          <span className="field-label">choosing</span>
          <span className="spin-name">{showing.name}</span>
        </p>
      )}
      {!state.spinning && !picked && state.spinAborted && (
        <p className="notice is-warn">filters changed, spin again.</p>
      )}
      {!state.spinning && picked && (
        <ResultCard
          origin={origin}
          place={picked}
          route={route}
          routeLoading={routeLoading}
          routeFailed={routeFailed}
          roundTrip={state.roundTrip}
          withinBudget={withinBudget}
          lines={resultLines}
          verdict={pickedVerdict}
          hoverMeters={hoverMeters}
          onHoverRoute={setHoverMeters}
          fitsLight={walkFitsLight}
          shareUrl={
            roomId === null
              ? shareUrl(window.location.origin, shareInput)
              : null
          }
          originName={origin.name}
          budgetMinutes={state.budgetMinutes}
          sharedArrival={state.shared !== null}
          split={split}
          partnerName={partnerName}
          compact={!wide}
          onSpinAgain={spin}
          spinBlocked={step !== "spin"}
          onRetryRoute={() => dispatch({ type: "routeAttempt", attempt: 0 })}
          onDismiss={() => {
            // The pressed button is inside the card this unmounts; move focus first.
            spinRef.current?.focus();
            dispatch({ type: "clearPick" });
          }}
        />
      )}
    </div>
  );

  const filtersPanel = (
    <Filters
      climb={state.climb}
      climbAvailable={elevationAvailable() !== false}
      vibes={state.vibes}
      roundTrip={state.roundTrip}
      edgeOnly={state.edgeOnly}
      weatherAware={state.weatherAware}
      kind={state.kind}
      hideClosed={state.hideClosed}
      onClimb={(climb) => dispatch({ type: "climb", climb })}
      onKind={(kind) => dispatch({ type: "kind", kind })}
      onToggleHideClosed={() => dispatch({ type: "toggleHideClosed" })}
      onToggleVibe={(vibe) => dispatch({ type: "toggleVibe", vibe })}
      onToggleRoundTrip={() => dispatch({ type: "toggleRoundTrip" })}
      onToggleEdge={() => dispatch({ type: "toggleEdge" })}
      onToggleWeatherAware={() => dispatch({ type: "toggleWeatherAware" })}
    />
  );
  const poolList = (
    <PoolList
      pool={pool}
      places={PLACES}
      pickedId={state.pickedId}
      onPick={(id) => dispatch({ type: "pickPlace", pickedId: id })}
    />
  );

  const pageLinks = (
    <div className="page-links" {...inertWhen(picking)}>
      <button
        type="button"
        className="page-link"
        onClick={() => setPage("filters")}
      >
        {activeFilters > 0 ? `filters (${activeFilters})` : "filters"}
        <CaretRightIcon size={14} weight="bold" aria-hidden="true" />
      </button>
      {reach !== null && (
        <button
          type="button"
          className="page-link"
          onClick={() => setPage("places")}
        >
          all places ({pool.total})
          <CaretRightIcon size={14} weight="bold" aria-hidden="true" />
        </button>
      )}
    </div>
  );

  const drawers = (
    <>
      <details
        className="drawer"
        open={filtersOpen}
        onToggle={(event) => setFiltersOpen(event.currentTarget.open)}
        {...inertWhen(picking)}
      >
        <summary>
          {activeFilters > 0 ? `filters (${activeFilters})` : "filters"}
        </summary>
        {filtersPanel}
      </details>

      {reach !== null && (
        <details className="drawer" {...inertWhen(picking)}>
          <summary>all places ({pool.total})</summary>
          {poolList}
        </details>
      )}
    </>
  );

  const tail = (
    <>
      {import.meta.env.DEV && <TuningPanel />}
      <p className="sr-only" role="status">
        {announcement}
      </p>
    </>
  );

  return (
    <div
      className={`shell${picking ? " is-picking" : ""}${!wide && snap === "full" ? " is-covered" : ""}`}
    >
      {map}
      {wide && <Corner sound={sound} />}

      {wide ? (
        <div className="rail win">
          {header}
          <div className="rail-body">
            {panel}
            {spinSlot}
            {drawers}
            {tail}
          </div>
        </div>
      ) : (
        <Sheet
          snap={snap}
          onSnap={setSnap}
          topInset={roomId === null ? 16 : mirrorOpen ? 220 : 72}
          head={
            <>
              {header}
              {sheetDial}
            </>
          }
          bar={spinButton}
        >
          {landing ? (
            <>
              {/* The invite and consent controls outlive a result card. */}
              {roomPanel && <div className="panel">{roomPanel}</div>}
              {spinSlot}
            </>
          ) : (
            <>
              {panel}
              {spinSlot}
              {pageLinks}
            </>
          )}
          {tail}
        </Sheet>
      )}

      {!wide && page === "filters" && (
        <Page
          title="filters"
          onClose={() => setPage(null)}
          footer={
            <button
              type="button"
              className="button is-primary"
              onClick={() => {
                playPress();
                setPage(null);
              }}
            >
              {emptyPool ? "done" : `show ${candidates.length} places`}
            </button>
          }
        >
          {filtersPanel}
          {emptyPool && (
            <EmptyPoolNotice
              id={`${emptyNoticeId}-page`}
              fix={fix}
              outerMinutes={outer?.minutes ?? outbound}
              inReach={pool.inReach}
              onFix={applyFix}
            />
          )}
        </Page>
      )}
      {!wide && page === "origin" && (
        <Page title="start" onClose={() => setPage(null)}>
          <div className="origin-page">
            <OriginMenu
              origin={origin}
              locating={locating}
              permissionHint={permissionHint}
              onSelect={(next) => dispatch({ type: "origin", origin: next })}
              onBeginPickOnMap={beginPick}
              onUseMyLocation={useMyLocation}
              onDone={() => setPage(null)}
            />
          </div>
        </Page>
      )}
      {!wide && page === "meet" && (
        <Page
          title="meet"
          onClose={() => setPage(null)}
          footer={
            <button
              type="button"
              className="button is-primary"
              onClick={() => {
                playPress();
                setPage(null);
                startRoom();
              }}
            >
              <UsersIcon size={16} weight="bold" aria-hidden="true" />
              start a room
            </button>
          }
        >
          <div className="meet-page">
            <p>find somewhere you can both walk to.</p>
            <p>
              the link shows your start and settings to whoever opens it, for
              12 hours.
            </p>
            <p>both lock in a time, then either spins.</p>
          </div>
        </Page>
      )}
      {!wide && page === "places" && reach !== null && (
        <Page
          title={`all places (${pool.total})`}
          onClose={() => setPage(null)}
        >
          <PoolList
            pool={pool}
            places={PLACES}
            pickedId={state.pickedId}
            onPick={(id) => {
              dispatch({ type: "pickPlace", pickedId: id });
              setPage(null);
            }}
          />
        </Page>
      )}
      {!wide && picking && (
        <>
          <div className="pick-pin" aria-hidden="true" />
          <div className="pick-bar win" role="group" aria-label="place your start">
            <p>put the pin on your start.</p>
            <div className="pick-actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  playTap(false);
                  dispatch({ type: "cancelPickOrigin" });
                }}
              >
                cancel
              </button>
              <button
                type="button"
                className="button is-primary"
                disabled={pickCenter === null}
                onClick={() => {
                  playPress();
                  if (pickCenter !== null)
                    dispatch({
                      type: "origin",
                      origin: customOrigin(pickCenter),
                    });
                  dispatch({ type: "cancelPickOrigin" });
                  setSnap("half");
                }}
              >
                set start
              </button>
            </div>
          </div>
        </>
      )}

      {roomId !== null && (
        <PartnerRail
          room={room}
          partnerName={partnerName}
          yourMinutes={state.budgetMinutes}
          bothCount={candidates.length}
          nowMs={conditions.atMs}
          compact={!wide}
          expanded={mirrorOpen}
          onToggle={() => {
            setMirrorOpen((value) => !value);
            dispatch({ type: "frame" });
          }}
          onMatch={(minutes) => dispatch({ type: "budget", minutes })}
          onNewRoom={() => {
            leaveRoom();
            startRoom();
          }}
        />
      )}
      <div className="copy">
        © 2026 arc · <a href="https://plvr.net">plvr.net</a>
      </div>
      <Toast />
    </div>
  );
}

/** The main button while the other side cannot hear a spin. */
const AWAY_LABEL = {
  here: "spin",
  waiting: "waiting for them",
  reconnecting: "reconnecting…",
  away: "they're away",
  closed: "room closed",
  full: "room is full",
  replaced: "open in another tab",
} satisfies Record<Presence, string>;

/** The dial's cap note, naming the condition that is clamping it. */
function capNote(
  cap: TimeCap | null,
  minutes: number,
  light: Daylight,
): string {
  if (cap === null) return `limit ${minutes} min`;
  switch (cap.reason) {
    case "daylight":
      return `daylight limit ${minutes} min · ${describeDusk(light)}`;
    case "rain":
      return `rain limit ${minutes} min · rain ${formatClock(cap.untilMs)}`;
    case "storm":
      return `storm limit ${minutes} min · storms ${formatClock(cap.untilMs)}`;
    case "heat":
      return `heat limit ${minutes} min`;
    case "cold":
      return `cold limit ${minutes} min`;
  }
}
