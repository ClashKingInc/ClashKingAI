//! Fast pure-Rust panoramic frame stitcher for panning/zooming/stationary Clash base videos.
//!
//! Clash of Clans locks the isometric camera angle (no rotation), so consecutive frames of a
//! screen recording relate by pure 2D translation `(dx, dy)` and optional pinch-zoom scale `s`.
//! A stitched panorama lets the detector make a single tiled pass over the covered base.

use std::time::Instant;

use image::{Rgb, RgbImage};

use crate::layout_solver::round_n;

const COARSE_W: u32 = 160;
const MED_W: u32 = 320;
// Preserve small building detail at phone-recording resolution. Detection
// still uses fixed-size tiles, so a wider panorama does not add model passes.
const MAX_MOSAIC_EDGE: u32 = 3072;
/// Outer screen fraction excluded during matching and deprioritized during compositing so
/// fixed Clash UI overlays (`War Map`, `Enemy Territory`, player badge, chat) do not bias
/// alignment or smear across stitched overlap regions.
const HUD_MARGIN: f64 = 0.12;
const MIN_OVERLAP_FRAC: f64 = 0.22;
const MIN_PAIR_NCC: f64 = 0.58;
const MAX_MOSAIC_RATIO: f64 = 2.6;

#[derive(Clone, Copy, Debug)]
pub struct FrameTransform {
    /// World (frame-0) X coordinate of this frame's pixel (0, 0).
    pub tx: f64,
    /// World (frame-0) Y coordinate of this frame's pixel (0, 0).
    pub ty: f64,
    /// Scale from this frame's pixels to world (frame-0) pixels: `world = t + scale * src`.
    pub scale: f64,
}

/// Return true when `(sx, sy)` falls inside standard Clash of Clans fixed HUD chrome
/// (war bonus/player badge at top-left, chat/War Map buttons on left, resource bars at top-right,
/// Replay/Shop at bottom-right, and Attack!/arrows at bottom-center).
///
/// Kept tight to the real UI widgets so buildings in the lower-left and lower-right base
/// quadrants are not unnecessarily masked out of raw-frame supercharge or wall votes.
#[inline]
pub fn is_clash_hud_pixel(sx: f64, sy: f64, wf: f64, hf: f64) -> bool {
    let nx = sx / wf.max(1.0);
    let ny = sy / hf.max(1.0);
    // Thin top banner / war clock strip
    if ny < 0.06 {
        return true;
    }
    // Top-left player XP / War Win Bonus box
    if nx < 0.26 && ny < 0.30 {
        return true;
    }
    // Top-right resources / gems / shields
    if nx > 0.80 && ny < 0.22 {
        return true;
    }
    // Left-edge chat pull-tab
    if nx < 0.11 && ny > 0.30 && ny < 0.58 {
        return true;
    }
    // Bottom-left War Map / Return Home button
    if nx < 0.16 && ny > 0.72 {
        return true;
    }
    // Bottom-center Attack! / Scout / base switcher arrows
    if nx > 0.37 && nx < 0.63 && ny > 0.85 {
        return true;
    }
    // Bottom-right Best Attack / Replay / Shop controls
    if nx > 0.76 && ny > 0.70 {
        return true;
    }
    false
}

pub struct StitchResult {
    pub mosaic: RgbImage,
    /// Indices into the original `frames` slice that registered into the mosaic (1:1 with `transforms`).
    pub frame_indices: Vec<usize>,
    pub transforms: Vec<FrameTransform>,
    pub world_origin: [f64; 2],
    pub mean_pair_ncc: f64,
    pub is_panning: bool,
    pub stitch_ms: f64,
    /// Scale from world coordinates to mosaic pixels after subtracting `world_origin`.
    pub out_scale: f64,
    /// Interior Laplacian sharpness score for each registered frame (1:1 with `frame_indices`).
    pub frame_sharpness: Vec<f64>,
}

struct GrayImage {
    w: usize,
    h: usize,
    data: Vec<f32>,
}

fn downsample_gray(img: &RgbImage, target_w: u32) -> (GrayImage, f64) {
    let (sw, sh) = img.dimensions();
    let scale = (target_w as f64 / (sw.max(1) as f64)).min(1.0);
    let dw = ((sw as f64 * scale).round() as usize).max(16);
    let dh = ((sh as f64 * scale).round() as usize).max(16);
    let sx_step = (sw as f64) / (dw as f64);
    let sy_step = (sh as f64) / (dh as f64);
    let raw = img.as_raw();
    let sw_u = sw as usize;
    let sh_u = sh as usize;
    let mut data = vec![0.0_f32; dw * dh];

    // Box-averaged grayscale downsampling prevents aliasing on thin wall edges.
    let bx = (sx_step.floor() as usize).max(1);
    let by = (sy_step.floor() as usize).max(1);
    let inv = 1.0_f32 / ((bx * by) as f32);
    for y in 0..dh {
        let y0 = ((y as f64 * sy_step) as usize).min(sh_u.saturating_sub(by));
        for x in 0..dw {
            let x0 = ((x as f64 * sx_step) as usize).min(sw_u.saturating_sub(bx));
            let mut acc = 0.0_f32;
            for oy in 0..by {
                let row = (y0 + oy) * sw_u;
                for ox in 0..bx {
                    let off = (row + x0 + ox) * 3;
                    acc += 0.299 * (raw[off] as f32)
                        + 0.587 * (raw[off + 1] as f32)
                        + 0.114 * (raw[off + 2] as f32);
                }
            }
            data[y * dw + x] = acc * inv;
        }
    }
    (GrayImage { w: dw, h: dh, data }, (dw as f64) / (sw as f64))
}

#[inline]
fn sample_gray_bilinear(im: &GrayImage, x: f64, y: f64) -> f32 {
    let x0 = x.floor() as isize;
    let y0 = y.floor() as isize;
    if x0 < 0 || y0 < 0 || (x0 + 1) as usize >= im.w || (y0 + 1) as usize >= im.h {
        return 0.0;
    }
    let fx = (x - x0 as f64) as f32;
    let fy = (y - y0 as f64) as f32;
    let x0u = x0 as usize;
    let y0u = y0 as usize;
    let r0 = y0u * im.w + x0u;
    let r1 = (y0u + 1) * im.w + x0u;
    let v00 = im.data[r0];
    let v10 = im.data[r0 + 1];
    let v01 = im.data[r1];
    let v11 = im.data[r1 + 1];
    let top = v00 + (v10 - v00) * fx;
    let bot = v01 + (v11 - v01) * fx;
    top + (bot - top) * fy
}

/// Evaluate zero-mean Normalized Cross-Correlation between `a` and `b` where
/// `xa = dx + scale * xb`, `ya = dy + scale * yb`, restricted to the interior HUD-free ROI
/// of BOTH images.
fn eval_ncc(
    a: &GrayImage,
    b: &GrayImage,
    dx: f64,
    dy: f64,
    scale: f64,
    stride: usize,
) -> (f64, usize) {
    let ax0 = (a.w as f64 * HUD_MARGIN).ceil() as isize;
    let ax1 = (a.w as f64 * (1.0 - HUD_MARGIN)).floor() as isize;
    let ay0 = (a.h as f64 * HUD_MARGIN).ceil() as isize;
    let ay1 = (a.h as f64 * (1.0 - HUD_MARGIN)).floor() as isize;

    let bx0 = (b.w as f64 * HUD_MARGIN).ceil() as isize;
    let bx1 = (b.w as f64 * (1.0 - HUD_MARGIN)).floor() as isize;
    let by0 = (b.h as f64 * HUD_MARGIN).ceil() as isize;
    let by1 = (b.h as f64 * (1.0 - HUD_MARGIN)).floor() as isize;

    // Intersect B's interior ROI mapped into A with A's interior ROI.
    let inv_s = 1.0 / scale;
    let xb_start = bx0.max(((ax0 as f64 - dx) * inv_s).ceil() as isize);
    let xb_end = bx1.min(((ax1 as f64 - dx) * inv_s).floor() as isize);
    let yb_start = by0.max(((ay0 as f64 - dy) * inv_s).ceil() as isize);
    let yb_end = by1.min(((ay1 as f64 - dy) * inv_s).floor() as isize);

    if xb_end <= xb_start + 8 || yb_end <= yb_start + 8 {
        return (-1.0, 0);
    }

    let roi_area = ((bx1 - bx0).max(1) * (by1 - by0).max(1)) as f64;
    let ov_area = ((xb_end - xb_start) * (yb_end - yb_start)) as f64;
    if ov_area < roi_area * MIN_OVERLAP_FRAC {
        return (-1.0, 0);
    }

    let is_unit_int = (scale - 1.0).abs() < 1e-6
        && (dx - dx.round()).abs() < 1e-6
        && (dy - dy.round()).abs() < 1e-6;

    let mut sum_a = 0.0_f64;
    let mut sum_b = 0.0_f64;
    let mut sum_aa = 0.0_f64;
    let mut sum_bb = 0.0_f64;
    let mut sum_ab = 0.0_f64;
    let mut count = 0usize;

    if is_unit_int {
        let dxi = dx.round() as isize;
        let dyi = dy.round() as isize;
        let mut yb = yb_start;
        while yb < yb_end {
            let ya = (yb + dyi) as usize;
            let row_a = ya * a.w;
            let row_b = (yb as usize) * b.w;
            let mut xb = xb_start;
            while xb < xb_end {
                let va = a.data[row_a + (xb + dxi) as usize] as f64;
                let vb = b.data[row_b + (xb as usize)] as f64;
                sum_a += va;
                sum_b += vb;
                sum_aa += va * va;
                sum_bb += vb * vb;
                sum_ab += va * vb;
                count += 1;
                xb += stride as isize;
            }
            yb += stride as isize;
        }
    } else {
        let mut yb = yb_start;
        while yb < yb_end {
            let ya = dy + scale * (yb as f64);
            let row_b = (yb as usize) * b.w;
            let mut xb = xb_start;
            while xb < xb_end {
                let xa = dx + scale * (xb as f64);
                let va = sample_gray_bilinear(a, xa, ya) as f64;
                let vb = b.data[row_b + (xb as usize)] as f64;
                sum_a += va;
                sum_b += vb;
                sum_aa += va * va;
                sum_bb += vb * vb;
                sum_ab += va * vb;
                count += 1;
                xb += stride as isize;
            }
            yb += stride as isize;
        }
    }

    if count < 48 {
        return (-1.0, 0);
    }
    let n = count as f64;
    let var_a = (sum_aa - (sum_a * sum_a) / n).max(0.0);
    let var_b = (sum_bb - (sum_b * sum_b) / n).max(0.0);
    let denom = (var_a * var_b).sqrt();
    if denom < 1e-3 {
        return (-1.0, count);
    }
    let cov = sum_ab - (sum_a * sum_b) / n;
    (cov / denom, count)
}

/// Full-resolution NCC refinement on a bounded interior overlap sample so stitched walls stay sharp.
fn refine_full_res(
    a: &RgbImage,
    b: &RgbImage,
    dx_init: f64,
    dy_init: f64,
    scale: f64,
) -> (f64, f64, f64) {
    let (aw, ah) = a.dimensions();
    let (bw, bh) = b.dimensions();
    let ax0 = (aw as f64 * HUD_MARGIN).ceil() as isize;
    let ax1 = (aw as f64 * (1.0 - HUD_MARGIN)).floor() as isize;
    let ay0 = (ah as f64 * HUD_MARGIN).ceil() as isize;
    let ay1 = (ah as f64 * (1.0 - HUD_MARGIN)).floor() as isize;
    let bx0 = (bw as f64 * HUD_MARGIN).ceil() as isize;
    let bx1 = (bw as f64 * (1.0 - HUD_MARGIN)).floor() as isize;
    let by0 = (bh as f64 * HUD_MARGIN).ceil() as isize;
    let by1 = (bh as f64 * (1.0 - HUD_MARGIN)).floor() as isize;

    let inv_s = 1.0 / scale;
    let xb_lo = bx0.max(((ax0 as f64 - dx_init) * inv_s).ceil() as isize) + 4;
    let xb_hi = bx1.min(((ax1 as f64 - dx_init) * inv_s).floor() as isize) - 4;
    let yb_lo = by0.max(((ay0 as f64 - dy_init) * inv_s).ceil() as isize) + 4;
    let yb_hi = by1.min(((ay1 as f64 - dy_init) * inv_s).floor() as isize) - 4;
    if xb_hi <= xb_lo + 32 || yb_hi <= yb_lo + 32 {
        return (dx_init, dy_init, -1.0);
    }

    // Sample ~4,500 evenly spaced interior pixels from the overlap region.
    let stride_x = (((xb_hi - xb_lo) / 70).max(2)) as isize;
    let stride_y = (((yb_hi - yb_lo) / 65).max(2)) as isize;

    let raw_a = a.as_raw();
    let raw_b = b.as_raw();
    let aw_u = aw as usize;
    let bw_u = bw as usize;
    let awf = aw as f64;
    let ahf = ah as f64;
    let bwf = bw as f64;
    let bhf = bh as f64;

    let score_at = |dx: f64, dy: f64| -> f64 {
        let mut sum_a = 0.0_f64;
        let mut sum_b = 0.0_f64;
        let mut sum_aa = 0.0_f64;
        let mut sum_bb = 0.0_f64;
        let mut sum_ab = 0.0_f64;
        let mut count = 0usize;
        let mut yb = yb_lo;
        while yb < yb_hi {
            let ybf = yb as f64;
            let ya = (dy + scale * ybf).round() as isize;
            if ya >= 0 && (ya as usize) < ah as usize {
                let yaf = ya as f64;
                let row_a = (ya as usize) * aw_u;
                let row_b = (yb as usize) * bw_u;
                let mut xb = xb_lo;
                while xb < xb_hi {
                    let xbf = xb as f64;
                    let xa = (dx + scale * xbf).round() as isize;
                    if xa >= 0
                        && (xa as usize) < aw_u
                        && !is_clash_hud_pixel(xbf, ybf, bwf, bhf)
                        && !is_clash_hud_pixel(xa as f64, yaf, awf, ahf)
                    {
                        let oa = (row_a + xa as usize) * 3;
                        let ob = (row_b + xb as usize) * 3;
                        let va = 0.299 * (raw_a[oa] as f64)
                            + 0.587 * (raw_a[oa + 1] as f64)
                            + 0.114 * (raw_a[oa + 2] as f64);
                        let vb = 0.299 * (raw_b[ob] as f64)
                            + 0.587 * (raw_b[ob + 1] as f64)
                            + 0.114 * (raw_b[ob + 2] as f64);
                        sum_a += va;
                        sum_b += vb;
                        sum_aa += va * va;
                        sum_bb += vb * vb;
                        sum_ab += va * vb;
                        count += 1;
                    }
                    xb += stride_x;
                }
            }
            yb += stride_y;
        }
        if count < 64 {
            return -1.0;
        }
        let n = count as f64;
        let va = (sum_aa - (sum_a * sum_a) / n).max(0.0);
        let vb = (sum_bb - (sum_b * sum_b) / n).max(0.0);
        let denom = (va * vb).sqrt();
        if denom < 1e-3 {
            return -1.0;
        }
        (sum_ab - (sum_a * sum_b) / n) / denom
    };

    // Medium-res pixels span ~5 full-res pixels at phone resolution, so search ±6px in two
    // fast stages (stride-2 coarse then stride-1 fine) followed by parabolic sub-pixel peak fit.
    let base_dx = dx_init.round();
    let base_dy = dy_init.round();
    let mut best = (base_dx, base_dy, score_at(base_dx, base_dy));
    for ddy in (-6..=6).step_by(2) {
        for ddx in (-6..=6).step_by(2) {
            let x = base_dx + ddx as f64;
            let y = base_dy + ddy as f64;
            let score = score_at(x, y);
            if score > best.2 {
                best = (x, y, score);
            }
        }
    }
    let (cx, cy, _) = best;
    for ddy in -2..=2 {
        for ddx in -2..=2 {
            let x = cx + ddx as f64;
            let y = cy + ddy as f64;
            let score = score_at(x, y);
            if score > best.2 {
                best = (x, y, score);
            }
        }
    }
    let (bx, by, bs) = best;
    let sx_l = score_at(bx - 1.0, by);
    let sx_r = score_at(bx + 1.0, by);
    let sy_u = score_at(bx, by - 1.0);
    let sy_d = score_at(bx, by + 1.0);
    let dx_sub = {
        let denom = 2.0 * (sx_l - 2.0 * bs + sx_r);
        if denom.abs() > 1e-6 && sx_l <= bs && sx_r <= bs {
            ((sx_l - sx_r) / denom).clamp(-0.5, 0.5)
        } else {
            0.0
        }
    };
    let dy_sub = {
        let denom = 2.0 * (sy_u - 2.0 * bs + sy_d);
        if denom.abs() > 1e-6 && sy_u <= bs && sy_d <= bs {
            ((sy_u - sy_d) / denom).clamp(-0.5, 0.5)
        } else {
            0.0
        }
    };
    (bx + dx_sub, by + dy_sub, bs)
}

/// Register frame `b` onto frame `a` (`xa = dx + scale * xb`, `ya = dy + scale * yb`)
/// returning `Some((dx, dy, scale, ncc))` in full-res pixel coordinates.
fn register_pair(
    a_full: &RgbImage,
    b_full: &RgbImage,
    a_coarse: &GrayImage,
    b_coarse: &GrayImage,
    coarse_fac_a: f64,
    coarse_fac_b: f64,
    a_med: &GrayImage,
    b_med: &GrayImage,
    med_fac_a: f64,
    med_fac_b: f64,
) -> Option<(f64, f64, f64, f64)> {
    // Ratio of downsampling factors handles mixed-resolution uploads cleanly.
    let base_c_scale = coarse_fac_a / coarse_fac_b.max(1e-6);
    let base_m_scale = med_fac_a / med_fac_b.max(1e-6);

    // Fast stationary check at zero shift (common for non-panning screen recordings).
    let (s0, _) = eval_ncc(a_coarse, b_coarse, 0.0, 0.0, base_c_scale, 2);
    let mut best_c = (0.0_f64, 0.0_f64, 1.0_f64, s0);

    if s0 < 0.995 {
        let max_dx = ((a_coarse.w as f64) * 0.56).round() as isize;
        let max_dy = ((a_coarse.h as f64) * 0.56).round() as isize;

        let search_scale = |rel_scale: f64, best: &mut (f64, f64, f64, f64)| {
            let eff_s = base_c_scale * rel_scale;
            // Center shift compensation when scale != 1.0 so (0, 0) stays anchored at center.
            let cx_off = (a_coarse.w as f64) * 0.5 - (b_coarse.w as f64) * 0.5 * eff_s;
            let cy_off = (a_coarse.h as f64) * 0.5 - (b_coarse.h as f64) * 0.5 * eff_s;
            let mut local = (0.0_f64, 0.0_f64, -1.0_f64);

            let mut dy = -max_dy;
            while dy <= max_dy {
                let mut dx = -max_dx;
                while dx <= max_dx {
                    let fx = cx_off + dx as f64;
                    let fy = cy_off + dy as f64;
                    let (sc, _) = eval_ncc(a_coarse, b_coarse, fx, fy, eff_s, 2);
                    if sc > local.2 {
                        local = (fx, fy, sc);
                    }
                    dx += 2;
                }
                dy += 2;
            }

            // 1-px coarse refinement around best peak
            let (lx, ly, _) = local;
            for ddy in -2..=2 {
                for ddx in -2..=2 {
                    let fx = lx + ddx as f64;
                    let fy = ly + ddy as f64;
                    let (sc, _) = eval_ncc(a_coarse, b_coarse, fx, fy, eff_s, 1);
                    if sc > best.3 {
                        *best = (fx, fy, rel_scale, sc);
                    }
                }
            }
        };

        // Primary translation search at scale = 1.0
        search_scale(1.0, &mut best_c);

        // If constant-scale correlation is modest, check pinch-zoom scales (covering both mild
        // and rapid iPhone pinch-in/out steps), requiring +0.03 NCC margin over unit scale so
        // static HUD edges never inject spurious zoom drift on pure-pan clips.
        if best_c.3 < 0.78 {
            let mut zoom_best = best_c;
            for &rel_s in &[0.76_f64, 0.84, 0.92, 1.08, 1.18, 1.30] {
                search_scale(rel_s, &mut zoom_best);
            }
            if zoom_best.3 >= best_c.3 + 0.03 {
                best_c = zoom_best;
            }
        }
    }

    if best_c.3 < MIN_PAIR_NCC - 0.08 {
        return None;
    }

    // Level 1 (320px medium) refinement
    let c_to_m = med_fac_a / coarse_fac_a.max(1e-6);
    let m_dx0 = best_c.0 * c_to_m;
    let m_dy0 = best_c.1 * c_to_m;
    let rel_scale0 = best_c.2;
    let mut best_m = (m_dx0, m_dy0, rel_scale0, -1.0_f64);

    let scale_cands: Vec<f64> = if (rel_scale0 - 1.0).abs() < 1e-4 {
        vec![1.0]
    } else {
        vec![
            rel_scale0 - 0.04,
            rel_scale0 - 0.02,
            rel_scale0,
            rel_scale0 + 0.02,
            rel_scale0 + 0.04,
        ]
    };

    for &rs in &scale_cands {
        let eff_s = base_m_scale * rs;
        let cx_adj = (b_med.w as f64) * 0.5 * base_m_scale * (rel_scale0 - rs);
        let cy_adj = (b_med.h as f64) * 0.5 * base_m_scale * (rel_scale0 - rs);
        let rx0 = (m_dx0 + cx_adj).round();
        let ry0 = (m_dy0 + cy_adj).round();
        for ddy in -4..=4 {
            for ddx in -4..=4 {
                let fx = rx0 + ddx as f64;
                let fy = ry0 + ddy as f64;
                let (sc, _) = eval_ncc(a_med, b_med, fx, fy, eff_s, 1);
                if sc > best_m.3 {
                    best_m = (fx, fy, rs, sc);
                }
            }
        }
    }

    if best_m.3 < MIN_PAIR_NCC {
        return None;
    }

    // Convert medium-res transform back to full-res pixel coordinates and refine at full res
    let full_dx0 = best_m.0 / med_fac_a;
    let full_dy0 = best_m.1 / med_fac_a;
    let full_scale = best_m.2;
    let (full_dx, full_dy, full_ncc) =
        refine_full_res(a_full, b_full, full_dx0, full_dy0, full_scale);
    if full_ncc < MIN_PAIR_NCC {
        return None;
    }
    Some((full_dx, full_dy, full_scale, full_ncc))
}

#[inline]
fn median_u8(vals: &mut [u8]) -> u8 {
    let n = vals.len();
    if n == 1 {
        return vals[0];
    }
    if n == 2 {
        return ((vals[0] as u16 + vals[1] as u16) / 2) as u8;
    }
    vals.sort_unstable();
    let mid = n / 2;
    if n % 2 == 1 {
        vals[mid]
    } else {
        ((vals[mid - 1] as u16 + vals[mid] as u16) / 2) as u8
    }
}

/// Interior Laplacian variance proxy on the 320px grayscale pyramid. Higher values indicate
/// crisper frames with less panning motion blur.
fn compute_gray_sharpness(im: &GrayImage) -> f64 {
    if im.w < 8 || im.h < 8 {
        return 0.0;
    }
    let x0 = ((im.w as f64) * 0.20).floor() as usize;
    let x1 = ((im.w as f64) * 0.80).ceil() as usize;
    let y0 = ((im.h as f64) * 0.20).floor() as usize;
    let y1 = ((im.h as f64) * 0.80).ceil() as usize;
    let x0 = x0.max(1);
    let y0 = y0.max(1);
    let x1 = x1.min(im.w - 1);
    let y1 = y1.min(im.h - 1);
    if x1 <= x0 || y1 <= y0 {
        return 0.0;
    }
    let mut sum_sq = 0.0_f64;
    let mut count = 0usize;
    for y in y0..y1 {
        let r = y * im.w;
        for x in x0..x1 {
            let lap = 4.0 * (im.data[r + x] as f64)
                - (im.data[r + x - 1] as f64)
                - (im.data[r + x + 1] as f64)
                - (im.data[r - im.w + x] as f64)
                - (im.data[r + im.w + x] as f64);
            sum_sq += lap * lap;
            count += 1;
        }
    }
    if count == 0 {
        0.0
    } else {
        sum_sq / (count as f64)
    }
}

/// Fill uncovered mosaic corners (created when a camera pans diagonally) by clamping to the
/// nearest valid border pixel. Eliminates pitch-black corner triangles that confuse scenery
/// classification without altering any covered base pixel.
fn fill_uncovered_border(mosaic: &mut RgbImage, valid: &[bool]) {
    let w = mosaic.width() as usize;
    let h = mosaic.height() as usize;
    if w == 0 || h == 0 || valid.iter().all(|&v| v) {
        return;
    }
    let mut filled = valid.to_vec();
    let raw = mosaic.as_mut();

    // Pass 1: horizontal nearest-valid clamping for every row that has valid pixels.
    let mut left_idx = vec![usize::MAX; w];
    let mut right_idx = vec![usize::MAX; w];
    for y in 0..h {
        let row_off = y * w;
        let mut last = usize::MAX;
        for x in 0..w {
            if valid[row_off + x] {
                last = x;
            }
            left_idx[x] = last;
        }
        if last == usize::MAX {
            continue;
        }
        let mut next = usize::MAX;
        for x in (0..w).rev() {
            if valid[row_off + x] {
                next = x;
            }
            right_idx[x] = next;
        }
        for x in 0..w {
            if valid[row_off + x] {
                continue;
            }
            let src_x = match (left_idx[x], right_idx[x]) {
                (usize::MAX, r) => r,
                (l, usize::MAX) => l,
                (l, r) => {
                    if x - l <= r - x { l } else { r }
                }
            };
            if src_x != usize::MAX {
                let s_off = (row_off + src_x) * 3;
                let d_off = (row_off + x) * 3;
                raw[d_off] = raw[s_off];
                raw[d_off + 1] = raw[s_off + 1];
                raw[d_off + 2] = raw[s_off + 2];
                filled[row_off + x] = true;
            }
        }
    }

    // Pass 2: vertical nearest-valid clamping for any fully uncovered top/bottom rows.
    let mut up_idx = vec![usize::MAX; h];
    let mut down_idx = vec![usize::MAX; h];
    for x in 0..w {
        let mut last = usize::MAX;
        for y in 0..h {
            if filled[y * w + x] {
                last = y;
            }
            up_idx[y] = last;
        }
        if last == usize::MAX {
            continue;
        }
        let mut next = usize::MAX;
        for y in (0..h).rev() {
            if filled[y * w + x] {
                next = y;
            }
            down_idx[y] = next;
        }
        for y in 0..h {
            if filled[y * w + x] {
                continue;
            }
            let src_y = match (up_idx[y], down_idx[y]) {
                (usize::MAX, d) => d,
                (u, usize::MAX) => u,
                (u, d) => {
                    if y - u <= d - y { u } else { d }
                }
            };
            if src_y != usize::MAX {
                let s_off = (src_y * w + x) * 3;
                let d_off = (y * w + x) * 3;
                raw[d_off] = raw[s_off];
                raw[d_off + 1] = raw[s_off + 1];
                raw[d_off + 2] = raw[s_off + 2];
            }
        }
    }
}

/// Attempt to stitch sequential video frames (or overlapping screenshots) directly into one
/// clean, HUD-cleaned, hero-erased full-base panorama image.
///
/// Returns `None` if frames cannot be confidently registered into one coherent mosaic (e.g.
/// abrupt jump cuts, extreme zoom jumps, or disjoint screenshots), so the caller can fall back
/// to lattice-based multi-frame fusion.
pub fn stitch_frames_to_mosaic(frames: &[RgbImage]) -> Option<StitchResult> {
    let t0 = Instant::now();
    let n = frames.len();
    if n < 2 {
        return None;
    }

    // Precompute coarse & medium grayscale pyramids once for all frames.
    let mut coarse: Vec<(GrayImage, f64)> = Vec::with_capacity(n);
    let mut med: Vec<(GrayImage, f64)> = Vec::with_capacity(n);
    let mut frame_sharpness: Vec<f64> = Vec::with_capacity(n);
    for f in frames {
        coarse.push(downsample_gray(f, COARSE_W));
        let m = downsample_gray(f, MED_W);
        frame_sharpness.push(compute_gray_sharpness(&m.0));
        med.push(m);
    }

    let identity = FrameTransform { tx: 0.0, ty: 0.0, scale: 1.0 };
    let register = |anchor: usize, target: usize, previous: &FrameTransform| {
        let (dx, dy, scale, ncc) = register_pair(
            &frames[anchor],
            &frames[target],
            &coarse[anchor].0,
            &coarse[target].0,
            coarse[anchor].1,
            coarse[target].1,
            &med[anchor].0,
            &med[target].0,
            med[anchor].1,
            med[target].1,
        )?;
        let scale = previous.scale * scale;
        (0.45..=2.25).contains(&scale).then_some((
            FrameTransform {
                tx: previous.tx + previous.scale * dx,
                ty: previous.ty + previous.scale * dy,
                scale,
            },
            ncc,
        ))
    };
    let mut pair_nccs = Vec::with_capacity(n - 1);

    // Pair each cleanly registered frame index with its world transform. Dropping an outlier
    // frame (e.g. an iOS Control Center swipe at the end of a recording or a blurry transition)
    // keeps the panorama fast instead of falling back to an expensive multi-frame full pass.
    let (frame_indices, xforms): (Vec<usize>, Vec<FrameTransform>) = if n <= 5 {
        // A short clip can skip intermediate zoom steps. Choose the strongest
        // overlap and cache each edge so we never register the same pair twice.
        let mut transforms = vec![None; n];
        transforms[0] = Some(identity);
        let mut best_edges = vec![None; n];
        let mut anchor = 0;
        for _ in 1..n {
            let previous = transforms[anchor].as_ref()?;
            for (target, edge) in best_edges.iter_mut().enumerate() {
                if transforms[target].is_some() {
                    continue;
                }
                if let Some(candidate) = register(anchor, target, previous) {
                    if edge.as_ref().is_none_or(|(_, ncc)| candidate.1 > *ncc) {
                        *edge = Some(candidate);
                    }
                }
            }
            let (target, _) = best_edges.iter().enumerate()
                .filter_map(|(i, e)| e.as_ref().map(|(_, ncc)| (i, *ncc)))
                .max_by(|(ia, a), (ib, b)| a.total_cmp(b).then_with(|| ib.cmp(ia)))?;
            let (transform, ncc) = best_edges[target].take()?;
            transforms[target] = Some(transform);
            pair_nccs.push(ncc);
            anchor = target;
        }
        let xfs = transforms.into_iter().collect::<Option<Vec<_>>>()?;
        ((0..n).collect(), xfs)
    } else {
        // Walk outward from a seed frame, anchoring directly to the seed when overlap is strong
        // (zero cumulative drift) and otherwise to the nearest registered neighbors. Skipping
        // isolated outlier frames (control-center swipes, notification sheets, motion blur)
        // keeps stitching robust on real phone recordings.
        let try_from_seed = |seed: usize| -> (Vec<usize>, Vec<FrameTransform>, Vec<f64>) {
            let mut slots: Vec<Option<FrameTransform>> = vec![None; n];
            slots[seed] = Some(identity);
            let mut nccs = Vec::with_capacity(n);

            // Walk forward from seed + 1 .. n
            for target in (seed + 1)..n {
                let prev_unit_scale = (seed..target)
                    .rev()
                    .find_map(|a| slots[a])
                    .is_some_and(|tf| (tf.scale - 1.0).abs() < 0.05);
                // Only try direct-to-seed anchoring when we are still at unit zoom relative to
                // the seed; during a pinch-zoom clip, matching the nearest neighbor hits scale=1.0
                // immediately instead of running a 6-scale zoom search against the distant seed.
                let direct = if target >= seed + 2 && prev_unit_scale {
                    register(seed, target, &identity).filter(|(_, ncc)| *ncc >= 0.72)
                } else {
                    None
                };
                let hit = direct.or_else(|| {
                    (seed..target)
                        .rev()
                        .filter(|&a| slots[a].is_some())
                        .take(3)
                        .find_map(|anchor| register(anchor, target, slots[anchor].as_ref().unwrap()))
                });
                if let Some((tf, ncc)) = hit {
                    slots[target] = Some(tf);
                    nccs.push(ncc);
                }
            }

            // Walk backward from seed - 1 ..= 0
            for target in (0..seed).rev() {
                let prev_unit_scale = ((target + 1)..=seed)
                    .find_map(|a| slots[a])
                    .is_some_and(|tf| (tf.scale - 1.0).abs() < 0.05);
                let direct = if target + 2 <= seed && prev_unit_scale {
                    register(seed, target, &identity).filter(|(_, ncc)| *ncc >= 0.72)
                } else {
                    None
                };
                let hit = direct.or_else(|| {
                    ((target + 1)..=seed)
                        .filter(|&a| slots[a].is_some())
                        .take(3)
                        .find_map(|anchor| register(anchor, target, slots[anchor].as_ref().unwrap()))
                });
                if let Some((tf, ncc)) = hit {
                    slots[target] = Some(tf);
                    nccs.push(ncc);
                }
            }

            let mut idxs = Vec::with_capacity(n);
            let mut xfs = Vec::with_capacity(n);
            for (i, tf_opt) in slots.into_iter().enumerate() {
                if let Some(tf) = tf_opt {
                    idxs.push(i);
                    xfs.push(tf);
                }
            }
            (idxs, xfs, nccs)
        };

        let min_keep = (n / 2).max(3);
        let mut best_run = try_from_seed(0);
        // If the opening frame was a menu/blur/zoom-outlier, retry seeded from the clip midpoint.
        if best_run.0.len() < n - 2 {
            let mid_run = try_from_seed(n / 2);
            if mid_run.0.len() > best_run.0.len() {
                best_run = mid_run;
            }
        }
        if best_run.0.len() < min_keep || best_run.2.is_empty() {
            return None;
        }
        pair_nccs = best_run.2;
        (best_run.0, best_run.1)
    };

    let aligned_sharpness: Vec<f64> = frame_indices
        .iter()
        .map(|&i| frame_sharpness[i])
        .collect();

    // Compute union bounding box in world (seed-frame) pixel coordinates.
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut max_shift = 0.0_f64;
    let mut min_scale = f64::INFINITY;

    for (&fi, tf) in frame_indices.iter().zip(&xforms) {
        let (fw, fh) = frames[fi].dimensions();
        min_x = min_x.min(tf.tx);
        min_y = min_y.min(tf.ty);
        max_x = max_x.max(tf.tx + tf.scale * (fw as f64));
        max_y = max_y.max(tf.ty + tf.scale * (fh as f64));
        max_shift = max_shift.max(tf.tx.hypot(tf.ty));
        min_scale = min_scale.min(tf.scale);
    }

    let union_w = (max_x - min_x).max(1.0);
    let union_h = (max_y - min_y).max(1.0);
    let (w0, h0) = frames[frame_indices[0]].dimensions();
    if union_w > (w0 as f64) * MAX_MOSAIC_RATIO || union_h > (h0 as f64) * MAX_MOSAIC_RATIO {
        return None;
    }

    // When a clip pinches in (`min_scale < 1.0`), preserve zoomed-in detail up to MAX_MOSAIC_EDGE
    // rather than downscaling zoomed frames back to the zoomed-out seed resolution.
    let max_dim = union_w.max(union_h);
    let desired_scale = (1.0 / min_scale.max(0.5)).clamp(1.0, 1.6);
    let out_scale = desired_scale.min((MAX_MOSAIC_EDGE as f64) / max_dim);
    let out_w = (union_w * out_scale).round().max(1.0) as u32;
    let out_h = (union_h * out_scale).round().max(1.0) as u32;
    let inv_out = 1.0 / out_scale;

    // Precompute per-frame inverse mapping constants for tight inner loop.
    struct FrameProj<'a> {
        raw: &'a [u8],
        w: usize,
        h: usize,
        wf: f64,
        hf: f64,
        tx: f64,
        ty: f64,
        scale: f64,
        inv_s: f64,
        unit_scale: bool,
    }
    let projs: Vec<FrameProj<'_>> = frame_indices.iter().zip(&xforms)
        .map(|(&fi, tf)| {
            let frame = &frames[fi];
            let (fw, fh) = frame.dimensions();
            FrameProj {
                raw: frame.as_raw(),
                w: fw as usize,
                h: fh as usize,
                wf: fw as f64,
                hf: fh as f64,
                tx: tf.tx,
                ty: tf.ty,
                scale: tf.scale,
                inv_s: 1.0 / tf.scale,
                unit_scale: (tf.scale - 1.0).abs() < 1e-4 && (out_scale - 1.0).abs() < 1e-4,
            }
        })
        .collect();

    let k_max = projs.len();
    let mut mosaic = RgbImage::new(out_w, out_h);
    let mut valid = vec![false; (out_w as usize) * (out_h as usize)];
    let mut clean_samples: Vec<(f64, u8, u8, u8)> = Vec::with_capacity(k_max);
    let mut clean_r: Vec<u8> = Vec::with_capacity(k_max);
    let mut clean_g: Vec<u8> = Vec::with_capacity(k_max);
    let mut clean_b: Vec<u8> = Vec::with_capacity(k_max);

    for oy in 0..out_h {
        let wy = min_y + (oy as f64) * inv_out;
        let row_off = (oy as usize) * (out_w as usize);
        for ox in 0..out_w {
            let wx = min_x + (ox as f64) * inv_out;
            clean_samples.clear();
            // When only HUD/edge pixels cover a panorama border pixel, pick the single
            // sample farthest from any frame edge so fixed UI buttons do not stack 5x.
            let mut best_fallback_dist = -1.0_f64;
            let mut best_fallback_px = [0_u8; 3];

            for p in &projs {
                let sx = (wx - p.tx) * p.inv_s;
                let sy = (wy - p.ty) * p.inv_s;
                if sx < 0.0 || sy < 0.0 || sx >= (p.w - 1) as f64 || sy >= (p.h - 1) as f64 {
                    continue;
                }
                let (r, g, b) = if p.unit_scale {
                    let xi = sx.round() as usize;
                    let yi = sy.round() as usize;
                    let off = (yi * p.w + xi) * 3;
                    (p.raw[off], p.raw[off + 1], p.raw[off + 2])
                } else {
                    let x0 = sx.floor() as usize;
                    let y0 = sy.floor() as usize;
                    let fx = (sx - x0 as f64) as f32;
                    let fy = (sy - y0 as f64) as f32;
                    let w00 = (1.0 - fx) * (1.0 - fy);
                    let w10 = fx * (1.0 - fy);
                    let w01 = (1.0 - fx) * fy;
                    let w11 = fx * fy;
                    let o00 = (y0 * p.w + x0) * 3;
                    let o10 = o00 + 3;
                    let o01 = ((y0 + 1) * p.w + x0) * 3;
                    let o11 = o01 + 3;
                    let ch = |c: usize| -> u8 {
                        (w00 * (p.raw[o00 + c] as f32)
                            + w10 * (p.raw[o10 + c] as f32)
                            + w01 * (p.raw[o01 + c] as f32)
                            + w11 * (p.raw[o11 + c] as f32))
                            .round()
                            .clamp(0.0, 255.0) as u8
                    };
                    (ch(0), ch(1), ch(2))
                };

                if !is_clash_hud_pixel(sx, sy, p.wf, p.hf) {
                    clean_samples.push((p.scale, r, g, b));
                } else {
                    let edge_dist = (sx / p.wf)
                        .min(1.0 - sx / p.wf)
                        .min(sy / p.hf)
                        .min(1.0 - sy / p.hf);
                    if edge_dist > best_fallback_dist {
                        best_fallback_dist = edge_dist;
                        best_fallback_px = [r, g, b];
                    }
                }
            }

            if !clean_samples.is_empty() {
                // On pinch-zoom clips, prefer samples near the most zoomed-in scale covering this
                // pixel (smaller `scale` = higher native detail) so zoomed-out overview frames do
                // not soften buildings that zoomed-in frames already captured crisply.
                let finest = clean_samples
                    .iter()
                    .map(|s| s.0)
                    .fold(f64::INFINITY, f64::min);
                let scale_cap = finest * 1.20;
                clean_r.clear();
                clean_g.clear();
                clean_b.clear();
                for &(sc, r, g, b) in &clean_samples {
                    if sc <= scale_cap {
                        clean_r.push(r);
                        clean_g.push(g);
                        clean_b.push(b);
                    }
                }
                let px = [
                    median_u8(&mut clean_r),
                    median_u8(&mut clean_g),
                    median_u8(&mut clean_b),
                ];
                mosaic.put_pixel(ox, oy, Rgb(px));
                valid[row_off + (ox as usize)] = true;
            } else if best_fallback_dist >= 0.0 {
                mosaic.put_pixel(ox, oy, Rgb(best_fallback_px));
                valid[row_off + (ox as usize)] = true;
            }
        }
    }

    fill_uncovered_border(&mut mosaic, &valid);

    let mean_pair_ncc = pair_nccs.iter().sum::<f64>() / (pair_nccs.len() as f64);
    let is_panning = max_shift > (w0.min(h0) as f64) * 0.04;

    Some(StitchResult {
        mosaic,
        frame_indices,
        transforms: xforms,
        world_origin: [min_x, min_y],
        mean_pair_ncc: round_n(mean_pair_ncc, 4),
        is_panning,
        stitch_ms: round_n(t0.elapsed().as_secs_f64() * 1000.0, 1),
        out_scale,
        frame_sharpness: aligned_sharpness,
    })
}
