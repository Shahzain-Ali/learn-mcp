https://learn-mcp-step-05.shahzain-ali.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

## What I built

The step 4 sign-in server, now backed by a sales database in Neon Postgres. D1 keeps only the sign-in data. The notes tools, resources, prompt and KV binding are gone.

- `describe_schema`: the tables, columns, keys and how many rows my company has.
- `answer_business_question`: one of ten named questions, each a fixed, parameterized query.
- `compare_designs`: asks the old spreadsheet and the new tables the same question and reports the anomalies.
- `list_company_members`: kept from step 4 (admins only).

## From a spreadsheet to 3NF

The starting point is `staging.flat_sales`: 185 rows, one year of sales, with the customer's and product's details typed on every row.

### First normal form (1NF): one value in each cell

- **Broken by:** `product_name`, `category`, `category_manager`, `unit_price` and `quantity` on 5 rows that held several products, such as `Chana Daal 1kg; Cooking Oil 3L`.
- **Fix (`0002`):** split those cells into one row per product, in `staging.sales_1nf`. The key is `(org_id, order_id, product_name)`. The 5 rows held 13 products, so the table has 193 rows.

### Second normal form (2NF): every column depends on the whole key

- **Broken by:** `order_date` and the `customer_*` columns depend only on `order_id`. `category` and `category_manager` depend only on `product_name`.
- **Fix (`0003`):** split into `orders_2nf`, `products_2nf` and `order_lines_2nf`. Only `unit_price` and `quantity` need both the order and the product.

### Third normal form (3NF): no column depends on another non-key column

- **Broken by:** `customer_name` and `customer_city` depend on `customer_email`, not on the order. `category_manager` depends on `category`, not on the product.
- **Fix (`0004`):** the final tables `customers`, `categories`, `products`, `orders` and `order_items`.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : groups
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "is sold as"

    categories {
        text org_id PK
        int category_id PK
        text name
        text manager
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email
        text city
    }
    products {
        text org_id PK, FK
        int product_id PK
        int category_id FK
        text name
        int list_price
    }
    orders {
        text org_id PK, FK
        int order_id PK
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        int order_id PK, FK
        int product_id PK, FK
        int unit_price
        int quantity
    }
```

## Choices

- **A copy on purpose:** `order_items.unit_price` is the price charged that day. `products.list_price` is today's price, so changing the catalog never changes an old bill.
- **Company:** it comes only from the signed-in user's token, never from tool input. `org_id` is part of every primary and foreign key, and every query filters on it. The old spreadsheet table has `org_id` too, because `compare_designs` reads it.
- **Fixed SQL only:** the model picks a question name and sometimes a month. It never sends SQL.
- **Two cities for one customer:** Karachi Foods had `Karachi` on 42 rows and `Lahore` on 3. The migration keeps the most frequent value. A real client would be asked.
- **Database role:** the Worker connects as the Neon owner for now. Step 6 adds a restricted role and row-level security.
- **Connections:** one `pg` connection per tool call, with an error listener.

## Run, test and deploy

Neon project `stockroom` has the branches `step-05` (live), `dev` (local work) and `test` (rebuilt by every test run). Use connection strings with connection pooling off.

```powershell
npm ci
Copy-Item .dev.vars.example .dev.vars    # fill in the secret, dev string and test string
npm run db:migrate                       # builds the tables on dev
npm test                                 # 31 tests against the test branch
npm run typecheck
npx wrangler d1 migrations apply learn-mcp-step-05-auth --local
npm run dev                              # Inspector: http://localhost:8787/mcp
```

Deploy:

```powershell
$env:DATABASE_URL = Read-Host "step-05 string"
npm run db:migrate
Remove-Item Env:DATABASE_URL
npx wrangler d1 migrations apply learn-mcp-step-05-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run deploy
```

To give a new account the sample sales, set `DATABASE_URL` to the branch you want as above, then run `npm run db:seed -- <company id>`.

## Reflection

- **What I learned:** I learned how to turn a flat sales spreadsheet into five linked tables in Neon Postgres: `customers`, `categories`, `products`, `orders`, and `order_items`. Asking “Who bought the most last month?” helped me trace how the tables work together. Each order points to a customer, and each order line records the quantity and price paid. The MCP tool can use those relationships to total sales by customer.
- **What was hard and how I got past it:** The confusing part was deciding which repeated values belonged in their own table. The Karachi Foods example made it click. Its city appeared on several spreadsheet rows, so updating only one row could leave the same customer with two different cities. The city belongs on the customer record. The price paid belongs on each order line because changing today’s catalog price should never change last month’s revenue.
- **What I will learn next on my own:** I will learn more in depth about 1NF, 2NF and 3NF, and how to return large result sets one page at a time, use transactions so related writes succeed or fail together, and use Postgres row-level security to enforce company boundaries. I want to verify that the database itself limits each signed-in company to its own sales records.
