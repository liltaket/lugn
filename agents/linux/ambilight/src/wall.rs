//! Wall-light model: each LED lights a patch of wall (Gaussian, `sigma` wide, in
//! the units of the LED positions: millimetres, so the gap between the two banks is
//! modelled), so the wall at LED `j` shows `W_j = sum_i K_ji x_i`. Given the wanted wall
//! colours `T` the LED values `x` solve, per linear channel,
//!
//! ```text
//! min |K x - T|^2 + lambda |x - T|^2 + mu |D x|^2,   T/2 <= x <= min(2T + 0.02, 1)
//! ```
//!
//! (fit the wall, stay close to the plain answer, stay smooth) with a few projected
//! Gauss-Seidel sweeps on the normal equations, warm-started from the last frame.
//! Then chroma the wall would lose by mixing neighbours (red next to green goes
//! yellow-white on the wall) is put back on the LEDs, bounded by `boost`.

use crate::color::{C3, clip_hue, lin_to_oklab, oklab_to_lin};

pub struct Wall {
    pub n: usize,
    pos: Vec<f32>,
    sigma: f32,
    lambda: f32,
    mu: f32,
    /// Row-normalised spread matrix, banded: `k[j]` = (first column, values).
    k: Vec<(usize, Vec<f32>)>,
    /// Normal matrix A, banded the same way.
    a: Vec<(usize, Vec<f32>)>,
    x: Vec<C3>,
    b: Vec<C3>,
    wall: Vec<C3>,
}

impl Wall {
    /// LEDs evenly spaced one unit apart.
    pub fn uniform(n: usize, sigma: f32, lambda: f32, mu: f32) -> Wall {
        let pos: Vec<f32> = (0..n).map(|i| i as f32).collect();
        Wall::new(&pos, sigma, lambda, mu)
    }

    /// `pos`: LED centres (left to right); `sigma` in the same unit.
    pub fn new(pos: &[f32], sigma: f32, lambda: f32, mu: f32) -> Wall {
        let n = pos.len();
        let sigma = sigma.max(1e-3);
        let reach = sigma * 3.0;
        let mut kd = vec![vec![0f32; n]; n];
        for (j, row) in kd.iter_mut().enumerate() {
            let mut sum = 0.0;
            for (i, r) in row.iter_mut().enumerate() {
                let d = pos[i] - pos[j];
                if d.abs() <= reach || i == j {
                    let v = (-(d * d) / (2.0 * sigma * sigma)).exp();
                    *r = v;
                    sum += v;
                }
            }
            row.iter_mut().for_each(|v| *v /= sum);
        }
        // Smoothness only between neighbours that are close (not across the gap).
        let pitch = pos
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(f32::MAX, f32::min)
            .max(1e-3);
        // A = K^T K + lambda I + mu D^T D (D = first differences).
        let mut ad = vec![vec![0f32; n]; n];
        for (i, arow) in ad.iter_mut().enumerate() {
            for (l, av) in arow.iter_mut().enumerate() {
                *av = (0..n).map(|j| kd[j][i] * kd[j][l]).sum();
            }
            arow[i] += lambda;
        }
        for i in 0..n.saturating_sub(1) {
            let d = (pos[i + 1] - pos[i]).abs().max(1e-3);
            let m = mu * (pitch / d).powi(2);
            ad[i][i] += m;
            ad[i + 1][i + 1] += m;
            ad[i][i + 1] -= m;
            ad[i + 1][i] -= m;
        }
        let band = |m: Vec<Vec<f32>>| -> Vec<(usize, Vec<f32>)> {
            m.into_iter()
                .map(|row| {
                    let first = row.iter().position(|v| v.abs() > 1e-7).unwrap_or(0);
                    let last = row.iter().rposition(|v| v.abs() > 1e-7).unwrap_or(0);
                    (first, row[first..=last.max(first)].to_vec())
                })
                .collect()
        };
        Wall {
            n,
            pos: pos.to_vec(),
            sigma,
            lambda,
            mu,
            k: band(kd),
            a: band(ad),
            x: Vec::new(),
            b: vec![[0.0; 3]; n],
            wall: vec![[0.0; 3]; n],
        }
    }

    pub fn same(&self, pos: &[f32], sigma: f32, lambda: f32, mu: f32) -> bool {
        self.pos == pos && self.sigma == sigma.max(1e-3) && self.lambda == lambda && self.mu == mu
    }

    /// Wall colours for LED values `x`.
    pub fn predict(&self, x: &[C3], out: &mut [C3]) {
        for (j, o) in out.iter_mut().enumerate() {
            let (first, row) = &self.k[j];
            let mut acc = [0f32; 3];
            for (off, kv) in row.iter().enumerate() {
                let xi = x[first + off];
                acc[0] += kv * xi[0];
                acc[1] += kv * xi[1];
                acc[2] += kv * xi[2];
            }
            *o = acc;
        }
    }

    pub fn solve(&mut self, t: &[C3], iters: usize, preserve: f32, boost: f32, out: &mut [C3]) {
        let n = self.n;
        if self.x.len() != n {
            self.x = t.to_vec();
        }
        // b = K^T T + lambda T
        for (i, bi) in self.b.iter_mut().enumerate() {
            *bi = [
                self.lambda * t[i][0],
                self.lambda * t[i][1],
                self.lambda * t[i][2],
            ];
        }
        for (j, (first, row)) in self.k.iter().enumerate() {
            for (off, kv) in row.iter().enumerate() {
                let bi = &mut self.b[first + off];
                bi[0] += kv * t[j][0];
                bi[1] += kv * t[j][1];
                bi[2] += kv * t[j][2];
            }
        }
        // Each LED stays within a factor of two of its plain value: deconvolution may
        // sharpen, but must not switch a dim LED off next to a brighter one (at low
        // light that is a big, visible change) or blow one up.
        let lo = |t: f32| t * 0.5;
        let hi = |t: f32| (t * 2.0 + 0.02).min(1.0);
        for x in self.x.iter_mut().zip(t) {
            let (x, ti) = x;
            *x = [0, 1, 2].map(|k| x[k].clamp(lo(ti[k]), hi(ti[k])));
        }
        for _ in 0..iters {
            for i in 0..n {
                let (first, row) = &self.a[i];
                let mut s = self.b[i];
                let mut diag = 1.0;
                for (off, av) in row.iter().enumerate() {
                    let j = first + off;
                    if j == i {
                        diag = *av;
                        continue;
                    }
                    let xj = self.x[j];
                    s[0] -= av * xj[0];
                    s[1] -= av * xj[1];
                    s[2] -= av * xj[2];
                }
                let ti = t[i];
                self.x[i] = [0, 1, 2].map(|k| (s[k] / diag).clamp(lo(ti[k]), hi(ti[k])));
            }
        }
        out.copy_from_slice(&self.x);
        if preserve > 0.0 && boost > 0.0 {
            let mut wall = std::mem::take(&mut self.wall);
            self.predict(out, &mut wall);
            for i in 0..n {
                let ot = lin_to_oklab(t[i]);
                let ow = lin_to_oklab(wall[i]);
                let ct = ot[1].hypot(ot[2]);
                let cw = ow[1].hypot(ow[2]);
                if ct > 0.02 && cw < ct {
                    let f = (ct / cw.max(1e-4)).min(1.0 + boost);
                    let f = 1.0 + (f - 1.0) * preserve;
                    let mut ox = lin_to_oklab(out[i]);
                    ox[1] *= f;
                    ox[2] *= f;
                    out[i] = clip_hue(oklab_to_lin(ox));
                }
            }
            self.wall = wall;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::color::dist;

    fn wall_error(w: &Wall, x: &[C3], t: &[C3]) -> f32 {
        let mut out = vec![[0.0; 3]; x.len()];
        w.predict(x, &mut out);
        out.iter().zip(t).map(|(a, b)| dist(*a, *b)).sum::<f32>() / x.len() as f32
    }

    #[test]
    fn flat_target_stays_flat() {
        let mut w = Wall::uniform(40, 3.0, 0.15, 0.02);
        let t = vec![[0.4, 0.2, 0.1]; 40];
        let mut x = vec![[0.0; 3]; 40];
        for _ in 0..5 {
            w.solve(&t, 6, 0.6, 0.5, &mut x);
        }
        assert!(x.iter().all(|c| dist(*c, t[0]) < 1e-3), "{x:?}");
    }

    /// With non-negative LEDs the wall cannot be made sharp, only sharper: a
    /// converged solve of a 4-LED highlight (sigma 2) gets ~25 % closer.
    #[test]
    fn solver_sharpens_the_wall_towards_the_target() {
        let mut w = Wall::uniform(40, 2.0, 0.08, 0.02);
        let t: Vec<C3> = (0..40)
            .map(|i| {
                if (18..22).contains(&i) {
                    [0.7, 0.7, 0.7]
                } else {
                    [0.2, 0.2, 0.2]
                }
            })
            .collect();
        let mut x = vec![[0.0; 3]; 40];
        for _ in 0..10 {
            w.solve(&t, 6, 0.0, 0.0, &mut x);
        }
        let plain = wall_error(&w, &t, &t);
        let solved = wall_error(&w, &x, &t);
        assert!(solved < plain * 0.85, "solved {solved} plain {plain}");
        assert!(x.iter().flatten().all(|v| (0.0..=1.0).contains(v)));
    }
}
