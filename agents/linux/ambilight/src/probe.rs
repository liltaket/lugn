//! Finds the picture on the screen from a few thin lines instead of the whole
//! frame: `ROW_LINES` full-width rows and `COL_LINES` full-height columns, each
//! `THICK` px thick (14 small captures, 0.15 Mpx in all on 5120x1440, against
//! 7.4 Mpx for a full frame). Each line is cut into `SEG`-px segments.
//!
//! - A segment is *lit* when its brightest pixel is above the bar threshold or its
//!   mean above half of it (black pillar/letter bars, also baked into the video,
//!   are not lit).
//! - A segment is *recent* when its mean changed within `static_s` (60 s). Video
//!   changes; browser chrome, page backgrounds, sidebars and black bars do not.
//!
//! The x-extent of the picture comes from the rows, the y-extent from the columns.
//! Candidate: the extent of the recent segments, if they are dense inside it
//! (>= 35 % along the lines crossing it), reach its edges on most of those lines,
//! cover at least 8 % of the screen and have a video's aspect (`VIDEO_ASPECTS`):
//! a video window under browser chrome, but not the moving part of a still shot.
//! Otherwise the extent of the lit segments, if it is symmetric about the screen
//! and at least 20 % of it: pillarbox and letterbox bars. A dark scene with only a
//! subtitle or a lamp lit is neither, so the box stays. The edges are then moved to
//! the exact pixel of the colour step along the lines that cross them.
//!
//! Hysteresis: the box grows when the candidate reached beyond it in two probes in
//! a row, and shrinks only to a candidate that held (within one segment) for
//! `shrink_s`. Fallback: the whole allowed screen (at start, with `--box full`, and
//! after `static_s` without any candidate).

use crate::analyse::Strip;

/// Picture rectangle in screen pixels, `x0..x1`, `y0..y1`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PicBox {
    pub x0: u32,
    pub y0: u32,
    pub x1: u32,
    pub y1: u32,
}

impl PicBox {
    pub fn full(w: u32, h: u32) -> PicBox {
        PicBox {
            x0: 0,
            y0: 0,
            x1: w,
            y1: h,
        }
    }
    pub fn width(&self) -> u32 {
        self.x1.saturating_sub(self.x0)
    }
    pub fn height(&self) -> u32 {
        self.y1.saturating_sub(self.y0)
    }
}

/// Rows (fractions of the height) and columns (of the width) that are probed.
pub const ROW_LINES: [f32; 5] = [0.12, 0.3, 0.5, 0.7, 0.88];
pub const COL_LINES: [f32; 9] = [0.05, 0.15, 0.3, 0.42, 0.5, 0.58, 0.7, 0.85, 0.95];
/// Thickness of a probe line, px.
pub const THICK: u32 = 4;
/// Segment length along a line, px.
pub const SEG: usize = 16;

/// Change of a segment's mean luma (sRGB bytes) that counts as activity.
const CHANGE: f32 = 3.0;

/// Width/height ranges a moving area must fall in to count as a video window (4:3,
/// 16:10 to 2:1, 2.2 to 2.6, 32:9), wide enough for one segment of error per edge.
const VIDEO_ASPECTS: [(f32, f32); 4] = [(1.24, 1.44), (1.5, 2.12), (2.12, 2.62), (3.3, 3.8)];

/// Segments in segment coordinates, `c0..c1` x `r0..r1`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Cells {
    c0: usize,
    r0: usize,
    c1: usize,
    r1: usize,
}

struct Line {
    horiz: bool,
    /// y of a row, x of a column (px).
    pos: usize,
    /// Mean colour across the thickness, per pixel along the line.
    px: Vec<[f32; 3]>,
    rgb: Vec<[u8; 3]>,
    luma: Vec<f32>,
    peak: Vec<u8>,
    last_change: Vec<f64>,
}

pub struct Probe {
    pub screen: (u32, u32),
    gw: usize,
    gh: usize,
    lines: Vec<Line>,
    have_prev: bool,
    box_cells: Cells,
    candidate: Option<(Cells, f64)>,
    grow: Option<Cells>,
    last_found: f64,
    settled: bool,
    refined: Option<(Cells, PicBox)>,
    /// Why the current box is what it is (for the preview/log).
    pub reason: &'static str,
}

impl Probe {
    pub fn new(screen_w: u32, screen_h: u32) -> Probe {
        let (w, h) = (
            screen_w.max(SEG as u32) as usize,
            screen_h.max(SEG as u32) as usize,
        );
        let (gw, gh) = (w.div_ceil(SEG), h.div_ceil(SEG));
        let line = |horiz: bool, pos: usize| {
            let n = if horiz { gw } else { gh };
            Line {
                horiz,
                pos,
                px: Vec::new(),
                rgb: vec![[0; 3]; n],
                luma: vec![0.0; n],
                peak: vec![0; n],
                last_change: vec![f64::NEG_INFINITY; n],
            }
        };
        let thick = THICK as usize;
        let mut lines: Vec<Line> = ROW_LINES
            .iter()
            .map(|f| line(true, ((f * h as f32) as usize).min(h - thick)))
            .collect();
        lines.extend(
            COL_LINES
                .iter()
                .map(|f| line(false, ((f * w as f32) as usize).min(w - thick))),
        );
        Probe {
            screen: (w as u32, h as u32),
            gw,
            gh,
            lines,
            have_prev: false,
            box_cells: Cells {
                c0: 0,
                r0: 0,
                c1: gw,
                r1: gh,
            },
            candidate: None,
            grow: None,
            last_found: 0.0,
            settled: false,
            refined: None,
            reason: "start: whole screen",
        }
    }

    /// The screen areas (x, y, w, h) to capture for `update`, in this order.
    pub fn areas(&self) -> Vec<(u32, u32, u32, u32)> {
        let (w, h) = self.screen;
        self.lines
            .iter()
            .map(|l| {
                if l.horiz {
                    (0, l.pos as u32, w, THICK)
                } else {
                    (l.pos as u32, 0, THICK, h)
                }
            })
            .collect()
    }

    /// Pixels captured per probe.
    pub fn pixels(&self) -> u64 {
        self.areas()
            .iter()
            .map(|a| u64::from(a.2) * u64::from(a.3))
            .sum()
    }

    /// A decision is under way (no box yet, a smaller or larger box being
    /// confirmed): probe at the fast rate.
    pub fn pending(&self) -> bool {
        !self.settled || self.candidate.is_some() || self.grow.is_some()
    }

    fn cx(&self, c: usize) -> u32 {
        ((c * SEG) as u32).min(self.screen.0)
    }
    fn cy(&self, r: usize) -> u32 {
        ((r * SEG) as u32).min(self.screen.1)
    }

    fn cells_px(&self, b: Cells) -> PicBox {
        PicBox {
            x0: self.cx(b.c0),
            y0: self.cy(b.r0),
            x1: self.cx(b.c1),
            y1: self.cy(b.r1),
        }
    }

    /// The picture box in pixels (edges refined to the exact row/column).
    pub fn picture(&self) -> PicBox {
        match self.refined {
            Some((cells, px)) if cells == self.box_cells => px,
            _ => self.cells_px(self.box_cells),
        }
    }

    /// A coarse picture of what the probe saw (segment grid, lines only), for the
    /// preview: `(cells, gw, gh)`.
    pub fn view(&self) -> (Vec<[u8; 3]>, usize, usize) {
        let mut g = vec![[18, 18, 18]; self.gw * self.gh];
        for l in &self.lines {
            for (k, c) in l.rgb.iter().enumerate() {
                let (col, row) = if l.horiz {
                    (k, l.pos / SEG)
                } else {
                    (l.pos / SEG, k)
                };
                if col < self.gw && row < self.gh {
                    g[row * self.gw + col] = *c;
                }
            }
        }
        (g, self.gw, self.gh)
    }

    /// Reads the captures of `areas()` (same order). `allowed` = the screen minus the
    /// profile's crop (px); `threshold` = bar threshold byte. Returns the box in px.
    #[allow(clippy::too_many_arguments)]
    pub fn update(
        &mut self,
        grabs: &[Strip],
        t: f64,
        threshold: u8,
        static_s: f32,
        shrink_s: f32,
        allowed: PicBox,
    ) -> PicBox {
        if grabs.len() != self.lines.len() {
            return self.picture();
        }
        self.sample(grabs, t);
        let ac = self.allowed_cells(allowed);
        self.decide(t, threshold, static_s, shrink_s, ac);
        self.refine(allowed);
        self.picture()
    }

    fn allowed_cells(&self, a: PicBox) -> Cells {
        let (w, h) = (self.screen.0, self.screen.1);
        let c0 = (a.x0 as usize).div_ceil(SEG).min(self.gw - 1);
        let r0 = (a.y0 as usize).div_ceil(SEG).min(self.gh - 1);
        let c1 = if a.x1 >= w {
            self.gw
        } else {
            a.x1 as usize / SEG
        };
        let r1 = if a.y1 >= h {
            self.gh
        } else {
            a.y1 as usize / SEG
        };
        Cells {
            c0,
            r0,
            c1: c1.clamp(c0 + 1, self.gw),
            r1: r1.clamp(r0 + 1, self.gh),
        }
    }

    fn decide(&mut self, t: f64, threshold: u8, static_s: f32, shrink_s: f32, allowed_c: Cells) {
        let b = &mut self.box_cells;
        b.c0 = b.c0.clamp(allowed_c.c0, allowed_c.c1 - 1);
        b.r0 = b.r0.clamp(allowed_c.r0, allowed_c.r1 - 1);
        b.c1 = b.c1.clamp(b.c0 + 1, allowed_c.c1);
        b.r1 = b.r1.clamp(b.r0 + 1, allowed_c.r1);

        let Some(c) = self.candidate_box(allowed_c, t, threshold, static_s) else {
            self.candidate = None;
            self.grow = None;
            if t - self.last_found > f64::from(static_s) && self.box_cells != allowed_c {
                self.box_cells = allowed_c;
                self.reason = "nothing found: whole screen";
            }
            return;
        };
        self.last_found = t;
        if !self.settled {
            self.settled = true;
            self.box_cells = c;
            return;
        }
        let near = |a: Cells, b: Cells| {
            a.c0.abs_diff(b.c0) <= 1
                && a.r0.abs_diff(b.r0) <= 1
                && a.c1.abs_diff(b.c1) <= 1
                && a.r1.abs_diff(b.r1) <= 1
        };
        if near(c, self.box_cells) {
            self.candidate = None;
            self.grow = None;
            return;
        }
        let b = self.box_cells;
        let beyond = c.c0 < b.c0 || c.r0 < b.r0 || c.c1 > b.c1 || c.r1 > b.r1;
        if beyond {
            if self.grow.is_some_and(|g| near(g, c)) {
                let b = &mut self.box_cells;
                b.c0 = b.c0.min(c.c0);
                b.r0 = b.r0.min(c.r0);
                b.c1 = b.c1.max(c.c1);
                b.r1 = b.r1.max(c.r1);
                self.grow = None;
                self.candidate = None;
            } else {
                self.grow = Some(c);
            }
            return;
        }
        self.grow = None;
        match self.candidate {
            Some((prev, since)) if near(prev, c) => {
                if t - since >= f64::from(shrink_s) {
                    self.box_cells = Cells {
                        c0: prev.c0.min(c.c0),
                        r0: prev.r0.min(c.r0),
                        c1: prev.c1.max(c.c1),
                        r1: prev.r1.max(c.r1),
                    };
                    self.candidate = None;
                }
            }
            _ => self.candidate = Some((c, t)),
        }
    }

    /// Lines of one direction inside the allowed area (by their position).
    fn lines_in(&self, horiz: bool, a: Cells) -> Vec<usize> {
        let (lo, hi) = if horiz {
            (self.cy(a.r0) as usize, self.cy(a.r1) as usize)
        } else {
            (self.cx(a.c0) as usize, self.cx(a.c1) as usize)
        };
        (0..self.lines.len())
            .filter(|&i| {
                let l = &self.lines[i];
                l.horiz == horiz && (lo..hi).contains(&(l.pos + THICK as usize / 2))
            })
            .collect()
    }

    /// Extent (first, last + 1) of segments passing `f` along lines `ls`, within
    /// `lo..hi`, using only lines with at least `need` of them.
    fn extent(
        &self,
        ls: &[usize],
        lo: usize,
        hi: usize,
        need: usize,
        f: &dyn Fn(&Line, usize) -> bool,
    ) -> Option<(usize, usize)> {
        let mut out: Option<(usize, usize)> = None;
        for &i in ls {
            let l = &self.lines[i];
            let on: Vec<usize> = (lo..hi).filter(|&k| f(l, k)).collect();
            if on.len() >= need {
                let (a, b) = (on[0], on[on.len() - 1] + 1);
                out = Some(out.map_or((a, b), |(x, y)| (x.min(a), y.max(b))));
            }
        }
        out
    }

    /// This probe's idea of the picture (before hysteresis), with `reason` set.
    fn candidate_box(
        &mut self,
        allowed: Cells,
        t: f64,
        threshold: u8,
        static_s: f32,
    ) -> Option<Cells> {
        let recent = |l: &Line, k: usize| t - l.last_change[k] < f64::from(static_s);
        // Lit: a bright pixel, or a mean clearly above black (a dark picture whose
        // grain only sometimes crosses the threshold is still lit).
        let lit = |l: &Line, k: usize| {
            l.peak[k] > threshold
                || l.rgb[k]
                    .iter()
                    .any(|&c| u16::from(c) * 2 > u16::from(threshold))
        };
        let rows = self.lines_in(true, allowed);
        let cols = self.lines_in(false, allowed);
        let need_x = ((allowed.c1 - allowed.c0) / 20).max(3);
        let need_y = ((allowed.r1 - allowed.r0) / 15).max(3);
        let boxed = |f: &dyn Fn(&Line, usize) -> bool| -> Option<Cells> {
            let (c0, c1) = self.extent(&rows, allowed.c0, allowed.c1, need_x, f)?;
            let (r0, r1) = self.extent(&cols, allowed.r0, allowed.r1, need_y, f)?;
            Some(Cells { c0, r0, c1, r1 })
        };
        let area = |a: Cells| ((a.c1 - a.c0) * (a.r1 - a.r0)) as f32;
        let all = area(allowed);
        if let Some(a) = boxed(&recent) {
            if a == allowed {
                self.reason = "moving picture (whole screen)";
                return Some(a);
            }
            // Along every line crossing the box: share of moving segments, and whether
            // they reach both edges (a video window changes right up to its edges; a
            // moving person in a still shot does not).
            let check = |ls: Vec<usize>, lo: usize, hi: usize| -> (f32, f32, usize) {
                let (mut dense, mut edges) = (0.0, 0.0);
                for &i in &ls {
                    let l = &self.lines[i];
                    let on: Vec<usize> = (lo..hi).filter(|&k| recent(l, k)).collect();
                    dense += on.len() as f32 / (hi - lo) as f32;
                    if on.first().is_some_and(|&f| f <= lo + 1)
                        && on.last().is_some_and(|&e| e + 2 >= hi)
                    {
                        edges += 1.0;
                    }
                }
                let n = ls.len().max(1) as f32;
                (dense / n, edges / n, ls.len())
            };
            let (dr, er, nr) = check(self.lines_in(true, a), a.c0, a.c1);
            let (dc, ec, nc) = check(self.lines_in(false, a), a.r0, a.r1);
            let aspect = self.cells_px(a).width() as f32 / self.cells_px(a).height().max(1) as f32;
            let shaped = VIDEO_ASPECTS
                .iter()
                .any(|&(lo, hi)| (lo..=hi).contains(&aspect));
            if nr > 0
                && nc > 0
                && dr >= 0.35
                && dc >= 0.35
                && er >= 0.5
                && ec >= 0.5
                && shaped
                && area(a) >= 0.08 * all
            {
                self.reason = "moving picture";
                return Some(a);
            }
        }
        let l = boxed(&lit)?;
        let sym = |a0: usize, a1: usize, b0: usize, b1: usize| (a0 - b0).abs_diff(b1 - a1) <= 2;
        if sym(l.c0, l.c1, allowed.c0, allowed.c1)
            && sym(l.r0, l.r1, allowed.r0, allowed.r1)
            && area(l) >= 0.2 * all
        {
            self.reason = if l == allowed {
                "whole screen lit"
            } else {
                "black bars"
            };
            return Some(l);
        }
        self.reason = "no picture found: keeping the box";
        None
    }

    /// Moves each edge to a clear colour step within one segment of it (see `best`),
    /// summed over the lines crossing it.
    /// An edge without a clear step keeps its last refined position or the grid.
    fn refine(&mut self, allowed: PicBox) {
        let grid = self.cells_px(self.box_cells);
        let prev = match self.refined {
            Some((cells, px)) if cells == self.box_cells => px,
            _ => grid,
        };
        let b = self.box_cells;
        let rows = self.lines_in(true, b);
        let cols = self.lines_in(false, b);
        let profile = |ls: &[usize], p: usize| -> [f32; 3] {
            let mut acc = [0f32; 3];
            for &i in ls {
                if let Some(c) = self.lines[i].px.get(p) {
                    (0..3).for_each(|k| acc[k] += c[k]);
                }
            }
            acc
        };
        // Of the clear colour steps in lo..hi, the one nearest the grid line `g`
        // among those at least 40 % as strong as the strongest (a browser's tab
        // bar above the page is a bigger step than page to video, but further away).
        let best = |ls: &[usize], lo: usize, hi: usize, g: usize, old: usize| -> Option<usize> {
            if ls.is_empty() || lo == 0 || lo >= hi {
                return None;
            }
            let mut last = profile(ls, lo - 1);
            let mut steps = Vec::new();
            for p in lo..hi {
                let c = profile(ls, p);
                let d: f32 = (0..3).map(|k| (c[k] - last[k]).abs()).sum();
                if d > 24.0 * ls.len() as f32 {
                    steps.push((p, d));
                }
                last = c;
            }
            // Still a step where the edge was: keep it (a highlight passing near the
            // edge must not move it).
            if let Some(s) = steps.iter().find(|s| s.0.abs_diff(old) <= 1) {
                return Some(s.0);
            }
            let top = steps.iter().map(|s| s.1).fold(0.0, f32::max);
            steps
                .iter()
                .filter(|s| s.1 >= 0.4 * top)
                .min_by_key(|s| s.0.abs_diff(g))
                .map(|s| s.0)
        };
        #[allow(clippy::too_many_arguments)]
        let edge = |ls: &[usize], g: u32, min: u32, max: u32, start: bool, old: u32| -> u32 {
            let (g, min, max) = (g as usize, min as usize, max as usize);
            if (start && g <= min) || (!start && g >= max) {
                return g as u32;
            }
            let (lo, hi) = (g.saturating_sub(SEG).max(min + 1), (g + SEG + 1).min(max));
            match best(ls, lo, hi, g, old as usize) {
                Some(p) => p as u32,
                None if (old as usize).abs_diff(g) <= SEG => old,
                None => g as u32,
            }
        };
        let x0 = edge(&rows, grid.x0, allowed.x0, allowed.x1, true, prev.x0);
        let x1 = edge(&rows, grid.x1, allowed.x0, allowed.x1, false, prev.x1);
        let y0 = edge(&cols, grid.y0, allowed.y0, allowed.y1, true, prev.y0);
        let y1 = edge(&cols, grid.y1, allowed.y0, allowed.y1, false, prev.y1);
        if x1 > x0 + 16 && y1 > y0 + 16 {
            self.refined = Some((self.box_cells, PicBox { x0, y0, x1, y1 }));
        }
    }

    fn sample(&mut self, grabs: &[Strip], t: f64) {
        let have_prev = self.have_prev;
        for (l, s) in self.lines.iter_mut().zip(grabs) {
            let len = if l.horiz { s.width } else { s.height };
            let across = if l.horiz { s.height } else { s.width };
            l.px.clear();
            for i in 0..len {
                let mut acc = [0f32; 3];
                for j in 0..across {
                    let (x, y) = if l.horiz { (i, j) } else { (j, i) };
                    let p = &s.data[y * s.stride + x * 4..y * s.stride + x * 4 + 3];
                    acc[0] += f32::from(p[2]);
                    acc[1] += f32::from(p[1]);
                    acc[2] += f32::from(p[0]);
                }
                l.px.push(acc.map(|v| v / across.max(1) as f32));
            }
            for k in 0..l.luma.len() {
                let (a, b) = (k * SEG, ((k + 1) * SEG).min(len));
                if a >= b {
                    continue;
                }
                let (mut acc, mut peak) = ([0f32; 3], 0f32);
                for c in &l.px[a..b] {
                    (0..3).for_each(|q| acc[q] += c[q]);
                    peak = peak.max(c[0]).max(c[1]).max(c[2]);
                }
                let n = (b - a) as f32;
                let rgb = acc.map(|v| v / n);
                let luma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
                if have_prev && (luma - l.luma[k]).abs() > CHANGE {
                    l.last_change[k] = t;
                }
                l.luma[k] = luma;
                l.rgb[k] = rgb.map(|v| v.round() as u8);
                l.peak[k] = peak.round() as u8;
            }
        }
        self.have_prev = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 1280;
    const H: usize = 360;

    fn step(p: &mut Probe, f: &dyn Fn(usize, usize) -> [u8; 3], t: f64) -> PicBox {
        let bufs: Vec<(Vec<u8>, usize, usize)> = p
            .areas()
            .iter()
            .map(|&(x, y, w, h)| {
                let mut v = Vec::new();
                for yy in y as usize..(y + h) as usize {
                    for xx in x as usize..(x + w) as usize {
                        let [r, g, b] = f(xx, yy);
                        v.extend_from_slice(&[b, g, r, 255]);
                    }
                }
                (v, w as usize, h as usize)
            })
            .collect();
        let strips: Vec<Strip> = bufs
            .iter()
            .map(|(v, w, h)| Strip {
                data: v,
                stride: w * 4,
                width: *w,
                height: *h,
                x0: 0,
                screen_width: W,
            })
            .collect();
        p.update(&strips, t, 16, 60.0, 3.0, PicBox::full(W as u32, H as u32))
    }

    #[test]
    fn pillarbox_holds_through_dark_scenes_and_subtitles() {
        let mut p = Probe::new(W as u32, H as u32);
        // About 0.15 Mpx per probe on the real screen.
        assert!(Probe::new(5120, 1440).pixels() < 160_000);
        let film = |x: usize, _: usize| {
            if (320..960).contains(&x) {
                [90, 60, 40]
            } else {
                [0; 3]
            }
        };
        let b = step(&mut p, &film, 0.0);
        assert_eq!((b.x0, b.x1), (320, 960), "{b:?}");
        let black = |_: usize, _: usize| [0u8; 3];
        let subtitle = |x: usize, y: usize| {
            if (560..720).contains(&x) && (300..340).contains(&y) {
                [230, 230, 230]
            } else {
                [0; 3]
            }
        };
        for k in 1..30 {
            let b = if k % 4 < 2 {
                step(&mut p, &black, f64::from(k))
            } else {
                step(&mut p, &subtitle, f64::from(k))
            };
            assert_eq!((b.x0, b.y0, b.x1, b.y1), (320, 0, 960, 360), "t={k}: {b:?}");
        }
        // A wider film: grows after two probes.
        let wide = |x: usize, _: usize| {
            if (160..1120).contains(&x) {
                [90, 60, 40]
            } else {
                [0; 3]
            }
        };
        step(&mut p, &wide, 30.0);
        let b = step(&mut p, &wide, 31.0);
        assert_eq!((b.x0, b.x1), (160, 1120), "{b:?}");
        // And shrinks back only after `shrink_s`.
        assert_eq!(step(&mut p, &film, 32.0).x0, 160);
        assert_eq!(step(&mut p, &film, 34.0).x0, 160);
        assert_eq!(step(&mut p, &film, 35.0).x0, 320);
        assert!(!p.pending());
    }
}
