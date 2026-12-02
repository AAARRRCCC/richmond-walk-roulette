import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  initialRoom,
  joinFrame,
  readSocketFrame,
  reduceRoom,
  shouldRejoin,
  type PeerFrame,
} from "./room";

/** Policy closes from the relay. Anything else is a transport loss and gets a reconnect. */
const CLOSE_FULL = 4001;
const CLOSE_CLOSED = 4002;
const CLOSE_BAD = 4003;
const CLOSE_REPLACED = 4004;

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;

function socketUrl(): string {
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}/ws`;
}

/**
 * The socket behind a room. Joins on mount, reconnects with backoff on a
 * transport loss, never on a 4xxx close. `spin` and `settle` frames go to
 * `onPeer` as they arrive; everything else lands in `state`.
 */
export function useRoom(args: {
  room: string | null;
  token: string;
  onPeer: (frame: PeerFrame) => void;
}) {
  const [state, dispatch] = useReducer(reduceRoom, initialRoom);
  const socketRef = useRef<WebSocket | null>(null);
  const onPeerRef = useRef(args.onPeer);
  useEffect(() => {
    onPeerRef.current = args.onPeer;
  });

  const { room, token } = args;
  useEffect(() => {
    if (room === null) return;
    dispatch({ type: "reset" });
    let closed = false;
    /** Set by a policy close: this page is out of the room until it reloads. */
    let final = false;
    let attempt = 0;
    let timer = 0;
    let hiddenAt = document.visibilityState === "hidden" ? Date.now() : null;
    /** A socket let go of for a rejoin, closed once the new one is in (the relay replaces it first). */
    let stale: WebSocket | null = null;
    const closeStale = (): void => {
      stale?.close(1000, "rejoined");
      stale = null;
    };

    const connect = (): void => {
      if (closed || final) return;
      const ws = new WebSocket(socketUrl());
      socketRef.current = ws;
      ws.addEventListener("open", () => ws.send(joinFrame(room, token)));
      ws.addEventListener("message", (event: MessageEvent<unknown>) => {
        if (socketRef.current !== ws) return;
        // A binary frame stringifies to "[object Blob]" and is dropped as not JSON.
        const frame = readSocketFrame(String(event.data));
        if (frame === null) return;
        switch (frame.t) {
          case "joined":
            attempt = 0;
            closeStale();
            dispatch({ type: "joined", peers: frame.peers, expiresInMs: frame.expiresInMs, nowMs: Date.now() });
            return;
          case "full":
            dispatch({ type: "full" });
            return;
          case "closed":
            dispatch({ type: "closed" });
            return;
          case "peer":
            dispatch({ type: "peer", connected: frame.connected, nowMs: Date.now() });
            return;
          case "setup":
            dispatch({ type: "partnerSetup", side: frame.side });
            return;
          case "spin":
          case "settle":
            onPeerRef.current(frame);
            return;
        }
      });
      ws.addEventListener("close", (event: CloseEvent) => {
        // A socket this page already let go of (see `drop`) says nothing.
        if (socketRef.current !== ws || closed) return;
        socketRef.current = null;
        closeStale();
        if (event.code === CLOSE_REPLACED) {
          final = true;
          dispatch({ type: "replaced" });
          return;
        }
        if (event.code === CLOSE_FULL || event.code === CLOSE_CLOSED || event.code === CLOSE_BAD) {
          final = true;
          return;
        }
        dispatch({ type: "lost" });
        retryLater();
      });
    };

    const retryLater = (): void => {
      window.clearTimeout(timer);
      // Exponential with jitter; a relay restart brings everyone back at once otherwise.
      const wait = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** attempt) * (0.7 + Math.random() * 0.6);
      attempt += 1;
      timer = window.setTimeout(connect, wait);
    };

    /** Let go of the current socket without waiting for it to say it died. */
    const drop = (keep: boolean): void => {
      const ws = socketRef.current;
      socketRef.current = null;
      if (keep && ws !== null) {
        closeStale();
        stale = ws;
      } else {
        ws?.close(1000, "dropped");
      }
      dispatch({ type: "lost" });
    };

    const rejoin = (hiddenMs: number): void => {
      if (closed) return;
      const ws = socketRef.current;
      if (!shouldRejoin({ final, socketOpen: ws !== null && ws.readyState === WebSocket.OPEN, hiddenMs })) return;
      // Kept until the new join lands, so the partner sees an arrival, not a departure first.
      drop(true);
      window.clearTimeout(timer);
      attempt = 0;
      connect();
    };

    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const hiddenMs = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      rejoin(hiddenMs);
    };
    const onOnline = (): void => rejoin(Infinity);
    // Sends would vanish from here on; say so now rather than when TCP gives up.
    const onOffline = (): void => {
      if (closed || final || socketRef.current === null) return;
      drop(false);
      retryLater();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    connect();

    return () => {
      closed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      closeStale();
      socketRef.current?.close(1000, "leaving");
      socketRef.current = null;
    };
  }, [room, token]);

  /** Dropped when the socket is down: the next join re-asserts setup anyway. */
  const send = useCallback((text: string): void => {
    const ws = socketRef.current;
    if (ws !== null && ws.readyState === WebSocket.OPEN) ws.send(text);
  }, []);

  return { state, send };
}
