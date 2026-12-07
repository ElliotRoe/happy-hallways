/**
 * Unit tests for choosing a matchmaking server, run with `bun run test:unit`.
 * Stand-in peers play the devices; `fetch` is replaced to play the servers.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Peer } from 'peerjs';
import { admittingFirst, chooseServer, forgetServers, noteRefused, refusedForMs, hopWhenCalleeMissing, hostFor, noteServer, pointAt, probe, searchEverywhereNext, servers, wasNetwork, type Answer, type Server } from './peer';

const [main, overflow] = servers;
const realFetch = globalThis.fetch;

/** Makes `fetch` answer as each name would: an address, a status code, or no answer at all. */
function serversAnswer(answers: Record<string, string | number | 'blocked'>) {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const name = new URL(url).hostname;
    asked.push(name);
    const answer = answers[name] ?? 'blocked';
    if (answer === 'blocked') throw new TypeError('Failed to fetch');
    if (typeof answer === 'number') return new Response('Service Unavailable', { status: answer });
    return new Response(answer);
  }) as typeof fetch;
  return asked;
}

beforeEach(forgetServers);
afterEach(() => (globalThis.fetch = realFetch));

describe('the server list', () => {
  test('is the main server by two names, then the overflow server', () => {
    expect(main.names).toEqual(['peer.happyhallways.com', 'peer.teacher.dev']);
    expect(overflow.names).toEqual(['peer2.happyhallways.com']);
  });
});

describe('probe', () => {
  test('an address means the server has room, and that name is remembered', async () => {
    serversAnswer({ 'peer.happyhallways.com': 'blocked', 'peer.teacher.dev': 'a1b2c3d4-e5f6' });
    expect(await probe(main)).toBe('open');
    expect(hostFor(main)).toBe('peer.teacher.dev');
    const asked = serversAnswer({ 'peer.teacher.dev': 'a1b2c3d4-e5f6' });
    await probe(main);
    expect(asked).toEqual(['peer.teacher.dev']);
  });

  test('503 means full', async () => {
    serversAnswer({ 'peer.happyhallways.com': 503 });
    expect(await probe(main)).toBe('full');
  });

  test("a filter's block page is not an address", async () => {
    serversAnswer({ 'peer.happyhallways.com': '<html>Blocked by your school</html>', 'peer.teacher.dev': 'blocked' });
    expect(await probe(main)).toBe('unreachable');
  });
});

describe('chooseServer', () => {
  test('a device waiting for calls takes the main server when it has room', async () => {
    serversAnswer({ 'peer.happyhallways.com': 'a1b2c3d4-e5f6', 'peer2.happyhallways.com': 'a1b2c3d4-e5f6' });
    expect(await chooseServer(servers)).toBe(main);
  });

  test('the overflow server only when the main one is full', async () => {
    const asked = serversAnswer({ 'peer.happyhallways.com': 503, 'peer2.happyhallways.com': 'a1b2c3d4-e5f6' });
    expect(await chooseServer(servers)).toBe(overflow);
    // Full is an answer from the server itself, so its other name isn't tried.
    expect(asked).toEqual(['peer.happyhallways.com', 'peer2.happyhallways.com']);
  });

  test('when nobody has room, the first server, so PeerJS reports why and tries again', async () => {
    serversAnswer({ 'peer.happyhallways.com': 503, 'peer2.happyhallways.com': 503 });
    expect(await chooseServer(servers)).toBe(main);
  });
});

/** A stand-in for a PeerJS peer that places calls. */
class FakeCaller extends EventEmitter {
  destroyed = false;
  disconnected = false;
  on_: Server[] = [];
  dialed: EventEmitter[] = [];
  connect() {
    const connection = new EventEmitter();
    this.dialed.push(connection);
    return connection;
  }
  disconnect() {
    this.disconnected = true;
    this.emit('disconnected');
  }
  reconnect() {
    this.disconnected = false;
    queueMicrotask(() => this.emit('open'));
  }
}

const unavailable = Object.assign(new Error('Could not connect to peer x'), { type: 'peer-unavailable' });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function caller(room: Record<string, Answer>, startOn = main) {
  const peer = new FakeCaller();
  noteServer(peer, startOn);
  const errors: unknown[] = [];
  peer.on('error', (error) => errors.push(error));
  const moveTo = (moved: unknown, server: Server) => {
    noteServer(moved as object, server);
    peer.on_.push(server);
  };
  const probeFake = async (server: Server) => room[server.names[0]] ?? 'unreachable';
  hopWhenCalleeMissing(peer as unknown as Peer, { probe: probeFake, moveTo });
  return { peer, errors };
}

describe('hopWhenCalleeMissing', () => {
  test("a caller that can't find the callee on the main server tries the overflow one, without an error", async () => {
    const { peer, errors } = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'open' });
    let opened = 0;
    peer.on('open', () => opened++);
    peer.emit('error', unavailable);
    await settle();
    expect(peer.on_).toEqual([overflow]);
    expect(errors).toEqual([]);
    expect(opened).toBe(1);
  });

  test('when the callee is on no server, the page hears the error and the caller goes back to where it starts', async () => {
    const { peer, errors } = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'open' });
    peer.emit('error', unavailable);
    await settle();
    peer.emit('error', unavailable);
    await settle();
    expect(errors).toEqual([unavailable]);
    expect(peer.on_).toEqual([overflow, main]);
  });

  test('after a search finds nobody, redialing stays put for a minute', async () => {
    const { peer, errors } = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'open' });
    peer.emit('error', unavailable);
    await settle();
    peer.emit('error', unavailable);
    await settle();
    for (let i = 0; i < 5; i++) peer.emit('error', unavailable);
    await settle();
    expect(errors.length).toBe(6);
    expect(peer.on_).toEqual([overflow, main]);
  });

  test('after the link drops, the next miss searches every server again straight away', async () => {
    const { peer, errors } = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'open' });
    peer.emit('error', unavailable);
    await settle();
    peer.emit('error', unavailable);
    await settle();
    expect(peer.on_).toEqual([overflow, main]);
    searchEverywhereNext(peer);
    peer.emit('error', unavailable);
    await settle();
    expect(peer.on_).toEqual([overflow, main, overflow]);
    expect(errors.length).toBe(1);
  });

  test("a full overflow server isn't hopped to", async () => {
    const { peer, errors } = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'full' });
    peer.emit('error', unavailable);
    await settle();
    expect(peer.on_).toEqual([]);
    expect(errors).toEqual([unavailable]);
  });

  test('other errors pass straight through', async () => {
    const { peer, errors } = caller({ 'peer2.happyhallways.com': 'open' });
    const network = Object.assign(new Error('Lost connection to server.'), { type: 'network' });
    peer.emit('error', network);
    expect(errors).toEqual([network]);
    expect(peer.on_).toEqual([]);
  });

  test('a caller that found the callee on the overflow server starts there next time', async () => {
    const { peer } = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'open' });
    peer.emit('error', unavailable);
    await settle();
    peer.connect().emit('open');
    // A new caller (e.g. after the page reconnects) starts on the overflow server.
    const next = caller({ 'peer.happyhallways.com': 'open', 'peer2.happyhallways.com': 'open' }, overflow);
    next.peer.emit('error', unavailable);
    await settle();
    next.peer.emit('error', unavailable);
    await settle();
    // It looked on the main server, found nobody, and went back to the overflow server.
    expect(next.peer.on_).toEqual([main, overflow]);
  });
});

describe('pointAt', () => {
  test('moves a real PeerJS peer to another server for its next reconnect', async () => {
    const { Peer } = await import('peerjs');
    const peer = new Peer('hallway-test-pointat', { host: 'peer.happyhallways.com', port: 443, path: '/peerjs', secure: true });
    const socket = peer.socket as unknown as { _baseUrl: string };
    const before = socket._baseUrl;
    expect(before).toBe('wss://peer.happyhallways.com:443/peerjs/peerjs?key=peerjs');
    pointAt(peer, overflow);
    expect(socket._baseUrl).toBe(before.replace('peer.happyhallways.com', 'peer2.happyhallways.com'));
    expect(peer.options.host).toBe('peer2.happyhallways.com');
    peer.destroy();
  });
});

describe('a server that refuses the connection', () => {
  // A full server can still hand out addresses while refusing the WebSocket itself.
  test('is tried last for ten minutes, even though it still hands out addresses', async () => {
    serversAnswer({ 'peer.happyhallways.com': 'a1b2c3d4-e5f6', 'peer2.happyhallways.com': 'f6e5d4c3-b2a1' });
    expect(await chooseServer(servers)).toBe(main);
    noteRefused(main);
    expect(await chooseServer(servers)).toBe(overflow);
    noteRefused(main, Date.now() - refusedForMs - 1);
    expect(await chooseServer(servers)).toBe(main);
  });

  test("isn't held against the server when this device lost its network", async () => {
    serversAnswer({ 'peer.happyhallways.com': 'a1b2c3d4-e5f6', 'peer2.happyhallways.com': 'f6e5d4c3-b2a1' });
    noteRefused(main);
    serversAnswer({});
    expect(await wasNetwork(main)).toBe(true);
    serversAnswer({ 'peer.happyhallways.com': 'a1b2c3d4-e5f6', 'peer2.happyhallways.com': 'f6e5d4c3-b2a1' });
    expect(await chooseServer(servers)).toBe(main);
  });

  test('still counts when the server answers, so it was full', async () => {
    serversAnswer({ 'peer.happyhallways.com': 'a1b2c3d4-e5f6', 'peer2.happyhallways.com': 'f6e5d4c3-b2a1' });
    noteRefused(main);
    expect(await wasNetwork(main)).toBe(false);
    expect(await chooseServer(servers)).toBe(overflow);
  });

  test('when every server refused lately, the one that refused longest ago goes first', () => {
    const now = Date.now();
    noteRefused(main, now - 1_000);
    noteRefused(overflow, now - 60_000);
    expect(admittingFirst(servers, now)).toEqual([overflow, main]);
  });
});
