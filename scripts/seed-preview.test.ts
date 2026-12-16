import { beforeAll, expect, mock, test } from "bun:test";

import { eq, notInArray } from "drizzle-orm";

import { db } from "@/lib/db";
import { user } from "@/lib/db/schema";

import { seed, seedUserIds } from "./seed";
import { foreignUserCount, seedPreview } from "./seed-preview";

const STRANGER = {
  id: "90000000-0000-4000-8000-000000000680",
  name: "Real Person",
  email: "real-person@seed-preview.test",
};

beforeAll(async () => {
  await seed();
});

// Other test files share this database and may leave their own users behind,
// so the fresh case deletes every non-fixture user inside a transaction and
// rolls it back afterwards.
class Rollback extends Error {}

test("seeds when the database holds only seed fixtures", async () => {
  const run = mock(async () => {});
  await expect(
    db.transaction(async (tx) => {
      await tx.delete(user).where(notInArray(user.id, seedUserIds()));
      expect(await foreignUserCount(tx)).toBe(0);
      expect(await seedPreview(run, tx)).toBe("seeded");
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
  expect(run).toHaveBeenCalledTimes(1);
});

test("skips the seed when a non-fixture user exists", async () => {
  await db.insert(user).values(STRANGER).onConflictDoNothing();
  try {
    const run = mock(async () => {});
    expect(await foreignUserCount()).toBeGreaterThan(0);
    expect(await seedPreview(run)).toBe("skipped");
    expect(run).not.toHaveBeenCalled();
  } finally {
    await db.delete(user).where(eq(user.id, STRANGER.id));
  }
});
