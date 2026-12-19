/**
 * The stage the office is drawn on: the WebGL renderer, the scene,
 * the camera, the light of the time of day, and a render loop that draws only
 * while something moves.
 *
 * The loop follows the desktop's performance rules:
 *
 * - nothing draws unless a frame listener asks for one (something moves) or
 *   `requestRender` is called (the theme or the camera changed);
 * - ambient life (colleagues walking, typing, breathing) draws at most 30
 *   frames a second; a moving camera draws at most 60, so a glide or a drag
 *   stays smooth, and drops back to 30 when the camera rests;
 * - nothing draws while the window is hidden or minimized: the browser stops
 *   calling `requestAnimationFrame` then, and the stage cancels its request.
 *
 * With the still building declared (`setBuilding`), the sun's shadows are
 * drawn once and redrawn only when the building changes, not every frame.
 */
import {
  Box3,
  DirectionalLight,
  HalfFloatType,
  HemisphereLight,
  NeutralToneMapping,
  PCFShadowMap,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  type Matrix4,
  type Mesh,
  type Object3D,
  type Texture,
} from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { isDarkTheme, readColor, readToken, refreshPalette, writeOklch } from "./palette";
import { StillBuilding } from "./still-building";

/** The most device pixels drawn per CSS pixel: sharp on a Retina display, and no more. */
const MAX_PIXEL_RATIO = 2;

/**
 * The side of the sun's shadow map, in texels. The shadows are drawn once
 * and redrawn only when the building changes (`setBuilding`), so a large map
 * costs GPU memory, not frame time.
 */
const SHADOW_MAP_SIZE = 4096;

/**
 * Returns the lookup table three.js gives every lit material it draws with
 * `renderer`, found in the uniforms of the first such material in `scene`.
 * Returns null when no material in `scene` has been drawn with one.
 *
 * three.js 0.186 builds this table (its "DFG LUT", for physically based
 * light) once, keeps it in a module-level variable that it does not export,
 * and never disposes it. Reading it back from a drawn material is the only
 * way to reach it.
 */
function findLightingLookupTable(renderer: WebGLRenderer, scene: Scene): Texture | null {
  let found: Texture | null = null;
  scene.traverse((object) => {
    if (found !== null || !(object as Mesh).isMesh) return;
    const material = (object as Mesh).material;
    for (const each of Array.isArray(material) ? material : [material]) {
      if (!renderer.properties.has(each)) continue;
      const drawn = renderer.properties.get(each) as {
        uniforms?: { dfgLUT?: { value: Texture | null } };
      };
      found ??= drawn.uniforms?.dfgLUT?.value ?? null;
    }
  });
  return found;
}

/** The light the office is drawn in, which follows the theme: morning in a light theme, evening in a dark one. */
type TimeOfDay = "morning" | "evening";

/** What a frame listener is told about the frame being drawn. */
export interface Frame {
  /** Seconds since the previous drawn frame, at most 1/20 s. */
  readonly dt: number;
  /** Seconds since the stage started. */
  readonly time: number;
}

/**
 * A listener called before each drawn frame. It returns true while it still
 * moves something and wants the next frame drawn too.
 */
type FrameListener = (frame: Frame) => boolean;

/** The light settings of one time of day. */
interface Light {
  /** The sun's direction: azimuth from north, clockwise, and elevation, both in degrees. */
  readonly azimuth: number;
  readonly elevation: number;
  readonly sunIntensity: number;
  /** The sun's colour, as an OKLCH lightness, chroma and hue. */
  readonly sun: readonly [number, number, number];
  readonly skyIntensity: number;
  readonly environment: number;
}

const LIGHTS: Readonly<Record<TimeOfDay, Light>> = {
  morning: {
    azimuth: 60,
    elevation: 24,
    sunIntensity: 2.6,
    sun: [0.95, 0.06, 75],
    skyIntensity: 1.05,
    environment: 0.32,
  },
  evening: {
    azimuth: 285,
    elevation: 16,
    sunIntensity: 1.9,
    sun: [0.86, 0.11, 58],
    skyIntensity: 0.85,
    environment: 0.3,
  },
};

/** The most frames a second ambient life draws: colleagues walking, typing and breathing. */
const AMBIENT_FRAME_RATE = 30;
/** The most frames a second a moving camera draws, so a glide or a drag stays smooth. */
const CAMERA_FRAME_RATE = 60;
/**
 * How early a frame may come and still be drawn, in ms. Animation frames come
 * on the display's beat: a 30 frames a second cap on a 120 Hz display draws on
 * every fourth beat, and without this slack a beat that comes a little early
 * would push the frame to the fifth.
 */
const FRAME_SLACK_MS = 4;

/**
 * Decides whether an animation frame that comes at `now` is drawn, at a cap
 * of `rate` frames a second. Returns the frame's slot when it is drawn, and
 * null when it is not due yet. `lastSlot` is the slot of the last frame
 * drawn, or -Infinity before the first. Times are in ms, by the animation
 * frame clock.
 *
 * Slots are `1000 / rate` ms apart. A frame is drawn up to `FRAME_SLACK_MS`
 * before its slot, because the display's beats rarely line up with the
 * slots. The frame then takes the slot it came early for, not `now`, so the
 * early frames do not add up: whatever the display's refresh rate, no more
 * than `rate` frames are drawn in a second. A frame that comes late takes
 * `now` as its slot, so after a pause the frames do not catch up in a burst.
 */
export function decideFrameSlot(lastSlot: number, now: number, rate: number): number | null {
  const interval = 1000 / rate;
  if (now < lastSlot + interval - FRAME_SLACK_MS) return null;
  return Math.max(lastSlot + interval, now);
}

/** How often `loseContextWhenIdle` checks whether the GPU has finished, in ms. */
const GPU_IDLE_CHECK_MS = 50;
/** How long after closing `loseContextWhenIdle` stops waiting for the GPU, in ms. */
const GPU_IDLE_TIMEOUT_MS = 2_000;

/**
 * Loses the WebGL context `gl` once the GPU process has finished the work the
 * page sent it, so the browser frees the context and its GPU memory.
 *
 * Losing a context makes the page wait until the GPU process has drawn every
 * frame still queued for it and thrown the context away. Done at once, as the
 * Office closes, that wait blocks the main thread in the task that draws the
 * next screen: 89 to 221 ms with a software renderer. So this function puts a
 * fence after the queued work and checks every `GPU_IDLE_CHECK_MS` ms whether
 * the GPU has reached it, without waiting. Once it has, losing the context
 * takes a few ms.
 *
 * The context is lost at once, with no check, when the window is hidden
 * (nothing on screen can freeze) or when no fence can be made. If the fence
 * has not signalled, it is lost at the first check that runs at or after
 * `GPU_IDLE_TIMEOUT_MS`, measured on the monotonic `performance.now()`, so a
 * check the browser delivers late never adds further waits. When that check
 * runs still depends on when the browser delivers the timer. The context is
 * never lost when it is lost already. The checks hold only the context, not
 * the stage.
 */
export function loseContextWhenIdle(gl: WebGL2RenderingContext): void {
  const extension = gl.getExtension("WEBGL_lose_context");
  if (extension === null || gl.isContextLost()) return;
  const fence = document.hidden ? null : gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (fence === null) {
    extension.loseContext();
    return;
  }
  // Sends the fence now: an unsent fence would never signal.
  gl.flush();
  const deadline = performance.now() + GPU_IDLE_TIMEOUT_MS;
  const check = (): void => {
    if (gl.isContextLost()) return;
    const idle = gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED;
    if (!idle && !document.hidden && performance.now() < deadline) {
      setTimeout(check, GPU_IDLE_CHECK_MS);
      return;
    }
    gl.deleteSync(fence);
    extension.loseContext();
  };
  setTimeout(check, GPU_IDLE_CHECK_MS);
}

/** The stage: one WebGL canvas filling `container`. */
export class Stage {
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(28, 1, 0.5, 400);
  readonly sun = new DirectionalLight();
  readonly sky = new HemisphereLight();

  private readonly composer: EffectComposer;
  /** When the last frame was drawn, or null while the loop is stopped. */
  private lastFrameAt: number | null = null;
  /** Seconds of animation so far. It does not advance while the loop is stopped. */
  private elapsed = 0;
  private readonly listeners = new Set<FrameListener>();
  private readonly resizeObserver: ResizeObserver;
  private readonly environmentTexture: Texture;
  private readonly bounds = new Box3(new Vector3(-10, 0, -10), new Vector3(10, 4, 10));
  private frameRequest = 0;
  /** The slot of the last frame drawn (see `decideFrameSlot`), or -Infinity before the first. */
  private lastFrameSlot = -Infinity;
  /**
   * True when the next frame should come at the camera's rate rather than
   * ambient life's: the camera moved in the last frame, or `requestRender`
   * asked for a frame from outside the loop, such as a pointer or a key.
   */
  private urgent = true;
  /** True while a frame is being drawn, so a listener asking for a frame does not make it urgent. */
  private drawing = false;
  /** The camera's view and projection at the last drawn frame, to tell whether it moved since. */
  private readonly drawnCamera = { world: new Float64Array(16), projection: new Float64Array(16) };
  /** The still building, once `setBuilding` declares it; null draws the shadows every frame. */
  private building: StillBuilding | null = null;
  /** three.js's lookup table for lit materials, once a frame has drawn one (see `dispose`). */
  private lightingLookupTable: Texture | null = null;
  /**
   * True once `dispose` has run. A promise started while the office was open,
   * such as the fonts loading, can still ask for a frame after it closed.
   */
  private disposed = false;

  private readonly container: HTMLElement;

  constructor(container: HTMLElement) {
    this.container = container;
    // No power preference: on a Mac with two GPUs, asking for high performance
    // would wake the discrete GPU for an office that mostly holds still.
    this.renderer = new WebGLRenderer({ antialias: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = NeutralToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.domElement.className = "office-canvas";
    container.append(this.renderer.domElement);

    const pmrem = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.environmentTexture = pmrem.fromScene(room, 0.04).texture;
    room.dispose();
    pmrem.dispose();
    this.scene.environment = this.environmentTexture;

    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.025;
    this.sun.shadow.radius = 3;
    this.sun.shadow.blurSamples = 12;
    this.scene.add(this.sun, this.sun.target, this.sky);

    // The canvas has no antialiasing of its own: the composer draws the scene
    // into this multisampled target, which smooths the edges, and the output
    // pass tone-maps the result onto the canvas.
    const target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(this.renderer, target);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const output = new OutputPass();
    // The output pass draws onto the canvas, so the composer need not swap its
    // two targets after it: the scene then always draws into the same one, and
    // the other is never allocated on the GPU.
    output.needsSwap = false;
    this.composer.addPass(output);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.applyTheme();
    this.resize();
  }

  /**
   * Calls `listener` before each drawn frame, and draws the next frame too
   * while it returns true. Returns the function that removes it.
   */
  onFrame(listener: FrameListener): () => void {
    this.listeners.add(listener);
    this.requestRender();
    return () => this.listeners.delete(listener);
  }

  /**
   * Draws one more frame soon, unless the window is hidden. Called from
   * outside the loop (a pointer, a key, a change of theme), the frame comes
   * at the camera's rate, so the office answers input at once.
   */
  requestRender(): void {
    if (!this.drawing) this.urgent = true;
    this.scheduleFrame();
  }

  /**
   * Declares the still building: the part of the scene that holds still, such
   * as the walls and the furniture, but not the colleagues. The sun's shadows
   * are then drawn only when the building changes, so nothing outside the
   * building may cast a shadow: it would stay where it was when the shadows
   * were last drawn. Pass null to draw the shadows every frame again.
   */
  setBuilding(root: Object3D | null): void {
    this.building = root === null ? null : new StillBuilding(root);
    this.renderer.shadowMap.autoUpdate = root === null;
    this.redrawShadows();
  }

  /** Returns the time of day the stage draws now: morning in a light theme, evening in a dark one. */
  resolveTimeOfDay(): TimeOfDay {
    return isDarkTheme() ? "evening" : "morning";
  }

  /**
   * Sets the box the sun's shadow must cover: the whole office. A tighter
   * box gives sharper shadows.
   */
  setShadowBounds(bounds: Box3): void {
    this.bounds.copy(bounds);
    this.applyTheme();
  }

  /** Repaints every material and relights the scene from the current theme. */
  applyTheme(): void {
    refreshPalette();
    const light = LIGHTS[this.resolveTimeOfDay()];
    const background = readColor("surface");
    this.scene.background = background;
    // The sky light takes its hue from the theme but not its lightness: a
    // dark theme paints its rooms dark already, and a dark light on top would
    // draw them nearly black. How bright the sky is comes from the time of day.
    const sunToken = readToken("room-sun");
    writeOklch(this.sky.color, { l: 0.96, c: Math.min(sunToken.c, 0.05), h: sunToken.h });
    const floorToken = readToken("room-floor");
    writeOklch(this.sky.groundColor, { l: 0.62, c: floorToken.c, h: floorToken.h });
    this.sky.intensity = light.skyIntensity;
    this.scene.environmentIntensity = light.environment;
    const [l, c, h] = light.sun;
    writeOklch(this.sun.color, { l, c, h });
    this.sun.intensity = light.sunIntensity;
    this.placeSun(light);
    this.requestRender();
  }

  /**
   * Stops drawing and frees everything the stage holds on the GPU: the
   * composer's targets and passes, the shadow map, the environment, and the
   * WebGL context itself, so the app is back to idle once the office closes.
   */
  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    this.listeners.clear();
    this.building = null;
    this.resizeObserver.disconnect();
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    for (const pass of this.composer.passes) pass.dispose();
    this.composer.dispose();
    this.sun.shadow.dispose();
    this.environmentTexture.dispose();
    // three.js keeps its lookup table for lit materials for good and shares
    // it between renderers. Each renderer that drew with it added a dispose
    // listener to it, and the listener holds the renderer, so without this
    // the closed office's renderer, canvas and WebGL context would stay in
    // memory. Disposing the table removes those listeners; the next office's
    // renderer uploads it again.
    this.lightingLookupTable?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    // dispose() frees what three.js allocated, but the browser keeps the
    // context, and its GPU process keeps working for it, until it is lost.
    loseContextWhenIdle(this.renderer.getContext() as WebGL2RenderingContext);
  }

  /** Points the sun along a time of day's direction and fits its shadow to the office. */
  private placeSun(light: Light): void {
    const center = this.bounds.getCenter(new Vector3());
    const radius = this.bounds.getSize(new Vector3()).length() / 2;
    const azimuth = (light.azimuth * Math.PI) / 180;
    const elevation = (light.elevation * Math.PI) / 180;
    // North is -z, east is +x.
    const direction = new Vector3(
      Math.sin(azimuth) * Math.cos(elevation),
      Math.sin(elevation),
      -Math.cos(azimuth) * Math.cos(elevation),
    );
    this.sun.position.copy(center).addScaledVector(direction, radius * 2);
    this.sun.target.position.copy(center);
    const shadow = this.sun.shadow.camera;
    shadow.left = -radius;
    shadow.right = radius;
    shadow.top = radius;
    shadow.bottom = -radius;
    shadow.near = radius * 0.5;
    shadow.far = radius * 3.5;
    shadow.updateProjectionMatrix();
    this.redrawShadows();
  }

  /** Draws the sun's shadows again with the next frame. */
  private redrawShadows(): void {
    this.renderer.shadowMap.needsUpdate = true;
    this.requestRender();
  }

  private resize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(width, height);
    this.requestRender();
  }

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
      this.lastFrameAt = null;
    } else {
      this.requestRender();
    }
  };

  /**
   * Asks for an animation frame, unless one is already on its way, the
   * window is hidden, or the stage has been disposed.
   */
  private scheduleFrame(): void {
    if (this.frameRequest !== 0 || document.hidden || this.disposed) return;
    this.frameRequest = requestAnimationFrame(this.onAnimationFrame);
  }

  /**
   * Draws a frame when one is due at the rate the office runs at now, and
   * otherwise waits for the next beat. Waiting on animation frames rather
   * than a timer keeps the frames evenly spaced, and the browser stops them
   * by itself while the window is hidden.
   */
  private readonly onAnimationFrame = (now: number): void => {
    this.frameRequest = 0;
    const rate = this.urgent ? CAMERA_FRAME_RATE : AMBIENT_FRAME_RATE;
    const slot = decideFrameSlot(this.lastFrameSlot, now, rate);
    if (slot === null) {
      this.scheduleFrame();
      return;
    }
    this.lastFrameSlot = slot;
    this.drawFrame();
  };

  /** Records the camera's view and projection. Returns true when either differs from the last frame's. */
  private recordCamera(): boolean {
    const record = (matrix: Matrix4, into: Float64Array): boolean => {
      let changed = false;
      for (let index = 0; index < 16; index++) {
        if (into[index] !== matrix.elements[index]) {
          into[index] = matrix.elements[index]!;
          changed = true;
        }
      }
      return changed;
    };
    const moved = record(this.camera.matrixWorld, this.drawnCamera.world);
    return record(this.camera.projectionMatrix, this.drawnCamera.projection) || moved;
  }

  private drawFrame(): void {
    const started = performance.now();
    // The first frame after a pause advances by one 60 Hz frame, not by the whole pause.
    const dt =
      this.lastFrameAt === null ? 1 / 60 : Math.min((started - this.lastFrameAt) / 1000, 1 / 20);
    this.lastFrameAt = started;
    this.elapsed += dt;
    const frame: Frame = { dt, time: this.elapsed };
    this.urgent = false;
    this.drawing = true;
    let again = false;
    for (const listener of this.listeners) again = listener(frame) || again;
    this.drawing = false;
    if (this.building?.detectChange() === true) this.renderer.shadowMap.needsUpdate = true;
    this.camera.updateMatrixWorld();
    // A camera that moved in this frame will likely move in the next one too.
    if (this.recordCamera()) this.urgent = true;
    this.composer.render(dt);
    this.lightingLookupTable ??= findLightingLookupTable(this.renderer, this.scene);
    if (again || this.urgent) {
      this.scheduleFrame();
    } else {
      this.lastFrameAt = null;
    }
  }
}
