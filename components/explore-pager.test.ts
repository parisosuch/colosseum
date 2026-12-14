import { expect, test } from "bun:test";

import { createPageGate } from "./explore-pager";

test("a second request waits for the first to finish", () => {
  const gate = createPageGate();
  expect(gate.begin("a")).toBe(true);
  expect(gate.begin("a")).toBe(false);
  expect(gate.begin("b")).toBe(false);
  gate.end("a", true);
  expect(gate.begin("b")).toBe(true);
});

test("a cursor that already loaded is never fetched again", () => {
  const gate = createPageGate();
  expect(gate.begin("a")).toBe(true);
  gate.end("a", true);
  expect(gate.begin("a")).toBe(false);
});

test("a failed cursor can be retried", () => {
  const gate = createPageGate();
  expect(gate.begin("a")).toBe(true);
  gate.end("a", false);
  expect(gate.begin("a")).toBe(true);
});
