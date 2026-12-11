/**
 * The parse check `artifact.put` makes of an artifact's scripts (spec 11,
 * "artifact"): an agent learns of a script that cannot run when it puts the
 * page, not when the user looks at it.
 */

/** The `type`s a browser runs as JavaScript, besides none. */
const SCRIPT_TYPES = new Set(["module", "text/javascript"]);

const transpiler = new Bun.Transpiler({ loader: "js" });

interface Script {
  readonly runs: boolean;
  text: string;
}

/**
 * Returns why the first script of `html` that a browser runs does not
 * parse, as `script <n>, line <line>: <parser message>`, or `undefined` when
 * every one parses. `<n>` counts every `<script>` element from 1, and
 * `<line>` is the line of the HTML. A script with another `type` (JSON, a
 * template) is not JavaScript and is not parsed.
 *
 * An HTML parser finds the scripts, so a script inside a comment is not one
 * and an attribute holding `>` or `type` is read as the browser reads it. It
 * reports no positions, so a marker is put at the start of each script's
 * text, and the lines before a marker are the lines before that script in
 * the HTML: the markers hold no line break.
 */
export const findScriptError = (html: string): string | undefined => {
  const scripts: Array<Script> = [];
  const marker = `\u0000${crypto.randomUUID()}\u0000`;
  const marked = new HTMLRewriter()
    .on("script", {
      element: (element) => {
        const type = element.getAttribute("type")?.trim().toLowerCase();
        scripts.push({
          runs: type === undefined || type === "" || SCRIPT_TYPES.has(type),
          text: "",
        });
        element.prepend(marker, { html: true });
      },
      text: (chunk) => {
        scripts.at(-1)!.text += chunk.text;
      },
    })
    .transform(html);
  let from = 0;
  for (const [index, script] of scripts.entries()) {
    const at = marked.indexOf(marker, from);
    from = at + marker.length;
    if (!script.runs) continue;
    try {
      transpiler.transformSync(script.text);
    } catch (error) {
      const { message, position } = error as BuildMessage;
      const startLine = marked.slice(0, at).split("\n").length;
      return `script ${String(index + 1)}, line ${String(startLine + (position?.line ?? 1) - 1)}: ${message}`;
    }
  }
  return undefined;
};
