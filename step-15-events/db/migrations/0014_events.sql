-- 0014: EVENTS (step 15). The TRANSACTIONAL OUTBOX for the two business
-- events the server announces through the MCP Events extension
-- (io.modelcontextprotocol/events):
--
--   order.created            an order was saved (create_order, submit_draft)
--   sales.threshold_reached  that order took the month's sales over the
--                            company's monthly target
--
-- create_order writes its event row HERE, in the SAME transaction as the order.
-- So a rolled-back order never leaves an event behind, and a committed order
-- always has one, even if handing it to the queue fails a moment later (the
-- cron sweep sends it again). The queue consumer delivers it to webhooks and
-- then stamps published_at; events/poll and list_recent_events read this table
-- directly, so they never depend on the queue at all.
--
-- event_id is the STABLE id of the business fact ("order:1087",
-- "threshold:2026-12:500000"), unique per company: writing the same fact twice
-- is a no-op, and a client that receives an event twice can drop the copy.
-- seq is the position in the stream: the cursor of events/poll.
--
-- Like every business table: org_id on every row, row-level security forced,
-- and the connector role gets only what the server needs (an event is never
-- changed or deleted; only its delivery time is stamped).

CREATE TABLE event_outbox (
  org_id        text NOT NULL,
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  event_id      text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 100),
  name          text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  -- The payload the client receives. Small, and never personal data.
  data          jsonb NOT NULL CHECK (pg_column_size(data) <= 2048),
  -- The tenant envelope of the request that caused it (step 7): the queue
  -- message must match these, so a forged message can't deliver this event.
  user_id       text NOT NULL,
  request_id    text NOT NULL,
  -- Set by the queue consumer once every webhook subscriber got it (or it
  -- was given up on). NULL = still to be published.
  published_at  timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);
-- events/poll and list_recent_events: the company's newest events, by position.
CREATE INDEX event_outbox_stream ON event_outbox (org_id, name, seq);
-- The sweep: only the few rows still waiting.
CREATE INDEX event_outbox_waiting ON event_outbox (occurred_at) WHERE published_at IS NULL;

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON event_outbox TO stockroom_app;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_app;
REVOKE TRUNCATE ON event_outbox FROM CURRENT_USER;

-- No function or view reaches across companies: the cron sweep asks each
-- company for its own waiting events, under that company's row-level security
-- (src/event-publisher.ts, sweepOutbox).
