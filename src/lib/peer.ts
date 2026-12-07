import type { DataConnection, Peer } from 'peerjs';

/** A pairing code is the last part of a temporary address the kiosk dials once. */
export const pairingPrefix = 'hallway-pair-';

/** The teacher's computer answers the Student link at this address followed by the Room code. See docs/adr/0019. */
export const studentLinkPrefix = 'hallway-room-';

/**
 * Happy Hallways' own matchmaking servers (standard PeerJS servers). They only
 * introduce devices to each other; they store nothing. Each server can hold
 * about 1,000 open connections; when it is full it answers 503.
 *
 * Two devices only find each other on the SAME server. So the list below is
 * servers, each with the names it can be reached by: both names of the main
 * server point at one machine, so a kiosk and a laptop that reach it by
 * different names still find each other. Some school filters block
 * teacher.dev, so it is the fallback name. The second server is overflow, for
 * when the main one is full.
 *
 * Set VITE_PEER_HOST (and VITE_PEER_PORT, VITE_PEER_PATH, VITE_PEER_SECURE) in
 * .env.local to use one other server instead, e.g. a local `peerjs` server while testing,
 * and VITE_PEER_OVERFLOW_PORT to add a second local one on that port.
 */
export type Server = { names: string[]; port: number; path: string; secure: boolean };

const env = import.meta.env ?? {};
const standard = { port: 443, path: '/peerjs', secure: true };
const local: Server | null = env.VITE_PEER_HOST
  ? {
      names: [env.VITE_PEER_HOST as string],
      port: Number(env.VITE_PEER_PORT || 443),
      path: (env.VITE_PEER_PATH as string) || '/peerjs',
      secure: env.VITE_PEER_SECURE !== 'false',
    }
  : null;
// VITE_PEER_OVERFLOW_PORT adds a second local server on that port, to test overflow.
export const servers: Server[] = local
  ? [local, ...(env.VITE_PEER_OVERFLOW_PORT ? [{ ...local, port: Number(env.VITE_PEER_OVERFLOW_PORT) }] : [])]
  : [
      { ...standard, names: ['peer.happyhallways.com', 'peer.teacher.dev'] },
      { ...standard, names: ['peer2.happyhallways.com'] },
    ];

/**
 * Google's public STUN server only tells each device its own network address.
 * When a network blocks direct connections, the encrypted data is relayed
 * through Cloudflare's TURN servers, which can't read it. /api/turn hands out
 * logins for them that expire, so they are fetched again every few hours.
 */
const stun: RTCIceServer = { urls: 'stun:stun.l.google.com:19302' };
const refreshRelayMs = 4 * 60 * 60_000;

/**
 * Set VITE_FORCE_TURN=true in .env.local to send everything through the relay,
 * even when a direct connection would work. Only for testing the relay.
 */
const iceTransportPolicy: RTCIceTransportPolicy = env.VITE_FORCE_TURN === 'true' ? 'relay' : 'all';

let relay: { servers: RTCIceServer[]; fetchedAt: number } | null = null;
let relayProblem = '';

async function iceServers(): Promise<RTCIceServer[]> {
  if (relay && Date.now() - relay.fetchedAt < refreshRelayMs) return [stun, ...relay.servers];
  try {
    const response = await fetch('/api/turn', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (response.ok) relay = { servers: (await response.json()).iceServers, fetchedAt: Date.now() };
    relayProblem = response.ok ? '' : `answered ${response.status}`;
  } catch (error) {
    // No relay this time; devices can still connect directly where the network allows.
    relayProblem = String(error);
  }
  return relay ? [stun, ...relay.servers] : [stun];
}

/**
 * What a server said when asked for a spare address, the way PeerJS itself asks:
 * 'open' (it gave one), 'full' (it answered 503) or 'unreachable' (blocked or offline).
 */
export type Answer = 'open' | 'full' | 'unreachable';

/** For each server, the name this device last reached it by. It is tried first next time. */
const reachableName = new Map<Server, string>();

export const hostFor = (server: Server) => reachableName.get(server) ?? server.names[server.names.length - 1];

export async function probe(server: Server): Promise<Answer> {
  const known = reachableName.get(server);
  const names = known ? [known, ...server.names.filter((name) => name !== known)] : server.names;
  for (const name of names) {
    const address = `${server.secure ? 'https' : 'http'}://${name}:${server.port}${server.path}/peerjs/id`;
    try {
      const response = await fetch(address, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      // A filter's block page can also answer "OK", so check it really sent an address.
      if (response.ok && /^[\w-]{8,}$/.test((await response.text()).trim())) {
        reachableName.set(server, name);
        return 'open';
      }
      if (response.status === 503) {
        reachableName.set(server, name);
        return 'full';
      }
    } catch {
      // Blocked or offline; try the next name.
    }
  }
  return 'unreachable';
}

/**
 * A full server can still hand out addresses (the /id request answers 200)
 * while refusing the connection itself (503 on the WebSocket). So when a
 * server refuses a connection before it opens, this page counts it as full
 * for a while and tries the others first.
 */
export const refusedForMs = 10 * 60_000;
const refusedAt = new Map<Server, number>();

export function noteRefused(server: Server, at = Date.now()) {
  refusedAt.set(server, at);
}

/**
 * A connection that fails before it opens looks the same whether the server
 * refused it or this device lost its network (Wi-Fi dropped). Only a server
 * that still answers was full; one that can't be reached at all says nothing
 * about the server, so the refusal is taken back. Resolves to whether it was
 * the network.
 */
export async function wasNetwork(server: Server, ask = probe): Promise<boolean> {
  if ((await ask(server)) !== 'unreachable') return false;
  refusedAt.delete(server);
  return true;
}

const refusedLately = (server: Server, now: number) => now - (refusedAt.get(server) ?? -Infinity) < refusedForMs;

/**
 * `order`, with servers that refused this page lately moved to the back,
 * the one that refused longest ago first among them.
 */
export function admittingFirst(order: Server[], now = Date.now()): Server[] {
  const admitting = order.filter((server) => !refusedLately(server, now));
  const refused = order
    .filter((server) => refusedLately(server, now))
    .sort((a, b) => (refusedAt.get(a) ?? 0) - (refusedAt.get(b) ?? 0));
  return [...admitting, ...refused];
}

/** Whether a server other than `here` hasn't refused this page lately. */
const otherAdmitting = (order: Server[], here: Server | undefined, now = Date.now()) =>
  order.some((server) => server !== here && !refusedLately(server, now));

/**
 * The first server in `order` that has room, trying the ones that refused
 * this page lately last. If none answers, the first of those: PeerJS then
 * reports why, and the device tries again later.
 */
export async function chooseServer(order: Server[], ask = probe): Promise<Server> {
  if (order.length === 1 && order[0].names.length === 1) return order[0];
  const ranked = admittingFirst(order);
  for (const server of ranked) if ((await ask(server)) === 'open') return server;
  return ranked[0];
}

/** The server where a device this page dialed last answered. Callers start there. */
let calleeLastFoundOn: Server | null = null;
const callerOrder = () => (calleeLastFoundOn ? [calleeLastFoundOn, ...servers.filter((each) => each !== calleeLastFoundOn)] : servers);

/** Which server each connection is on, and the last one used, for a support report. */
const serverOf = new WeakMap<object, Server>();
let lastUsed = '';

export function noteServer(peer: object, server: Server) {
  serverOf.set(peer, server);
  lastUsed = hostFor(server) + (server === servers[0] ? '' : ' (overflow server)');
}

/**
 * PeerJS fixes a connection's server address when it is made. This changes it,
 * so the next reconnect() goes to `server`. It relies on PeerJS 1.5's socket
 * keeping the address in `_baseUrl`; tests check it against the real library.
 */
export function pointAt(peer: Peer, server: Server) {
  const host = hostFor(server);
  const path = `/${server.path.replace(/^\/|\/$/g, '')}/`;
  Object.assign(peer.options, { host, port: server.port, path, secure: server.secure });
  const socket = peer.socket as unknown as { _baseUrl: string };
  socket._baseUrl = `${server.secure ? 'wss' : 'ws'}://${host}:${server.port}${path}peerjs?key=${peer.options.key}`;
  noteServer(peer, server);
}

/** How this page is set up to connect, for a support report. */
export function connectionSetup() {
  const relayRoutes = relay?.servers.flatMap((server) => [server.urls].flat()) ?? [];
  return {
    matchmakingServer: lastUsed || servers.map((server) => server.names.join(' or ')).join(', then ') + ' (not reached yet)',
    relay: relay ? `${relayRoutes.length} routes` : `no logins (${relayProblem || 'not asked yet'})`,
    relayOnly: iceTransportPolicy === 'relay',
  };
}

/** After looking on every server and finding nobody, a caller waits this long before looking on the others again. */
const searchAgainMs = 60_000;

/** Per caller, starts a fresh search; see searchEverywhereNext. */
const freshSearch = new WeakMap<object, () => void>();

/**
 * The next time the device this peer dials isn't found, look on every server
 * again straight away, instead of waiting out the minute after the last search.
 * For when the link just dropped (the other device may have moved server while
 * it reconnected) and for "Reconnect".
 */
export function searchEverywhereNext(peer: object) {
  freshSearch.get(peer)?.();
}

/** The parts of a Peer that hopping uses, so tests can use a stand-in. */
type Caller = Pick<Peer, 'emit' | 'connect' | 'disconnect' | 'reconnect' | 'destroyed' | 'disconnected'>;

/**
 * A device that dials another may be on a different server than the one it
 * dials. When its server says "nobody at that address" (peer-unavailable),
 * this moves it to the next server with room and reconnects, without passing
 * the error on. The page dials again on 'open', as it does after any
 * reconnect. Only when no server has the address does the page hear the
 * error; the device then goes back to the server it starts from, and waits a
 * minute before looking on the others again, however often the page redials.
 */
export function hopWhenCalleeMissing(peer: Caller, tools = { probe, moveTo: pointAt as (peer: Caller, server: Server) => void }) {
  let tried = new Set<Server>();
  let searchedAt = 0;
  let hopping = false;
  const emit = peer.emit.bind(peer) as (event: string, ...args: unknown[]) => boolean;
  const connect = peer.connect.bind(peer);
  freshSearch.set(peer, () => {
    tried = new Set();
    searchedAt = 0;
  });

  /** Reconnects on `server` if it has room. */
  async function move(server: Server) {
    if ((await tools.probe(server)) !== 'open' || peer.destroyed || peer.disconnected) return false;
    peer.disconnect();
    tools.moveTo(peer, server);
    peer.reconnect();
    return true;
  }

  function gaveUp(error: unknown) {
    tried = new Set();
    searchedAt = Date.now();
    const home = callerOrder()[0];
    if (serverOf.get(peer) !== home) void move(home);
    return emit('error', error);
  }

  async function hop(next: Server, error: unknown) {
    hopping = true;
    const moved = await move(next);
    hopping = false;
    if (moved) tried.add(next);
    else if (!peer.destroyed) gaveUp(error);
  }

  peer.emit = ((event: string, ...args: unknown[]) => {
    const error = args[0] as { type?: string } | undefined;
    if (event !== 'error' || error?.type !== 'peer-unavailable' || hopping) return emit(event, ...args);
    if (Date.now() - searchedAt < searchAgainMs) return emit(event, ...args);
    const here = serverOf.get(peer);
    if (here) tried.add(here);
    const next = servers.find((server) => !tried.has(server));
    if (!next) return gaveUp(error);
    void hop(next, error);
    return true;
  }) as Caller['emit'];

  peer.connect = ((...args: Parameters<Caller['connect']>) => {
    const connection = connect(...args);
    connection?.on('open', () => {
      calleeLastFoundOn = serverOf.get(peer) ?? null;
      tried = new Set();
      searchedAt = 0;
    });
    return connection;
  }) as Caller['connect'];
}

/** For tests: forget what this page has learned about the servers. */
export function forgetServers() {
  reachableName.clear();
  refusedAt.clear();
  calleeLastFoundOn = null;
  lastUsed = '';
}

/** Every connection this page opened, so they can all be closed when it goes away. */
const live = new Set<Peer>();

/**
 * Closing a connection frees its address on the matchmaking server straight away.
 * Without this, a reload leaves the old address "taken" for a while and the new
 * page cannot claim it.
 */
function releaseAll() {
  for (const peer of live) peer.destroy();
  live.clear();
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', releaseAll);
// During development, Vite swaps code in place; close the old connections first.
import.meta.hot?.dispose(releaseAll);

/**
 * Opens a connection to a matchmaking server. With an `id`, this device waits
 * for calls at that address: it takes the main server if it has room, else the
 * overflow one. Without one, it places calls, starts where the last device it
 * dialed was found, and hops servers when the device it dials isn't there.
 *
 * If the connection drops, it tries again after 3 seconds, then 6, 12… up to
 * a minute, so an unreachable server is not hammered. Each time, it picks a
 * server afresh in the same order, so a device that waits for calls goes back
 * to the main server once it has room.
 */
export async function createPeer(id?: string): Promise<Peer> {
  const { Peer } = await import('peerjs');
  const order = () => (id ? servers : callerOrder());
  const server = await chooseServer(order());
  const options = {
    host: hostFor(server),
    port: server.port,
    path: server.path,
    secure: server.secure,
    config: { iceServers: await iceServers(), iceTransportPolicy },
  };
  const peer = id ? new Peer(id, options) : new Peer(options);
  noteServer(peer, server);
  if (!id) hopWhenCalleeMissing(peer);
  live.add(peer);

  // Pages stay open for days, so swap in fresh relay logins before the old ones expire.
  const refreshRelay = window.setInterval(async () => {
    options.config.iceServers = await iceServers();
  }, refreshRelayMs);

  let delay = 3000;
  let timer = 0;
  /** Whether the server let this connection in since it last (re)connected. */
  let admitted = false;
  /** Set when a server refused the connection and another one is worth trying straight away. */
  let switching = false;
  /** The server that last refused this connection, until it's checked that it wasn't this device's network. */
  let refusedBy: Server | undefined;
  peer.on('open', () => {
    delay = 3000;
    admitted = true;
    resting.delete(peer);
  });

  // A server that refuses the connection before it opens is full (see noteRefused).
  // While another server may have room, the page doesn't hear about it: this
  // moves to that server instead, and the page carries on when it opens.
  const emit = peer.emit.bind(peer) as (event: string, ...args: unknown[]) => boolean;
  peer.emit = ((event: string, ...args: unknown[]) => {
    const type = (args[0] as { type?: string } | undefined)?.type ?? '';
    const refusal = event === 'error' && !admitted && !resting.has(peer) && ['network', 'socket-error', 'socket-closed', 'server-error'].includes(type);
    if (!refusal) return emit(event, ...args);
    const here = serverOf.get(peer);
    if (here) noteRefused(here);
    refusedBy = here;
    switching = otherAdmitting(servers, here);
    return switching ? true : emit(event, ...args);
  }) as typeof peer.emit;

  peer.on('disconnected', () => {
    clearTimeout(timer);
    admitted = false;
    // We left on purpose (leaveServerSoon); rejoinServer brings it back when it's needed.
    if (resting.has(peer)) return;
    const quick = switching;
    if (!quick) delay = Math.min(delay * 2, 60_000);
    switching = false;
    timer = window.setTimeout(() => retry(quick), quick ? 500 : delay);
  });

  async function retry(quick: boolean) {
    if (peer.destroyed || !peer.disconnected) return;
    const by = refusedBy;
    refusedBy = undefined;
    // This device lost its network: the server it was on isn't full, so it
    // stays first, and the device waits as usual before trying again.
    if (by && (await wasNetwork(by)) && quick) {
      timer = window.setTimeout(() => retry(false), delay);
      delay = Math.min(delay * 2, 60_000);
      return;
    }
    const next = await chooseServer(order());
    if (peer.destroyed || !peer.disconnected) return;
    if (next !== serverOf.get(peer)) pointAt(peer, next);
    peer.reconnect();
  }

  // Back on the network: try now rather than at the end of the wait.
  const online = () => {
    if (peer.destroyed || !peer.disconnected || resting.has(peer)) return;
    clearTimeout(timer);
    delay = 3000;
    void retry(false);
  };
  window.addEventListener('online', online);

  peer.on('close', () => {
    window.removeEventListener('online', online);
    clearTimeout(timer);
    clearTimeout(leaveTimers.get(peer));
    clearInterval(refreshRelay);
    live.delete(peer);
  });
  return peer;
}

/**
 * The matchmaking server only introduces devices. Once a direct link is open,
 * the link carries everything, so a device that isn't waiting for anyone else
 * to call it can leave the server and free its place there. Its open links keep
 * working. See docs/adr/0025.
 */
export const leaveAfterMs = 3000;

/** Peers that left the server on purpose, so createPeer doesn't bring them straight back. */
const resting = new WeakSet<Peer>();
const leaveTimers = new WeakMap<Peer, number>();

/**
 * Leaves the matchmaking server in a few seconds (so the last setup messages
 * between the two devices still get through), if `stillLinked()` says the
 * device has every link it needs by then.
 */
export function leaveServerSoon(peer: Peer, stillLinked: () => boolean) {
  clearTimeout(leaveTimers.get(peer));
  leaveTimers.set(
    peer,
    window.setTimeout(() => {
      if (peer.destroyed || peer.disconnected || !stillLinked()) return;
      resting.add(peer);
      peer.disconnect();
    }, leaveAfterMs),
  );
}

/** Whether this peer left the server on purpose and hasn't come back yet. */
export function isResting(peer: Peer | null) {
  return !!peer && resting.has(peer) && peer.disconnected && !peer.destroyed;
}

/**
 * Comes back to the matchmaking server under the same address, to dial again
 * or to be found again. Resolves once registered (or after 10 seconds, or on
 * an error), and straight away if the peer is already there.
 */
export function rejoinServer(peer: Peer): Promise<void> {
  clearTimeout(leaveTimers.get(peer));
  resting.delete(peer);
  if (peer.destroyed || peer.open) return Promise.resolve();
  const registered = new Promise<void>((resolve) => {
    peer.once('open', () => resolve());
    peer.once('error', () => resolve());
    setTimeout(resolve, 10_000);
  });
  if (peer.disconnected) peer.reconnect();
  return registered;
}

/**
 * A direct connection can take a long time to notice that the other device has
 * vanished (battery died, Wi-Fi dropped). So both ends say "still here" every
 * few seconds, and treat a quiet connection as lost.
 */
const heartbeatMs = 5000;
const silentMs = 15_000;

export function keepAlive(connection: DataConnection) {
  let lastHeard = Date.now();
  connection.on('data', () => (lastHeard = Date.now()));
  const timer = window.setInterval(() => {
    if (!connection.open) return;
    if (Date.now() - lastHeard > silentMs) {
      clearInterval(timer);
      connection.close();
      return;
    }
    connection.send({ type: 'ping' });
  }, heartbeatMs);
  connection.on('close', () => clearInterval(timer));
}
