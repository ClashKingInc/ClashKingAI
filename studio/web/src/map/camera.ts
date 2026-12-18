import type { Vec } from "../api";

/**
 * Isometric camera. Grid points (x, y) in 0..44 tiles map to screen pixels
 * through a turn-specific 2×2 matrix. The four matrices are an exact 90° grid
 * rotation composed with the game's isometric projection (u − v, u + v), the same
 * convention as the server's reconstruct(turn) scenes, so sprites rendered by
 * the server for turn t line up with toScreen() for that turn.
 */
export class Camera {
  w = 1; h = 1; dpr = 1;
  panX = 0; panY = 0; zoom = 1; fitScale = 0.4; turn = 0;
  step: Vec = [21, 15.75];
  /** Scene-image pixel that sits on the grid center (scan.scene.origin). */
  sceneOrigin: Vec = [1405, 858];
  inset = { t: 70, r: 0, b: 0, l: 0 };
  revision = 0;
  private m = [0, 0, 0, 0];
  private ox = 0; private oy = 0;

  get scale() { return this.fitScale * this.zoom; }
  /** Screen position of the grid center (22, 22) — the scene image origin. */
  get center(): Vec {
    const vx = this.inset.l + (this.w - this.inset.l - this.inset.r) / 2;
    const vy = this.inset.t + (this.h - this.inset.t - this.inset.b) / 2;
    return [vx + this.panX, vy + this.panY];
  }
  sync() {
    this.revision++;
    const sx = this.step[0] * this.scale, sy = this.step[1] * this.scale;
    const t = ((this.turn % 4) + 4) % 4;
    // [Xx, Yx, Xy, Yy]: screen dx per grid x, screen dx per grid y, screen dy per grid x, screen dy per grid y.
    this.m = t === 0 ? [sx, -sx, sy, sy] : t === 1 ? [-sx, -sx, sy, -sy] : t === 2 ? [-sx, sx, -sy, -sy] : [sx, sx, -sy, sy];
    const [cx, cy] = this.center;
    this.ox = cx - 22 * (this.m[0] + this.m[1]);
    this.oy = cy - 22 * (this.m[2] + this.m[3]);
  }
  toScreen(x: number, y: number): Vec {
    return [this.ox + x * this.m[0] + y * this.m[1], this.oy + x * this.m[2] + y * this.m[3]];
  }
  toGrid(px: number, py: number): Vec {
    const [a, b, c, d] = this.m;
    const det = a * d - b * c;
    const X = px - this.ox, Y = py - this.oy;
    return [(d * X - b * Y) / det, (-c * X + a * Y) / det];
  }
  /** Affine matrix (for ctx.setTransform) mapping grid units to CSS pixels. */
  gridMatrix(): [number, number, number, number, number, number] {
    return [this.m[0], this.m[2], this.m[1], this.m[3], this.ox, this.oy];
  }
  fit() {
    const vw = Math.max(80, this.w - this.inset.l - this.inset.r), vh = Math.max(80, this.h - this.inset.t - this.inset.b);
    // The 44-tile diamond spans 88 steps wide and 88 steps tall in scene pixels.
    this.fitScale = Math.min(vw / (88 * this.step[0]), vh / (88 * this.step[1])) * 1.04;
    this.panX = 0; this.panY = 0; this.zoom = 1;
    this.sync();
  }
  zoomAt(factor: number, px: number, py: number) {
    const next = Math.min(7, Math.max(0.6, this.zoom * factor));
    const f = next / this.zoom;
    const [cx, cy] = this.center;
    this.panX += (px - cx) * (1 - f);
    this.panY += (py - cy) * (1 - f);
    this.zoom = next;
    this.sync();
  }
  pan(dx: number, dy: number) {
    this.panX += dx; this.panY += dy;
    // Keep part of the village on screen so a stray fling can't lose it.
    const lim = 0.9 * 44 * this.step[0] * this.scale;
    this.panX = Math.max(-lim, Math.min(lim, this.panX));
    this.panY = Math.max(-lim, Math.min(lim, this.panY));
    this.sync();
  }
  /** Apply the orientation while keeping the grid point under the viewport center fixed. */
  setTurn(turn: number) {
    if (this.turn === turn) return;
    if (this.revision === 0) this.sync();
    const [cx, cy] = [this.inset.l + (this.w - this.inset.l - this.inset.r) / 2, this.inset.t + (this.h - this.inset.t - this.inset.b) / 2];
    const g = this.toGrid(cx, cy);
    this.turn = turn;
    this.sync();
    const [nx, ny] = this.toScreen(g[0], g[1]);
    this.panX += cx - nx; this.panY += cy - ny;
    this.sync();
  }
}
