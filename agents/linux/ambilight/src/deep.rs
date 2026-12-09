//! The picture below the top band ("deep" rows), down to `depth` of its height.
//!
//! Grabbing all those rows at 30 Hz costs too much, so the deep range is cut into
//! contiguous cells (`deep_slices` x phases, each at most `slice_rows` high). One
//! round grabs `deep_slices` cells spread over the whole range (one KWin call each,
//! in its own thread at `deep_hz`); the next round the cells one further down, so
//! after `phases` rounds every row was read once and nothing falls between slices.
//! Each cell keeps, per screen bin, its weighted colour per pixel and its mean pixel
//! weight; `merge` adds them to the top band's bins with a weight that falls with
//! depth and rises where the top is dark (`fill`, decided per bin and smoothed in
//! time, so nothing switches at a threshold).

use crate::analyse::{BINS, Rect, Strip, Weights, accumulate_rows, band_for};
use crate::color::C3;
use crate::config::{Params, Quality};
use crate::probe::PicBox;
use std::time::Instant;

/// Deep weight in total (all cells, dark top, `lower_weight` 1) relative to the
/// top band's, before the fall with depth.
pub const DEEP_MASS: f32 = 2.0;
/// Weight at the bottom of the range relative to just under the top band.
pub const DEEP_FALL: f32 = 0.6;
/// Share of the deep weight that remains where the top is fully lit.
pub const LIT_KEEP: f32 = 0.1;

/// Which cells exist for a picture box and settings.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Plan {
    pub pic: PicBox,
    pub x0: u32,
    pub w: u32,
    /// Deep range: from under the top band to `depth` of the picture.
    pub y0: u32,
    pub y1: u32,
    pub slices: u32,
    pub phases: u32,
}

impl Plan {
    /// None when there is nothing below the top band to read.
    pub fn new(pic: PicBox, p: &Params) -> Option<Plan> {
        if p.lower_weight <= 0.0 || p.deep_slices == 0 || p.deep_hz <= 0.0 {
            return None;
        }
        let band = band_for(pic, p.depth, p.max_rows);
        let y0 = band.1 + band.3;
        let reach = (pic.height() as f32 * p.depth).round() as u32;
        let y1 = (pic.y0 + reach).min(pic.y1);
        if y1 < y0 + 8 {
            return None;
        }
        let rows = y1 - y0;
        let phases = rows.div_ceil(p.deep_slices * p.slice_rows.max(1)).max(1);
        Some(Plan {
            pic,
            x0: band.0,
            w: band.2,
            y0,
            y1,
            slices: p.deep_slices,
            phases,
        })
    }

    pub fn cells(&self) -> u32 {
        self.slices * self.phases
    }

    pub fn cell(&self, c: u32) -> Rect {
        let (rows, k) = (self.y1 - self.y0, self.cells());
        let a = self.y0 + c * rows / k;
        let b = self.y0 + (c + 1) * rows / k;
        (self.x0, a, self.w, (b - a).max(1))
    }

    /// The cells grabbed in round `round`: one per slice, spread over the range.
    pub fn round_cells(&self, round: u64) -> impl Iterator<Item = u32> + '_ {
        let phase = (round % u64::from(self.phases)) as u32;
        (0..self.slices).map(move |j| j * self.phases + phase)
    }

    /// Cell centre's position in the deep range, 0 (top) .. 1 (bottom).
    pub fn depth_of(&self, c: u32) -> f32 {
        (c as f32 + 0.5) / self.cells() as f32
    }

    /// The whole deep range (x, y, w, h).
    pub fn range(&self) -> Rect {
        (self.x0, self.y0, self.w, self.y1 - self.y0)
    }
}

#[derive(Clone)]
struct Cell {
    /// Weighted linear colour per pixel and mean pixel weight, per bin.
    sum: Vec<C3>,
    sal: Vec<f32>,
    /// The same for the spark pixels (see `analyse`).
    spark_sum: Vec<C3>,
    spark_sal: Vec<f32>,
    t: f64,
}

/// The deep part per bin and top-band pixel: weighted colour (`num`) and pixel
/// weight (`den`), and the same for the spark pixels.
#[derive(Clone, Debug)]
pub struct DeepPart {
    pub num: Vec<C3>,
    pub den: Vec<f32>,
    pub spark_num: Vec<C3>,
    pub spark_den: Vec<f32>,
}

impl Default for DeepPart {
    fn default() -> Self {
        DeepPart {
            num: vec![[0.0; 3]; BINS],
            den: vec![0.0; BINS],
            spark_num: vec![[0.0; 3]; BINS],
            spark_den: vec![0.0; BINS],
        }
    }
}

/// Cells read so far for the current plan.
pub struct Deep {
    pub plan: Option<Plan>,
    cells: Vec<Option<Cell>>,
    pub round: u64,
    /// The areas of the round in progress (or the last one).
    pub last: Vec<Rect>,
    /// The last round refreshed every cell, so there is nothing to smooth over.
    pub whole: bool,
    last_cells: Vec<u32>,
    weights: Weights,
    weights_key: (f32, f32),
    mass: Vec<f32>,
    /// Microseconds of the last round's analysis.
    pub us: f32,
}

impl Default for Deep {
    fn default() -> Self {
        Deep::new()
    }
}

impl Deep {
    pub fn new() -> Deep {
        Deep {
            plan: None,
            cells: Vec::new(),
            round: 0,
            last: Vec::new(),
            whole: false,
            last_cells: Vec::new(),
            weights: Weights::new(0.0, 0.0),
            weights_key: (-1.0, -1.0),
            mass: vec![0.0; BINS],
            us: 0.0,
        }
    }

    /// The areas to grab for the next round of `plan` (a new plan drops the old
    /// cells).
    pub fn next_areas(&mut self, plan: Plan) -> Vec<Rect> {
        if self.plan != Some(plan) {
            self.plan = Some(plan);
            self.cells = vec![None; plan.cells() as usize];
            self.round = 0;
        }
        self.whole = false;
        self.last_cells = plan.round_cells(self.round).collect();
        self.last = self.last_cells.iter().map(|&c| plan.cell(c)).collect();
        self.last.clone()
    }

    /// Like `next_areas`, but every cell at once: for a capture that already holds
    /// the whole deep range.
    pub fn all_areas(&mut self, plan: Plan) -> Vec<Rect> {
        self.next_areas(plan);
        self.whole = true;
        self.last_cells = (0..plan.cells()).collect();
        self.last = self.last_cells.iter().map(|&c| plan.cell(c)).collect();
        self.last.clone()
    }

    /// Stores the grabs of the areas `next_areas` returned (same order).
    pub fn update(&mut self, strips: &[Strip], t: f64, p: &Params) {
        let t0 = Instant::now();
        if self.weights_key != (p.chroma_weight, p.bright_weight) {
            self.weights = Weights::new(p.chroma_weight, p.bright_weight);
            self.weights_key = (p.chroma_weight, p.bright_weight);
        }
        let x_step = match p.quality {
            Quality::Fast => 4,
            Quality::Full => 2,
        };
        for (s, &c) in strips.iter().zip(&self.last_cells) {
            let Some(slot) = self.cells.get_mut(c as usize) else {
                continue;
            };
            let cell = slot.get_or_insert_with(|| Cell {
                sum: vec![[0.0; 3]; BINS],
                sal: vec![0.0; BINS],
                spark_sum: vec![[0.0; 3]; BINS],
                spark_sal: vec![0.0; BINS],
                t,
            });
            cell.sum.fill([0.0; 3]);
            cell.sal.fill(0.0);
            cell.spark_sum.fill([0.0; 3]);
            cell.spark_sal.fill(0.0);
            self.mass.fill(0.0);
            // About 8 rows of each cell, evenly weighted.
            let y_step = (s.height / 8).max(1);
            accumulate_rows(
                s,
                (0..s.height).step_by(y_step).map(|y| (y, 1.0)),
                x_step,
                &self.weights,
                &mut cell.sum,
                &mut cell.sal,
                &mut self.mass,
                (p.spark_gain > 0.0).then_some((&mut cell.spark_sum[..], &mut cell.spark_sal[..])),
            );
            for b in 0..BINS {
                let m = self.mass[b];
                if m > 0.0 {
                    cell.sum[b] = cell.sum[b].map(|v| v / m);
                    cell.sal[b] /= m;
                    cell.spark_sum[b] = cell.spark_sum[b].map(|v| v / m);
                    cell.spark_sal[b] /= m;
                }
            }
            cell.t = t;
        }
        self.round += 1;
        self.us = t0.elapsed().as_secs_f32() * 1e6;
    }

    /// The deep part per top-band pixel and bin into `out`: weighted colour,
    /// pixel weight (0 where no cell counts) and the same for the spark pixels,
    /// given the top's `fill` (0 dark .. 1 lit).
    /// Per bin, cells read before `since[bin]` (the top changed sharply there, or
    /// the whole scene cut) are left out; the cells that are left stand in for the
    /// whole range, so the deep share does not depend on how many were read yet.
    #[allow(clippy::too_many_arguments)]
    pub fn merge(
        &self,
        plan: &Plan,
        t: f64,
        since: &[f64],
        p: &Params,
        fill: &[f32],
        out: &mut DeepPart,
    ) {
        out.num.fill([0.0; 3]);
        out.den.fill(0.0);
        out.spark_num.fill([0.0; 3]);
        out.spark_den.fill(0.0);
        if self.plan.as_ref() != Some(plan) {
            return;
        }
        let max_age = 1.5 + f64::from(plan.phases) / f64::from(p.deep_hz.max(0.1));
        let k = plan.cells();
        let fall = |c: u32| 1.0 - DEEP_FALL * plan.depth_of(c);
        let cells: Vec<(f32, &Cell)> = self
            .cells
            .iter()
            .enumerate()
            .filter_map(|(c, cell)| {
                let cell = cell.as_ref()?;
                (t - cell.t <= max_age).then(|| (fall(c as u32), cell))
            })
            .collect();
        if cells.is_empty() {
            return;
        }
        let all: f32 = (0..k).map(fall).sum();
        for b in 0..BINS {
            let (mut num, mut den, mut have) = ([0f32; 3], 0f32, 0f32);
            let (mut snum, mut sden) = ([0f32; 3], 0f32);
            for &(r, cell) in &cells {
                if cell.sal[b] > 0.0 && cell.t >= since[b] {
                    for ch in 0..3 {
                        num[ch] += r * cell.sum[b][ch];
                        snum[ch] += r * cell.spark_sum[b][ch];
                    }
                    den += r * cell.sal[b];
                    sden += r * cell.spark_sal[b];
                    have += r;
                }
            }
            if have <= 0.0 {
                continue;
            }
            let gain = p.lower_weight * (LIT_KEEP + (1.0 - LIT_KEEP) * (1.0 - fill[b]));
            let g = gain * DEEP_MASS / k as f32 * all / have;
            out.num[b] = num.map(|v| v * g);
            out.den[b] = den * g;
            out.spark_num[b] = snum.map(|v| v * g);
            out.spark_den[b] = sden * g;
        }
    }
}

#[cfg(test)]
mod whole_tests {
    use super::*;

    #[test]
    fn one_capture_refreshes_the_whole_range_without_gaps() {
        let params = Params::default();
        let plan = Plan::new(PicBox::full(3657, 1029), &params).expect("deep rows");
        let mut deep = Deep::new();
        assert_eq!(deep.next_areas(plan).len(), plan.slices as usize);
        assert!(!deep.whole);
        let areas = deep.all_areas(plan);
        assert!(deep.whole);
        assert_eq!(areas.len(), plan.cells() as usize);
        let mut next_row = plan.y0;
        for (_, y, _, h) in areas {
            assert_eq!(y, next_row);
            next_row += h;
        }
        assert_eq!(next_row, plan.y1);
    }
}
