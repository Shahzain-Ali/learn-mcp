-- 0009: VECTOR INDEXES (step 8, book lesson 19.14). HNSW finds near neighbours
-- without comparing the question with every row, at the cost of exactness
-- (it can miss a true neighbour). vector_cosine_ops matches the <=> operator
-- the searches use.
--
-- At this size (tens of passages per company) Postgres ignores these indexes
-- and reads every row: a plain scan is faster than walking a graph. Check with
-- EXPLAIN. They start to matter at many thousands of passages.
--
-- Searches always filter on org_id too. With an index, Postgres takes the
-- nearest rows FIRST and filters by company after, so a company with few
-- passages in a big shared table could get fewer than 3 results. pgvector's
-- iterative scan (hnsw.iterative_scan, set per transaction in the search) keeps
-- scanning until it has enough rows that pass the filter.
CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
