// Policy documents imported as text (Vite's ?raw), see test/policies.ts.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
// The sample import CSV (step 12), see test/imports.test.ts.
declare module "*.csv?raw" {
  const text: string;
  export default text;
}
