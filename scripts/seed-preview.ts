// Boot-time seed for throwaway preview deployments. entrypoint.sh runs it after
// the schema and data migrations, and only when SEED_ON_BOOT=true:
//
//   bun --conditions=react-server scripts/seed-preview.ts
//
// The seed deletes and re-inserts its own fixture users, so it must never run
// against a database that holds anyone else. If a user outside the seed's ids
// exists (a real account, or a reviewer who signed up on the preview), this
// logs and exits 0 without seeding: the boot continues with the data as it is.
// A failure inside the seed itself exits non-zero, so a broken preview stops
// instead of serving an empty database.

import { count, notInArray } from "drizzle-orm";

import { db } from "@/lib/db";
import { user } from "@/lib/db/schema";

import { seed, seedUserIds } from "./seed";

type Queryable = Pick<typeof db, "select">;

// Users the seed doesn't own. Takes the connection so a test can run it inside
// a transaction it rolls back.
export async function foreignUserCount(database: Queryable = db): Promise<number> {
  const [row] = await database
    .select({ n: count() })
    .from(user)
    .where(notInArray(user.id, seedUserIds()));
  return row?.n ?? 0;
}

export async function seedPreview(
  run: () => Promise<void> = seed,
  database: Queryable = db,
): Promise<"seeded" | "skipped"> {
  const foreign = await foreignUserCount(database);
  if (foreign > 0) {
    console.log(
      `SEED_ON_BOOT: skipping the seed, the database holds ${foreign} user(s) that aren't seed fixtures.`,
    );
    return "skipped";
  }
  await run();
  console.log("SEED_ON_BOOT: seeded preview fixtures.");
  return "seeded";
}

if (import.meta.main) {
  await seedPreview();
  process.exit(0);
}
