import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { zipSync } from "fflate";
import { installNapiCanvas, pixelAt } from "../../test/canvas/napi-canvas-shim";
import { MapFogModal } from "../views/MapFogModal";
import { fogCanvasSize } from "../map/fog";
import { MapScreenPanel, type ActiveMap } from "../views/MapScreenPanel";
import type { MapWall } from "../map/types";
import { Scope } from "obsidian";

// Map dimensions: 1000×750 natural pixels; fog canvas: 1024×768
const MAP_W = 1000;
const MAP_H = 750;
const { width: FOG_W, height: FOG_H } = fogCanvasSize(MAP_W, MAP_H);
const fogScale = FOG_W / MAP_W;

let uninstall: () => void;

// ---- Obsidian HTMLElement polyfills ----
function polyfillHTMLElement() {
  if (!HTMLElement.prototype.addClass) {
    HTMLElement.prototype.addClass = function (cls: string) { this.classList.add(cls); };
  }
  if (!HTMLElement.prototype.createDiv) {
    (HTMLElement.prototype as unknown as Record<string, unknown>).createDiv = function (this: HTMLElement, arg?: string | { cls?: string; text?: string }) {
      const div = document.createElement("div");
      if (typeof arg === "string") div.className = arg;
      else if (arg) { if (arg.cls) div.className = arg.cls; if (arg.text) div.textContent = arg.text; }
      this.appendChild(div);
      return div;
    };
  }
  if (!HTMLElement.prototype.createEl) {
    (HTMLElement.prototype as unknown as Record<string, unknown>).createEl = function (this: HTMLElement, tag: string, opts?: { text?: string; cls?: string; type?: string }) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text) el.textContent = opts.text;
      if (opts && "type" in opts && opts.type) (el as HTMLInputElement).type = opts.type;
      this.appendChild(el);
      return el;
    };
  }
  if (!HTMLElement.prototype.createSpan) {
    (HTMLElement.prototype as unknown as Record<string, unknown>).createSpan = function (this: HTMLElement, opts?: { text?: string; cls?: string }) {
      const el = document.createElement("span");
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text) el.textContent = opts.text;
      this.appendChild(el);
      return el;
    };
  }
  if (!HTMLElement.prototype.toggleClass) {
    (HTMLElement.prototype as unknown as Record<string, unknown>).toggleClass = function (this: HTMLElement, cls: string, value: boolean) {
      this.classList.toggle(cls, value);
    };
  }
  if (!HTMLElement.prototype.empty) {
    (HTMLElement.prototype as unknown as Record<string, unknown>).empty = function (this: HTMLElement) { this.innerHTML = ""; };
  }
}

// ---- Stubs ----
// The keymap keeps its scopes as a stack, so a test presses a key by running
// the handler of the scope on top.
const scopeStack: Scope[] = [];
const appStub = {
  vault: { adapter: { getResourcePath: () => null as null } },
  keymap: {
    pushScope: (scope: Scope) => scopeStack.push(scope),
    popScope: (scope: Scope) => scopeStack.splice(scopeStack.indexOf(scope), 1),
  },
};
// The modals resolve the map preview through the transport; no media in these tests.
const transportStub = { displayUrl: () => null as null };

function makePanelStub(walls: MapWall[] = []) {
  const commitFogSpy = vi.fn().mockResolvedValue(undefined);
  const commitWallsSpy = vi.fn().mockResolvedValue(undefined);
  const applyGridConfigSpy = vi.fn();
  return {
    commitFog: commitFogSpy,
    commitWalls: commitWallsSpy,
    applyGridConfig: applyGridConfigSpy,
    // The real import path, bound to this stub: it scales onto `activeMap` and
    // reports through the spies above.
    importWalls: MapScreenPanel.prototype.importWalls,
    pickFoundryScene: MapScreenPanel.prototype.pickFoundryScene,
    activeMap: null as ActiveMap | null,
    activeMapTags: [] as string[],
    plugin: { app: appStub, transport: transportStub },
    fogDataUrl: null as string | null,
    walls,
    wallClipboard: [] as MapWall[],
    state: {
      pxPerSquare: 100,
      gridOffsetX: 0,
      gridOffsetY: 0,
    },
  };
}

const mapStub: ActiveMap = {
  url: "/vault/test.png",
  mediaType: "image",
  naturalWidth: MAP_W,
  naturalHeight: MAP_H,
};

// ---- Helpers ----
function openModal(panelStub: ReturnType<typeof makePanelStub>, walls?: MapWall[]): {
  modal: MapFogModal;
  overlay: HTMLCanvasElement;
  stage: HTMLElement;
  contentEl: HTMLElement;
} {
  const modal = new MapFogModal(
    appStub as never,
    { app: appStub, transport: transportStub, settings: { mapFogTvOpacity: 0.9 } } as never,
    panelStub as never,
    mapStub
  );
  modal.onOpen();

  // The overlay is the canvas element inside .dm-fog-stage
  const stage = modal.contentEl.querySelector(".dm-fog-stage") as HTMLElement;
  const overlay = stage.querySelector(".dm-fog-overlay") as HTMLCanvasElement;

  // Stub getBoundingClientRect so toFog maps 1:1 (clientX/Y === fog canvas coords)
  overlay.getBoundingClientRect = () => ({
    left: 0, top: 0,
    width: FOG_W, height: FOG_H,
    right: FOG_W, bottom: FOG_H,
    x: 0, y: 0,
    toJSON: () => ({}),
  });

  return { modal, overlay, stage, contentEl: modal.contentEl };
}

// Find a toolbar button by text content
function findBtn(contentEl: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(contentEl.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === text
  ) as HTMLButtonElement | undefined;
  if (!btn) throw new Error(`Button "${text}" not found`);
  return btn;
}

// Cover All: fill the fog canvas with opaque black
function coverAll(contentEl: HTMLElement) {
  findBtn(contentEl, "Cover All").dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

// Dispatch mouse events on the overlay, mousemove/mouseup on document
// The editor's gestures are pointer events, so a mouse, a finger and a pen
// all drive the same code; these helpers stand in for a cursor, and the
// `pointerType: "touch"` ones below for a finger.
function fireMousedown(overlay: HTMLElement, x: number, y: number, button = 0) {
  overlay.dispatchEvent(
    new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: x, clientY: y, button, bubbles: true })
  );
}

function fireMousemove(x: number, y: number) {
  document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
}

function fireMouseup(x: number, y: number) {
  document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
}

function fireTouch(el: HTMLElement, type: string, pointerId: number, x: number, y: number) {
  el.dispatchEvent(
    new PointerEvent(type, { pointerId, pointerType: "touch", clientX: x, clientY: y, bubbles: true, cancelable: true })
  );
}

function fireContextmenu(overlay: HTMLElement, x: number, y: number) {
  overlay.dispatchEvent(new MouseEvent("contextmenu", { clientX: x, clientY: y, bubbles: true }));
}

// ---- Helper to get the fog canvas (internal) via panel.commitFog capture ----
// Since we can't access private `this.fogCanvas`, we read pixels from the first
// wired canvas inside the stage that matches fog dimensions.
function getFogEl(modal: MapFogModal): HTMLCanvasElement {
  // The fog canvas is created before onOpen; it is the first canvas created
  // by the modal constructor (buildFogCanvas). We capture it via the stage.
  // Since overlay also is a canvas, we need the one that matches FOG_W×FOG_H
  // and is NOT the overlay (overlay is explicitly .dm-fog-overlay).
  // Fallback: capture via commitFog call — commitFog receives `this.fogCanvas.toDataURL()`
  // so the fog canvas IS the shimmed one that produced the data URL.
  // Simplest: after Cover All, the fog canvas is black. We find the canvas that is
  // black at center via pixelAt.
  const allCanvases = Array.from(
    (modal.contentEl.closest("body") ?? document.body).querySelectorAll("canvas")
  ) as HTMLCanvasElement[];
  // The overlay is `.dm-fog-overlay`; the fog canvas is the other wired canvas
  for (const c of allCanvases) {
    if (c.classList.contains("dm-fog-overlay")) continue;
    if (c.width === FOG_W && c.height === FOG_H) return c;
  }
  throw new Error("Fog canvas not found");
}

beforeEach(() => {
  polyfillHTMLElement();
  uninstall = installNapiCanvas();
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstall();
});

// ---- Tests ----

describe("MapFogModal fog tools — pixel assertions", () => {
  it("Brush reveal: drag center produces transparent pixels at stroke, opaque at corner", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);

    // Start fully covered
    coverAll(contentEl);

    // Switch to Reveal mode (already default but be explicit)
    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Brush").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Brush drag across center
    const cx = FOG_W / 2;
    const cy = FOG_H / 2;
    fireMousedown(overlay, cx, cy);
    fireMousemove(cx + 10, cy);
    fireMousemove(cx + 20, cy);
    fireMouseup(cx + 20, cy);

    // commitFog is called on mouseup
    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalledWith(expect.stringMatching(/^data:image\/png;base64,/)));

    const dataUrl = panel.commitFog.mock.calls[panel.commitFog.mock.calls.length - 1][0] as string;
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    const nc = createCanvas(FOG_W, FOG_H);
    const ctx = nc.getContext("2d");
    ctx.drawImage(img, 0, 0);

    // Center stroke should be transparent (revealed)
    const centerPx = ctx.getImageData(cx, cy, 1, 1).data;
    expect(centerPx[3]).toBeLessThan(50);

    // Top-left corner should remain opaque (untouched)
    const cornerPx = ctx.getImageData(2, 2, 1, 1).data;
    expect(cornerPx[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("Cover All then Reveal All clears fog", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);

    coverAll(contentEl);
    expect(panel.commitFog).toHaveBeenCalledTimes(1);
    const afterCover = panel.commitFog.mock.calls[0][0] as string;
    expect(afterCover).toMatch(/^data:image\/png;base64,/);

    panel.commitFog.mockClear();
    findBtn(contentEl, "Reveal All").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(panel.commitFog).toHaveBeenCalledWith(expect.stringMatching(/^data:image\/png;base64,/));

    modal.onClose();
  });

  it("Rect reveal: drag top-left → bottom-right reveals the rect, not the corner", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    coverAll(contentEl);
    panel.commitFog.mockClear();

    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Rectangle").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Drag from (200,200) to (600,500) — a rect in the middle
    fireMousedown(overlay, 200, 200);
    fireMousemove(400, 350);
    fireMouseup(600, 500);

    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalled());
    const dataUrl = panel.commitFog.mock.calls[panel.commitFog.mock.calls.length - 1][0] as string;
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    const nc = createCanvas(FOG_W, FOG_H);
    const ctx = nc.getContext("2d");
    ctx.drawImage(img, 0, 0);

    // Center of the rect (≈400,350) → transparent
    const inside = ctx.getImageData(400, 350, 1, 1).data;
    expect(inside[3]).toBeLessThan(50);

    // Outside the rect → opaque
    const outside = ctx.getImageData(2, 2, 1, 1).data;
    expect(outside[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("Rect reveal: reversed drag (bottom-right → top-left) normalizes correctly", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    coverAll(contentEl);
    panel.commitFog.mockClear();

    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Rectangle").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Reversed: drag from (600,500) to (200,200)
    fireMousedown(overlay, 600, 500);
    fireMousemove(400, 350);
    fireMouseup(200, 200);

    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalled());
    const dataUrl = panel.commitFog.mock.calls[panel.commitFog.mock.calls.length - 1][0] as string;
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    const nc = createCanvas(FOG_W, FOG_H);
    const ctx = nc.getContext("2d");
    ctx.drawImage(img, 0, 0);

    // Center of the rect → transparent (same result as forward drag)
    const inside = ctx.getImageData(400, 350, 1, 1).data;
    expect(inside[3]).toBeLessThan(50);

    // Corner outside → opaque
    const outside = ctx.getImageData(2, 2, 1, 1).data;
    expect(outside[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("Grid cell: click reveals exactly one cell, neighbor remains opaque", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    coverAll(contentEl);
    panel.commitFog.mockClear();

    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Grid cell").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Click in the center of the grid (pxPerSquare=100, fogScale≈1.024)
    // The cell that contains fog coords (512, 400) is gridCellRectAt(500, 391, {pxPerSquare:100, ...})
    // = cell at (0*100, 0*100) in relative terms... actually grid starts at offset 0,0
    // Cell at fog (512, 400): natural coords = (512/fogScale, 400/fogScale) = (500, 391)
    // ix = floor(500/100) = 5, iy = floor(391/100) = 3
    // Cell rect: x=500, y=300, w=100, h=100 in natural coords
    // In fog: x=512, y=307, w=102, h=102
    const clickX = 550; // inside cell ix=5 (natural 537, fog cell x≈512)
    const clickY = 350; // inside cell iy=3 (natural 341, fog cell y≈307)

    fireMousedown(overlay, clickX, clickY);
    fireMouseup(clickX, clickY);

    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalled());
    const dataUrl = panel.commitFog.mock.calls[panel.commitFog.mock.calls.length - 1][0] as string;
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    const nc = createCanvas(FOG_W, FOG_H);
    const ctx = nc.getContext("2d");
    ctx.drawImage(img, 0, 0);

    // Inside the clicked cell → transparent
    const inside = ctx.getImageData(clickX, clickY, 1, 1).data;
    expect(inside[3]).toBeLessThan(50);

    // A point far from the cell → opaque
    const outside = ctx.getImageData(10, 10, 1, 1).data;
    expect(outside[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("Grid rect: diagonal drag reveals a snapped multi-cell block", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    coverAll(contentEl);
    panel.commitFog.mockClear();

    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Grid rect").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Drag from (100,100) to (400,400) in fog coords
    fireMousedown(overlay, 100, 100);
    fireMousemove(250, 250);
    fireMouseup(400, 400);

    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalled());
    const dataUrl = panel.commitFog.mock.calls[panel.commitFog.mock.calls.length - 1][0] as string;
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    const nc = createCanvas(FOG_W, FOG_H);
    const ctx = nc.getContext("2d");
    ctx.drawImage(img, 0, 0);

    // Center of the dragged area → transparent
    const inside = ctx.getImageData(250, 250, 1, 1).data;
    expect(inside[3]).toBeLessThan(50);

    // Far corner → opaque
    const outside = ctx.getImageData(FOG_W - 10, FOG_H - 10, 1, 1).data;
    expect(outside[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("Room reveal: click inside a walled room reveals only that room", async () => {
    // Two rooms side by side, divided by a vertical wall in the middle of the fog
    // Room A: x<512, Room B: x>512 (in fog coords)
    const walls: MapWall[] = [
      // Vertical wall at fog x=512 (natural x=500)
      { x1: 500, y1: 0, x2: 500, y2: MAP_H },
    ];
    const panel = makePanelStub(walls);
    const { modal, overlay, contentEl } = openModal(panel, walls);
    coverAll(contentEl);
    panel.commitFog.mockClear();

    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Room").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Click in Room A center (fog x=256, y=384)
    fireMousedown(overlay, 256, 384);
    fireMouseup(256, 384);

    // Wait for commitFog
    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalled());
    const dataUrl = panel.commitFog.mock.calls[panel.commitFog.mock.calls.length - 1][0] as string;
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    const nc = createCanvas(FOG_W, FOG_H);
    const ctx = nc.getContext("2d");
    ctx.drawImage(img, 0, 0);

    // Room A center → transparent (revealed)
    const roomAPx = ctx.getImageData(200, 384, 1, 1).data;
    expect(roomAPx[3]).toBeLessThan(50);

    // Room B center → opaque (not revealed)
    const roomBPx = ctx.getImageData(800, 384, 1, 1).data;
    expect(roomBPx[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("Room tool: click on wall shows Notice and does not commit", async () => {
    const walls: MapWall[] = [
      { x1: 500, y1: 0, x2: 500, y2: MAP_H },
    ];
    const panel = makePanelStub(walls);
    const { modal, overlay, contentEl } = openModal(panel, walls);
    coverAll(contentEl);
    panel.commitFog.mockClear();

    findBtn(contentEl, "Reveal").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(contentEl, "Room").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Click at fog coord (512, 384) which maps to natural (500, 375) — on the wall
    fireMousedown(overlay, 512, 384);
    fireMouseup(512, 384);

    // commitFog should NOT be called when clicking on a wall
    await new Promise((r) => setTimeout(r, 20));
    expect(panel.commitFog).not.toHaveBeenCalled();

    modal.onClose();
  });

  it("cleanupDrag: closing modal mid-drag removes document listeners", () => {
    const panel = makePanelStub();
    const { modal, overlay } = openModal(panel);
    coverAll(panel.commitFog.mock ? modal.contentEl : modal.contentEl);
    panel.commitFog.mockClear();

    findBtn(modal.contentEl, "Brush").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Start a drag but don't release
    fireMousedown(overlay, FOG_W / 2, FOG_H / 2);

    // Close modal mid-drag
    modal.onClose();

    // Dispatch mousemove on document — commitFog should NOT be called
    fireMousemove(FOG_W / 2 + 50, FOG_H / 2);
    fireMouseup(FOG_W / 2 + 50, FOG_H / 2);

    expect(panel.commitFog).not.toHaveBeenCalled();
  });
});

describe("MapFogModal Walls tab — pixel assertions", () => {
  function switchToWalls(contentEl: HTMLElement) {
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }

  function getOverlayAfterSwitch(modal: MapFogModal): HTMLCanvasElement {
    const stage = modal.contentEl.querySelector(".dm-fog-stage") as HTMLElement;
    const overlay = stage.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H,
      right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    return overlay;
  }

  it("Wall chain: 3 clicks + contextmenu → commitWalls with 2 segments", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    // fogScale ≈ 1.024; natural coords = fog / fogScale
    // Click 1: anchor at fog (102, 102) → natural (99.6, 99.6)
    fireMousedown(overlay, 102, 102);
    // Click 2: segment from (100,100) to (204,102) → natural (199, 99)
    fireMousedown(overlay, 204, 102);
    // Click 3: segment from (204,102) to (306,204) → natural (299, 199)
    fireMousedown(overlay, 306, 204);
    // Right-click: end chain without adding segment
    fireContextmenu(overlay, 306, 204);

    expect(panel.commitWalls).toHaveBeenCalledTimes(2);
    const walls = panel.commitWalls.mock.calls[panel.commitWalls.mock.calls.length - 1][0] as MapWall[];
    expect(walls).toHaveLength(2);

    modal.onClose();
  });

  it("Door tool: creates wall with door:true open:false", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    findBtn(contentEl, "Door").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    fireMousedown(overlay, 100, 100);
    fireMousedown(overlay, 200, 100);
    fireContextmenu(overlay, 200, 100);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls[0].door).toBe(true);
    expect(walls[0].open).toBe(false);

    modal.onClose();
  });

  it("Toggle door: flips open state and original object is not mutated", () => {
    const existingWall: MapWall = { x1: 50, y1: 50, x2: 200, y2: 50, door: true, open: false };
    const panel = makePanelStub([existingWall]);
    const { modal, contentEl } = openModal(panel, [existingWall]);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    findBtn(contentEl, "Toggle door").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Click near the midpoint of the wall (natural x=125, y=50; fog: x=128, y=51)
    // hitRadius = 12/fogScale ≈ 11.7; wall midpoint in natural = (125, 50)
    // Click at fog (128, 51) → natural (125, 50) — midpoint of wall
    fireMousedown(overlay, 128, 51);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls[0].open).toBe(true);
    // Original object must not be mutated
    expect(existingWall.open).toBe(false);

    modal.onClose();
  });

  it("Erase tool: removes the nearest wall segment", () => {
    const wall: MapWall = { x1: 100, y1: 100, x2: 200, y2: 100 };
    const panel = makePanelStub([wall]);
    const { modal, contentEl } = openModal(panel, [wall]);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    findBtn(contentEl, "Erase").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Click near the midpoint of the wall (natural x=150, y=100 → fog≈153,102)
    fireMousedown(overlay, 153, 102);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls).toHaveLength(0);

    modal.onClose();
  });

  it("Snap on: wall clicks snap to grid intersections", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    // Enable snap
    const snapCb = contentEl.querySelector('input[type="checkbox"]') as HTMLInputElement;
    snapCb.checked = true;
    snapCb.dispatchEvent(new Event("change", { bubbles: true }));

    // Click at fog (115,115) → natural (112.3, 112.3); snap(112.3,112.3) → nearest grid point = 100,100
    fireMousedown(overlay, 115, 115); // anchor snaps to (100,100)
    // Click at fog (225,115) → natural (219.7, 112.3); snap → (200,100)
    fireMousedown(overlay, 225, 115);
    fireContextmenu(overlay, 225, 115);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls[0].x1).toBeCloseTo(100, 0);
    expect(walls[0].y1).toBeCloseTo(100, 0);
    expect(walls[0].x2).toBeCloseTo(200, 0);
    expect(walls[0].y2).toBeCloseTo(100, 0);

    modal.onClose();
  });
});

describe("MapFogModal — uvtt import", () => {
  interface WallsFixture {
    walls: MapWall[];
  }

  const rawFixtureDoc = JSON.parse(
    readFileSync(join(__dirname, "fixtures", "dd2vtt-felderhouse-raw.json"), "utf-8")
  ) as unknown;

  const wallsFixture = JSON.parse(
    readFileSync(join(__dirname, "fixtures", "dd2vtt-felderhouse-walls.json"), "utf-8")
  ) as WallsFixture;

  // The UVTT map is 8320 wide; the test map is 4160 (half) — scale factor 0.5
  const UVTT_HALF_W = 4160;

  function openModalWithWidth(naturalWidth: number): { modal: MapFogModal; panel: ReturnType<typeof makePanelStub> } {
    const panel = makePanelStub();
    const halfMap: ActiveMap = {
      url: "/vault/test.png",
      mediaType: "image",
      naturalWidth,
      naturalHeight: Math.round(naturalWidth * (750 / 1000)),
    };
    const modal = new MapFogModal(
      appStub as never,
      { app: appStub, transport: transportStub, settings: { mapFogTvOpacity: 0.9 } } as never,
      panel as never,
      halfMap
    );
    panel.activeMap = halfMap;
    modal.onOpen();
    return { modal, panel };
  }

  it("importUvttDoc on half-width map scales all 173 walls by 0.5 and calls applyGridConfig with pxPerSquare 64", () => {
    const { modal, panel } = openModalWithWidth(UVTT_HALF_W);

    modal.importUvttDoc(rawFixtureDoc);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls).toHaveLength(173);

    // Every coordinate should be exactly half of the converted fixture
    for (let i = 0; i < walls.length; i++) {
      expect(walls[i].x1).toBeCloseTo(wallsFixture.walls[i].x1 * 0.5, 5);
      expect(walls[i].y1).toBeCloseTo(wallsFixture.walls[i].y1 * 0.5, 5);
      expect(walls[i].x2).toBeCloseTo(wallsFixture.walls[i].x2 * 0.5, 5);
      expect(walls[i].y2).toBeCloseTo(wallsFixture.walls[i].y2 * 0.5, 5);
    }

    // pxPerSquare = naturalWidth / gridSquares.x = 4160 / 65 = 64
    expect(panel.applyGridConfig).toHaveBeenCalledWith(64, 0, 0);

    modal.onClose();
  });

  it("Rotate import turns the stored raw parse and re-derives the grid", () => {
    const { modal, panel } = openModalWithWidth(UVTT_HALF_W);
    modal.importUvttDoc(rawFixtureDoc);
    panel.commitWalls.mockClear();
    panel.applyGridConfig.mockClear();

    findBtn(modal.contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const rotateBtn = findBtn(modal.contentEl, "Rotate import: 0\u00b0");
    rotateBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // The 65×45 grid turns to 45×65, so the same 4160-wide map now carries
    // 4160/45 px per square, and the walls come from the raw parse again.
    expect(panel.applyGridConfig).toHaveBeenCalledWith(92.44, 0, 0);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls).toHaveLength(173);
    expect(findBtn(modal.contentEl, "Rotate import: 90\u00b0")).toBeTruthy();

    modal.onClose();
  });

  it("importUvttDoc with malformed doc shows Notice and does not call commitWalls", async () => {
    const obsidian = await import("obsidian");
    const noticeSpy = vi.spyOn(obsidian, "Notice");

    const { modal, panel } = openModalWithWidth(UVTT_HALF_W);
    modal.importUvttDoc({});

    expect(panel.commitWalls).not.toHaveBeenCalled();
    expect(noticeSpy).toHaveBeenCalledWith(expect.stringContaining("UVTT import failed"), 6000);

    noticeSpy.mockRestore();
    modal.onClose();
  });
});

describe("MapFogModal Walls tab — Rect wall tool", () => {
  function switchToWalls(contentEl: HTMLElement) {
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }

  function getOverlayAfterSwitch(modal: MapFogModal): HTMLCanvasElement {
    const stage = modal.contentEl.querySelector(".dm-fog-stage") as HTMLElement;
    const overlay = stage.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H,
      right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    return overlay;
  }

  it("mousedown+mouseup creates 4 plain wall segments forming the bbox", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    findBtn(contentEl, "Rect").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // fog coords (100,100) → natural (≈97.6, 97.6); (300,250) → natural (≈292.9, 244.1)
    // We use identity-mapped coords for simplicity: getBoundingClientRect returns FOG_W×FOG_H
    // so toFog gives fog coords directly; toNatural divides by fogScale ≈ 1.024
    fireMousedown(overlay, 102, 102); // anchor ~= nat (99.6, 99.6) ≈ 100,100
    fireMousemove(200, 150);
    fireMouseup(307, 256); // end ~= nat (300, 250) after / fogScale

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls).toHaveLength(4);

    // All walls must be plain (no door property set to true)
    for (const w of walls) {
      expect(w.door).toBeFalsy();
    }

    // Find bounding box from the 4 walls
    const xs = walls.flatMap((w) => [w.x1, w.x2]);
    const ys = walls.flatMap((w) => [w.y1, w.y2]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    // bbox should be non-degenerate
    expect(maxX - minX).toBeGreaterThan(0);
    expect(maxY - minY).toBeGreaterThan(0);

    // The 4 edges: top, right, bottom, left
    const top = walls.find((w) => w.y1 === minY && w.y2 === minY);
    const right = walls.find((w) => w.x1 === maxX && w.x2 === maxX);
    const bottom = walls.find((w) => w.y1 === maxY && w.y2 === maxY);
    const left = walls.find((w) => w.x1 === minX && w.x2 === minX);
    expect(top).toBeDefined();
    expect(right).toBeDefined();
    expect(bottom).toBeDefined();
    expect(left).toBeDefined();

    modal.onClose();
  });

  it("erase removes one of the four rect walls, leaving three", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    findBtn(contentEl, "Rect").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Drag a ~100×100 rect starting at natural ≈ (100,100)
    fireMousedown(overlay, 102, 102);
    fireMouseup(204, 204);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    let walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls).toHaveLength(4);
    panel.commitWalls.mockClear();

    // Switch to Erase and click near the midpoint of the top edge
    // top edge is at y≈100 (natural), midpoint x≈150 → fog (154, 102)
    findBtn(contentEl, "Erase").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    fireMousedown(overlay, 154, 102); // should hit top edge

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    expect(walls).toHaveLength(3);

    modal.onClose();
  });

  it("degenerate rect (zero width) does not call commitWalls", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    switchToWalls(contentEl);
    const overlay = getOverlayAfterSwitch(modal);

    findBtn(contentEl, "Rect").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // Same X for both start and end
    fireMousedown(overlay, 100, 100);
    fireMouseup(100, 200);

    expect(panel.commitWalls).not.toHaveBeenCalled();
    modal.onClose();
  });
});

describe("MapFogModal — Foundry import", () => {
  function openModalWithNaturalWidth(naturalWidth: number): { modal: MapFogModal; panel: ReturnType<typeof makePanelStub> } {
    const panel = makePanelStub();
    const map: ActiveMap = {
      url: "/vault/test.png",
      mediaType: "image",
      naturalWidth,
      naturalHeight: Math.round(naturalWidth * 0.6),
    };
    const modal = new MapFogModal(
      appStub as never,
      { app: appStub, transport: transportStub, settings: { mapFogTvOpacity: 0.9 } } as never,
      panel as never,
      map
    );
    panel.activeMap = map;
    modal.onOpen();
    return { modal, panel };
  }

  it("importFoundryZip scales walls to the displayed map width and sets grid", async () => {
    // Scene: 1000×800, gridSize=100 → gridSquares={x:10,y:8}, pixelsPerGrid=100
    // naturalWidth = 2000 (2× scene width) → scale = 2
    const scene = {
      _id: "z1",
      name: "TestScene",
      width: 1000,
      height: 800,
      grid: 100,
      walls: [
        { c: [0, 0, 1000, 0], sense: 20 },
        { c: [0, 0, 0, 800], sense: 20 },
      ],
    };
    const nedbStr = JSON.stringify(scene) + "\n";
    const zipBytes = zipSync({ "packs/maps.db": new TextEncoder().encode(nedbStr) });

    const { modal, panel } = openModalWithNaturalWidth(2000);
    await modal.importFoundryZip(zipBytes);

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = panel.commitWalls.mock.calls[0][0] as MapWall[];
    // scale = 2000 / (10 * 100) = 2
    expect(walls).toHaveLength(2);
    expect(walls[0]).toMatchObject({ x1: 0, y1: 0, x2: 2000, y2: 0 });
    expect(walls[1]).toMatchObject({ x1: 0, y1: 0, x2: 0, y2: 1600 });

    // pxPerSquare = 2000 / 10 = 200
    expect(panel.applyGridConfig).toHaveBeenCalledWith(200, 0, 0);

    modal.onClose();
  });

  it("bad zip (no db/log/ldb entries) shows Notice and does not call commitWalls", async () => {
    const obsidian = await import("obsidian");
    const noticeSpy = vi.spyOn(obsidian, "Notice");

    const zipBytes = zipSync({ "readme.txt": new TextEncoder().encode("hello") });
    const { modal, panel } = openModalWithNaturalWidth(1000);
    await modal.importFoundryZip(zipBytes);

    expect(panel.commitWalls).not.toHaveBeenCalled();
    expect(noticeSpy).toHaveBeenCalledWith(expect.stringContaining("Foundry import failed"), 6000);

    noticeSpy.mockRestore();
    modal.onClose();
  });

  it("asks the DM to pick when the module's matching scenes carry different walls", async () => {
    const obsidian = await import("obsidian");
    const opened: string[][] = [];
    vi.spyOn(obsidian.FuzzySuggestModal.prototype, "open").mockImplementation(function (this: InstanceType<typeof obsidian.FuzzySuggestModal<{ name: string }>>) {
      const items = this.getItems();
      opened.push(items.map((s) => s.name));
      this.onChooseItem(items[1], new MouseEvent("click"));
    });
    const room = (name: string, c: number[]) =>
      JSON.stringify({ _id: name, name, width: 1000, height: 600, grid: 100, walls: [{ c, sense: 20 }] }) + "\n";
    const zipBytes = zipSync({
      "packs/maps.db": new TextEncoder().encode(room("Kitchen", [0, 0, 100, 0]) + room("Cellar", [0, 0, 0, 300])),
    });
    const { modal, panel } = openModalWithNaturalWidth(1000);
    await modal.importFoundryZip(zipBytes);

    expect(opened).toEqual([["Kitchen", "Cellar"]]);
    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    expect(panel.commitWalls.mock.calls[0][0]).toEqual([{ x1: 0, y1: 0, x2: 0, y2: 300 }]);
    modal.onClose();
  });
});

async function decodeLastFog(commitFog: ReturnType<typeof vi.fn>) {
  const dataUrl = commitFog.mock.calls[commitFog.mock.calls.length - 1][0] as string;
  const { loadImage, createCanvas } = await import("@napi-rs/canvas");
  const img = await loadImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
  const nc = createCanvas(FOG_W, FOG_H);
  const ctx = nc.getContext("2d");
  ctx.drawImage(img, 0, 0);
  return ctx;
}

describe("MapFogModal — touch", () => {
  function stageOf(modal: MapFogModal) {
    const stage = modal.contentEl.querySelector(".dm-fog-stage") as HTMLElement;
    stage.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H, right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    return stage;
  }

  function pickTool(contentEl: HTMLElement, ...labels: string[]) {
    for (const label of labels) findBtn(contentEl, label).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }

  it("a tapping finger stamps the brush once and commits on the lift", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    pickTool(contentEl, "Reveal", "Brush");

    fireTouch(overlay, "pointerdown", 1, 500, 400);
    expect(panel.commitFog).not.toHaveBeenCalled();

    fireTouch(document.documentElement, "pointerup", 1, 500, 400);
    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalledTimes(1));
    const ctx = await decodeLastFog(panel.commitFog);
    expect(ctx.getImageData(500, 400, 1, 1).data[3]).toBeLessThan(50);

    modal.onClose();
  });

  it("a finger that slides paints from where it landed", async () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    pickTool(contentEl, "Cover", "Brush");

    fireTouch(overlay, "pointerdown", 1, 200, 200);
    fireTouch(document.documentElement, "pointermove", 1, 600, 200);
    fireTouch(document.documentElement, "pointerup", 1, 600, 200);

    await vi.waitFor(() => expect(panel.commitFog).toHaveBeenCalledTimes(1));
    const ctx = await decodeLastFog(panel.commitFog);
    // The landing point is painted, not only the point where the slop was crossed.
    expect(ctx.getImageData(200, 200, 1, 1).data[3]).toBeGreaterThan(200);
    expect(ctx.getImageData(600, 200, 1, 1).data[3]).toBeGreaterThan(200);

    modal.onClose();
  });

  it("a second finger zooms the stage and paints nothing", () => {
    const panel = makePanelStub();
    const { modal, overlay, contentEl } = openModal(panel);
    const stage = stageOf(modal);
    const inner = modal.contentEl.querySelector(".dm-fog-inner") as HTMLElement;
    pickTool(contentEl, "Reveal", "Brush");

    fireTouch(overlay, "pointerdown", 1, 400, 400);
    fireTouch(stage, "pointerdown", 2, 600, 400);
    fireTouch(stage, "pointermove", 2, 800, 400);
    fireTouch(stage, "pointerup", 2, 800, 400);
    fireTouch(document.documentElement, "pointerup", 1, 400, 400);

    expect(panel.commitFog).not.toHaveBeenCalled();
    expect(inner.style.transform).toContain("scale(2)");

    const zoomBtn = modal.contentEl.querySelector(".dm-fog-zoom-btn") as HTMLButtonElement;
    expect(zoomBtn.textContent).toBe("Zoom: 200%");
    zoomBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(inner.style.transform).toContain("scale(1)");

    modal.onClose();
  });

  it("a tapping finger places a wall segment on the lift, and a long press ends the chain", () => {
    vi.useFakeTimers();
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const overlay = modal.contentEl.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H, right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    findBtn(contentEl, "Wall").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    const tap = (x: number, y: number) => {
      fireTouch(overlay, "pointerdown", 1, x, y);
      fireTouch(document.documentElement, "pointerup", 1, x, y);
    };
    tap(100, 100);
    expect(panel.commitWalls).not.toHaveBeenCalled();
    tap(300, 100);
    expect(panel.commitWalls).toHaveBeenCalledTimes(1);

    // Holding the map is the finger's right-click: the chain stops, so the
    // next tap starts a new one instead of extending the old.
    fireTouch(overlay, "pointerdown", 1, 500, 100);
    vi.advanceTimersByTime(600);
    fireTouch(document.documentElement, "pointerup", 1, 500, 100);
    tap(700, 100);
    expect(panel.commitWalls).toHaveBeenCalledTimes(1);

    modal.onClose();
    vi.useRealTimers();
  });

  it("a tap with the Rect walls tool commits nothing", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const overlay = modal.contentEl.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H, right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    findBtn(contentEl, "Rect").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    fireTouch(overlay, "pointerdown", 1, 300, 300);
    fireTouch(document.documentElement, "pointerup", 1, 300, 300);

    expect(panel.commitWalls).not.toHaveBeenCalled();
    modal.onClose();
  });
});

describe("MapFogModal Walls tab — Select tool", () => {
  // Two separate walls, far enough apart that a marquee can take one and
  // leave the other.
  const left: MapWall = { x1: 100, y1: 100, x2: 200, y2: 100 };
  const right: MapWall = { x1: 600, y1: 600, x2: 700, y2: 600 };

  function openWalls(walls: MapWall[]) {
    const panel = makePanelStub(walls);
    const { modal, contentEl } = openModal(panel, walls);
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const stage = modal.contentEl.querySelector(".dm-fog-stage") as HTMLElement;
    const overlay = stage.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H,
      right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    findBtn(contentEl, "Select").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return { modal, contentEl, overlay, panel };
  }

  function lastCommit(panel: ReturnType<typeof makePanelStub>): MapWall[] {
    const calls = panel.commitWalls.mock.calls;
    return calls[calls.length - 1][0] as MapWall[];
  }

  // Natural coords × fogScale are the client coords the overlay rect maps 1:1.
  const fog = (n: number) => n * fogScale;

  function marquee(overlay: HTMLElement, x1: number, y1: number, x2: number, y2: number, shift = false) {
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1, pointerType: "mouse", clientX: fog(x1), clientY: fog(y1), button: 0, shiftKey: shift, bubbles: true,
      })
    );
    fireMousemove(fog(x2), fog(y2));
    fireMouseup(fog(x2), fog(y2));
  }

  it("a marquee takes the walls it crosses and leaves the others", () => {
    const { modal, contentEl, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);

    // Rotating acts on the selection alone, so the untouched wall proves which
    // walls the marquee took.
    findBtn(contentEl, "⟳").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const walls = lastCommit(panel);
    expect(walls[1]).toEqual(right);
    expect(walls[0]).not.toEqual(left);

    modal.onClose();
  });

  it("a tap on empty space puts the selection down", () => {
    const { modal, contentEl, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);
    marquee(overlay, 450, 50, 450, 50);

    findBtn(contentEl, "Delete").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(panel.commitWalls).not.toHaveBeenCalled();

    modal.onClose();
  });

  it("a shift-press adds a wall to the selection and a second one takes it out", () => {
    const { modal, contentEl, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);
    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1, pointerType: "mouse", clientX: fog(650), clientY: fog(600), button: 0, shiftKey: true, bubbles: true,
      })
    );
    findBtn(contentEl, "Delete").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(lastCommit(panel)).toEqual([]);

    const second = openWalls([left, right]);
    marquee(second.overlay, 50, 50, 300, 300);
    for (const shiftKey of [true, true]) {
      second.overlay.dispatchEvent(
        new PointerEvent("pointerdown", {
          pointerId: 1, pointerType: "mouse", clientX: fog(650), clientY: fog(600), button: 0, shiftKey, bubbles: true,
        })
      );
    }
    findBtn(second.contentEl, "Delete").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(lastCommit(second.panel)).toEqual([right]);

    modal.onClose();
    second.modal.onClose();
  });

  it("dragging a selected wall moves the whole selection once", () => {
    const { modal, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);

    overlay.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1, pointerType: "mouse", clientX: fog(150), clientY: fog(100), button: 0, bubbles: true,
      })
    );
    fireMousemove(fog(200), fog(140));
    fireMousemove(fog(250), fog(180));
    fireMouseup(fog(250), fog(180));

    expect(panel.commitWalls).toHaveBeenCalledTimes(1);
    const walls = lastCommit(panel);
    expect(walls[0].x1).toBeCloseTo(200, 5);
    expect(walls[0].y1).toBeCloseTo(180, 5);
    expect(walls[1]).toEqual(right);

    modal.onClose();
  });

  it("rotating the selection 90° turns it about its own centre", () => {
    const wall: MapWall = { x1: 100, y1: 100, x2: 300, y2: 100 };
    const { modal, contentEl, overlay, panel } = openWalls([wall]);
    marquee(overlay, 50, 50, 400, 200);

    findBtn(contentEl, "⟳").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    // A horizontal 200-long segment centred on (200,100) becomes vertical,
    // keeping that centre.
    const turned = lastCommit(panel)[0];
    expect(turned.x1).toBeCloseTo(200, 5);
    expect(turned.y1).toBeCloseTo(0, 5);
    expect(turned.x2).toBeCloseTo(200, 5);
    expect(turned.y2).toBeCloseTo(200, 5);

    modal.onClose();
  });

  it("To door and To wall convert the whole selection", () => {
    const { modal, contentEl, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);

    findBtn(contentEl, "To door").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(lastCommit(panel)[0]).toMatchObject({ door: true, open: false });

    findBtn(contentEl, "To wall").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(lastCommit(panel)[0].door).toBeUndefined();
    expect(lastCommit(panel)[0].open).toBeUndefined();

    modal.onClose();
  });

  it("Copy and Paste carry the walls into another map's editor, half a square off", () => {
    const panel = makePanelStub([left, right]);
    const { modal, contentEl } = openModal(panel, [left, right]);
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const overlay = modal.contentEl.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H,
      right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    findBtn(contentEl, "Select").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    marquee(overlay, 50, 50, 300, 300);
    findBtn(contentEl, "Copy").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    modal.onClose();

    // Same panel, a second editor session: the clipboard outlives the modal.
    panel.walls = [];
    panel.commitWalls.mockClear();
    const second = openModal(panel, []);
    findBtn(second.contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    findBtn(second.contentEl, "Paste").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    const pasted = lastCommit(panel);
    expect(pasted).toHaveLength(1);
    expect(pasted[0].x1).toBeCloseTo(left.x1 + 50, 5);
    expect(pasted[0].y1).toBeCloseTo(left.y1 + 50, 5);

    second.modal.onClose();
  });

  it("Delete drops the selection and leaves the rest", () => {
    const { modal, contentEl, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);
    findBtn(contentEl, "Delete").dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(lastCommit(panel)).toEqual([right]);

    modal.onClose();
  });

  it("the Delete key acts on the selection and a keypress after close is inert", () => {
    const { modal, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(lastCommit(panel)).toEqual([right]);

    modal.onClose();
    panel.commitWalls.mockClear();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(panel.commitWalls).not.toHaveBeenCalled();
  });

  const key = (k: string, init: KeyboardEventInit = {}) =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));

  function pressEscape() {
    // The stub Scope (test/stubs/obsidian.ts) keeps its handlers in `keys`.
    const top = scopeStack[scopeStack.length - 1] as unknown as {
      keys: Array<{ key: string | null; func: (evt: KeyboardEvent, ctx: unknown) => unknown }>;
    };
    const handler = top.keys.find((k) => k.key === "Escape")!;
    return handler.func(new KeyboardEvent("keydown", { key: "Escape" }), {});
  }

  it("Ctrl+Z undoes a delete and Ctrl+Shift+Z redoes it", () => {
    const { modal, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);
    key("Delete");
    expect(lastCommit(panel)).toEqual([right]);

    key("z", { ctrlKey: true });
    expect(lastCommit(panel)).toEqual([left, right]);
    key("Z", { ctrlKey: true, shiftKey: true });
    expect(lastCommit(panel)).toEqual([right]);
    key("z", { metaKey: true });
    key("y", { ctrlKey: true });
    expect(lastCommit(panel)).toEqual([right]);

    modal.onClose();
  });

  it("undo steps back one segment at a time and a new edit drops the redo", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const overlay = modal.contentEl.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H,
      right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    fireMousedown(overlay, fog(100), fog(100));
    fireMousedown(overlay, fog(200), fog(100));
    fireMousedown(overlay, fog(200), fog(200));
    expect(lastCommit(panel)).toHaveLength(2);

    findBtn(contentEl, "\u21b6").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(lastCommit(panel)).toHaveLength(1);
    findBtn(contentEl, "\u21b6").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(lastCommit(panel)).toEqual([]);
    expect(findBtn(contentEl, "\u21b6").disabled).toBe(true);
    expect(findBtn(contentEl, "\u21b7").disabled).toBe(false);

    // Undo ended the chain, so this press is a fresh anchor and the next one
    // a new segment — which discards the redo.
    fireMousedown(overlay, fog(400), fog(400));
    fireMousedown(overlay, fog(500), fog(400));
    expect(lastCommit(panel)).toHaveLength(1);
    expect(findBtn(contentEl, "\u21b7").disabled).toBe(true);

    modal.onClose();
  });

  it("Ctrl+X fills the clipboard and deletes, Ctrl+D duplicates without touching the clipboard", () => {
    const { modal, overlay, panel } = openWalls([left, right]);
    marquee(overlay, 50, 50, 300, 300);
    key("x", { ctrlKey: true });
    expect(lastCommit(panel)).toEqual([right]);
    expect(panel.wallClipboard).toEqual([left]);

    marquee(overlay, 550, 550, 750, 650);
    key("d", { metaKey: true });
    const walls = lastCommit(panel);
    expect(walls).toHaveLength(2);
    expect(walls[1].x1).toBeCloseTo(right.x1 + 50, 5);
    expect(panel.wallClipboard).toEqual([left]);

    // The duplicate is the selection now, so Delete takes it and not the source.
    key("Delete");
    expect(lastCommit(panel)).toEqual([right]);

    modal.onClose();
  });

  it("Cmd+A takes the Select tool and every wall", () => {
    const panel = makePanelStub([left, right]);
    const { modal, contentEl } = openModal(panel, [left, right]);
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(findBtn(contentEl, "Select").classList.contains("dm-fog-active")).toBe(false);

    key("a", { metaKey: true });
    expect(findBtn(contentEl, "Select").classList.contains("dm-fog-active")).toBe(true);
    key("Delete");
    expect(lastCommit(panel)).toEqual([]);

    modal.onClose();
  });

  it("shortcuts do nothing while the Fog tab shows", () => {
    const panel = makePanelStub([left, right]);
    const { modal } = openModal(panel, [left, right]);
    key("a", { ctrlKey: true });
    key("Delete");
    key("z", { ctrlKey: true });
    expect(panel.commitWalls).not.toHaveBeenCalled();

    modal.onClose();
  });

  it("Escape puts the selection down first and closes the editor after", () => {
    const { modal, overlay, panel } = openWalls([left, right]);
    const closeSpy = vi.spyOn(modal, "close").mockImplementation(() => {});
    marquee(overlay, 50, 50, 300, 300);

    expect(pressEscape()).toBe(false);
    expect(closeSpy).not.toHaveBeenCalled();
    key("Delete");
    expect(panel.commitWalls).not.toHaveBeenCalled();

    pressEscape();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const escapeScope = scopeStack[scopeStack.length - 1];
    modal.onClose();
    expect(scopeStack).not.toContain(escapeScope);
  });

  it("Escape ends a wall chain without closing", () => {
    const panel = makePanelStub();
    const { modal, contentEl } = openModal(panel);
    const closeSpy = vi.spyOn(modal, "close").mockImplementation(() => {});
    findBtn(contentEl, "Walls").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const overlay = modal.contentEl.querySelector(".dm-fog-overlay") as HTMLCanvasElement;
    overlay.getBoundingClientRect = () => ({
      left: 0, top: 0, width: FOG_W, height: FOG_H,
      right: FOG_W, bottom: FOG_H, x: 0, y: 0, toJSON: () => ({}),
    });
    fireMousedown(overlay, fog(100), fog(100));
    pressEscape();
    expect(closeSpy).not.toHaveBeenCalled();

    // The chain is gone, so this press anchors rather than drawing a segment.
    fireMousedown(overlay, fog(200), fog(100));
    expect(panel.commitWalls).not.toHaveBeenCalled();

    modal.onClose();
  });
});
