CREATE TABLE "saved_block" (
	"user_id" uuid NOT NULL,
	"column_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_block_user_id_column_id_pk" PRIMARY KEY("user_id","column_id")
);
--> statement-breakpoint
ALTER TABLE "saved_block" ADD CONSTRAINT "saved_block_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_block" ADD CONSTRAINT "saved_block_column_id_column_id_fk" FOREIGN KEY ("column_id") REFERENCES "public"."column"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "saved_block_user_id_created_at_idx" ON "saved_block" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "saved_block_column_id_idx" ON "saved_block" USING btree ("column_id");