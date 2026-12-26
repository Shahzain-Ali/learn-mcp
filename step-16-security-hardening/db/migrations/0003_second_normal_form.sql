-- 0003: SECOND NORMAL FORM (2NF). Rule: every column depends on the WHOLE key.
-- The key of sales_1nf is (org_id, order_id, product_name), but:
--   order_date and customer_* depend only on order_id,
--   category and category_manager depend only on product_name.
-- Only unit_price and quantity need both. So we split into three tables.

CREATE TABLE staging.orders_2nf (
  org_id         text    NOT NULL,
  order_id       integer NOT NULL,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE staging.products_2nf (
  org_id           text    NOT NULL,
  product_name     text    NOT NULL,
  category         text    NOT NULL,
  category_manager text    NOT NULL,
  list_price       integer NOT NULL CHECK (list_price > 0),
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text    NOT NULL,
  order_id     integer NOT NULL,
  product_name text    NOT NULL,
  unit_price   integer NOT NULL CHECK (unit_price > 0),
  quantity     integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf;

-- DISTINCT ON keeps the first row of each product. Ordered newest first, that
-- row holds today's catalog price.
INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category, category_manager, unit_price
  FROM staging.sales_1nf
 ORDER BY org_id, product_name, order_date DESC, order_id DESC;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_id, product_name, unit_price, quantity
  FROM staging.sales_1nf;
