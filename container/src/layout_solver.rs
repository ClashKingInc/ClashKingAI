//! Isometric lattice fitter, Game-Rules 44x44 layout solver, NMS, and wall grid decoder.
//!
//! Mirrors `src/layout_solver.py` 1-to-1 in pure Rust.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::geometry::compute_sprite_occlusion_grid;
use crate::schema::{
    footprint_tiles, is_defense_family, max_hero_flags_for_th, max_walls_for_th, merge_parents,
    HALF_GRID, NATIVE_GRID_STEP_X, NATIVE_GRID_STEP_Y, PLAYABLE_GRID_SIZE,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AttrValue {
    pub value: Option<serde_json::Value>,
    pub candidate: serde_json::Value,
    pub score: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SuperchargeOut {
    pub value: bool,
    pub score: f64,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_scores: Option<Vec<f64>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BuildingOut {
    pub family: String,
    pub class_id: usize,
    pub score: f64,
    pub bbox_xyxy: [f64; 4],
    pub position_pixels: [f64; 2],
    pub visibility_est: f64,
    pub attributes: BTreeMap<String, AttrValue>,
    pub footprint_tiles: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid_top_left: Option<[i32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid_center: Option<[f64; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supercharged: Option<SuperchargeOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_frames_seen: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Lattice {
    pub origin: [f64; 2],
    pub axial_step_pixels: [f64; 2],
    pub camera_scale: f64,
    pub mean_snap_error_tiles: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WallOut {
    pub family: String,
    pub grid_cell: [usize; 2],
    pub position_pixels: [f64; 2],
    pub status: String,
    pub score: f64,
    pub level: Option<usize>,
    pub level_score: Option<f64>,
    pub level_source: String,
}

#[derive(Clone, Debug)]
pub struct SolverInfo {
    pub inferred_townhall: i32,
    pub rejected: BTreeMap<String, usize>,
    pub building_occupied_grid: Vec<f32>,  // [44 * 44]
    pub building_type_grid: Vec<f32>,      // [2 * 44 * 44]
    pub sprite_occluded_grid: Vec<f32>,    // [44 * 44]
}

#[inline]
pub fn round_n(v: f64, digits: i32) -> f64 {
    let m = 10_f64.powi(digits);
    (v * m).round() / m
}

fn percentile_sorted(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let idx = (p / 100.0) * ((sorted.len() - 1) as f64);
    let lo = idx.floor() as usize;
    let hi = idx.ceil() as usize;
    let frac = idx - (lo as f64);
    sorted[lo] * (1.0 - frac) + sorted[hi] * frac
}

pub fn percentile(vals: &[f64], p: f64) -> f64 {
    let mut s = vals.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    percentile_sorted(&s, p)
}

#[inline]
fn py_mod_1(x: f64) -> f64 {
    x.rem_euclid(1.0)
}

fn circular_phase(vals: &[f64]) -> f64 {
    let n = vals.len() as f64;
    let mut sin_sum = 0.0_f64;
    let mut cos_sum = 0.0_f64;
    for &v in vals {
        let ang = v * std::f64::consts::TAU;
        sin_sum += ang.sin();
        cos_sum += ang.cos();
    }
    (sin_sum / n).atan2(cos_sum / n) / std::f64::consts::TAU
}

/// Class-wise greedy IoU NMS matching `torchvision.ops.batched_nms`.
pub fn batched_nms(raw: Vec<BuildingOut>, iou_threshold: f64) -> Vec<BuildingOut> {
    let mut order: Vec<usize> = (0..raw.len()).collect();
    order.sort_by(|&a, &b| raw[b].score.total_cmp(&raw[a].score));
    let mut suppressed = vec![false; raw.len()];
    let mut keep = Vec::with_capacity(raw.len());

    for &i in &order {
        if suppressed[i] {
            continue;
        }
        keep.push(i);
        let bi = raw[i].bbox_xyxy;
        let ci = raw[i].class_id;
        let area_i = (bi[2] - bi[0]).max(0.0) * (bi[3] - bi[1]).max(0.0);

        for &j in &order {
            if suppressed[j] || raw[j].class_id != ci || j == i {
                continue;
            }
            let bj = raw[j].bbox_xyxy;
            let ix1 = bi[0].max(bj[0]);
            let iy1 = bi[1].max(bj[1]);
            let ix2 = bi[2].min(bj[2]);
            let iy2 = bi[3].min(bj[3]);
            let iw = (ix2 - ix1).max(0.0);
            let ih = (iy2 - iy1).max(0.0);
            let inter = iw * ih;
            if inter <= 0.0 {
                continue;
            }
            let area_j = (bj[2] - bj[0]).max(0.0) * (bj[3] - bj[1]).max(0.0);
            let iou = inter / (area_i + area_j - inter).max(1e-9);
            if iou > iou_threshold {
                suppressed[j] = true;
            }
        }
    }

    keep.into_iter().map(|i| raw[i].clone()).collect()
}

fn eval_lattice_scale(
    sc: f64,
    xs: &[f64],
    ys: &[f64],
    fps: &[f64],
    par: &[f64],
    cx0: f64,
    cy0: f64,
    with_overlap: bool,
) -> (f64, f64, f64, f64) {
    let n = xs.len();
    let sx = NATIVE_GRID_STEP_X * sc;
    let sy = NATIVE_GRID_STEP_Y * sc;

    let mut up = Vec::with_capacity(n);
    let mut vp = Vec::with_capacity(n);
    for i in 0..n {
        let dx = (xs[i] - cx0) / sx;
        let dy = (ys[i] - cy0) / sy;
        let u = 0.5 * (dx + dy);
        let v = 0.5 * (dy - dx);
        up.push(u - par[i]);
        vp.push(v - par[i]);
    }

    let ph_u = circular_phase(&up);
    let ph_v = circular_phase(&vp);

    let mut snap_sum = 0.0;
    let mut su = Vec::with_capacity(n);
    let mut sv = Vec::with_capacity(n);
    for i in 0..n {
        let ru = py_mod_1(up[i] - ph_u + 0.5) - 0.5;
        let rv = py_mod_1(vp[i] - ph_v + 0.5) - 0.5;
        snap_sum += (ru.abs() + rv.abs()).min(0.35);
        su.push((up[i] - ph_u).round() + par[i]);
        sv.push((vp[i] - ph_v).round() + par[i]);
    }
    let snap_err = snap_sum / (n as f64);

    let span_u = percentile(&su, 97.0) - percentile(&su, 3.0) + 3.0;
    let span_v = percentile(&sv, 97.0) - percentile(&sv, 3.0) + 3.0;
    let max_span = span_u.max(span_v);
    let mut span_pen = 0.0;
    if max_span > 45.5 {
        span_pen += 0.25 * (max_span - 45.5);
    }
    if n >= 25 && max_span < 20.0 {
        span_pen += 0.15 * (20.0 - max_span);
    }

    let mut overlap_pen = 0.0;
    if with_overlap && n >= 6 {
        let mut collided = 0usize;
        for i in 0..n {
            let mut hit = false;
            for j in 0..n {
                if i == j {
                    continue;
                }
                let min_sep = 0.5 * (fps[i] + fps[j]) - 0.05;
                if (su[i] - su[j]).abs() < min_sep && (sv[i] - sv[j]).abs() < min_sep {
                    hit = true;
                    break;
                }
            }
            if hit {
                collided += 1;
            }
        }
        let coll_rate = (collided as f64) / (n as f64);
        if coll_rate > 0.08 {
            overlap_pen = 0.65 * (coll_rate - 0.08);
        }
    }

    (snap_err + span_pen + overlap_pen, snap_err, ph_u, ph_v)
}

/// Estimate affine isometric basis (origin, sx, sy, camera_scale) from detected building anchors.
pub fn fit_isometric_lattice(detections: &[BuildingOut]) -> Option<Lattice> {
    let mut pts: Vec<(f64, f64, usize, f64)> = Vec::new();
    let mut hi_pts: Vec<(f64, f64, usize, f64)> = Vec::new();

    for d in detections {
        if d.family == "wall" || d.family == "guardian" || d.score < 0.35 {
            continue;
        }
        let fp = footprint_tiles(&d.family);
        if fp == 0 {
            continue;
        }
        let rec = (d.position_pixels[0], d.position_pixels[1], fp, d.score);
        pts.push(rec);
        if fp >= 2 && d.score >= 0.65 {
            hi_pts.push(rec);
        }
    }

    let use_pts = if hi_pts.len() >= 10 { &hi_pts } else { &pts };
    if use_pts.len() < 4 {
        return None;
    }

    let n = use_pts.len();
    let xs: Vec<f64> = use_pts.iter().map(|p| p.0).collect();
    let ys: Vec<f64> = use_pts.iter().map(|p| p.1).collect();
    let fps: Vec<f64> = use_pts.iter().map(|p| p.2 as f64).collect();
    let wts: Vec<f64> = use_pts.iter().map(|p| p.3).collect();
    let par: Vec<f64> = use_pts.iter().map(|p| 0.5 * ((p.2 % 2) as f64)).collect();

    let cx0 = percentile(&xs, 50.0);
    let cy0 = percentile(&ys, 50.0);

    let span_px_x = (percentile(&xs, 97.0) - percentile(&xs, 3.0)).max(120.0);
    let span_px_y = (percentile(&ys, 97.0) - percentile(&ys, 3.0)).max(90.0);
    let mut sc_lo = ((span_px_x / (2.0 * NATIVE_GRID_STEP_X * 48.0))
        .min(span_px_y / (2.0 * NATIVE_GRID_STEP_Y * 48.0))
        * 0.75)
        .max(0.18);
    let mut sc_hi = ((span_px_x / (2.0 * NATIVE_GRID_STEP_X * 10.0))
        .max(span_px_y / (2.0 * NATIVE_GRID_STEP_Y * 10.0))
        * 1.25)
        .min(2.40);
    if sc_hi <= sc_lo * 1.1 {
        sc_lo = 0.22;
        sc_hi = 1.80;
    }

    // Stage 1: Coarse log-spaced sweep (280 scales)
    let steps = 280usize;
    let log_lo = sc_lo.ln();
    let log_hi = sc_hi.ln();
    let mut coarse: Vec<(f64, f64)> = Vec::with_capacity(steps);
    for i in 0..steps {
        let t = (i as f64) / ((steps - 1) as f64);
        let sc = (log_lo + t * (log_hi - log_lo)).exp();
        let (fast_score, _, _, _) = eval_lattice_scale(sc, &xs, &ys, &fps, &par, cx0, cy0, false);
        coarse.push((fast_score, sc));
    }
    coarse.sort_by(|a, b| a.0.total_cmp(&b.0));

    // Full overlap anti-aliasing on top 32 coarse candidates
    let mut scored: Vec<(f64, f64, f64, f64, f64)> = Vec::with_capacity(32);
    for &(_, sc_c) in coarse.iter().take(32) {
        let (tot, serr, ph_u, ph_v) = eval_lattice_scale(sc_c, &xs, &ys, &fps, &par, cx0, cy0, true);
        scored.push((tot, serr, sc_c, ph_u, ph_v));
    }
    scored.sort_by(|a, b| a.0.total_cmp(&b.0));

    // Stage 2: Fine search around top 3 distinct coarse candidates (41 steps each)
    let mut best = scored[0];
    let mut seen_c: Vec<f64> = Vec::new();
    for cand in &scored {
        let c_sc = cand.2;
        if seen_c.iter().any(|&prev| (c_sc - prev).abs() / prev < 0.03) {
            continue;
        }
        seen_c.push(c_sc);
        for k in 0..41 {
            let t = (k as f64) / 40.0;
            let f_sc = c_sc * (0.965 + 0.070 * t);
            let (tot, serr, ph_u, ph_v) =
                eval_lattice_scale(f_sc, &xs, &ys, &fps, &par, cx0, cy0, true);
            if tot < best.0 {
                best = (tot, serr, f_sc, ph_u, ph_v);
            }
        }
        if seen_c.len() >= 3 {
            break;
        }
    }

    let (_, _, mut sc, ph_u, ph_v) = best;
    let mut sx = NATIVE_GRID_STEP_X * sc;
    let mut sy = NATIVE_GRID_STEP_Y * sc;
    let mut ox = cx0 + sx * (ph_u - ph_v);
    let mut oy = cy0 + sy * (ph_u + ph_v);

    // Stage 3: Inlier least-squares scale + origin refinement
    let mut inliers = Vec::new();
    for i in 0..n {
        let u_raw = 0.5 * ((xs[i] - ox) / sx + (ys[i] - oy) / sy);
        let v_raw = 0.5 * ((ys[i] - oy) / sy - (xs[i] - ox) / sx);
        let su = (u_raw - par[i]).round() + par[i];
        let sv = (v_raw - par[i]).round() + par[i];
        if (u_raw - su).abs() + (v_raw - sv).abs() < 0.28 {
            inliers.push((i, su, sv));
        }
    }
    if inliers.len() >= 4 {
        let m = inliers.len() as f64;
        let ax_x: Vec<f64> = inliers
            .iter()
            .map(|&(_, su, sv)| NATIVE_GRID_STEP_X * (su - sv))
            .collect();
        let ax_y: Vec<f64> = inliers
            .iter()
            .map(|&(_, su, sv)| NATIVE_GRID_STEP_Y * (su + sv))
            .collect();
        let px_in: Vec<f64> = inliers.iter().map(|&(i, _, _)| xs[i]).collect();
        let py_in: Vec<f64> = inliers.iter().map(|&(i, _, _)| ys[i]).collect();

        let ax_xm = ax_x.iter().sum::<f64>() / m;
        let ax_ym = ax_y.iter().sum::<f64>() / m;
        let px_m = px_in.iter().sum::<f64>() / m;
        let py_m = py_in.iter().sum::<f64>() / m;

        let mut num = 0.0;
        let mut denom = 0.0;
        for k in 0..inliers.len() {
            let dxc = ax_x[k] - ax_xm;
            let dyc = ax_y[k] - ax_ym;
            num += dxc * (px_in[k] - px_m) + dyc * (py_in[k] - py_m);
            denom += dxc * dxc + dyc * dyc;
        }
        if denom > 1e-6 {
            let sc_ls = num / denom;
            if sc_ls >= 0.96 * sc && sc_ls <= 1.04 * sc {
                sc = sc_ls;
                sx = NATIVE_GRID_STEP_X * sc;
                sy = NATIVE_GRID_STEP_Y * sc;
                ox = px_m - sc * ax_xm;
                oy = py_m - sc * ax_ym;
            }
        }
    }

    // Center the 44x44 integer coordinate frame on the highest-weight 44-tile cluster
    let mut su_f = Vec::with_capacity(n);
    let mut sv_f = Vec::with_capacity(n);
    for i in 0..n {
        let u_s = 0.5 * ((xs[i] - ox) / sx + (ys[i] - oy) / sy);
        let v_s = 0.5 * ((ys[i] - oy) / sy - (xs[i] - ox) / sx);
        su_f.push((u_s - par[i]).round() + par[i]);
        sv_f.push((v_s - par[i]).round() + par[i]);
    }

    let best_window_center = |coords: &[f64]| -> i32 {
        let mut min_lo = f64::INFINITY;
        let mut max_hi = f64::NEG_INFINITY;
        let mut lo_edges = Vec::with_capacity(n);
        let mut hi_edges = Vec::with_capacity(n);
        for i in 0..n {
            let hf = 0.5 * fps[i];
            let lo = coords[i] - hf;
            let hi = coords[i] + hf;
            min_lo = min_lo.min(lo);
            max_hi = max_hi.max(hi);
            lo_edges.push(lo);
            hi_edges.push(hi);
        }
        let c_min = (min_lo.floor() as i32) + 18;
        let c_max = (max_hi.ceil() as i32) - 18;
        if c_max < c_min {
            return (0.5 * (min_lo + max_hi)).round() as i32;
        }
        let mut best_c = (0.5 * ((c_min + c_max) as f64)).round() as i32;
        let mut best_w = -1.0_f64;
        let mut best_neg_err = f64::NEG_INFINITY;
        for c in (c_min - 4)..=(c_max + 4) {
            let cf = c as f64;
            let mut w_in = 0.0;
            let mut in_min = f64::INFINITY;
            let mut in_max = f64::NEG_INFINITY;
            for i in 0..n {
                if lo_edges[i] >= cf - (HALF_GRID as f64) - 0.1
                    && hi_edges[i] <= cf + (HALF_GRID as f64) + 0.1
                {
                    w_in += wts[i];
                    in_min = in_min.min(lo_edges[i]);
                    in_max = in_max.max(hi_edges[i]);
                }
            }
            if w_in > 0.0 {
                let span_mid = 0.5 * (in_min + in_max);
                let neg_err = -(cf - span_mid).abs();
                if w_in > best_w || (w_in == best_w && neg_err > best_neg_err) {
                    best_w = w_in;
                    best_neg_err = neg_err;
                    best_c = c;
                }
            }
        }
        best_c
    };

    let mid_u = best_window_center(&su_f) as f64;
    let mid_v = best_window_center(&sv_f) as f64;
    ox += sx * (mid_u - mid_v);
    oy += sy * (mid_u + mid_v);

    let mut err_sum = 0.0;
    for i in 0..n {
        let u_fin = 0.5 * ((xs[i] - ox) / sx + (ys[i] - oy) / sy);
        let v_fin = 0.5 * ((ys[i] - oy) / sy - (xs[i] - ox) / sx);
        let ru = py_mod_1(u_fin - par[i] + 0.5) - 0.5;
        let rv = py_mod_1(v_fin - par[i] + 0.5) - 0.5;
        err_sum += (ru.abs() + rv.abs()).min(0.35);
    }

    Some(Lattice {
        origin: [ox, oy],
        axial_step_pixels: [sx, sy],
        camera_scale: sc,
        mean_snap_error_tiles: err_sum / (n as f64),
    })
}

pub fn infer_townhall_level(detections: &[BuildingOut]) -> i32 {
    if let Some(best_th) = detections
        .iter()
        .filter(|d| d.family == "town_hall")
        .max_by(|a, b| a.score.total_cmp(&b.score))
    {
        if let Some(lv) = best_th
            .attributes
            .get("level")
            .and_then(|a| a.value.as_ref())
            .and_then(|v| v.as_i64())
        {
            if (9..=19).contains(&lv) {
                return lv as i32;
            }
        }
    }
    let has_th19 = detections.iter().any(|d| {
        d.score >= 0.5
            && matches!(
                d.family.as_str(),
                "spiky_tower" | "firecracker_tower" | "guardian_shrine"
            )
    });
    if has_th19 {
        19
    } else {
        18
    }
}

pub fn solve_layout(
    detections: &[BuildingOut],
    counts_by_family: &HashMap<String, HashMap<String, usize>>,
    lattice: Option<&Lattice>,
    min_score: f64,
) -> (Vec<BuildingOut>, SolverInfo) {
    let th = infer_townhall_level(detections);
    let th_key = th.to_string();
    let mut max_counts: HashMap<String, usize> = counts_by_family
        .iter()
        .map(|(fam, by_th)| (fam.clone(), *by_th.get(&th_key).unwrap_or(&0)))
        .collect();
    max_counts.insert("hero_flag".to_string(), max_hero_flags_for_th(th));
    max_counts.insert("guardian".to_string(), if th >= 18 { 1 } else { 0 });

    let mut candidates: Vec<&BuildingOut> = detections
        .iter()
        .filter(|d| d.family != "wall" && d.score >= min_score)
        .collect();
    candidates.sort_by(|a, b| b.score.total_cmp(&a.score));

    // Merge conservation pass
    let mut merged_accepted: HashMap<&str, usize> = HashMap::new();
    for d in &candidates {
        let parents = merge_parents(&d.family);
        if !parents.is_empty() && d.score >= 0.55 {
            let cap = *max_counts.get(&d.family).unwrap_or(&0);
            let cur = merged_accepted.entry(d.family.as_str()).or_insert(0);
            if *cur < cap {
                *cur += 1;
            }
        }
    }
    for (mfam, qty) in merged_accepted {
        for &(pfam, need) in merge_parents(mfam) {
            if let Some(cap) = max_counts.get_mut(pfam) {
                *cap = cap.saturating_sub(qty * need);
            }
        }
    }

    let mut occ = vec![0u8; PLAYABLE_GRID_SIZE * PLAYABLE_GRID_SIZE];
    let mut building_type_grid = vec![0.0_f32; 2 * PLAYABLE_GRID_SIZE * PLAYABLE_GRID_SIZE];
    let mut accepted: Vec<BuildingOut> = Vec::new();
    let mut rejected: BTreeMap<String, usize> = BTreeMap::new();
    let mut used_counts: HashMap<String, usize> = HashMap::new();
    let mut occ_boxes: Vec<[f64; 4]> = Vec::new();
    let mut occ_depths: Vec<f64> = Vec::new();

    for d in &candidates {
        let cap = *max_counts.get(&d.family).unwrap_or(&0);
        let used = *used_counts.get(&d.family).unwrap_or(&0);
        if used >= cap {
            *rejected.entry(format!("max_count:{}", d.family)).or_insert(0) += 1;
            continue;
        }

        let fp = footprint_tiles(&d.family);
        if d.family == "guardian" {
            if let Some(lat) = lattice {
                let [ox, oy] = lat.origin;
                let [sx, sy] = lat.axial_step_pixels;
                let [gx_g, gy_g] = d.position_pixels;
                let ug = 0.5 * ((gx_g - ox) / sx + (gy_g - oy) / sy);
                let vg = 0.5 * ((gy_g - oy) / sy - (gx_g - ox) / sx);
                let hosts: Vec<&&BuildingOut> = candidates
                    .iter()
                    .filter(|a| {
                        a.score >= 0.50
                            && ((a.family == "town_hall" && th == 18)
                                || (a.family == "guardian_shrine" && th == 19))
                    })
                    .collect();
                let near_host = hosts.iter().any(|h| {
                    let [hx, hy] = h.position_pixels;
                    let uh = 0.5 * ((hx - ox) / sx + (hy - oy) / sy);
                    let vh = 0.5 * ((hy - oy) / sy - (hx - ox) / sx);
                    (ug - uh).abs().max((vg - vh).abs()) <= 3.5
                });
                if !hosts.is_empty() && !near_host {
                    *rejected.entry("guardian_off_host".to_string()).or_insert(0) += 1;
                    continue;
                }
            }
            *used_counts.entry(d.family.clone()).or_insert(0) += 1;
            accepted.push((*d).clone());
            continue;
        }

        let Some(lat) = lattice else {
            *used_counts.entry(d.family.clone()).or_insert(0) += 1;
            accepted.push((*d).clone());
            continue;
        };
        if fp == 0 {
            *used_counts.entry(d.family.clone()).or_insert(0) += 1;
            accepted.push((*d).clone());
            continue;
        }

        let [ox, oy] = lat.origin;
        let [sx, sy] = lat.axial_step_pixels;
        let [gx, gy] = d.position_pixels;
        let u = 0.5 * ((gx - ox) / sx + (gy - oy) / sy);
        let v = 0.5 * ((gy - oy) / sy - (gx - ox) / sx);

        let lim = (HALF_GRID as f64) + 1.5;
        if u < -lim || u > lim || v < -lim || v > lim {
            *rejected.entry("out_of_bounds".to_string()).or_insert(0) += 1;
            continue;
        }

        let base_u = (u - (fp as f64) * 0.5).round() as i32 + HALF_GRID;
        let base_v = (v - (fp as f64) * 0.5).round() as i32 + HALF_GRID;
        let mut placed: Option<(usize, usize)> = None;
        for (du, dv) in [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)] {
            let u0 = base_u + du;
            let v0 = base_v + dv;
            if u0 < 0
                || v0 < 0
                || (u0 as usize) + fp > PLAYABLE_GRID_SIZE
                || (v0 as usize) + fp > PLAYABLE_GRID_SIZE
            {
                continue;
            }
            let u0u = u0 as usize;
            let v0u = v0 as usize;
            let mut free = true;
            'check: for iu in u0u..(u0u + fp) {
                for iv in v0u..(v0u + fp) {
                    if occ[iu * PLAYABLE_GRID_SIZE + iv] != 0 {
                        free = false;
                        break 'check;
                    }
                }
            }
            if free {
                placed = Some((u0u, v0u));
                break;
            }
        }

        let Some((u0, v0)) = placed else {
            *rejected.entry("footprint_collision".to_string()).or_insert(0) += 1;
            continue;
        };

        let ch = if is_defense_family(&d.family) { 0 } else { 1 };
        let ch_off = ch * PLAYABLE_GRID_SIZE * PLAYABLE_GRID_SIZE;
        for iu in u0..(u0 + fp) {
            for iv in v0..(v0 + fp) {
                occ[iu * PLAYABLE_GRID_SIZE + iv] = 1;
                building_type_grid[ch_off + iu * PLAYABLE_GRID_SIZE + iv] = 1.0;
            }
        }
        *used_counts.entry(d.family.clone()).or_insert(0) += 1;

        let mut d_out = (*d).clone();
        let gc = [
            (u0 as f64) - (HALF_GRID as f64) + (fp as f64) * 0.5,
            (v0 as f64) - (HALF_GRID as f64) + (fp as f64) * 0.5,
        ];
        d_out.grid_top_left = Some([u0 as i32, v0 as i32]);
        d_out.grid_center = Some(gc);
        occ_boxes.push(d.bbox_xyxy);
        occ_depths.push(gc[0] + gc[1]);
        accepted.push(d_out);
    }

    let sprite_occluded_grid = match lattice {
        Some(lat) => compute_sprite_occlusion_grid(&occ_boxes, &occ_depths, lat.camera_scale, lat.origin),
        None => vec![0.0_f32; PLAYABLE_GRID_SIZE * PLAYABLE_GRID_SIZE],
    };

    let info = SolverInfo {
        inferred_townhall: th,
        rejected,
        building_occupied_grid: occ.into_iter().map(|v| v as f32).collect(),
        building_type_grid,
        sprite_occluded_grid,
    };
    (accepted, info)
}

/// Decode 44x44 wall probabilities into canonical `WallOut` records (matching `decode_wall_grid`).
pub fn decode_wall_grid(
    status_probs: &[f32],      // [3 * 44 * 44]
    level_probs: &[f32],       // [21 * 44 * 44]
    building_occupied: &[f32], // [44 * 44]
    sprite_occluded: &[f32],   // [44 * 44]
    townhall: i32,
    observed_threshold: f64,
    occluded_threshold: f64,
    lattice: &Lattice,
    img_wh: Option<(u32, u32)>,
) -> Vec<WallOut> {
    let plane = PLAYABLE_GRID_SIZE * PLAYABLE_GRID_SIZE;
    let max_walls = max_walls_for_th(townhall);
    let sprite_occ_gate = 0.15_f64;
    let level_threshold = 0.40_f64;

    let mut obs_cands: Vec<(f64, usize, usize)> = Vec::new();
    let mut inf_cands: Vec<(f64, usize, usize)> = Vec::new();
    for iu in 0..PLAYABLE_GRID_SIZE {
        for iv in 0..PLAYABLE_GRID_SIZE {
            let idx = iu * PLAYABLE_GRID_SIZE + iv;
            if building_occupied[idx] > 0.5 {
                continue;
            }
            let po = status_probs[plane + idx] as f64;
            let pi = status_probs[2 * plane + idx] as f64;
            let pw = po + pi;
            if po >= observed_threshold {
                obs_cands.push((po, iu, iv));
            } else if ((sprite_occluded[idx] as f64) >= sprite_occ_gate && pw >= occluded_threshold)
                || pw >= 0.85
            {
                inf_cands.push((pw, iu, iv));
            }
        }
    }

    obs_cands.sort_by(|a, b| b.0.total_cmp(&a.0));
    inf_cands.sort_by(|a, b| b.0.total_cmp(&a.0));
    let kept_obs = &obs_cands[..obs_cands.len().min(max_walls)];
    let rem = max_walls.saturating_sub(kept_obs.len());
    let kept_inf = &inf_cands[..inf_cands.len().min(rem)];

    let mut cells: BTreeMap<(usize, usize), (String, f64, Option<usize>, Option<f64>, String)> =
        BTreeMap::new();
    let mut confirmed_levels: HashMap<usize, usize> = HashMap::new();

    for &(conf, iu, iv) in kept_obs {
        let idx = iu * PLAYABLE_GRID_SIZE + iv;
        let mut best_lv = 1usize;
        let mut best_sc = -1.0_f64;
        for lv in 1..21 {
            let sc = level_probs[lv * plane + idx] as f64;
            if sc > best_sc {
                best_sc = sc;
                best_lv = lv;
            }
        }
        let lv_val = if best_sc >= level_threshold {
            *confirmed_levels.entry(best_lv).or_insert(0) += 1;
            Some(best_lv)
        } else {
            None
        };
        let lv_src = if lv_val.is_some() { "observed" } else { "unknown" };
        cells.insert(
            (iu, iv),
            (
                "observed".to_string(),
                round_n(conf, 4),
                lv_val,
                Some(round_n(best_sc, 4)),
                lv_src.to_string(),
            ),
        );
    }

    let dominant_level = confirmed_levels
        .into_iter()
        .max_by_key(|&(_, count)| count)
        .map(|(lv, _)| lv);

    for &(conf, iu, iv) in kept_inf {
        cells.insert(
            (iu, iv),
            (
                "inferred_occluded".to_string(),
                round_n(conf, 4),
                None,
                None,
                "unknown".to_string(),
            ),
        );
    }

    // Propagate levels to inferred_occluded cells from 4-connected observed neighbors
    let inf_keys: Vec<(usize, usize)> = cells
        .iter()
        .filter(|(_, v)| v.0 == "inferred_occluded")
        .map(|(&k, _)| k)
        .collect();
    for (iu, iv) in inf_keys {
        let mut nbr_counts: HashMap<usize, usize> = HashMap::new();
        for (du, dv) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1)] {
            let nu = iu as isize + du;
            let nv = iv as isize + dv;
            if nu < 0 || nv < 0 {
                continue;
            }
            if let Some(nb) = cells.get(&(nu as usize, nv as usize)) {
                if nb.0 == "observed" {
                    if let Some(lv) = nb.2 {
                        *nbr_counts.entry(lv).or_insert(0) += 1;
                    }
                }
            }
        }
        let chosen = nbr_counts
            .into_iter()
            .max_by_key(|&(_, c)| c)
            .map(|(lv, _)| (lv, "propagated_neighbor"))
            .or_else(|| dominant_level.map(|lv| (lv, "base_dominant_wall_level")));
        if let Some((lv, src)) = chosen {
            if let Some(entry) = cells.get_mut(&(iu, iv)) {
                entry.2 = Some(lv);
                entry.4 = src.to_string();
            }
        }
    }

    let [ox, oy] = lattice.origin;
    let [sx, sy] = lattice.axial_step_pixels;
    let mut out = Vec::with_capacity(cells.len());
    for ((iu, iv), (status, score, level, level_score, level_source)) in cells {
        let u_c = (iu as f64) - (HALF_GRID as f64) + 0.5;
        let v_c = (iv as f64) - (HALF_GRID as f64) + 0.5;
        let wx = ox + sx * (u_c - v_c);
        let wy = oy + sy * (u_c + v_c);
        if let Some((w, h)) = img_wh {
            if wx < 0.0 || wx >= (w as f64) || wy < 0.0 || wy >= (h as f64) {
                continue;
            }
        }
        out.push(WallOut {
            family: "wall".to_string(),
            grid_cell: [iu, iv],
            position_pixels: [round_n(wx, 1), round_n(wy, 1)],
            status,
            score,
            level,
            level_score,
            level_source,
        });
    }
    let _ = HashSet::<usize>::new; // keep import clean if unused
    out
}
