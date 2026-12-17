CREATE TABLE "html_block_css" (
	"column_id" bigint PRIMARY KEY NOT NULL,
	"source_hash" text NOT NULL,
	"css" text,
	"error" text,
	"compiled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "html_block_css" ADD CONSTRAINT "html_block_css_column_id_column_id_fk" FOREIGN KEY ("column_id") REFERENCES "public"."column"("id") ON DELETE cascade ON UPDATE no action;