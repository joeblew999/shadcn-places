-- A foreign key on `place.parent_id`.
--
-- Hand-written, and the generated version is worth keeping in mind. drizzle-kit
-- emits SQLite's standard twelve-step rebuild wrapped in `PRAGMA
-- foreign_keys=OFF` / `ON`. That works in sqlite3. It does not work in D1:
-- wrangler sends each statement separately, the pragma does not survive the
-- statement it was set in, and `DROP TABLE place` then fails with `FOREIGN KEY
-- constraint failed` because `name` still points at it. No row is named and
-- nothing says which of the nine statements went wrong.
--
-- So the rebuild is ordered so that no statement ever leaves a dangling
-- reference, with the constraints live throughout. `name` is rebuilt too — not
-- because it changes, but because `ALTER TABLE ... RENAME` rewrites the foreign
-- keys that point at the renamed table, so after `place` becomes `place_old` the
-- `name` table references `place_old` and has to be repointed.
--
-- ## Why the constraint is here at all
--
-- Without it, `parent_id` was a string that nothing checked. GeoNames codes
-- subdivisions FIPS-style (`AU.02`) where ours are ISO (`AU-NSW`), so the ETL
-- wrote `subdivision:AU-02` — a row that does not exist. D1 accepted 46,531 of
-- them. Every count stayed plausible, every test passed, and the only symptom was
-- a picker that answered "no cities in this country" for two thirds of the world.
--
-- Apply this to a database whose parents are already sound: statement 4 below
-- will refuse otherwise, which is the point.

ALTER TABLE `name` RENAME TO `name_old`;--> statement-breakpoint
ALTER TABLE `place` RENAME TO `place_old`;--> statement-breakpoint

CREATE TABLE `place` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`pivot` text NOT NULL,
	`parent_id` text,
	`country_code` text,
	`lat` real,
	`lon` real,
	`population` integer,
	`wikidata_id` text,
	FOREIGN KEY (`parent_id`) REFERENCES `place`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint

-- One statement, so every parent is present by the time SQLite checks. An
-- immediate foreign key is verified at the *end* of the statement that touched
-- it, which is what makes a self-referential copy possible at all.
INSERT INTO `place` ("id", "type", "pivot", "parent_id", "country_code", "lat", "lon", "population", "wikidata_id")
SELECT "id", "type", "pivot", "parent_id", "country_code", "lat", "lon", "population", "wikidata_id" FROM `place_old`;--> statement-breakpoint

CREATE TABLE `name` (
	`place_id` text NOT NULL,
	`locale` text NOT NULL,
	`value` text NOT NULL,
	`source` text NOT NULL,
	`kind` text NOT NULL,
	PRIMARY KEY(`place_id`, `locale`),
	FOREIGN KEY (`place_id`) REFERENCES `place`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint

INSERT INTO `name` ("place_id", "locale", "value", "source", "kind")
SELECT "place_id", "locale", "value", "source", "kind" FROM `name_old`;--> statement-breakpoint

-- `name_old` first: it is the only thing still referencing `place_old`, and
-- dropping a table runs an implicit delete of every row in it.
DROP TABLE `name_old`;--> statement-breakpoint
DROP TABLE `place_old`;--> statement-breakpoint

CREATE INDEX `place_parent_idx` ON `place` (`parent_id`);--> statement-breakpoint
CREATE INDEX `place_country_type_idx` ON `place` (`country_code`,`type`);--> statement-breakpoint
CREATE INDEX `place_prefix_idx` ON `place` (`country_code`,`type`,`pivot`);--> statement-breakpoint
CREATE INDEX `name_locale_kind_idx` ON `name` (`locale`,`kind`);
