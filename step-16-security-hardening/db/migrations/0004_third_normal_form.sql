-- 0004: THIRD NORMAL FORM (3NF). Rule: no column depends on another non-key column.
--   orders_2nf:   customer_name and customer_city depend on customer_email
--                 (the customer), not on the order. -> customers
--   products_2nf: category_manager depends on category, not on the product.
--                 -> categories
--
-- One copy ON PURPOSE: order_items.unit_price is the price charged that day.
-- products.list_price is today's price. Changing the catalog must never change
-- an old bill.
--
-- The company (org_id) is part of every primary and foreign key, so a row can
-- never point at another company's row.

CREATE TABLE categories (
  org_id      text    NOT NULL,
  category_id integer NOT NULL,
  name        text    NOT NULL,
  manager     text    NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer NOT NULL,
  name        text    NOT NULL,
  email       text    NOT NULL CHECK (position('@' IN email) > 1),
  city        text    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text    NOT NULL,
  product_id  integer NOT NULL,
  category_id integer NOT NULL,
  name        text    NOT NULL,
  list_price  integer NOT NULL CHECK (list_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL,
  order_id    integer NOT NULL,
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text    NOT NULL,
  order_id   integer NOT NULL,
  product_id integer NOT NULL,
  unit_price integer NOT NULL CHECK (unit_price > 0),
  quantity   integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX orders_by_customer ON orders (org_id, customer_id);
CREATE INDEX orders_by_date ON orders (org_id, order_date);
CREATE INDEX order_items_by_product ON order_items (org_id, product_id);

INSERT INTO categories (org_id, category_id, name, manager)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY category), category, category_manager
  FROM (SELECT DISTINCT org_id, category, category_manager FROM staging.products_2nf) AS c;

-- The spreadsheet gave one customer two cities. mode() picks the value typed
-- most often. A real client would be asked which one is right.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY customer_email), name, customer_email, city
  FROM (SELECT org_id, customer_email,
               mode() WITHIN GROUP (ORDER BY customer_name) AS name,
               mode() WITHIN GROUP (ORDER BY customer_city) AS city
          FROM staging.orders_2nf
         GROUP BY org_id, customer_email) AS c;

INSERT INTO products (org_id, product_id, category_id, name, list_price)
SELECT p.org_id, row_number() OVER (PARTITION BY p.org_id ORDER BY p.product_name),
       c.category_id, p.product_name, p.list_price
  FROM staging.products_2nf AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.category;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_id, c.customer_id, o.order_date
  FROM staging.orders_2nf AS o
  JOIN customers AS c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, product_id, unit_price, quantity)
SELECT l.org_id, l.order_id, p.product_id, l.unit_price, l.quantity
  FROM staging.order_lines_2nf AS l
  JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;
