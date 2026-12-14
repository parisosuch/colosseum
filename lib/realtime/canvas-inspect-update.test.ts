// inspectUpdate on its own: what the realtime server refuses before applying a
// writer's update. The end-to-end refusal is in canvas-server-limits.test.ts.
import { expect, test } from "bun:test";

import * as Y from "yjs";

import { elementsOf } from "./canvas-doc";
import { inspectUpdate } from "./canvas-server";

// Apply `update` to `room` the way the server does: only if it passes.
function send(room: Y.Doc, update: Uint8Array): boolean {
  const { invalid } = inspectUpdate(update, room);
  if (!invalid) Y.applyUpdate(room, update);
  return !invalid;
}

function rotationIn(doc: Y.Doc, id: string): unknown {
  return elementsOf(doc).get(id)?.get("rotation");
}

test("a turn sent ahead of the update it builds on is refused, not parked", () => {
  const room = new Y.Doc();
  const client = new Y.Doc();
  const updates: Uint8Array[] = [];
  client.on("update", (u: Uint8Array) => updates.push(u));
  const el = new Y.Map<unknown>();
  elementsOf(client).set("a", el);
  el.set("x", 0);
  el.set("rotation", 0);
  el.set("rotation", 0);
  el.set("rotation", 45);
  const [create, x, rot0, rot0Again, rot45] = updates;

  expect(send(room, create)).toBe(true);
  expect(send(room, x)).toBe(true);
  expect(send(room, rot0)).toBe(true);
  // Its origin and its clock are both past what the room has.
  expect(send(room, rot45)).toBe(false);
  expect(room.store.pendingStructs).toBe(null);
  expect(send(room, rot0Again)).toBe(true);
  expect(rotationIn(room, "a")).toBe(0);
});

test("a gap in a client's clocks is refused even when no origin is missing", () => {
  const room = new Y.Doc();
  const client = new Y.Doc();
  const updates: Uint8Array[] = [];
  client.on("update", (u: Uint8Array) => updates.push(u));
  elementsOf(client).set("a", new Y.Map());
  elementsOf(client).set("b", new Y.Map());
  expect(send(room, updates[1])).toBe(false);
  expect(room.store.pendingStructs).toBe(null);
  expect(send(room, updates[0])).toBe(true);
  expect(send(room, updates[1])).toBe(true);
});

// Two clients overwrite `rotation` in turn `rounds` times, then the last one
// sets it to `last`. Returns the room (holding the element) and everything the
// two wrote since, as one update. Alternating clients keeps Yjs from merging
// the overwrites, so each is its own item chained to the one before.
function overwriteChain(rounds: number, last: number, gc: boolean) {
  const room = new Y.Doc();
  const a = new Y.Doc({ gc });
  const b = new Y.Doc({ gc });
  const el = new Y.Map<unknown>();
  elementsOf(a).set("a", el);
  el.set("rotation", 0);
  Y.applyUpdate(room, Y.encodeStateAsUpdate(a));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const roomState = Y.encodeStateVector(room);
  a.on(
    "update",
    (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(b, u, "peer"),
  );
  b.on(
    "update",
    (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(a, u, "peer"),
  );
  let cur = a;
  for (let i = 0; i < rounds; i++) {
    elementsOf(cur).get("a")!.set("rotation", 0);
    cur = cur === a ? b : a;
  }
  elementsOf(cur).get("a")!.set("rotation", last);
  return { room, update: Y.encodeStateAsUpdate(cur, roomState) };
}

for (const { rounds, gc } of [
  { rounds: 10_050, gc: true },
  { rounds: 40_000, gc: false },
]) {
  test(`a turn at the end of ${rounds} overwrites (gc ${gc}) is refused quickly`, () => {
    const { room, update } = overwriteChain(rounds, 45, gc);
    const t = performance.now();
    const { invalid } = inspectUpdate(update, room);
    const ms = performance.now() - t;
    expect(invalid).toBe(true);
    expect(ms).toBeLessThan(500);
    expect(rotationIn(room, "a")).toBe(0);
  });
}

test("the same chain ending at 0 passes, quickly", () => {
  const { room, update } = overwriteChain(40_000, 0, false);
  const t = performance.now();
  expect(send(room, update)).toBe(true);
  expect(performance.now() - t).toBeLessThan(1000);
  expect(rotationIn(room, "a")).toBe(0);
});
