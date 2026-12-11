/** The base sheet, imported as text with Bun's `{ type: "text" }`. */
declare module "*.css" {
  const text: string;
  export default text;
}

/** A font, imported with Bun's `{ type: "file" }`: the path to read it from, embedded in a compiled binary. */
declare module "*.woff2" {
  const path: string;
  export default path;
}
