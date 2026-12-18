//! Image preprocessing, bilinear feature sampling, isometric diamond unwarping, and occlusion masks.
//!

use image::{imageops::FilterType, Rgb, RgbImage};

use crate::schema::{HALF_GRID, NATIVE_GRID_STEP_X, NATIVE_GRID_STEP_Y, PLAYABLE_GRID_SIZE};

#[derive(Clone, Copy, Debug)]
pub struct TileMeta {
    pub tx: u32,
    pub ty: u32,
    pub cw: u32,
    pub ch: u32,
    pub fac: f32,
}

/// Build 1 overview + 4 overlapping 60% quadrants (matching `FastBaseParserPipeline._build_tiles`).
pub fn build_tiles(w: u32, h: u32, multi_tile: bool) -> Vec<(u32, u32, u32, u32)> {
    let mut tiles = vec![(0, 0, w, h)];
    if multi_tile && w.max(h) >= 900 {
        let qw = ((w as f64) * 0.60) as u32;
        let qh = ((h as f64) * 0.60) as u32;
        tiles.push((0, 0, qw, qh));
        tiles.push((w - qw, 0, w, qh));
        tiles.push((0, h - qh, qw, h));
        tiles.push((w - qw, h - qh, w, h));
    }
    tiles
}

/// Top-left letterbox crop into `[3, S, S]` CHW float32 in `[0, 1]` with pad color `(52, 59, 50)`.
pub fn prepare_detector_tile(
    img: &RgbImage,
    rect: (u32, u32, u32, u32),
    input_size: usize,
) -> (Vec<f32>, TileMeta) {
    let (x1, y1, x2, y2) = rect;
    let cw = x2 - x1;
    let ch = y2 - y1;
    let s = input_size as f32;
    let fac = (s / cw as f32).min(s / ch as f32);
    let nw = ((cw as f32) * fac).round().max(1.0) as u32;
    let nh = ((ch as f32) * fac).round().max(1.0) as u32;

    let cropped = image::imageops::crop_imm(img, x1, y1, cw, ch).to_image();
    let resized = image::imageops::resize(&cropped, nw, nh, FilterType::Triangle);

    let plane = input_size * input_size;
    let mut out = vec![0.0_f32; 3 * plane];
    let pr = 52.0 / 255.0;
    let pg = 59.0 / 255.0;
    let pb = 50.0 / 255.0;
    out[0..plane].fill(pr);
    out[plane..2 * plane].fill(pg);
    out[2 * plane..3 * plane].fill(pb);

    let rw = (nw as usize).min(input_size);
    let rh = (nh as usize).min(input_size);
    let raw = resized.as_raw();
    for y in 0..rh {
        let dst_row = y * input_size;
        let src_row = y * (nw as usize) * 3;
        for x in 0..rw {
            let si = src_row + x * 3;
            let di = dst_row + x;
            out[di] = raw[si] as f32 / 255.0;
            out[plane + di] = raw[si + 1] as f32 / 255.0;
            out[2 * plane + di] = raw[si + 2] as f32 / 255.0;
        }
    }

    (
        out,
        TileMeta {
            tx: x1,
            ty: y1,
            cw,
            ch,
            fac,
        },
    )
}

/// Center-letterboxed `[3, S, S]` float32 tensor in `[0, 1]` matching `prepare_scenery_tensor`.
pub fn prepare_scenery_tensor(img: &RgbImage, input_size: usize) -> Vec<f32> {
    let (w, h) = img.dimensions();
    let fac = (input_size as f64) / (w.max(h).max(1) as f64);
    let nw = ((w as f64) * fac).round().max(1.0) as u32;
    let nh = ((h as f64) * fac).round().max(1.0) as u32;
    let resized = image::imageops::resize(img, nw, nh, FilterType::Triangle);

    let ox = (input_size.saturating_sub(nw as usize)) / 2;
    let oy = (input_size.saturating_sub(nh as usize)) / 2;
    let plane = input_size * input_size;
    let mut out = vec![0.0_f32; 3 * plane];
    out[0..plane].fill(28.0 / 255.0);
    out[plane..2 * plane].fill(32.0 / 255.0);
    out[2 * plane..3 * plane].fill(28.0 / 255.0);

    let raw = resized.as_raw();
    let rw = (nw as usize).min(input_size - ox);
    let rh = (nh as usize).min(input_size - oy);
    for y in 0..rh {
        let dst_row = (oy + y) * input_size + ox;
        let src_row = y * (nw as usize) * 3;
        for x in 0..rw {
            let si = src_row + x * 3;
            let di = dst_row + x;
            out[di] = raw[si] as f32 / 255.0;
            out[plane + di] = raw[si + 1] as f32 / 255.0;
            out[2 * plane + di] = raw[si + 2] as f32 / 255.0;
        }
    }
    out
}

/// Exact PyTorch `F.grid_sample(align_corners=False, padding_mode="zeros", mode="bilinear")`
/// for a single CHW tensor `[C, H, W]` at normalized coords `(nx, ny)` in `[-1, 1]`.
#[inline]
pub fn grid_sample_pixel_chw(
    feat: &[f32],
    c: usize,
    h: usize,
    w: usize,
    nx: f32,
    ny: f32,
    out: &mut [f32],
) {
    let ix = ((nx + 1.0) * (w as f32) - 1.0) * 0.5;
    let iy = ((ny + 1.0) * (h as f32) - 1.0) * 0.5;

    let x0 = ix.floor() as isize;
    let y0 = iy.floor() as isize;
    let x1 = x0 + 1;
    let y1 = y0 + 1;

    let wx1 = ix - x0 as f32;
    let wy1 = iy - y0 as f32;
    let wx0 = 1.0 - wx1;
    let wy0 = 1.0 - wy1;

    let w00 = wx0 * wy0;
    let w01 = wx1 * wy0;
    let w10 = wx0 * wy1;
    let w11 = wx1 * wy1;

    let hi = h as isize;
    let wi = w as isize;
    let in_y0 = y0 >= 0 && y0 < hi;
    let in_y1 = y1 >= 0 && y1 < hi;
    let in_x0 = x0 >= 0 && x0 < wi;
    let in_x1 = x1 >= 0 && x1 < wi;

    let plane = h * w;
    let row0 = if in_y0 { (y0 as usize) * w } else { 0 };
    let row1 = if in_y1 { (y1 as usize) * w } else { 0 };
    let col0 = if in_x0 { x0 as usize } else { 0 };
    let col1 = if in_x1 { x1 as usize } else { 0 };

    let v00 = in_y0 && in_x0;
    let v01 = in_y0 && in_x1;
    let v10 = in_y1 && in_x0;
    let v11 = in_y1 && in_x1;

    for ch in 0..c {
        let base = ch * plane;
        let mut acc = 0.0_f32;
        if v00 {
            acc += feat[base + row0 + col0] * w00;
        }
        if v01 {
            acc += feat[base + row0 + col1] * w01;
        }
        if v10 {
            acc += feat[base + row1 + col0] * w10;
        }
        if v11 {
            acc += feat[base + row1 + col1] * w11;
        }
        out[ch] = acc;
    }
}

/// Sample one scale-normalized `[3, P, P]` RGB patch at overview pixel center `(cx, cy)`
pub fn sample_single_tile_rgb_patch(
    ov_chw: &[f32],
    img_s: usize,
    cx: f32,
    cy: f32,
    sx_ov: f32,
    sy_ov: f32,
    patch_size: usize,
    dst: &mut [f32],
) {
    let p = patch_size;
    let plane = p * p;
    let inv_s = 2.0 / (img_s as f32);
    let mut rgb = [0.0_f32; 3];
    for py in 0..p {
        let rel_y = -1.75 + (2.80 * py as f32) / ((p - 1) as f32);
        let y_px = cy + rel_y * sy_ov;
        let ny = y_px * inv_s - 1.0;
        for px in 0..p {
            let rel_x = -1.25 + (2.50 * px as f32) / ((p - 1) as f32);
            let x_px = cx + rel_x * sx_ov;
            let nx = x_px * inv_s - 1.0;
            grid_sample_pixel_chw(ov_chw, 3, img_s, img_s, nx, ny, &mut rgb);
            let idx = py * p + px;
            dst[idx] = rgb[0];
            dst[plane + idx] = rgb[1];
            dst[2 * plane + idx] = rgb[2];
        }
    }
}

/// Project 2D building bounding boxes onto 44x44 isometric cells visually behind them.
pub fn compute_sprite_occlusion_grid(
    boxes_xyxy: &[[f64; 4]],
    box_depths: &[f64],
    scale: f64,
    origin: [f64; 2],
) -> Vec<f32> {
    let mut occ = vec![0.0_f32; PLAYABLE_GRID_SIZE * PLAYABLE_GRID_SIZE];
    if boxes_xyxy.is_empty() {
        return occ;
    }
    let sx = NATIVE_GRID_STEP_X * scale;
    let sy = NATIVE_GRID_STEP_Y * scale;
    let dx_side = 6.0 * scale;
    let pad = 3.0 * scale;

    for iu in 0..PLAYABLE_GRID_SIZE {
        let u = (iu as f64) - (HALF_GRID as f64) + 0.5;
        for iv in 0..PLAYABLE_GRID_SIZE {
            let v = (iv as f64) - (HALF_GRID as f64) + 0.5;
            let px = origin[0] + sx * (u - v);
            let py_base = origin[1] + sy * (u + v);
            let py_mid = py_base - 9.0 * scale;
            let py_top = py_base - 18.0 * scale;
            let cell_depth = u + v;

            let mut best = 0.0_f32;
            for (b, &bdepth) in boxes_xyxy.iter().zip(box_depths.iter()) {
                if cell_depth > bdepth + 1.0 {
                    continue;
                }
                let bx1 = b[0] - pad;
                let by1 = b[1] - pad;
                let bx2 = b[2] + pad;
                let by2 = b[3] + pad;

                let h1 = px >= bx1 && px <= bx2 && py_base >= by1 && py_base <= by2;
                let h2 = px >= bx1 && px <= bx2 && py_mid >= by1 && py_mid <= by2;
                let h3 = px >= bx1 && px <= bx2 && py_top >= by1 && py_top <= by2;
                let h4 = (((px - dx_side >= bx1) && (px - dx_side <= bx2))
                    || ((px + dx_side >= bx1) && (px + dx_side <= bx2)))
                    && py_mid >= by1
                    && py_mid <= by2;
                let frac = 0.25
                    * ((h1 as u8 + h2 as u8 + h3 as u8 + h4 as u8) as f32);
                if frac > best {
                    best = frac;
                }
            }
            occ[iu * PLAYABLE_GRID_SIZE + iv] = best;
        }
    }
    occ
}

#[inline]
fn reflect101(mut idx: isize, len: isize) -> usize {
    if len <= 1 {
        return 0;
    }
    loop {
        if idx < 0 {
            idx = -idx;
        } else if idx >= len {
            idx = 2 * len - 2 - idx;
        } else {
            return idx as usize;
        }
    }
}

/// Build a `[4, out_size, out_size]` CHW supercharge diamond crop via affine unwarping.
pub fn extract_diamond_crop(
    img: &RgbImage,
    ground_xy: [f64; 2],
    footprint_tiles: usize,
    sx: f64,
    sy: f64,
    out_size: usize,
    pad_ratio: f64,
    boxes_xyxy: &[[f64; 4]],
    depths: &[f64],
    target_idx: usize,
    target_depth: f64,
) -> Vec<f32> {
    let (w, h) = img.dimensions();
    let wi = w as isize;
    let hi = h as isize;
    let raw = img.as_raw();

    // Pre-filter foreground occluding boxes (matching `build_neighbor_occlusion_mask`).
    let mut fg_boxes: Vec<[f64; 4]> = Vec::new();
    for (i, (b, &d)) in boxes_xyxy.iter().zip(depths.iter()).enumerate() {
        if i == target_idx || d <= target_depth + 0.25 {
            continue;
        }
        let ix1 = b[0].floor().max(0.0);
        let iy1 = b[1].floor().max(0.0);
        let ix2 = b[2].ceil().min(w as f64);
        let iy2 = b[3].ceil().min(h as f64);
        if ix2 > ix1 && iy2 > iy1 {
            fg_boxes.push([ix1, iy1, ix2, iy2]);
        }
    }

    let half = 0.5 * (footprint_tiles as f64) * pad_ratio;
    let gx = ground_xy[0];
    let gy = ground_xy[1];
    let inv_denom = 1.0 / ((out_size - 1) as f64);
    let plane = out_size * out_size;
    let mut out = vec![0.0_f32; 4 * plane];

    for dy in 0..out_size {
        let v = (dy as f64) * inv_denom;
        for dx in 0..out_size {
            let u = (dx as f64) * inv_denom;
            // Closed-form inverse of the 4-corner isometric diamond -> [0, S-1]^2 mapping:
            // Top(0,0)=(gx, gy-2*sy*half), Right(1,0)=(gx+2*sx*half, gy),
            // Bottom(1,1)=(gx, gy+2*sy*half), Left(0,1)=(gx-2*sx*half, gy)
            let src_x = gx + 2.0 * sx * half * (u - v);
            let src_y = gy + 2.0 * sy * half * (u + v - 1.0);

            let x0 = src_x.floor() as isize;
            let y0 = src_y.floor() as isize;
            let fx = (src_x - x0 as f64) as f32;
            let fy = (src_y - y0 as f64) as f32;
            let w00 = (1.0 - fx) * (1.0 - fy);
            let w01 = fx * (1.0 - fy);
            let w10 = (1.0 - fx) * fy;
            let w11 = fx * fy;

            // RGB with REFLECT_101 border
            let rx0 = reflect101(x0, wi);
            let rx1 = reflect101(x0 + 1, wi);
            let ry0 = reflect101(y0, hi);
            let ry1 = reflect101(y0 + 1, hi);
            let i00 = (ry0 * (w as usize) + rx0) * 3;
            let i01 = (ry0 * (w as usize) + rx1) * 3;
            let i10 = (ry1 * (w as usize) + rx0) * 3;
            let i11 = (ry1 * (w as usize) + rx1) * 3;

            let dst_idx = dy * out_size + dx;
            for c in 0..3 {
                let val = raw[i00 + c] as f32 * w00
                    + raw[i01 + c] as f32 * w01
                    + raw[i10 + c] as f32 * w10
                    + raw[i11 + c] as f32 * w11;
                out[c * plane + dst_idx] = val / 255.0;
            }

            // Edge visibility mask with CONSTANT(0.0) border
            let sample_vis = |px: isize, py: isize| -> f32 {
                if px < 0 || py < 0 || px >= wi || py >= hi {
                    return 0.0;
                }
                let pxf = px as f64;
                let pyf = py as f64;
                for b in &fg_boxes {
                    if pxf >= b[0] && pxf < b[2] && pyf >= b[1] && pyf < b[3] {
                        return 0.0;
                    }
                }
                1.0
            };
            let vis = sample_vis(x0, y0) * w00
                + sample_vis(x0 + 1, y0) * w01
                + sample_vis(x0, y0 + 1) * w10
                + sample_vis(x0 + 1, y0 + 1) * w11;
            out[3 * plane + dst_idx] = vis;
        }
    }

    out
}

/// Warp an RGB frame into a reference lattice's pixel space (pure scale + translation,
/// matching `_warp_frame_to_reference_lattice` in `src/predict_video.py`).
pub fn warp_frame_to_reference_lattice(
    src: &RgbImage,
    src_origin: [f64; 2],
    src_step: [f64; 2],
    ref_origin: [f64; 2],
    ref_step: [f64; 2],
    ref_w: u32,
    ref_h: u32,
) -> RgbImage {
    let (sw, sh) = src.dimensions();
    let swi = sw as isize;
    let shi = sh as isize;
    let sraw = src.as_raw();
    let mut dst = RgbImage::new(ref_w, ref_h);

    let ax = ref_step[0] / src_step[0].max(1e-6);
    let ay = ref_step[1] / src_step[1].max(1e-6);
    let inv_ax = 1.0 / ax.max(1e-6);
    let inv_ay = 1.0 / ay.max(1e-6);
    let tx = ref_origin[0] - ax * src_origin[0];
    let ty = ref_origin[1] - ay * src_origin[1];

    for y in 0..ref_h {
        let sy = (y as f64 - ty) * inv_ay;
        let y0 = (sy.floor() as isize).clamp(0, shi - 1) as usize;
        let y1 = (sy.floor() as isize + 1).clamp(0, shi - 1) as usize;
        let fy = (sy - sy.floor()) as f32;
        for x in 0..ref_w {
            let sx = (x as f64 - tx) * inv_ax;
            let x0 = (sx.floor() as isize).clamp(0, swi - 1) as usize;
            let x1 = (sx.floor() as isize + 1).clamp(0, swi - 1) as usize;
            let fx = (sx - sx.floor()) as f32;

            let w00 = (1.0 - fx) * (1.0 - fy);
            let w01 = fx * (1.0 - fy);
            let w10 = (1.0 - fx) * fy;
            let w11 = fx * fy;

            let i00 = (y0 * (sw as usize) + x0) * 3;
            let i01 = (y0 * (sw as usize) + x1) * 3;
            let i10 = (y1 * (sw as usize) + x0) * 3;
            let i11 = (y1 * (sw as usize) + x1) * 3;

            let mut px = [0u8; 3];
            for c in 0..3 {
                let v = sraw[i00 + c] as f32 * w00
                    + sraw[i01 + c] as f32 * w01
                    + sraw[i10 + c] as f32 * w10
                    + sraw[i11 + c] as f32 * w11;
                px[c] = v.round().clamp(0.0, 255.0) as u8;
            }
            dst.put_pixel(x, y, Rgb(px));
        }
    }
    dst
}
