import { describe, expect, it } from "bun:test";
import * as Y from "yjs";

import { elementsOf } from "@/lib/realtime/canvas-doc";

import { probeCounter, watchProbes } from "./canvas-load";

describe("probeCounter", () => {
  it("counts a stamp once, on the first sighting", () => {
    const counter = probeCounter();
    counter.start(1_000);
    expect(counter.see(1_500, 1_520)).toBe(20);
    expect(counter.see(1_500, 2_000)).toBeNull();
    expect(counter.see(1_600, 1_610)).toBe(10);
    expect(counter.see(1_600, 3_000)).toBeNull();
  });

  it("ignores stamps from before the run started", () => {
    const counter = probeCounter();
    counter.start(1_000);
    expect(counter.see(999, 1_200)).toBeNull();
    expect(counter.see(1_000, 1_005)).toBe(5);
  });

  it("ignores a missing probe and an older stamp", () => {
    const counter = probeCounter();
    counter.start(1_000);
    expect(counter.see(undefined, 1_100)).toBeNull();
    expect(counter.see(1_500, 1_510)).toBe(10);
    expect(counter.see(1_400, 1_520)).toBeNull();
  });

  it("doesn't count a stamp seen before start() once the run starts", () => {
    const counter = probeCounter();
    expect(counter.see(1_200, 1_210)).toBeNull();
    counter.start(1_000);
    expect(counter.see(1_200, 2_500)).toBeNull();
    expect(counter.see(1_300, 1_320)).toBe(20);
  });
});

describe("watchProbes", () => {
  // Two docs kept in sync the way the server relays updates: what the sender
  // does shows up in the receiver synchronously.
  function pair() {
    const sender = new Y.Doc();
    const receiver = new Y.Doc();
    sender.on("update", (update: Uint8Array) => Y.applyUpdate(receiver, update));
    return { sender, receiver };
  }

  function stamp(doc: Y.Doc, sentAt: number) {
    doc.transact(() => {
      let probe = elementsOf(doc).get("probe");
      if (!probe) {
        probe = new Y.Map<unknown>();
        elementsOf(doc).set("probe", probe);
      }
      probe.set("sentAt", sentAt);
    });
  }

  function other(doc: Y.Doc, id: string) {
    const el = new Y.Map<unknown>();
    el.set("type", "stroke");
    elementsOf(doc).set(id, el);
  }

  it("counts each probe once while other edits keep arriving", () => {
    const { sender, receiver } = pair();
    let clock = 0;
    const watch = watchProbes(receiver, () => clock);
    watch.start(1_000);

    clock = 1_030;
    stamp(sender, 1_000);
    // A stroke and another editor's drag during the pause between drags.
    clock = 2_500;
    other(sender, "stroke-1");
    clock = 2_900;
    other(sender, "stroke-2");
    clock = 3_050;
    stamp(sender, 3_000);

    expect(watch.latencies).toEqual([30, 50]);
  });

  it("skips a probe left on the canvas by an earlier run", () => {
    const { sender, receiver } = pair();
    let clock = 0;
    const watch = watchProbes(receiver, () => clock);

    // The earlier run's last probe syncs before this run starts.
    clock = 100;
    stamp(sender, 50);
    watch.start(5_000);
    clock = 5_200;
    other(sender, "stroke-1");
    clock = 5_420;
    stamp(sender, 5_400);

    expect(watch.latencies).toEqual([20]);
  });

  it("skips a probe that lands before this client hears go", () => {
    const { sender, receiver } = pair();
    let clock = 0;
    const watch = watchProbes(receiver, () => clock);

    // Editor 0 already started and stamped; this client's "go" is late.
    clock = 1_120;
    stamp(sender, 1_100);
    watch.start(1_000);
    clock = 1_900;
    other(sender, "stroke-1");
    clock = 2_215;
    stamp(sender, 2_200);

    expect(watch.latencies).toEqual([15]);
  });

  it("skips a probe already in the doc when watching begins", () => {
    const { sender, receiver } = pair();
    stamp(sender, 50);
    let clock = 5_000;
    const watch = watchProbes(receiver, () => clock);
    watch.start(0);
    clock = 5_100;
    other(sender, "stroke-1");

    expect(watch.latencies).toEqual([]);
  });
});
