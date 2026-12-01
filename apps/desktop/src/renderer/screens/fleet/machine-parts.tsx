import type { JSX, ReactNode } from "react";
import type {
  GaugeLevel,
  MachineGauge,
  MachineNeed,
  MachineStatus,
} from "@hercule/client-core/fleet";
import { AttentionDot } from "../attention-dot";
import "./machine-parts.css";

/** The text of the dot after the name of a machine that has a Runner Problem, as its tooltip and its accessible name. */
const MACHINE_ATTENTION = "This machine needs attention. Its page says why.";

/**
 * Renders the dot before a machine's status: green while it is online, a red
 * ring while it is offline or unreachable, a grey ring while it takes no new
 * sessions. The dot is decoration, hidden from assistive technology, because
 * the status's words are drawn beside it.
 */
export function StatusDot({ status }: { readonly status: MachineStatus }): JSX.Element {
  return <i className={`fleet-dot fleet-dot--${status.tone}`} aria-hidden="true" />;
}

/**
 * Renders a bar that is `share` full, from 0 to 1, in the colour of `level`.
 * A `share` of `null` draws it empty, for a gauge whose total is not known. The
 * percentage is drawn beside it, so the bar is hidden from assistive
 * technology.
 */
export function Meter({
  share,
  level,
}: {
  readonly share: number | null;
  readonly level: GaugeLevel;
}): JSX.Element {
  return (
    <span className={`fleet-meter fleet-meter--${level}`} aria-hidden="true">
      <i style={{ width: `${(share ?? 0) * 100}%` }} />
    </span>
  );
}

/**
 * Renders a gauge's big number with its unit in small after it. A unit of ""
 * draws no unit, as for a gauge with nothing reported.
 */
export function GaugeValue({
  gauge,
}: {
  readonly gauge: Pick<MachineGauge, "value" | "unit">;
}): JSX.Element {
  return (
    <b>
      {gauge.value}
      {gauge.unit === "" ? null : <small>{gauge.unit}</small>}
    </b>
  );
}

/**
 * Renders the line that says what a machine needs from the user, with the
 * button that fixes it, as siblings for the parent to lay out. Renders nothing
 * when the machine needs nothing.
 *
 * - A waiting need has `allow`, the button that raises the session cap, which
 *   the caller builds because it owns what pressing it does.
 * - A disk below its limit, 85% full or more, or forecast to reach its limit,
 *   has `cleanUp`, the Clean up… button, which the caller builds because it
 *   owns the cleanup dialog.
 * - An offline or unreachable machine has no button.
 */
export function NeedLine({
  need,
  allow,
  cleanUp,
}: {
  readonly need: MachineNeed | undefined;
  readonly allow: ReactNode;
  readonly cleanUp: ReactNode;
}): JSX.Element | null {
  if (need === undefined) return null;
  const hasCleanUp =
    need.kind === "disk-below-limit" ||
    need.kind === "disk-nearly-full" ||
    need.kind === "disk-reaches-limit";
  return (
    <>
      <span className={`fleet-attn is-${need.hue}`} title={need.line}>
        {need.line}
      </span>
      {need.kind === "waiting" && allow}
      {hasCleanUp && cleanUp}
    </>
  );
}

/**
 * Renders the quiet line of a machine's software updates, such as "2 updates",
 * under its need line, or at the need line's place when there is no need.
 * Renders nothing for `undefined`. It is always muted and never in a hue,
 * because an update is not something that needs the user.
 */
export function UpdatesLine({ text }: { readonly text: string | undefined }): JSX.Element | null {
  return text === undefined ? null : <span className="fleet-updates">{text}</span>;
}

/**
 * Renders the machine's name as the one button that opens the machine's page.
 * Its `::after` covers the whole card or row (the nearest positioned
 * ancestor), so pressing anywhere on it opens the page while the name stays
 * the only thing a keyboard or a screen reader meets. The Allow and Clean up
 * buttons sit above that cover.
 *
 * A machine with a Runner Problem (`hasProblem`) has the red dot after its
 * name, inside the button: it is one more thing the button's cover presses,
 * and the button is the same element with or without it, so a keyboard focus
 * on it survives the problem appearing or going away. The dot sits above the
 * cover so its tooltip shows, and a press on it bubbles to the button. The
 * button's accessible name then ends in the dot's label. A machine without a
 * problem has the bare name and nothing else in the button, so its name is
 * laid out as before.
 */
export function OpenMachine({
  runnerId,
  name,
  hasProblem,
  onOpen,
}: {
  readonly runnerId: string;
  readonly name: string;
  readonly hasProblem: boolean;
  readonly onOpen: (runnerId: string) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      className={hasProblem ? "fleet-open fleet-open--flagged" : "fleet-open"}
      onClick={() => onOpen(runnerId)}
    >
      <span>{name}</span>
      {hasProblem && <AttentionDot label={MACHINE_ATTENTION} />}
    </button>
  );
}
