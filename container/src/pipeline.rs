//! Five-model ONNX Runtime inference pipeline in pure Rust.
//!
//! Models loaded from `MODELS_DIR`:
//!   1. `detector.onnx`     (UnifiedBaseParser: Mixed-INT8 or FP16 RT-DETRv2-R50vd)
//!   2. `wall_patch.onnx`   (AmodalWallUNet patch_cnn, INT8 — evaluated ONCE per unique lattice cell)
//!   3. `wall_unet.onnx`    (AmodalWallUNet 44x44 UNet + axial attention, INT8)
//!   4. `supercharge.onnx`  (SuperchargeRimNet ConvNeXt-Tiny, INT8)
//!   5. `scenery.onnx`      (SceneryClassifierNet ConvNeXt-Nano, INT8)

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Instant;

use anyhow::{Context, Result};
use image::RgbImage;
use ort::session::{builder::GraphOptimizationLevel, Session};
use ort::value::Tensor;
use serde::{Deserialize, Serialize};

use crate::geometry::{
    build_tiles, extract_diamond_crop, grid_sample_pixel_chw, prepare_detector_tile,
    prepare_scenery_tensor, sample_single_tile_rgb_patch,
};
use crate::layout_solver::{
    batched_nms, decode_wall_grid, fit_isometric_lattice, round_n, solve_layout, AttrValue,
    BuildingOut, Lattice, SolverInfo, SuperchargeOut, WallOut,
};
use crate::schema::{
    allowed_heading_bins, allowed_mode_indices, footprint_tiles, is_supercharge_eligible,
    max_level_for_family, max_walls_for_th, CRAFTED_DEFENSE_VOCAB, FAMILIES, GUARDIAN_VOCAB,
    HALF_GRID, HERO_VOCAB, MODE_VOCAB, PLAYABLE_GRID_SIZE, TH_VARIANT_VOCAB, WALL_CLASS_ID,
};

#[derive(Clone, Debug, Deserialize)]
pub struct SceneryMeta {
    #[allow(dead_code)]
    pub name: String,
    pub csv_name: String,
    pub display_name: String,
    pub scenery_id: Option<serde_json::Value>,
    pub home_type: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModelMetadata {
    pub input_size: usize,
    #[allow(dead_code)]
    pub num_queries: usize,
    pub mode_vocab_size: usize,
    pub wall_meta_channels: usize,
    pub patch_size: usize,
    pub scenery_input_size: usize,
    pub counts_by_family: HashMap<String, HashMap<String, usize>>,
    pub scenery_names: Vec<String>,
    pub foundation_names: Vec<String>,
    pub scenery_to_foundation_idx: Vec<usize>,
    pub scenery_meta_by_name: HashMap<String, SceneryMeta>,
    #[allow(dead_code)]
    #[serde(default)]
    pub detector_variant: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SceneryTopK {
    pub name: String,
    pub display_name: String,
    pub foundation: String,
    pub score: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SceneryOut {
    pub name: String,
    pub csv_name: String,
    pub display_name: String,
    pub scenery_id: Option<serde_json::Value>,
    pub home_type: String,
    pub confidence: f64,
    pub foundation: String,
    pub foundation_confidence: f64,
    pub top_k: Vec<SceneryTopK>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ParseResult {
    pub image_size: [u32; 2],
    pub inferred_townhall: i32,
    pub lattice: Option<Lattice>,
    pub buildings: Vec<BuildingOut>,
    pub walls: Vec<WallOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub solver_rejected: Option<BTreeMap<String, usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scenery: Option<SceneryOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timings_ms: Option<BTreeMap<String, f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_meta: Option<serde_json::Value>,
}

#[derive(Clone, Copy, Debug)]
pub struct ParseOptions {
    pub score_threshold: f64,
    pub wall_occluded_threshold: f64,
    pub supercharge_threshold: f64,
    pub multi_tile: bool,
    pub run_walls: bool,
    pub run_supercharge: bool,
    pub run_scenery: bool,
}

impl Default for ParseOptions {
    fn default() -> Self {
        Self {
            score_threshold: 0.35,
            wall_occluded_threshold: 0.55,
            supercharge_threshold: 0.65,
            multi_tile: true,
            run_walls: true,
            run_supercharge: true,
            run_scenery: true,
        }
    }
}

/// Overview backbone feature maps cached from Model 1 so Model 2 reuses them with zero extra passes.
pub struct CachedOverviewFeatures {
    pub ov_chw: Vec<f32>,
    pub ov_fac: f32,
    pub p3_map: Vec<f32>,
    pub p3_shape: [usize; 3], // [C, H, W]
    pub p4_map: Vec<f32>,
    pub p4_shape: [usize; 3],
    pub s1_map: Vec<f32>,
    pub s1_shape: [usize; 3],
}

pub struct ParserPipeline {
    pub meta: ModelMetadata,
    pub detector_file: String,
    detector: Session,
    wall_patch: Session,
    wall_unet: Session,
    supercharge: Session,
    scenery: Session,
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

fn softmax_slice(logits: &[f32]) -> Vec<f32> {
    let max_v = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut exps: Vec<f32> = logits.iter().map(|&v| (v - max_v).exp()).collect();
    let sum: f32 = exps.iter().sum::<f32>().max(1e-12);
    for v in &mut exps {
        *v /= sum;
    }
    exps
}

fn build_session(path: &Path, intra_threads: usize) -> Result<Session> {
    let builder = Session::builder()?
        .with_optimization_level(GraphOptimizationLevel::Level3)?
        .with_intra_threads(intra_threads)?
        .with_inter_threads(1)?;
    // A GPU worker should fail readiness if CUDA is unavailable rather than bill for CPU-only inference.
    // Individual operators without CUDA kernels can still run on the CPU.
    #[cfg(feature = "cuda")]
    let builder = builder.with_execution_providers([
        ort::ep::CUDA::default()
            .with_tf32(false)
            .build()
            .error_on_failure(),
    ])?;
    let session = builder.commit_from_file(path)
        .with_context(|| format!("failed to load ONNX session from {}", path.display()))?;
    Ok(session)
}

impl ParserPipeline {
    pub fn load(models_dir: &Path, intra_threads: usize) -> Result<Self> {
        let meta_path = models_dir.join("metadata.json");
        let meta: ModelMetadata = serde_json::from_str(
            &std::fs::read_to_string(&meta_path)
                .with_context(|| format!("failed to read {}", meta_path.display()))?,
        )?;

        // Pick detector file: prefer explicit `detector.onnx`, else mixed-int8, else fp16.
        let det_candidates = [
            "detector.onnx",
            "detector_mixed_int8.onnx",
            "detector_fp16.onnx",
        ];
        let det_path = det_candidates
            .iter()
            .map(|f| models_dir.join(f))
            .find(|p| p.exists())
            .with_context(|| format!("no detector ONNX model found in {}", models_dir.display()))?;
        let detector_file = det_path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();

        let wall_patch_path = models_dir.join("wall_patch_int8.onnx");
        let wall_unet_path = models_dir.join("wall_unet_int8.onnx");
        let sc_path = models_dir.join("supercharge_int8.onnx");
        let scn_path = models_dir.join("scenery_int8.onnx");

        let detector = build_session(&det_path, intra_threads)?;
        let wall_patch = build_session(&wall_patch_path, intra_threads)?;
        let wall_unet = build_session(&wall_unet_path, intra_threads)?;
        let supercharge = build_session(&sc_path, intra_threads)?;
        let scenery = build_session(&scn_path, intra_threads)?;

        Ok(Self {
            meta,
            detector_file,
            detector,
            wall_patch,
            wall_unet,
            supercharge,
            scenery,
        })
    }

    pub fn predict_scenery_probs(&mut self, images: &[&RgbImage]) -> Result<(Vec<Vec<f64>>, Vec<Vec<f64>>)> {
        let b = images.len();
        let s = self.meta.scenery_input_size;
        let single_len = 3 * s * s;
        let mut batch = Vec::with_capacity(b * single_len);
        for im in images {
            batch.extend_from_slice(&prepare_scenery_tensor(im, s));
        }

        let inp = Tensor::from_array(([b, 3, s, s], batch.into_boxed_slice()))?;
        let outputs = self.scenery.run(ort::inputs!["x_rgb" => inp])?;
        let (sc_shape, sc_data) = outputs["scenery_logits"].try_extract_tensor::<f32>()?;
        let (fd_shape, fd_data) = outputs["foundation_logits"].try_extract_tensor::<f32>()?;

        let ns = sc_shape[1] as usize;
        let nf = fd_shape[1] as usize;
        let mut p_scen_all = Vec::with_capacity(b);
        let mut p_found_all = Vec::with_capacity(b);
        for bi in 0..b {
            let ps = softmax_slice(&sc_data[bi * ns..(bi + 1) * ns])
                .into_iter()
                .map(|v| v as f64)
                .collect();
            let pf = softmax_slice(&fd_data[bi * nf..(bi + 1) * nf])
                .into_iter()
                .map(|v| v as f64)
                .collect();
            p_scen_all.push(ps);
            p_found_all.push(pf);
        }
        Ok((p_scen_all, p_found_all))
    }

    pub fn decode_scenery_probs(&self, p_scen: &[f64], p_found_direct: &[f64], top_k: usize) -> SceneryOut {
        let s_sum = p_scen.iter().sum::<f64>().max(1e-12);
        let p_s: Vec<f64> = p_scen.iter().map(|&v| v / s_sum).collect();
        let f_sum = p_found_direct.iter().sum::<f64>().max(1e-12);
        let p_fd: Vec<f64> = p_found_direct.iter().map(|&v| v / f_sum).collect();

        let mut p_fm = vec![0.0_f64; p_fd.len()];
        for (si, &prob) in p_s.iter().enumerate() {
            if let Some(&fi) = self.meta.scenery_to_foundation_idx.get(si) {
                if fi < p_fm.len() {
                    p_fm[fi] += prob;
                }
            }
        }
        let p_f: Vec<f64> = p_fd
            .iter()
            .zip(p_fm.iter())
            .map(|(&d, &m)| 0.5 * d + 0.5 * m)
            .collect();

        let best_si = p_s
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(i, _)| i)
            .unwrap_or(0);
        let best_fi = p_f
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(i, _)| i)
            .unwrap_or(0);

        let s_name = self.meta.scenery_names[best_si].clone();
        let f_name = self.meta.foundation_names[best_fi].clone();
        let meta = self.meta.scenery_meta_by_name.get(&s_name);

        let mut order: Vec<usize> = (0..p_s.len()).collect();
        order.sort_by(|&a, &b| p_s[b].total_cmp(&p_s[a]));
        let k = top_k.max(1).min(order.len());
        let mut top_list = Vec::with_capacity(k);
        for &idx in &order[..k] {
            let nm = &self.meta.scenery_names[idx];
            let m = self.meta.scenery_meta_by_name.get(nm);
            let fkey = self
                .meta
                .scenery_to_foundation_idx
                .get(idx)
                .and_then(|&fi| self.meta.foundation_names.get(fi))
                .cloned()
                .unwrap_or_else(|| nm.clone());
            top_list.push(SceneryTopK {
                name: nm.clone(),
                display_name: m.map(|x| x.display_name.clone()).unwrap_or_else(|| nm.clone()),
                foundation: fkey,
                score: round_n(p_s[idx], 4),
            });
        }

        SceneryOut {
            name: s_name.clone(),
            csv_name: meta.map(|x| x.csv_name.clone()).unwrap_or_else(|| s_name.clone()),
            display_name: meta.map(|x| x.display_name.clone()).unwrap_or_else(|| s_name.clone()),
            scenery_id: meta.and_then(|x| x.scenery_id.clone()),
            home_type: meta
                .map(|x| x.home_type.clone())
                .unwrap_or_else(|| if s_name == "background_war" { "war" } else { "home" }.to_string()),
            confidence: round_n(p_s[best_si], 4),
            foundation: f_name,
            foundation_confidence: round_n(p_f[best_fi], 4),
            top_k: top_list,
        }
    }

    /// Evaluate Model 2 (`wall_patch_int8` ONCE + `wall_unet_int8` per candidate shift)
    /// reusing overview feature maps captured during Model 1.
    pub fn run_wall_probs_single_lattice(
        &mut self,
        feats: &CachedOverviewFeatures,
        lattice: &Lattice,
        occ: &[f32],
        sprite_occ: &[f32],
        btype: &[f32],
        townhall: i32,
    ) -> Result<(Vec<f32>, Vec<f32>)> {
        let s = self.meta.input_size;
        let p = self.meta.patch_size;
        let grid_n = PLAYABLE_GRID_SIZE;
        let plane = grid_n * grid_n;
        let c3 = feats.p3_shape[0];
        let c4 = feats.p4_shape[0];
        let cs1 = feats.s1_shape[0];
        let c_vis = c3 + c4;

        let [ox, oy] = lattice.origin;
        let [sx, sy] = lattice.axial_step_pixels;
        let ov_fac = feats.ov_fac as f64;
        let sx_ov = (sx * ov_fac) as f32;
        let sy_ov = (sy * ov_fac) as f32;
        let inv_s = 2.0_f32 / (s as f32);

        let mut vis_grid = vec![0.0_f32; c_vis * plane];
        let mut s1_grid = vec![0.0_f32; cs1 * plane];
        let mut patches = vec![0.0_f32; plane * 3 * p * p];

        let mut tmp_p3 = vec![0.0_f32; c3];
        let mut tmp_p4 = vec![0.0_f32; c4];
        let mut tmp_s1 = vec![0.0_f32; cs1];

        for iu in 0..grid_n {
            let u = (iu as f64) - (HALF_GRID as f64) + 0.5;
            for iv in 0..grid_n {
                let v = (iv as f64) - (HALF_GRID as f64) + 0.5;
                let px_ov = ((ox + sx * (u - v)) * ov_fac) as f32;
                let py_ov = ((oy + sy * (u + v)) * ov_fac) as f32;
                let nx = px_ov * inv_s - 1.0;
                let ny = py_ov * inv_s - 1.0;
                let cell = iu * grid_n + iv;

                grid_sample_pixel_chw(&feats.p3_map, c3, feats.p3_shape[1], feats.p3_shape[2], nx, ny, &mut tmp_p3);
                grid_sample_pixel_chw(&feats.p4_map, c4, feats.p4_shape[1], feats.p4_shape[2], nx, ny, &mut tmp_p4);
                grid_sample_pixel_chw(&feats.s1_map, cs1, feats.s1_shape[1], feats.s1_shape[2], nx, ny, &mut tmp_s1);

                for ch in 0..c3 {
                    vis_grid[ch * plane + cell] = tmp_p3[ch];
                }
                for ch in 0..c4 {
                    vis_grid[(c3 + ch) * plane + cell] = tmp_p4[ch];
                }
                for ch in 0..cs1 {
                    s1_grid[ch * plane + cell] = tmp_s1[ch];
                }

                let p_off = cell * 3 * p * p;
                sample_single_tile_rgb_patch(
                    &feats.ov_chw,
                    s,
                    px_ov,
                    py_ov,
                    sx_ov,
                    sy_ov,
                    p,
                    &mut patches[p_off..p_off + 3 * p * p],
                );
            }
        }

        let p_in = Tensor::from_array(([plane, 3, p, p], patches.into_boxed_slice()))?;
        let p_out = self.wall_patch.run(ort::inputs!["tile_patches" => p_in])?;
        let (_, p_raw) = p_out["p_feat"].try_extract_tensor::<f32>()?;
        // Transpose [1936, 64] -> [64, 44, 44]
        let mut p_feat_grid = vec![0.0_f32; 64 * plane];
        for cell in 0..plane {
            let src = cell * 64;
            for ch in 0..64 {
                p_feat_grid[ch * plane + cell] = p_raw[src + ch];
            }
        }
        drop(p_out);

        let meta_ch = self.meta.wall_meta_channels;
        let mut meta_grid = vec![0.0_f32; meta_ch * plane];
        meta_grid[0..plane].copy_from_slice(occ);
        meta_grid[plane..2 * plane].copy_from_slice(sprite_occ);
        meta_grid[2 * plane..4 * plane].copy_from_slice(btype);
        if meta_ch >= 5 {
            let budget = (max_walls_for_th(townhall) as f32) / 350.0;
            meta_grid[4 * plane..5 * plane].fill(budget);
        }

        self.run_wall_unet_tensors(vis_grid, meta_grid, s1_grid, p_feat_grid)
    }

    fn run_wall_unet_tensors(
        &mut self,
        vis_grid: Vec<f32>,
        meta_grid: Vec<f32>,
        s1_grid: Vec<f32>,
        p_feat_grid: Vec<f32>,
    ) -> Result<(Vec<f32>, Vec<f32>)> {
        let g = PLAYABLE_GRID_SIZE;
        let plane = g * g;
        let c_vis = vis_grid.len() / plane;
        let c_meta = meta_grid.len() / plane;
        let c_s1 = s1_grid.len() / plane;

        let t_vis = Tensor::from_array(([1, c_vis, g, g], vis_grid.into_boxed_slice()))?;
        let t_meta = Tensor::from_array(([1, c_meta, g, g], meta_grid.into_boxed_slice()))?;
        let t_s1 = Tensor::from_array(([1, c_s1, g, g], s1_grid.into_boxed_slice()))?;
        let t_pf = Tensor::from_array(([1, 64, g, g], p_feat_grid.into_boxed_slice()))?;

        let out = self.wall_unet.run(ort::inputs![
            "vis_grid" => t_vis,
            "meta_grid" => t_meta,
            "s1_grid" => t_s1,
            "p_feat_grid" => t_pf,
        ])?;
        let (_, st_logits) = out["status_logits"].try_extract_tensor::<f32>()?;
        let (_, lv_logits) = out["level_logits"].try_extract_tensor::<f32>()?;

        // Channel-wise softmax over [3, 44, 44] and [21, 44, 44]
        let mut sp = vec![0.0_f32; 3 * plane];
        for cell in 0..plane {
            let l0 = st_logits[cell];
            let l1 = st_logits[plane + cell];
            let l2 = st_logits[2 * plane + cell];
            let m = l0.max(l1).max(l2);
            let e0 = (l0 - m).exp();
            let e1 = (l1 - m).exp();
            let e2 = (l2 - m).exp();
            let inv = 1.0 / (e0 + e1 + e2).max(1e-12);
            sp[cell] = e0 * inv;
            sp[plane + cell] = e1 * inv;
            sp[2 * plane + cell] = e2 * inv;
        }

        let mut lp = vec![0.0_f32; 21 * plane];
        let mut buf = [0.0_f32; 21];
        for cell in 0..plane {
            let mut m = f32::NEG_INFINITY;
            for c in 0..21 {
                let v = lv_logits[c * plane + cell];
                buf[c] = v;
                if v > m {
                    m = v;
                }
            }
            let mut sum = 0.0_f32;
            for c in 0..21 {
                buf[c] = (buf[c] - m).exp();
                sum += buf[c];
            }
            let inv = 1.0 / sum.max(1e-12);
            for c in 0..21 {
                lp[c * plane + cell] = buf[c] * inv;
            }
        }
        Ok((sp, lp))
    }

    /// Classify eligible building crops without rerunning the detector.
    pub fn score_supercharge(
        &mut self,
        img: &RgbImage,
        buildings: &mut [BuildingOut],
        lat: &Lattice,
        threshold: f64,
    ) -> Result<()> {
        let [sx, sy] = lat.axial_step_pixels;
        let b_boxes: Vec<[f64; 4]> = buildings.iter().map(|b| b.bbox_xyxy).collect();
        let b_depths: Vec<f64> = buildings
            .iter()
            .map(|b| b.grid_center.map(|g| g[0] + g[1]).unwrap_or(0.0))
            .collect();

        let mut elig_idxs = Vec::new();
        let mut crop_batch = Vec::new();
        for (idx, bld) in buildings.iter().enumerate() {
            let lv = bld
                .attributes
                .get("level")
                .and_then(|a| a.value.as_ref())
                .and_then(|v| v.as_i64());
            if let Some(lv_i) = lv {
                if is_supercharge_eligible(&bld.family, lv_i) {
                    let crop = extract_diamond_crop(
                        img,
                        bld.position_pixels,
                        bld.footprint_tiles,
                        sx,
                        sy,
                        128,
                        1.32,
                        &b_boxes,
                        &b_depths,
                        idx,
                        b_depths[idx],
                    );
                    elig_idxs.push(idx);
                    crop_batch.extend_from_slice(&crop);
                }
            }
        }
        if !elig_idxs.is_empty() {
            let nb = elig_idxs.len();
            let sc_in =
                Tensor::from_array(([nb, 4, 128, 128], crop_batch.into_boxed_slice()))?;
            let sc_out = self.supercharge.run(ort::inputs!["x_4ch" => sc_in])?;
            let (_, sc_logits) = sc_out["logits"].try_extract_tensor::<f32>()?;
            for (k, &idx) in elig_idxs.iter().enumerate() {
                let prob = sigmoid(sc_logits[k]) as f64;
                buildings[idx].supercharged = Some(SuperchargeOut {
                    value: prob >= threshold,
                    score: round_n(prob, 4),
                    source: "isolated_grass_rim_v1".to_string(),
                    frame_scores: None,
                });
            }
        }
        Ok(())
    }

    /// Run Model 1 on a single image crop rectangle, optionally capturing overview backbone maps.
    ///
    /// Keeps single-tile targeted refinement in `video.rs` on the exact same decode path as
    /// full-image multi-tile detection.
    pub fn detect_tile(
        &mut self,
        img: &RgbImage,
        rect: (u32, u32, u32, u32),
        score_threshold: f64,
        clip_interior_edges: bool,
        capture_cache: bool,
    ) -> Result<(Vec<BuildingOut>, Option<CachedOverviewFeatures>)> {
        let (w, h) = img.dimensions();
        let s = self.meta.input_size;
        let sf = s as f64;
        let edge_margin = 8.0_f64;

        let (chw, tmeta) = prepare_detector_tile(img, rect, s);
        let ov_chw = if capture_cache { Some(chw.clone()) } else { None };
        let det_in = Tensor::from_array(([1, 3, s, s], chw.into_boxed_slice()))?;
        let det_out = self.detector.run(ort::inputs!["pixels" => det_in])?;

        let (logits_sh, logits) = det_out["logits"].try_extract_tensor::<f32>()?;
        let (_, pred_boxes) = det_out["pred_boxes"].try_extract_tensor::<f32>()?;
        let (_, grounds) = det_out["ground"].try_extract_tensor::<f32>()?;
        let (_, vis_est) = det_out["visibility"].try_extract_tensor::<f32>()?;

        let (lv_sh, attr_level) = det_out["attr_level"].try_extract_tensor::<f32>()?;
        let (md_sh, attr_mode) = det_out["attr_mode"].try_extract_tensor::<f32>()?;
        let (hb_sh, attr_heading) = det_out["attr_heading_bin"].try_extract_tensor::<f32>()?;
        let (hr_sh, attr_hero) = det_out["attr_hero"].try_extract_tensor::<f32>()?;
        let (gd_sh, attr_guardian) = det_out["attr_guardian"].try_extract_tensor::<f32>()?;
        let (rv_sh, attr_revenge) = det_out["attr_revenge_stage"].try_extract_tensor::<f32>()?;
        let (cd_sh, attr_crafted) = det_out["attr_crafted_defense"].try_extract_tensor::<f32>()?;
        let (vt_sh, attr_visual_tier) = det_out["attr_visual_tier"].try_extract_tensor::<f32>()?;
        let (tv_sh, attr_th_variant) = det_out["attr_th_variant"].try_extract_tensor::<f32>()?;

        let cached_opt = if capture_cache {
            let (p3_sh, p3_all) = det_out["p3_map"].try_extract_tensor::<f32>()?;
            let (p4_sh, p4_all) = det_out["p4_map"].try_extract_tensor::<f32>()?;
            let (s1_sh, s1_all) = det_out["stage1_map"].try_extract_tensor::<f32>()?;
            let p3_shape = [p3_sh[1] as usize, p3_sh[2] as usize, p3_sh[3] as usize];
            let p4_shape = [p4_sh[1] as usize, p4_sh[2] as usize, p4_sh[3] as usize];
            let s1_shape = [s1_sh[1] as usize, s1_sh[2] as usize, s1_sh[3] as usize];
            Some(CachedOverviewFeatures {
                ov_chw: ov_chw.unwrap(),
                ov_fac: tmeta.fac,
                p3_map: p3_all[0..p3_shape[0] * p3_shape[1] * p3_shape[2]].to_vec(),
                p3_shape,
                p4_map: p4_all[0..p4_shape[0] * p4_shape[1] * p4_shape[2]].to_vec(),
                p4_shape,
                s1_map: s1_all[0..s1_shape[0] * s1_shape[1] * s1_shape[2]].to_vec(),
                s1_shape,
            })
        } else {
            None
        };

        let n_q = logits_sh[1] as usize;
        let n_cls = logits_sh[2] as usize;
        let fac = tmeta.fac as f64;
        let cw = tmeta.cw as f64;
        let ch = tmeta.ch as f64;
        let tx = tmeta.tx as f64;
        let ty = tmeta.ty as f64;
        let mut raw = Vec::new();

        for q in 0..n_q {
            let row_off = q * n_cls;
            let mut best_c = 0usize;
            let mut best_s = 0.0_f64;
            for c in 0..n_cls {
                let sc = sigmoid(logits[row_off + c]) as f64;
                if sc > best_s {
                    best_s = sc;
                    best_c = c;
                }
            }
            if best_s < score_threshold || best_c == WALL_CLASS_ID {
                continue;
            }
            let fam = FAMILIES[best_c];

            let boff = q * 4;
            let cx_n = pred_boxes[boff] as f64;
            let cy_n = pred_boxes[boff + 1] as f64;
            let bw_n = pred_boxes[boff + 2] as f64;
            let bh_n = pred_boxes[boff + 3] as f64;
            let bx1 = ((cx_n - 0.5 * bw_n) * sf) / fac;
            let by1 = ((cy_n - 0.5 * bh_n) * sf) / fac;
            let bx2 = ((cx_n + 0.5 * bw_n) * sf) / fac;
            let by2 = ((cy_n + 0.5 * bh_n) * sf) / fac;
            let cx = 0.5 * (bx1 + bx2);
            let cy = 0.5 * (by1 + by2);
            if cx < 0.0 || cx > cw || cy < 0.0 || cy > ch {
                continue;
            }
            if clip_interior_edges {
                let cut = (tmeta.tx > 0 && bx1 < edge_margin)
                    || (tmeta.ty > 0 && by1 < edge_margin)
                    || (tmeta.tx + tmeta.cw < w && bx2 > cw - edge_margin)
                    || (tmeta.ty + tmeta.ch < h && by2 > ch - edge_margin);
                if cut {
                    continue;
                }
            }

                let goff = q * 2;
                let gx = (grounds[goff] as f64) * sf / fac + tx;
                let gy = (grounds[goff + 1] as f64) * sf / fac + ty;
                let vis = vis_est[q] as f64;
                let q_flat = q;
                let mut attrs = BTreeMap::new();
                let min_conf = 0.45_f64;

                // Level (masked to valid 1..=max_level_for_family so impossible levels are never emitted)
                if !matches!(fam, "blacksmith" | "crafting_station" | "guardian" | "hero_flag") {
                    let d = lv_sh[2] as usize;
                    let probs = softmax_slice(&attr_level[q_flat * d..(q_flat + 1) * d]);
                    let (lo_i, hi_i) = match max_level_for_family(fam) {
                        Some(max_lv) => (1usize.min(d.saturating_sub(1)), max_lv.min(d.saturating_sub(1))),
                        None => (0usize, d.saturating_sub(1)),
                    };
                    let (best_i, &sc) = probs[lo_i..=hi_i]
                        .iter()
                        .enumerate()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .map(|(off, p)| (lo_i + off, p))
                        .unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(best_i);
                    attrs.insert(
                        "level".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // Mode
                if let Some(allowed) = allowed_mode_indices(fam) {
                    let skip_old = self.meta.mode_vocab_size <= 10
                        && matches!(fam, "mortar" | "cannon" | "archer_tower");
                    if !skip_old {
                        let d = md_sh[2] as usize;
                        let probs = softmax_slice(&attr_mode[q_flat * d..(q_flat + 1) * d]);
                        let mut best_idx = allowed[0];
                        let mut best_p = -1.0_f32;
                        for &ai in allowed {
                            if ai < probs.len() && probs[ai] > best_p {
                                best_p = probs[ai];
                                best_idx = ai;
                            }
                        }
                        let sc = best_p as f64;
                        let cand = serde_json::json!(MODE_VOCAB[best_idx]);
                        attrs.insert(
                            "mode".to_string(),
                            AttrValue {
                                value: if sc >= min_conf { Some(cand.clone()) } else { None },
                                candidate: cand,
                                score: round_n(sc, 4),
                            },
                        );
                    }
                }

                // Heading bin
                if let Some(allowed) = allowed_heading_bins(fam) {
                    let d = hb_sh[2] as usize;
                    let probs = softmax_slice(&attr_heading[q_flat * d..(q_flat + 1) * d]);
                    let mut best_idx = allowed[0];
                    let mut best_p = -1.0_f32;
                    for &ai in allowed {
                        if ai < probs.len() && probs[ai] > best_p {
                            best_p = probs[ai];
                            best_idx = ai;
                        }
                    }
                    let sc = best_p as f64;
                    let cand = serde_json::json!(best_idx);
                    attrs.insert(
                        "heading_bin".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // Hero
                if fam == "hero_flag" {
                    let d = hr_sh[2] as usize;
                    let probs = softmax_slice(&attr_hero[q_flat * d..(q_flat + 1) * d]);
                    let (best_i, &sc) = probs.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(HERO_VOCAB[best_i]);
                    attrs.insert(
                        "hero".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // Guardian
                if matches!(fam, "guardian" | "town_hall" | "guardian_shrine") {
                    let d = gd_sh[2] as usize;
                    let probs = softmax_slice(&attr_guardian[q_flat * d..(q_flat + 1) * d]);
                    let (best_i, &sc) = probs.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(GUARDIAN_VOCAB[best_i]);
                    attrs.insert(
                        "guardian".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // Revenge stage
                if fam == "revenge_tower" {
                    let d = rv_sh[2] as usize;
                    let probs = softmax_slice(&attr_revenge[q_flat * d..(q_flat + 1) * d]);
                    let (best_i, &sc) = probs.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(best_i);
                    attrs.insert(
                        "revenge_stage".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // Crafted defense
                if fam == "crafting_station" {
                    let d = cd_sh[2] as usize;
                    let probs = softmax_slice(&attr_crafted[q_flat * d..(q_flat + 1) * d]);
                    let (best_i, &sc) = probs.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(CRAFTED_DEFENSE_VOCAB[best_i]);
                    attrs.insert(
                        "crafted_defense".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // Visual tier
                if matches!(fam, "blacksmith" | "crafting_station") {
                    let d = vt_sh[2] as usize;
                    let probs = softmax_slice(&attr_visual_tier[q_flat * d..(q_flat + 1) * d]);
                    let (best_i, &sc) = probs.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(best_i);
                    attrs.insert(
                        "visual_tier".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                }

                // TH variant
                if fam == "town_hall" {
                    let d = tv_sh[2] as usize;
                    let probs = softmax_slice(&attr_th_variant[q_flat * d..(q_flat + 1) * d]);
                    let (best_i, &sc) = probs.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap();
                    let sc = sc as f64;
                    let cand = serde_json::json!(TH_VARIANT_VOCAB[best_i]);
                    attrs.insert(
                        "th_variant".to_string(),
                        AttrValue {
                            value: if sc >= min_conf { Some(cand.clone()) } else { None },
                            candidate: cand,
                            score: round_n(sc, 4),
                        },
                    );
                    let lv_cand = attrs.get("level").and_then(|a| a.candidate.as_i64());
                    if lv_cand != Some(18) {
                        attrs.remove("guardian");
                    }
                    if lv_cand != Some(19) {
                        attrs.remove("th_variant");
                    }
                }

                raw.push(BuildingOut {
                    family: fam.to_string(),
                    class_id: best_c,
                    score: round_n(best_s, 4),
                    bbox_xyxy: [
                        round_n((bx1 + tx).max(0.0), 1),
                        round_n((by1 + ty).max(0.0), 1),
                        round_n((bx2 + tx).min(w as f64), 1),
                        round_n((by2 + ty).min(h as f64), 1),
                    ],
                    position_pixels: [round_n(gx, 1), round_n(gy, 1)],
                    visibility_est: round_n(vis, 3),
                    attributes: attrs,
                    footprint_tiles: footprint_tiles(fam),
                    grid_top_left: None,
                    grid_center: None,
                    supercharged: None,
                    video_frames_seen: None,
                });
        }
        Ok((raw, cached_opt))
    }

    /// Run full single-image prediction and return the overview cache.
    pub fn predict_with_cache(
        &mut self,
        img: &RgbImage,
        opts: ParseOptions,
    ) -> Result<(ParseResult, CachedOverviewFeatures)> {
        let t_start = Instant::now();
        let mut timings = BTreeMap::new();
        let (w, h) = img.dimensions();
        let tiles = build_tiles(w, h, opts.multi_tile);

        // Run Model 1 one tile at a time (batch=1) on CPU.
        // Unlike GPUs, batching 5x1024x1024 on CPU thrashes L2/L3 cache (~2x slower and ~5x peak RAM).
        let t_det = Instant::now();
        let mut raw: Vec<BuildingOut> = Vec::new();
        let mut cached_opt: Option<CachedOverviewFeatures> = None;

        for (bi, &rect) in tiles.iter().enumerate() {
            let (mut tile_raw, tile_cache) =
                self.detect_tile(img, rect, opts.score_threshold, bi > 0, bi == 0)?;
            raw.append(&mut tile_raw);
            if bi == 0 {
                cached_opt = tile_cache;
            }
        }

        let cached = cached_opt.expect("at least one overview tile is always evaluated");
        timings.insert(
            "detector_ms".to_string(),
            round_n(t_det.elapsed().as_secs_f64() * 1000.0, 1),
        );

        raw = batched_nms(raw, 0.45);

        // 2. Fit isometric lattice & run 44x44 Layout Solver
        let t_solve = Instant::now();
        let mut lattice = fit_isometric_lattice(&raw);
        let (mut buildings, mut solver_info) = solve_layout(
            &raw,
            &self.meta.counts_by_family,
            lattice.as_ref(),
            opts.score_threshold,
        );
        timings.insert(
            "layout_solver_ms".to_string(),
            round_n(t_solve.elapsed().as_secs_f64() * 1000.0, 1),
        );

        // 3. Model 2: Fast single-pass patch_cnn + shifted 44x44 Wall UNet
        let mut walls_out: Vec<WallOut> = Vec::new();
        if opts.run_walls {
            if let Some(ref mut lat) = lattice {
                let t_wall = Instant::now();
                walls_out = self.run_walls_with_shift_alignment(
                    &cached,
                    &raw,
                    lat,
                    &mut buildings,
                    &mut solver_info,
                    opts,
                    (w, h),
                )?;
                timings.insert(
                    "wall_unet_ms".to_string(),
                    round_n(t_wall.elapsed().as_secs_f64() * 1000.0, 1),
                );
            }
        }

        // 4. Model 3: SuperchargeRimNet (strictly on eligible max-level defenses)
        if let (true, Some(lat)) = (opts.run_supercharge, &lattice) {
            let t_sc = Instant::now();
            self.score_supercharge(img, &mut buildings, lat, opts.supercharge_threshold)?;
            timings.insert(
                "supercharge_ms".to_string(),
                round_n(t_sc.elapsed().as_secs_f64() * 1000.0, 1),
            );
        }

        // 5. Model 4: SceneryClassifierNet
        let mut scenery_out = None;
        if opts.run_scenery {
            let t_scn = Instant::now();
            let (ps, pf) = self.predict_scenery_probs(&[img])?;
            scenery_out = Some(self.decode_scenery_probs(&ps[0], &pf[0], 5));
            timings.insert(
                "scenery_ms".to_string(),
                round_n(t_scn.elapsed().as_secs_f64() * 1000.0, 1),
            );
        }

        timings.insert(
            "total_ms".to_string(),
            round_n(t_start.elapsed().as_secs_f64() * 1000.0, 1),
        );

        let result = ParseResult {
            image_size: [w, h],
            inferred_townhall: solver_info.inferred_townhall,
            lattice,
            buildings,
            walls: walls_out,
            solver_rejected: Some(solver_info.rejected),
            scenery: scenery_out,
            timings_ms: Some(timings),
            video_meta: None,
        };
        Ok((result, cached))
    }

    /// Wall-aware 44x44 border shift alignment that evaluates `patch_cnn` ONCE across the union of
    /// all shifted lattice cells (eliminating 7-12x redundant patch CNN runs with identical math!).
    #[allow(clippy::too_many_arguments)]
    fn run_walls_with_shift_alignment(
        &mut self,
        feats: &CachedOverviewFeatures,
        raw: &[BuildingOut],
        lattice: &mut Lattice,
        buildings: &mut Vec<BuildingOut>,
        solver_info: &mut SolverInfo,
        opts: ParseOptions,
        img_wh: (u32, u32),
    ) -> Result<Vec<WallOut>> {
        let g = PLAYABLE_GRID_SIZE;
        let plane = g * g;

        // Compute feasible (du, dv) border shifts keeping 100% of buildings inside [0, 44]
        let placed: Vec<&BuildingOut> = buildings.iter().filter(|b| b.grid_top_left.is_some()).collect();
        let shift_cands: Vec<(i32, i32)> = if !placed.is_empty() {
            let u0_min = placed.iter().map(|b| b.grid_top_left.unwrap()[0]).min().unwrap();
            let u1_max = placed
                .iter()
                .map(|b| b.grid_top_left.unwrap()[0] + b.footprint_tiles as i32)
                .max()
                .unwrap();
            let v0_min = placed.iter().map(|b| b.grid_top_left.unwrap()[1]).min().unwrap();
            let v1_max = placed
                .iter()
                .map(|b| b.grid_top_left.unwrap()[1] + b.footprint_tiles as i32)
                .max()
                .unwrap();
            let du_lo = (-4).max(u1_max - g as i32);
            let du_hi = 4.min(u0_min);
            let dv_lo = (-4).max(v1_max - g as i32);
            let dv_hi = 4.min(v0_min);
            let du_opts: Vec<i32> = (du_lo..=du_hi).collect();
            let dv_opts: Vec<i32> = (dv_lo..=dv_hi).collect();
            if du_opts.len() * dv_opts.len() <= 12 {
                du_opts
                    .iter()
                    .flat_map(|&du| dv_opts.iter().map(move |&dv| (du, dv)))
                    .collect()
            } else {
                let mut cands: Vec<(i32, i32)> = du_opts.iter().map(|&du| (du, 0)).collect();
                for &dv in &dv_opts {
                    if dv != 0 {
                        cands.push((0, dv));
                    }
                }
                cands
            }
        } else {
            vec![(0, 0)]
        };

        // Extended bounding box of all lattice cells touched by any shift candidate
        let min_du = shift_cands.iter().map(|c| c.0).min().unwrap_or(0);
        let max_du = shift_cands.iter().map(|c| c.0).max().unwrap_or(0);
        let min_dv = shift_cands.iter().map(|c| c.1).min().unwrap_or(0);
        let max_dv = shift_cands.iter().map(|c| c.1).max().unwrap_or(0);
        let ext_h = (g as i32 + max_du - min_du) as usize;
        let ext_w = (g as i32 + max_dv - min_dv) as usize;
        let ext_plane = ext_h * ext_w;

        let s = self.meta.input_size;
        let p = self.meta.patch_size;
        let c3 = feats.p3_shape[0];
        let c4 = feats.p4_shape[0];
        let cs1 = feats.s1_shape[0];
        let c_vis = c3 + c4;

        let [ox, oy] = lattice.origin;
        let [sx, sy] = lattice.axial_step_pixels;
        let ov_fac = feats.ov_fac as f64;
        let sx_ov = (sx * ov_fac) as f32;
        let sy_ov = (sy * ov_fac) as f32;
        let inv_s = 2.0_f32 / (s as f32);

        // Precompute vis, s1, and patch_cnn ONCE on the extended lattice!
        let mut ext_vis = vec![0.0_f32; c_vis * ext_plane];
        let mut ext_s1 = vec![0.0_f32; cs1 * ext_plane];
        let mut ext_patches = vec![0.0_f32; ext_plane * 3 * p * p];

        let mut tmp_p3 = vec![0.0_f32; c3];
        let mut tmp_p4 = vec![0.0_f32; c4];
        let mut tmp_s1 = vec![0.0_f32; cs1];

        for eu in 0..ext_h {
            let iu_orig = eu as i32 + min_du;
            let u = (iu_orig as f64) - (HALF_GRID as f64) + 0.5;
            for ev in 0..ext_w {
                let iv_orig = ev as i32 + min_dv;
                let v = (iv_orig as f64) - (HALF_GRID as f64) + 0.5;
                let px_ov = ((ox + sx * (u - v)) * ov_fac) as f32;
                let py_ov = ((oy + sy * (u + v)) * ov_fac) as f32;
                let nx = px_ov * inv_s - 1.0;
                let ny = py_ov * inv_s - 1.0;
                let ecell = eu * ext_w + ev;

                grid_sample_pixel_chw(&feats.p3_map, c3, feats.p3_shape[1], feats.p3_shape[2], nx, ny, &mut tmp_p3);
                grid_sample_pixel_chw(&feats.p4_map, c4, feats.p4_shape[1], feats.p4_shape[2], nx, ny, &mut tmp_p4);
                grid_sample_pixel_chw(&feats.s1_map, cs1, feats.s1_shape[1], feats.s1_shape[2], nx, ny, &mut tmp_s1);

                for ch in 0..c3 {
                    ext_vis[ch * ext_plane + ecell] = tmp_p3[ch];
                }
                for ch in 0..c4 {
                    ext_vis[(c3 + ch) * ext_plane + ecell] = tmp_p4[ch];
                }
                for ch in 0..cs1 {
                    ext_s1[ch * ext_plane + ecell] = tmp_s1[ch];
                }

                let poff = ecell * 3 * p * p;
                sample_single_tile_rgb_patch(
                    &feats.ov_chw,
                    s,
                    px_ov,
                    py_ov,
                    sx_ov,
                    sy_ov,
                    p,
                    &mut ext_patches[poff..poff + 3 * p * p],
                );
            }
        }

        // Single batched call to `wall_patch_int8.onnx` for all shift candidates!
        let p_in = Tensor::from_array(([ext_plane, 3, p, p], ext_patches.into_boxed_slice()))?;
        let p_out = self.wall_patch.run(ort::inputs!["tile_patches" => p_in])?;
        let (_, p_raw) = p_out["p_feat"].try_extract_tensor::<f32>()?;
        let mut ext_pf = vec![0.0_f32; 64 * ext_plane];
        for ecell in 0..ext_plane {
            let src = ecell * 64;
            for ch in 0..64 {
                ext_pf[ch * ext_plane + ecell] = p_raw[src + ch];
            }
        }
        drop(p_out);

        let shift_2d = |arr: &[f32], channels: usize, du: i32, dv: i32| -> Vec<f32> {
            let mut out_g = vec![0.0_f32; channels * plane];
            let su0 = 0.max(du) as usize;
            let su1 = (g as i32).min(g as i32 + du) as usize;
            let sv0 = 0.max(dv) as usize;
            let sv1 = (g as i32).min(g as i32 + dv) as usize;
            let du0 = 0.max(-du) as usize;
            let dv0 = 0.max(-dv) as usize;
            for ch in 0..channels {
                let off = ch * plane;
                for (di, su) in (su0..su1).enumerate() {
                    for (dj, sv) in (sv0..sv1).enumerate() {
                        out_g[off + (du0 + di) * g + (dv0 + dj)] = arr[off + su * g + sv];
                    }
                }
            }
            out_g
        };

        let slice_ext = |ext: &[f32], channels: usize, du: i32, dv: i32| -> Vec<f32> {
            let u_off = (du - min_du) as usize;
            let v_off = (dv - min_dv) as usize;
            let mut out = vec![0.0_f32; channels * plane];
            for ch in 0..channels {
                let src_base = ch * ext_plane;
                let dst_base = ch * plane;
                for iu in 0..g {
                    let src_row = src_base + (u_off + iu) * ext_w + v_off;
                    let dst_row = dst_base + iu * g;
                    out[dst_row..dst_row + g].copy_from_slice(&ext[src_row..src_row + g]);
                }
            }
            out
        };

        let meta_ch = self.meta.wall_meta_channels;
        let th_inf = solver_info.inferred_townhall;
        let budget_val = (max_walls_for_th(th_inf) as f32) / 350.0;

        let mut best_shift = (0, 0);
        let mut best_score = f64::NEG_INFINITY;
        let mut best_probs: Option<(Vec<f32>, Vec<f32>)> = None;

        for &(du, dv) in &shift_cands {
            let (occ_c, spr_c, btype_c) = if du == 0 && dv == 0 {
                (
                    solver_info.building_occupied_grid.clone(),
                    solver_info.sprite_occluded_grid.clone(),
                    solver_info.building_type_grid.clone(),
                )
            } else {
                (
                    shift_2d(&solver_info.building_occupied_grid, 1, du, dv),
                    shift_2d(&solver_info.sprite_occluded_grid, 1, du, dv),
                    shift_2d(&solver_info.building_type_grid, 2, du, dv),
                )
            };

            let vis_c = slice_ext(&ext_vis, c_vis, du, dv);
            let s1_c = slice_ext(&ext_s1, cs1, du, dv);
            let pf_c = slice_ext(&ext_pf, 64, du, dv);

            let mut meta_c = vec![0.0_f32; meta_ch * plane];
            meta_c[0..plane].copy_from_slice(&occ_c);
            meta_c[plane..2 * plane].copy_from_slice(&spr_c);
            meta_c[2 * plane..4 * plane].copy_from_slice(&btype_c);
            if meta_ch >= 5 {
                meta_c[4 * plane..5 * plane].fill(budget_val);
            }

            let (sp_c, lp_c) = self.run_wall_unet_tensors(vis_c, meta_c, s1_c, pf_c)?;

            let mut wall_mass = 0.0_f64;
            let mut u_min = usize::MAX;
            let mut u_max = 0usize;
            let mut v_min = usize::MAX;
            let mut v_max = 0usize;
            let mut any_occ = false;

            for iu in 0..g {
                for iv in 0..g {
                    let idx = iu * g + iv;
                    let b_occ = occ_c[idx] > 0.5;
                    let p_obs = if b_occ { 0.0 } else { sp_c[plane + idx] as f64 };
                    let is_wall = p_obs >= 0.45;
                    if is_wall {
                        wall_mass += p_obs;
                    }
                    if b_occ || is_wall {
                        any_occ = true;
                        u_min = u_min.min(iu);
                        u_max = u_max.max(iu);
                        v_min = v_min.min(iv);
                        v_max = v_max.max(iv);
                    }
                }
            }
            let mid_err = if any_occ {
                (0.5 * ((u_min + u_max) as f64) - (g - 1) as f64 * 0.5).abs()
                    + (0.5 * ((v_min + v_max) as f64) - (g - 1) as f64 * 0.5).abs()
            } else {
                (du.abs() + dv.abs()) as f64
            };
            let cand_score = wall_mass - 0.05 * mid_err;
            if cand_score > best_score {
                best_score = cand_score;
                best_shift = (du, dv);
                best_probs = Some((sp_c, lp_c));
            }
        }

        let (s_probs, l_probs) = if best_shift != (0, 0) {
            let (bdu, bdv) = best_shift;
            lattice.origin[0] = ox + sx * ((bdu - bdv) as f64);
            lattice.origin[1] = oy + sy * ((bdu + bdv) as f64);
            let (new_blds, new_info) = solve_layout(
                raw,
                &self.meta.counts_by_family,
                Some(lattice),
                opts.score_threshold,
            );
            *buildings = new_blds;
            *solver_info = new_info;
            let new_budget = (max_walls_for_th(solver_info.inferred_townhall) as f32) / 350.0;
            let vis_f = slice_ext(&ext_vis, c_vis, bdu, bdv);
            let s1_f = slice_ext(&ext_s1, cs1, bdu, bdv);
            let pf_f = slice_ext(&ext_pf, 64, bdu, bdv);
            let mut meta_f = vec![0.0_f32; meta_ch * plane];
            meta_f[0..plane].copy_from_slice(&solver_info.building_occupied_grid);
            meta_f[plane..2 * plane].copy_from_slice(&solver_info.sprite_occluded_grid);
            meta_f[2 * plane..4 * plane].copy_from_slice(&solver_info.building_type_grid);
            if meta_ch >= 5 {
                meta_f[4 * plane..5 * plane].fill(new_budget);
            }
            self.run_wall_unet_tensors(vis_f, meta_f, s1_f, pf_f)?
        } else {
            best_probs.unwrap()
        };

        Ok(decode_wall_grid(
            &s_probs,
            &l_probs,
            &solver_info.building_occupied_grid,
            &solver_info.sprite_occluded_grid,
            solver_info.inferred_townhall,
            0.50,
            opts.wall_occluded_threshold,
            lattice,
            Some(img_wh),
        ))
    }
}
