import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { isReservedHandle, RESERVED_HANDLES } from "./reserved-handles";

// The URL segments a top-level directory under app/ claims. Dynamic segments
// ([handle]) are what the reserved list protects, so they are skipped; private
// folders (_x) and parallel-route slots (@x) don't add a segment. A route group
// ((x)) adds no segment of its own, so its children count as top-level.
function topLevelSegments(dir: string): string[] {
  const segments: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.startsWith("[") || name.startsWith("_") || name.startsWith("@")) continue;
    if (name.startsWith("(") && name.endsWith(")")) {
      segments.push(...topLevelSegments(join(dir, name)));
      continue;
    }
    segments.push(name);
  }
  return segments;
}

test("every top-level route segment under app/ is a reserved handle", () => {
  const segments = topLevelSegments(join(import.meta.dir, "..", "app"));
  expect(segments.length).toBeGreaterThan(0);
  const unreserved = segments.filter((s) => !RESERVED_HANDLES.has(s.toLowerCase()));
  expect(unreserved).toEqual([]);
});

test("isReservedHandle ignores case and surrounding whitespace", () => {
  expect(isReservedHandle("explore")).toBe(true);
  expect(isReservedHandle("Settings")).toBe(true);
  expect(isReservedHandle(" ADMIN ")).toBe(true);
  expect(isReservedHandle("saved")).toBe(true);
  expect(isReservedHandle("explorer")).toBe(false);
});
