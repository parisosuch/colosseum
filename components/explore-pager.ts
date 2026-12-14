// Request gate for the Explore feed's infinite scroll. React state can't do
// this job: two sentinel callbacks can land before the render that flips
// `loading`, and both would read the old cursor and fetch the same page. The
// gate is plain mutable state held in a ref, so the second caller sees the
// first one's claim immediately.
//
// It allows one request at a time and never the same cursor twice, so however
// often the sentinel fires, each page is fetched once.
export type PageGate = {
  // Claims `cursor` for a request. False when one is already running or this
  // cursor was already fetched.
  begin(cursor: string): boolean;
  // Releases the claim. `ok: false` (the request failed) lets the same cursor
  // be tried again, which is what the retry button does.
  end(cursor: string, ok: boolean): void;
};

export function createPageGate(): PageGate {
  let inFlight: string | null = null;
  const done = new Set<string>();
  return {
    begin(cursor) {
      if (inFlight !== null || done.has(cursor)) return false;
      inFlight = cursor;
      return true;
    },
    end(cursor, ok) {
      if (inFlight === cursor) inFlight = null;
      if (ok) done.add(cursor);
    },
  };
}
