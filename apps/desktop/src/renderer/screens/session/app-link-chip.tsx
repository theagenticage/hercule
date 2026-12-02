/**
 * Renders an internal `hercule://` link chip in Markdown prose.
 *
 * When rendered inside the desktop shell for a routable kind, the chip is a
 * `<button type="button">` that navigates in-app. Outside the shell or for a
 * kind with no detail page yet (such as `project`), it renders as a `<span>`.
 * Never renders `<a href="hercule://...">`.
 */
import { createElement, type JSX, type ReactNode } from "react";
import type { AppLinkKind } from "@hercule/client-core";
import { isDesktopRoutableAppLink, useOpenAppLink } from "../app-link-navigation";
import { buildAppLinkChipSpec } from "./app-link-chip-markup";
import type { SkillChipSpec } from "./skill-chip-markup";

const convertAttributeToProp = (attribute: string): string => {
  if (attribute === "class") return "className";
  if (attribute.startsWith("data-") || attribute.startsWith("aria-")) return attribute;
  return attribute.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
};

const renderSpec = (spec: SkillChipSpec, rootProps: object = {}): ReactNode => {
  if (typeof spec === "string") return spec;
  const [tag, attributes, ...children] = spec;
  const props: Record<string, string> = {};
  for (const [attribute, value] of Object.entries(attributes)) {
    props[convertAttributeToProp(attribute)] = value;
  }
  return createElement(
    tag.slice(tag.indexOf(" ") + 1),
    { ...props, ...rootProps },
    ...children.map((child) => renderSpec(child)),
  );
};

/** Renders an internal link chip in a rendered message. */
export function AppLinkChip({
  kind,
  target,
  label,
}: {
  readonly kind: AppLinkKind;
  readonly target: string;
  readonly label: string | undefined;
}): JSX.Element {
  const openAppLink = useOpenAppLink();
  const interactive = openAppLink !== undefined && isDesktopRoutableAppLink(kind);
  return (
    <>
      {renderSpec(
        buildAppLinkChipSpec(kind, target, label, { placement: "message", interactive }),
        {
          ...(interactive
            ? {
                onClick: () => {
                  openAppLink({ kind, target });
                },
              }
            : {}),
        },
      )}
    </>
  );
}
