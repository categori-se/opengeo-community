BEGIN;

-- Expression-index predicates cannot reliably move below the account RLS
-- barrier. Preserve source text and compute its derived vector once per write,
-- rather than parsing every document during each authenticated search.
ALTER TABLE app.catalog_search_projection ADD COLUMN search_document tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED;
CREATE INDEX catalog_search_projection_document
  ON app.catalog_search_projection USING gin(search_document);
DROP INDEX app.catalog_search_projection_text;

COMMIT;
