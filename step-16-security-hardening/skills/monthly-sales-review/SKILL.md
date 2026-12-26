---
name: monthly-sales-review
description: Prepares a monthly sales review for the signed-in company from its own Stockroom sales data - revenue against last month and the target, top products and customers, large orders, a chart, and 2-3 recommendations. Use it when the user asks for a monthly review, a month-end report, "how did we do last month" or a sales summary for a month.
metadata:
  version: "1.0.0"
---

# Monthly sales review

A short, checkable review of ONE month of the signed-in company's sales. Every
number comes from a tool result in this conversation; never estimate, round
up a trend you didn't fetch, or reuse figures from another chat. All amounts
are PKR.

## 1. Settle the month

- If the user named a month, use it. Otherwise use the last full calendar
  month and say which one you chose.
- `from` = its first day and `to` = its last day, as YYYY-MM-DD.
- The previous month is the comparison month.

## 2. Pull the data (company-scoped tools only)

Call these, in this order. Each one works only on the signed-in company's data;
none takes a company.

1. `get_company_settings`: the reporting currency, the financial year's first
   month and `salesThresholdPkr` (orders at or above it are "large"; 0 = none).
2. `get_sales_summary` with `group_by: "month"`, `from` = the first day of the
   month two months before the review month, `to` = the review month's last day.
   This gives three months of trend and shows the sales chart: let that chart be
   the review's one picture.
3. `get_sales_summary` with `group_by: "product"` and the review month's dates,
   `limit: 5`: the top products.
4. `get_sales_summary` with `group_by: "customer"` and the review month's dates,
   `limit: 5`: the top customers.
5. Only if `salesThresholdPkr` is above 0: `list_orders` with the review month's
   dates (`limit: 50`), and pick the orders whose total is at or above the
   threshold. If `next_cursor` is not null, say the list may be incomplete
   rather than paging through everything. This shows the orders table; skip it
   when the threshold is 0.

If the **company-playbook** skill is available, load it now: it holds the
company's monthly target, product terms and sign-off steps, and says how to use
them. If it isn't available, skip the target comparison and the sign-off list,
and say the company has no playbook set.

Widgets: see [references/widgets.md](references/widgets.md) for which tool shows which
screen. Don't call `open_order_form` or `create_order` in a review: a review
reads, it never writes.

## 3. Write the review

Keep it under about 250 words, in this order:

1. **Headline**: the month's revenue, orders and units, and the change from the
   previous month (PKR and %). If the playbook has a target, the gap to it.
2. **What drove it**: the top 3 products and top 3 customers, with revenue.
3. **Large orders**: how many, and the biggest one (date, customer, total), or
   "no threshold set".
4. **Recommendations**: 2 or 3, each tied to a number above (for example, "the
   top product fell 30% after two strong months: check its stock and price"). If the
   playbook has product terms, say which term a recommendation relies on. For
   rules on discounts, returns or credit, call `search_sales_policy` and cite
   the rule as (document, line) instead of guessing.
5. **Sign-off**: the playbook's sign-off steps as a numbered checklist, for the
   user to carry out.

If a tool returns an error, say which part of the review is missing and why;
don't fill the gap with a guess.
