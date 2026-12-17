// Compile Tailwind for every HTML block saved before blocks got it, so their
// first view doesn't pay for the compile.
//
// Free once converged: it selects only html blocks with no compiled row, so a
// settled deployment reads no rows. A block missed here, or edited through a
// path that didn't recompile, still gets its CSS: /api/html/<id> rebuilds it on
// view whenever the stored row doesn't match the source (see
// lib/colosseum/html-tailwind.ts). That makes this a performance step, which
// is why it is not `required`.

import { and, eq, isNull } from "drizzle-orm";

import type { DataMigration } from "@/lib/colosseum/data-migration";
import { compileHtmlBlockCss } from "@/lib/colosseum/html-tailwind";
import { db } from "@/lib/db";
import { column, htmlBlockCss } from "@/lib/db/schema";

const migration: DataMigration = {
  id: "0005-compile-html-block-tailwind",
  required: false,

  async run() {
    const rows = await db
      .select({ id: column.id })
      .from(column)
      .leftJoin(htmlBlockCss, eq(htmlBlockCss.column_id, column.id))
      .where(and(eq(column.type, "html"), isNull(htmlBlockCss.column_id)));

    let failed = 0;
    // ponytail: sequential, one source in memory at a time (up to 1 MB each).
    for (const { id } of rows) {
      const [row] = await db
        .select({ text: column.text })
        .from(column)
        .where(eq(column.id, id))
        .limit(1);
      if (!row) continue;
      // Stores a row even when the compile fails, so a block that can't
      // compile isn't retried on every boot.
      if (await compileHtmlBlockCss(id, row.text ?? "")) failed += 1;
    }

    console.log(`html tailwind: ${rows.length - failed} compiled, ${failed} failed`);
  },
};

export default migration;
