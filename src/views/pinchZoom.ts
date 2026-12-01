// Pinch-to-zoom and two-finger pan for the exploration stage. A mouse has a
// wheel and a tablet has two fingers, so both drive the same view state: a
// zoom factor and a pixel offset from the stage centre, which the caller puts
// on the stage's CSS transform.
//
// Two fingers never mean "explore": the first finger of a pinch must not toggle
// a door, so `onStart` lets the caller cancel whatever the single-finger path
// had begun.

import { trackPointerDrag } from "./pointerDrag";

export interface StageView {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

export const IDENTITY_VIEW: StageView = { zoom: 1, offsetX: 0, offsetY: 0 };
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 6;

// Past the stage edge there is nothing to look at, so the offset is capped at
// the overhang the zoom creates. At zoom 1 that is 0 and the map re-centres.
export function clampView(view: StageView, width: number, height: number): StageView {
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom));
  const maxX = ((zoom - 1) * width) / 2;
  const maxY = ((zoom - 1) * height) / 2;
  return {
    zoom,
    offsetX: Math.min(maxX, Math.max(-maxX, view.offsetX)),
    offsetY: Math.min(maxY, Math.max(-maxY, view.offsetY)),
  };
}

// Keeps the content under the anchor where it is, so the map grows around the
// fingers (or the cursor) instead of around the stage centre. Anchor
// coordinates are pixels from the stage centre.
export function zoomAbout(
  view: StageView,
  nextZoom: number,
  anchorX: number,
  anchorY: number,
  width: number,
  height: number
): StageView {
  const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom));
  const ratio = target / view.zoom;
  return clampView(
    {
      zoom: target,
      offsetX: anchorX - (anchorX - view.offsetX) * ratio,
      offsetY: anchorY - (anchorY - view.offsetY) * ratio,
    },
    width,
    height
  );
}

export function panBy(view: StageView, dx: number, dy: number, width: number, height: number): StageView {
  return clampView({ ...view, offsetX: view.offsetX + dx, offsetY: view.offsetY + dy }, width, height);
}

export interface PinchOptions {
  view: () => StageView;
  apply: (view: StageView) => void;
  // The stage's own box, which the offset clamp is measured against.
  size: () => { width: number; height: number };
  // Fires once per gesture, when the second finger lands.
  onStart?: () => void;
}

interface Baseline {
  distance: number;
  midX: number;
  midY: number;
  view: StageView;
}

export function trackPinch(el: HTMLElement, opts: PinchOptions): () => void {
  const points = new Map<number, { x: number; y: number }>();
  let baseline: Baseline | null = null;

  const centre = () => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };

  // Relative to the stage centre, which is what the offset is measured from.
  const spread = () => {
    const [a, b] = [...points.values()];
    const c = centre();
    return {
      distance: Math.hypot(a.x - b.x, a.y - b.y),
      midX: (a.x + b.x) / 2 - c.x,
      midY: (a.y + b.y) / 2 - c.y,
    };
  };

  const down = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.size !== 2) return;
    baseline = { ...spread(), view: opts.view() };
    opts.onStart?.();
  };

  const move = (e: PointerEvent) => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!baseline || points.size !== 2) return;
    e.preventDefault();
    const now = spread();
    if (!(baseline.distance > 0)) return;
    const { width, height } = opts.size();
    const zoomed = zoomAbout(
      baseline.view,
      (baseline.view.zoom * now.distance) / baseline.distance,
      baseline.midX,
      baseline.midY,
      width,
      height
    );
    opts.apply(panBy(zoomed, now.midX - baseline.midX, now.midY - baseline.midY, width, height));
  };

  // A third finger, or one lifted, invalidates the baseline: the next pair
  // starts its own gesture rather than jumping by the difference.
  const up = (e: PointerEvent) => {
    if (!points.delete(e.pointerId)) return;
    if (points.size < 2) baseline = null;
  };

  el.addEventListener("pointerdown", down);
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
  return () => {
    el.removeEventListener("pointerdown", down);
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
  };
}

// A trackpad pinch and a ctrl-wheel arrive the same way, so the desktop keeps
// the gesture it already understands. A plain wheel is left alone — the modal
// has scrollable windows over the stage.
export function trackWheelZoom(el: HTMLElement, opts: Omit<PinchOptions, "onStart">): () => void {
  const wheel = (e: WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const view = opts.view();
    const { width, height } = opts.size();
    const factor = Math.exp(-e.deltaY / 300);
    opts.apply(
      zoomAbout(
        view,
        view.zoom * factor,
        e.clientX - (r.left + r.width / 2),
        e.clientY - (r.top + r.height / 2),
        width,
        height
      )
    );
  };
  el.addEventListener("wheel", wheel, { passive: false });
  return () => el.removeEventListener("wheel", wheel);
}

// A mouse has no second finger, so the zoomed stage pans on a middle-button
// drag, or a plain drag while Space is held, as image editors do. The press is
// taken in the capture phase and kept from the tool beneath, so a pan never
// paints or places anything. Space is claimed only while the cursor is over
// the stage, so it still types and presses buttons everywhere else.
export function trackMousePan(el: HTMLElement, opts: Omit<PinchOptions, "onStart">): () => void {
  let hovered = false;
  let spaceHeld = false;
  let stopDrag: (() => void) | null = null;
  const typing = (target: EventTarget | null) =>
    target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable);
  const holdSpace = (held: boolean) => {
    spaceHeld = held;
    el.classList.toggle("dm-stage-pan", held);
  };
  const keyDown = (e: KeyboardEvent) => {
    if (e.code !== "Space" || !hovered || typing(e.target)) return;
    e.preventDefault();
    holdSpace(true);
  };
  // Released over a focused button, Space would click it after the pan.
  const keyUp = (e: KeyboardEvent) => {
    if (e.code !== "Space" || !spaceHeld) return;
    e.preventDefault();
    holdSpace(false);
  };
  const blur = () => holdSpace(false);
  const move = (e: PointerEvent) => {
    if (e.pointerType === "mouse") hovered = true;
  };
  const leave = (e: PointerEvent) => {
    if (e.pointerType === "mouse") hovered = false;
  };
  const down = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    if (e.button !== 1 && !(e.button === 0 && spaceHeld)) return;
    e.preventDefault();
    e.stopPropagation();
    stopDrag?.();
    let lastX = e.clientX;
    let lastY = e.clientY;
    el.classList.add("dm-stage-panning");
    stopDrag = trackPointerDrag(e, {
      onMove: (m) => {
        const { width, height } = opts.size();
        opts.apply(panBy(opts.view(), m.clientX - lastX, m.clientY - lastY, width, height));
        lastX = m.clientX;
        lastY = m.clientY;
      },
      onRelease: () => {
        el.classList.remove("dm-stage-panning");
        stopDrag = null;
      },
    });
  };
  el.addEventListener("pointerdown", down, true);
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerleave", leave);
  document.addEventListener("keydown", keyDown);
  document.addEventListener("keyup", keyUp);
  window.addEventListener("blur", blur);
  return () => {
    stopDrag?.();
    holdSpace(false);
    el.removeEventListener("pointerdown", down, true);
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerleave", leave);
    document.removeEventListener("keydown", keyDown);
    document.removeEventListener("keyup", keyUp);
    window.removeEventListener("blur", blur);
  };
}

export interface StageZoomOptions {
  stage: HTMLElement;
  // Reports the zoom and resets it to fit when pressed.
  zoomBtn: HTMLElement;
  size: () => { width: number; height: number };
  view: () => StageView;
  store: (view: StageView) => void;
  // Writes the view onto the stage's own transform. The two stages compose it
  // differently — the exploration stage is centred and rotated — and that is
  // the only part of this wiring that differs between them.
  render: (view: StageView) => void;
  // A second finger took the gesture over, so whatever the first one had
  // started is abandoned rather than committed.
  onGestureStart?: () => void;
}

// The zoom both map stages carry: the two gesture trackers, the button, and
// the one place a new view is written. Stated once so the chrome cannot drift
// between the fog editor and Exploration Mode.
export function attachStageZoom(opts: StageZoomOptions): { apply: () => void; cancel: () => void } {
  const apply = () => {
    const view = opts.view();
    opts.render(view);
    opts.zoomBtn.textContent = `Zoom: ${Math.round(view.zoom * 100)}%`;
    opts.zoomBtn.title =
      view.zoom > 1
        ? "Click to fit the map to the stage. Drag with the middle button, or with Space held, to pan"
        : "Pinch, or ctrl+wheel, to zoom in";
    opts.zoomBtn.toggleClass("dm-fog-active", view.zoom > 1);
  };
  const set = (view: StageView) => {
    opts.store(view);
    apply();
  };
  const toFit = () => {
    if (opts.view().zoom === 1) return;
    set({ ...IDENTITY_VIEW });
  };
  opts.zoomBtn.addEventListener("click", toFit);
  const cancels = [
    trackPinch(opts.stage, {
      view: opts.view,
      apply: set,
      size: opts.size,
      onStart: opts.onGestureStart,
    }),
    trackWheelZoom(opts.stage, { view: opts.view, apply: set, size: opts.size }),
    trackMousePan(opts.stage, { view: opts.view, apply: set, size: opts.size }),
  ];
  return {
    apply,
    cancel: () => {
      opts.zoomBtn.removeEventListener("click", toFit);
      for (const c of cancels) c();
    },
  };
}
