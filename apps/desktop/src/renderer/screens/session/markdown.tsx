/**
 * Prose in a session's messages, rendered as markdown: an agent's message and
 * the user's bubble, in the thread's transcript and in an assistant's
 * Conversation. The Inbox's pane draws a thing's text the same way.
 *
 * marked's lexer, in `@hercule/client-core`, parses the text into a tree of
 * plain data, and this file draws that tree as React elements. No text ever
 * reaches the page as markup: the tree holds no HTML, so a `<script>` from an
 * agent never runs, and an address that is not safe to open is not in the
 * tree.
 *
 * The elements carry no classes, with four exceptions: `table-scroll` on the
 * box around a table, `task-item` on a task list's item and `markdown-failed`
 * on the raw text shown when the markdown cannot be drawn, all styled in
 * `markdown.css`, and a fence, which is a `CodeBlock` with its own classes in
 * `code-block.css`. The rest of
 * `markdown.css` styles the elements through their container, `.msg-body` or
 * `.bubble`, as the Bureau book does.
 *
 * Raw HTML is read only for an allowlist of tags (see `parseMarkdown`), and
 * only into the nodes this file already draws. A `<script>` is dropped, and
 * a `<form>` shows its text but never a form. A caller can turn that off with
 * `embeddedHtml={false}`, which shows every tag as the characters written.
 */
import { Component, Fragment, lazy, memo, Suspense, useId, type JSX, type ReactNode } from "react";
import "./markdown.css";
import {
  extractPlainText,
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
  type MarkdownTableCell,
} from "@hercule/client-core";
import type { SessionSkill } from "@hercule/contract";
import { CodeBlock } from "./code-block";
import { AppLinkChip } from "./app-link-chip";
import { HoverableSkillChip } from "./skill-chip";

/**
 * An artifact inside a message, loaded the first time a message shows one,
 * so its code is not in the first screen's chunk.
 */
const ArtifactBlock = lazy(() => import("../artifacts/artifact-block"));

/** What drawing a message needs besides the tree. */
interface DrawContext {
  /**
   * Starts the id of every footnote and reference, so two messages on screen
   * never share an id.
   */
  readonly idPrefix: string;
  /** Shows https images inline rather than as links, as an open signal's blocks do. */
  readonly inlineImages: boolean;
  /** Draws a link or an image to a relative address as its text, with no link. */
  readonly relativeLinksAsText: boolean;
  /**
   * The session's skills by name, for the hover card of a skill chip. A chip
   * whose name is not here is still drawn, with no card.
   */
  readonly skillsByName: ReadonlyMap<string, SessionSkill> | undefined;
  /** The text of the task item being drawn, which names its box. */
  readonly taskName?: string;
}

/**
 * Checks whether `address` is relative: it has no scheme, such as
 * `reference.md` or `../scripts/run.sh`, and is not a link within the
 * message, such as `#notes`. A scheme ends at a colon that comes before any
 * `/`, `?` or `#`, as in `isSafeAddress`.
 */
const isRelativeAddress = (address: string): boolean => {
  if (address.startsWith("#")) return false;
  const scheme = /^[^/?#]*:/.exec(address);
  return scheme === null;
};

/** Renders an image as a link to it, or its alt text alone when it has no address. */
function ImageLink({
  src,
  alt,
  title,
}: {
  readonly src: string;
  readonly alt: string;
  readonly title: string | undefined;
}): JSX.Element {
  return src !== "" ? (
    <a href={src} title={title} target="_blank" rel="noreferrer">
      {alt === "" ? src : alt}
    </a>
  ) : (
    <>{alt}</>
  );
}

/**
 * Draws one run of text inside a block. `key` goes on the element itself, and
 * text is a bare string, so a long message does not build a Fragment for
 * every inline.
 *
 * - A link opens in the default browser, where the address is visible, and
 *   sends no referrer, because the agent writes both the link text and its
 *   target. Main's window-open handler takes the link there. A link within
 *   the message, such as a footnote and its back link, stays in the window.
 * - Loading an image tells its host that the user is reading the text, so
 *   only an open signal's blocks show images inline, and only over https:
 *   the window's content security policy loads no other image. Anywhere else
 *   an image shows as a link to it, named by its alt text, or by its address
 *   when it has none. The inline image is fetched with no referrer.
 * - With `relativeLinksAsText`, a link or an image to a relative address is
 *   drawn as its text, or an image's address when it has no alt text. The
 *   address is relative to a file the screen cannot open, such as a skill's
 *   `reference.md`, so a link would lead nowhere.
 * - An artifact is drawn as a block by its paragraph (`drawArtifactParagraph`).
 *   One anywhere else, such as in a table cell or a link, is its title.
 * - A task item's checkbox and a footnote's back link each come with the
 *   space that separates them from the text beside them, so each is a
 *   Fragment: there is no single element to key.
 */
function drawInline(
  inline: MarkdownInline,
  context: DrawContext,
  key: number,
): string | JSX.Element {
  switch (inline.type) {
    case "text":
      return inline.text;
    case "appLink":
      return (
        <AppLinkChip key={key} kind={inline.kind} target={inline.target} label={inline.label} />
      );
    case "skill":
      return (
        <HoverableSkillChip
          key={key}
          name={inline.name}
          skill={context.skillsByName?.get(inline.name)}
        />
      );
    case "strong":
      return <strong key={key}>{drawInlines(inline.children, context)}</strong>;
    case "emphasis":
      return <em key={key}>{drawInlines(inline.children, context)}</em>;
    case "strikethrough":
      return <del key={key}>{drawInlines(inline.children, context)}</del>;
    case "inlineCode":
      return <code key={key}>{inline.text}</code>;
    case "break":
      return <br key={key} />;
    case "link":
      if (context.relativeLinksAsText && isRelativeAddress(inline.href))
        return <Fragment key={key}>{drawInlines(inline.children, context)}</Fragment>;
      return (
        <a
          key={key}
          href={inline.href}
          title={inline.title}
          {...(inline.href.startsWith("#") ? {} : { target: "_blank", rel: "noreferrer" })}
        >
          {drawInlines(inline.children, context)}
        </a>
      );
    case "image":
      if (context.relativeLinksAsText && isRelativeAddress(inline.src))
        return inline.alt === "" ? inline.src : inline.alt;
      return context.inlineImages && inline.src.startsWith("https://") ? (
        <img
          key={key}
          src={inline.src}
          alt={inline.alt}
          title={inline.title}
          // The size an HTML `<img>` asked for. The Inbox's blocks keep an
          // image with a size in the line of text, because it is an icon.
          width={inline.width}
          height={inline.height}
          referrerPolicy="no-referrer"
          // A plugin's long text can hold many images: only the ones scrolled near are fetched.
          loading="lazy"
        />
      ) : (
        <ImageLink key={key} src={inline.src} alt={inline.alt} title={inline.title} />
      );
    case "artifact":
      return inline.title;
    case "checkbox":
      return (
        <Fragment key={key}>
          <input
            type="checkbox"
            checked={inline.checked}
            disabled
            aria-label={context.taskName}
          />{" "}
        </Fragment>
      );
    case "footnoteReference":
      return (
        <sup key={key}>
          <a
            href={`#${context.idPrefix}fn-${inline.number}`}
            id={inline.isFirstReference ? `${context.idPrefix}fnref-${inline.number}` : undefined}
          >
            {inline.number}
          </a>
        </sup>
      );
    case "footnoteBackReference":
      return (
        <Fragment key={key}>
          {" "}
          <a
            href={`#${context.idPrefix}fnref-${inline.number}`}
            aria-label={`Back to reference ${inline.number}`}
          >
            ↩
          </a>
        </Fragment>
      );
  }
}

/** Draws a run of text, in order. */
function drawInlines(
  inlines: ReadonlyArray<MarkdownInline>,
  context: DrawContext,
): Array<string | JSX.Element> {
  return inlines.map((inline, index) => drawInline(inline, context, index));
}

/** Draws a table cell with the alignment of its first column, and across the columns it covers. */
function drawCell(
  Tag: "th" | "td",
  cell: MarkdownTableCell,
  column: number,
  context: DrawContext,
): JSX.Element {
  // The alignment is an attribute that `markdown.css` reads, never a `style`:
  // an agent's markdown must not reach a style attribute.
  return (
    <Tag
      key={column}
      data-align={cell.align}
      colSpan={cell.columnSpan === 1 ? undefined : cell.columnSpan}
    >
      {drawInlines(cell.children, context)}
    </Tag>
  );
}

/**
 * Draws one block. `tight` draws a paragraph as bare text with no `<p>`, as a
 * tight list does for its items. It reaches the paragraphs of this block
 * only, not those of a block inside it.
 *
 * A fence is a `CodeBlock`, keyed like every block by its place among its
 * siblings. It holds state of its own, the wrap toggle, so a key made from its
 * text would reset that state when a streaming message settles.
 */
function drawBlock(
  block: MarkdownBlock,
  context: DrawContext,
  tight: boolean,
  key: number,
): JSX.Element {
  switch (block.type) {
    case "paragraph":
      if (block.children.some((inline) => inline.type === "artifact"))
        return <Fragment key={key}>{drawArtifactParagraph(block.children, context)}</Fragment>;
      // A bare paragraph has no element to carry the key.
      return tight ? (
        <Fragment key={key}>{drawInlines(block.children, context)}</Fragment>
      ) : (
        <p key={key}>{drawInlines(block.children, context)}</p>
      );
    case "heading": {
      const Tag = `h${block.depth}` as const;
      return <Tag key={key}>{drawInlines(block.children, context)}</Tag>;
    }
    case "list": {
      const items = block.items.map((item, index) => {
        // A task item's box is the first inline of its first paragraph, and
        // that paragraph's text names it.
        const first = item.children[0];
        const box = first?.type === "paragraph" ? first.children[0] : undefined;
        if (box?.type !== "checkbox" || first?.type !== "paragraph") {
          return <li key={index}>{drawBlocks(item.children, context, !block.loose)}</li>;
        }
        const taskName = extractPlainText(first.children).trim();
        return (
          <li key={index} className="task-item">
            {drawBlocks(item.children, { ...context, taskName }, !block.loose)}
          </li>
        );
      });
      return block.start === undefined ? (
        <ul key={key}>{items}</ul>
      ) : (
        <ol key={key} start={block.start === 1 ? undefined : block.start}>
          {items}
        </ol>
      );
    }
    case "blockquote":
      return <blockquote key={key}>{drawBlocks(block.children, context, false)}</blockquote>;
    case "code":
      return <CodeBlock key={key} text={block.text} language={block.language} />;
    case "table":
      // A wide table scrolls on its own rather than widening the column.
      return (
        <div key={key} className="table-scroll">
          <table>
            {/* A table written in HTML may have no header row. */}
            {block.header.length > 0 && (
              <thead>
                <tr>{block.header.map((cell, column) => drawCell("th", cell, column, context))}</tr>
              </thead>
            )}
            {block.rows.length > 0 && (
              <tbody>
                {block.rows.map((row, index) => (
                  <tr key={index}>
                    {row.map((cell, column) => drawCell("td", cell, column, context))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
    case "rule":
      return <hr key={key} />;
    case "details":
      // Native `<details>` is shut until the reader opens it, and works
      // from the keyboard with no script.
      return (
        <details key={key}>
          <summary>{drawInlines(block.summary, context)}</summary>
          {drawBlocks(block.children, context, false)}
        </details>
      );
  }
}

/**
 * Draws a paragraph that holds artifacts: each artifact as a block of its own
 * (`ArtifactBlock`), between paragraphs of the text around it. A run of text
 * that is only white space, such as the line break before a reference, is
 * left out.
 */
function drawArtifactParagraph(
  inlines: ReadonlyArray<MarkdownInline>,
  context: DrawContext,
): JSX.Element[] {
  const drawn: JSX.Element[] = [];
  let run: MarkdownInline[] = [];
  const endRun = (): void => {
    if (
      run.some(
        (inline) =>
          inline.type !== "break" && !(inline.type === "text" && inline.text.trim() === ""),
      )
    )
      drawn.push(<p key={drawn.length}>{drawInlines(run, context)}</p>);
    run = [];
  };
  for (const inline of inlines) {
    if (inline.type !== "artifact") {
      run.push(inline);
      continue;
    }
    endRun();
    drawn.push(
      <Suspense
        key={drawn.length}
        fallback={<div className="artifact-note">Drawing {inline.title}…</div>}
      >
        <ArtifactBlock
          artifactId={inline.artifactId}
          revision={inline.revision}
          title={inline.title}
        />
      </Suspense>,
    );
  }
  endRun();
  return drawn;
}

/**
 * Draws blocks in order, with no wrapper element. `tight` is passed to each
 * block, see `drawBlock`.
 */
function drawBlocks(
  blocks: ReadonlyArray<MarkdownBlock>,
  context: DrawContext,
  tight: boolean,
): JSX.Element[] {
  return blocks.map((block, index) => drawBlock(block, context, tight, index));
}

/**
 * An error boundary that shows the raw text when the markdown fails to render.
 *
 * Deeply nested markdown, such as a few thousand `>` in a row, overflows the
 * stack inside the parser, and the error is thrown while React renders.
 * Without this boundary, the router's failure screen would replace the whole
 * screen. The message is kept, so the screen would fail again on every
 * visit. Showing the raw text keeps the message readable and the rest of the
 * screen intact.
 */
class PlainTextOnError extends Component<
  { readonly text: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true };
  }

  // A new text gets a new try: a message that failed while half written can
  // parse once more of it has arrived.
  override componentDidUpdate(previous: { readonly text: string }): void {
    if (previous.text !== this.props.text && this.state.failed) {
      this.setState({ failed: false });
    }
  }

  override render(): ReactNode {
    return this.state.failed ? (
      <p className="markdown-failed">{this.props.text}</p>
    ) : (
      this.props.children
    );
  }
}

/**
 * Parses `text` and draws the tree: the blocks, then the footnotes they
 * reference.
 *
 * This is a component of its own so the error boundary above it catches a
 * parser that throws on deeply nested text, and React overflowing its stack
 * while drawing a very deep tree.
 */
function MarkdownTree({
  text,
  breaks,
  inlineImages,
  relativeLinksAsText,
  embeddedHtml,
  skillNames,
  skillsByName,
}: {
  readonly text: string;
  readonly breaks: boolean;
  readonly inlineImages: boolean;
  readonly relativeLinksAsText: boolean;
  readonly embeddedHtml: boolean;
  readonly skillNames: ReadonlySet<string> | undefined;
  readonly skillsByName: ReadonlyMap<string, SessionSkill> | undefined;
}): JSX.Element {
  // React's ids hold characters that are not valid in a link's `#fragment`.
  const idPrefix = `${useId().replace(/[^A-Za-z0-9_-]/g, "")}-`;
  const context = { idPrefix, inlineImages, relativeLinksAsText, skillsByName };
  const { blocks, footnotes } = parseMarkdown(text, {
    breaks,
    embeddedHtml,
    ...(skillNames === undefined ? {} : { skillNames }),
  });
  return (
    <>
      {drawBlocks(blocks, context, false)}
      {footnotes.length > 0 && (
        <section aria-label="Footnotes">
          <ol>
            {footnotes.map(({ number, children }) => (
              <li key={number} id={`${idPrefix}fn-${number}`}>
                {drawBlocks(children, context, false)}
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}

/**
 * Renders `text` as markdown, returning its blocks with no wrapper element.
 *
 * The caller's element is the blocks' direct parent, so the paragraph the
 * agent is writing can sit beside them as a sibling, and the container's
 * rules (`.msg-body p`) reach them.
 *
 * Parsing is the expensive part of drawing a message, so the component is
 * `memo`: a block that draws again with the same text does not parse again.
 */
export const Markdown = memo(function Markdown({
  text,
  breaks: breaksProp,
  inlineImages: inlineImagesProp,
  relativeLinksAsText: relativeLinksAsTextProp,
  embeddedHtml: embeddedHtmlProp,
  skillNames,
  skillsByName,
}: {
  readonly text: string;
  /**
   * Renders a single newline as a line break. A newline in the user's message
   * is deliberate, and CommonMark would join the two lines with a space. An
   * agent's text keeps CommonMark's rule, because that is what the agent
   * meant.
   */
  readonly breaks?: boolean;
  /** Shows https images inline rather than as links, as an open signal's blocks do. */
  readonly inlineImages?: boolean;
  /**
   * Draws a link or an image to a relative address, such as `reference.md`,
   * as its text, with no link. A skill's `SKILL.md` links the skill's other
   * files this way, and its page cannot open them.
   */
  readonly relativeLinksAsText?: boolean;
  /**
   * Reads an allowlist of HTML tags into the elements they stand for. Pass
   * `false` for text the user typed, which shows every tag as written.
   */
  readonly embeddedHtml?: boolean;
  /**
   * The names of the skills a `$name` in `text` is drawn as a chip for, as
   * `parseMarkdown` takes them. Without it, `$name` stays text. Only a user's
   * message passes it, with the skills the runner translated.
   */
  readonly skillNames?: ReadonlySet<string>;
  /** The session's skills by name, for the hover card of each chip. Needs `skillNames`. */
  readonly skillsByName?: ReadonlyMap<string, SessionSkill>;
}): JSX.Element {
  const breaks = breaksProp ?? false;
  const inlineImages = inlineImagesProp ?? false;
  const relativeLinksAsText = relativeLinksAsTextProp ?? false;
  const embeddedHtml = embeddedHtmlProp ?? true;
  return (
    <PlainTextOnError text={text}>
      <MarkdownTree
        text={text}
        breaks={breaks}
        inlineImages={inlineImages}
        relativeLinksAsText={relativeLinksAsText}
        embeddedHtml={embeddedHtml}
        skillNames={skillNames}
        skillsByName={skillsByName}
      />
    </PlainTextOnError>
  );
});
