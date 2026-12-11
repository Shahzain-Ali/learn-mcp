# Which tool shows which screen

Stockroom's tools show screens (MCP Apps widgets) in apps that support them,
and plain text everywhere else. The data is the same either way.

| Tool | Screen | Use it in a review for |
| --- | --- | --- |
| `get_sales_summary` | Sales chart (bars) | The three-month trend: the review's one chart |
| `list_orders` | Orders table, with Load more | The large orders, only when the company has a threshold |
| `open_order_form` | Order form | Never in a review: it is for entering an order |

- Show one chart per review. A second `get_sales_summary` call (products,
  customers) also draws a chart; mention the numbers in the text instead of
  describing each chart.
- If the app shows no screens, give the trend as three lines of text
  (month: revenue PKR).
- The screens hold no data of their own: everything they show came from the
  tool result, which is already limited to the signed-in company.
