// Policy documents imported as text (Vite's ?raw), see test/policies.ts.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
