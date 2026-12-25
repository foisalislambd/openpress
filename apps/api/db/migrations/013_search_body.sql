-- Body-text search: extracted block text + weighted tsvector on contents.
-- A trigger maintains both columns for every writer (editor, plugins,
-- importers) so no code path can forget to index. Title weighs most,
-- excerpt next, body text last. Statements are idempotent.

ALTER TABLE contents ADD COLUMN IF NOT EXISTS "searchText" TEXT NOT NULL DEFAULT '';
ALTER TABLE contents ADD COLUMN IF NOT EXISTS "searchVector" tsvector;

-- Recursively collect human text from a block document: inline text
-- nodes plus caption/alt/summary props. URLs, ids, type names and other
-- props are deliberately not indexed.
CREATE OR REPLACE FUNCTION openpress_block_text(node jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  result text := '';
  item jsonb;
  key text;
  val jsonb;
BEGIN
  IF node IS NULL THEN
    RETURN '';
  END IF;
  IF jsonb_typeof(node) = 'array' THEN
    FOR item IN SELECT * FROM jsonb_array_elements(node) LOOP
      result := result || ' ' || openpress_block_text(item);
    END LOOP;
    RETURN result;
  END IF;
  IF jsonb_typeof(node) = 'object' THEN
    FOR key, val IN SELECT * FROM jsonb_each(node) LOOP
      IF key IN ('text', 'caption', 'alt', 'summary') AND jsonb_typeof(val) = 'string' THEN
        result := result || ' ' || (val #>> '{}');
      ELSIF key = 'content' AND jsonb_typeof(val) = 'string' THEN
        result := result || ' ' || (val #>> '{}');
      ELSIF key IN ('content', 'children', 'props') THEN
        result := result || ' ' || openpress_block_text(val);
      END IF;
    END LOOP;
    RETURN result;
  END IF;
  RETURN '';
END;
$$;

CREATE OR REPLACE FUNCTION openpress_contents_search() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."searchText" := left(openpress_block_text(NEW.blocks), 200000);
  NEW."searchVector" :=
    setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.excerpt, '')), 'B') ||
    setweight(to_tsvector('english', NEW."searchText"), 'C');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contents_search_trigger ON contents;
CREATE TRIGGER contents_search_trigger
  BEFORE INSERT OR UPDATE OF title, excerpt, blocks ON contents
  FOR EACH ROW EXECUTE FUNCTION openpress_contents_search();

CREATE INDEX IF NOT EXISTS contents_search_vector_idx
  ON contents USING GIN ("searchVector");

-- Backfill existing rows (does not touch "updatedAt").
UPDATE contents SET
  "searchText" = left(openpress_block_text(blocks), 200000),
  "searchVector" =
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(excerpt, '')), 'B') ||
    setweight(to_tsvector('english', left(openpress_block_text(blocks), 200000)), 'C');
