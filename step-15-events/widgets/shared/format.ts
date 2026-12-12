// Numbers as Pakistani users read them (1,23,456 grouping) and amounts in PKR.
const number = new Intl.NumberFormat("en-PK");

export const num = (value: number) => number.format(value);
export const pkr = (value: number) => `Rs ${number.format(value)}`;

/** "2026-11" -> "Nov 2026" (the chart's month labels). */
export function monthLabel(month: string): string {
  const [year, m] = month.split("-");
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[Number(m) - 1] ?? m} ${year}`;
}
