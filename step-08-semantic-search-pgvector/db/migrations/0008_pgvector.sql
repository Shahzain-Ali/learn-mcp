-- 0008: SEARCH BY MEANING (step 8, book lessons 19.13 to 19.15). pgvector in
-- the SAME database, under the SAME row-level security as every other table:
-- no separate vector database, no second place to enforce tenancy.
--
--   policy_documents   one row per document (discounts, returns, ...) per company
--   policy_passages    one row per RULE: its line in the document, its text and
--                      its embedding, a vector(1024) from bge-m3
--   products           + description (one plain sentence) and its embedding
--
-- The company (org_id) is part of every key, so a passage can never belong to
-- another company's document.

-- On Neon the owner may create it; it is a no-op if it already exists.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  -- A short name the model and the citations use, e.g. "discounts".
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- Goes up by one each time add_policy_document replaces the document.
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- A user id from the auth database, or the script that loaded it.
  updated_by  text        NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  -- The line of the rule in the document, so an answer cites "discounts, line 4".
  line        integer      NOT NULL CHECK (line >= 1),
  content     text         NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  -- vector(1024) matches bge-m3. A vector of any other length is refused here.
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id)
);

-- Products by meaning: what each product is for, in plain words, so "something
-- for frying" can find the cooking oil. The embedding is filled by npm run embed.
ALTER TABLE products ADD COLUMN description text CHECK (length(description) <= 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- One sentence per sample product, for every company that has the demo catalogue.
-- (Runs as the owner, which on Neon bypasses row-level security, so it reaches
-- every company's copy.)
UPDATE products SET description = CASE name
  WHEN 'Banaspati Ghee 1kg' THEN 'Solid vegetable ghee for frying, parathas and sweets; keeps without a fridge.'
  WHEN 'Basmati Rice 5kg' THEN 'Long-grain aged basmati rice for biryani and pulao, in a 5 kg family bag.'
  WHEN 'Black Tea 950g' THEN 'Strong loose black tea for doodh patti and everyday chai.'
  WHEN 'Chana Daal 1kg' THEN 'Split chickpea lentils for daal, halwa and snacks; high in protein.'
  WHEN 'Cooking Oil 3L' THEN 'Refined vegetable cooking oil for deep frying and everyday cooking, in a 3 litre bottle.'
  WHEN 'Detergent 2kg' THEN 'Washing powder for machine and hand washing of clothes.'
  WHEN 'Dish Soap 500ml' THEN 'Liquid soap for washing dishes, pots and pans by hand; cuts grease.'
  WHEN 'Iodised Salt 800g' THEN 'Fine table salt with added iodine, for cooking and the table.'
  WHEN 'Red Chilli 500g' THEN 'Hot ground red chilli powder for curries and spicy marinades.'
  WHEN 'Rooh Syrup 800ml' THEN 'Sweet rose-flavoured syrup for cold drinks, falooda and milk in summer.'
  WHEN 'Saffron 1g' THEN 'Pure saffron threads for colour and aroma in biryani, kheer and desserts; a premium spice.'
  WHEN 'Turmeric 500g' THEN 'Ground turmeric (haldi) for colour and flavour in daal and curries.'
  WHEN 'Wheat Flour 10kg' THEN 'Whole wheat atta for roti and chapati, in a 10 kg bag.'
  ELSE description
END;

-- ROW-LEVEL SECURITY, exactly like 0006 and 0007: enabled AND forced, one
-- policy for every role and command, USING and WITH CHECK on the company set
-- for this transaction. With no company set, nothing is seen or written.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege. search_sales_policy and find_products only read.
-- add_policy_document replaces a document: DELETE the old rows, INSERT the new
-- ones. No UPDATE at all, so a row can never be moved to another company.
-- products keeps SELECT only: descriptions and their embeddings are loaded by
-- the owner (npm run embed), never by a tool.
GRANT SELECT, INSERT, DELETE ON policy_documents, policy_passages TO stockroom_app;
-- Row-level security does not apply to TRUNCATE.
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;
