-- 0002: FIRST NORMAL FORM (1NF). Rule: one value in each cell.
-- Broken in flat_sales by product_name, category, category_manager,
-- unit_price and quantity on the rows holding "a; b".
-- Fix: split those cells into one row per product. The key of a row is now
-- (org_id, order_id, product_name).

CREATE TABLE staging.sales_1nf (
  org_id           text    NOT NULL,
  order_id         integer NOT NULL,
  order_date       date    NOT NULL,
  customer_name    text    NOT NULL,
  customer_email   text    NOT NULL,
  customer_city    text    NOT NULL,
  product_name     text    NOT NULL,
  category         text    NOT NULL,
  category_manager text    NOT NULL,
  unit_price       integer NOT NULL CHECK (unit_price > 0),
  quantity         integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

-- string_to_array cuts a cell at each ";", and unnest turns the five lists
-- into rows side by side: the 1st product with the 1st price, and so on.
INSERT INTO staging.sales_1nf
SELECT f.org_id, f.order_id, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(item.product), trim(item.category), trim(item.manager),
       trim(item.price)::integer, trim(item.qty)::integer
  FROM staging.flat_sales AS f
 CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ';'),
         string_to_array(f.category, ';'),
         string_to_array(f.category_manager, ';'),
         string_to_array(f.unit_price, ';'),
         string_to_array(f.quantity, ';')
       ) AS item(product, category, manager, price, qty);
