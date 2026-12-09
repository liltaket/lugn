# Music light: analysis, wire format and light programs

Implementation notes for [LIGHTING § Music-reactive light](../LIGHTING.md#music-reactive-light).

The lamps follow the **rhythm**, not the signal. The computer that plays the
music finds the beat grid (tempo, beat phase, bar position) and discrete
drum and note events; Lugn draws light from the grid and the events only,
shaped by envelopes and by the beat phase. No light follows an instantaneous
level, so nothing shimmers with a bass line or a pad.

```
PC output ─▶ lugn-audio (Rust, agents/linux/ambilight/src/beat/)
             STFT 1024/5 ms ─▶ log bands ─▶ flux per band ─▶ events (kick, snare, hat, note)
                                           └▶ beat ODF ─▶ tempo + beat phase (one forward-filtered HMM, next beat ahead) ─▶ established grid ─▶ bar
             ─▶ LGAU v2 datagram, 100/s + at once on an event
Lugn         ─▶ clock map (sender ms → Lugn ms) ─▶ delay (speaker − lamp) ─▶ BeatClock + event queue
             ─▶ light program (mode + per-lamp tuning) ─▶ frames (rear: 40 LEDs; LB100: one zone)
```

## Analysis (lugn-audio)

All times are sample-exact on the sender's clock (48 kHz frames since start,
reported in ms).

- **Front end.** Mono, Hann window 1024, hop 240 (5 ms, 200 frames/s). Magnitudes
  into 24 log bands: single FFT bins below 400 Hz, then 3 per octave to 16 kHz;
  `L = ln(1 + 1000·power)`.
- **Flux** (SuperFlux): `d[b] = max(0, L_t[b] - max(L_{t-2}[b-1..b+1]))`. The max
  filter over neighbouring bands and the 10 ms lag suppress vibrato and slow
  swells.
- **Events**, each from its own candidate function, normalised by a running peak
  (decaying, about 3 s) and picked online (Böck et al. 2012: local maximum with a
  10 ms look-ahead, above the recent mean plus a margin and a floor, then a
  refractory time). Which instrument an onset is comes from where in the spectrum
  the energy was added, measured linearly per FFT bin over ±10 ms (low 30-150 Hz,
  body 150-400 Hz, noise 1.5-5 kHz, hat 7-16 kHz):
  - `kick`: low rise dominating, little noise; a bass note (no click, no noise) is
    not a kick. On beats aligned within ±45 ms of a trusted grid, a lower
    picking floor and slightly wider spectral shape recover kicks masked by
    vocals or synths, while off-beat candidates keep the stricter floor and
    margin so bass lines never count as kicks;
  - `snare`: body or low with noise, and the noise must still ring 30 ms later
    (a hi-hat or a note's attack has died away by then); the log-domain ring
    threshold scales down with background mix density so snares in loud mixes
    are not dropped, and trusted-beat candidates use a lower picking floor;
  - `hat`: flux 7-16 kHz with flat increments;
  - `note`: flux 250-4000 Hz with peaky increments (tonalness = 1 − spectral
    flatness of the increments): synth stabs, chords, piano.
- **Beat ODF** (100 frames/s): two complementary percussive streams — a low/body
  stream from the linear rise at 150-400 Hz (kick and snare bodies, plus a small
  30-150 Hz term) and an attack stream from the linear rise at 1.5-5 kHz
  (snares, claps, vocal and piano attacks) — combined with log flux weighted
  towards 1-5 kHz and away from sub-bass (<120 Hz), which is often syncopated on
  off-beats in pop, hip-hop and drum and bass.
- **Tempo and beat phase**: one model, a 2-beat (half-bar) bar-pointer state
  space after Krebs, Böck & Widmer (2013, 2015), filtered forward online. A
  state is a 2-beat cycle length `L` (58-182 BPM, half-frame = 5 ms tempo
  resolution above 92 BPM) and a position in `0..L`; the position advances one
  frame per frame and the period may change at either beat boundary with sparse
  local transitions `exp(-100·|τ'/τ − 1|)`. Beat A favours the body stream and
  Beat B (backbeat) favours the attack stream; the half-beat slot receives a
  partial eighth-note allowance so slow songs with eighth-note accents do not
  double in tempo; a sharpened mapping (`o^1.6`) with a non-zero floor (`0.04`)
  prevents crisp hits from over-penalising wide slow beat regions; and a small
  per-frame prior mix (`10⁻⁴`) keeps the true phase alive across sparse intros
  and breakdowns. Pulses above 182 BPM come out at half speed. The time to the
  next beat is read from the filtered distribution every frame, so the next beat
  is known about one beat ahead; a beat is emitted when it is due, and one the
  model moved a frame earlier is emitted, not dropped.
- **Established grid (anchor)**: the model has no memory beyond its current
  belief, so a passage where the drums thin out and a stab on the off-beats
  carries the onsets flips it by half a beat, and strong eighth notes double
  its tempo. Music keeps its pulse through such passages far more often than
  the pulse really moves, so the beats given out go through a second layer: a
  line (time against beat index, least squares) through the last 8-64 beats
  the model and the grid agreed on, kept only while the beats lie within 4 %
  of a beat of it (older beats are let go when the tempo drifts). While the
  model agrees with the line (same pulse, or double or half of it, within
  0.17 beat) its own beat is given out, on the line's metrical level. While
  it does not, the line's beat is given out, nudged towards the onset peak
  on each beat so it stays on the music. The line gives way to the model when
  the model only drifted off (less than 0.3 beat: the tempo moved), after as
  many beats as it had been trusted for (64 at most), after an eighth of
  that at another tempo, or when the model is sure of itself and its beats
  carry three times the onsets of the line's. Nothing else moves the phase
  of a line: a rule that let kicks and snares between the beats end a hold
  moved correct grids onto the off-beat in syncopated music and was removed.
  Half a second of silence ends the piece and the line with it.
- **Accents on the grid**: three readings of the last grid beats and the
  half-beats between them, none of which the model can make itself because
  both readings explain the onsets equally well.
  - _Metrical level._ With busy hi-hats the model can settle on the eighths
    of a slow song (kick, hat, snare, hat at 174 for a song at 87). Whether
    the pulse is the grid or half of it is decided by log-odds that add up
    three things. A tempo prior: log-normal around a beat of 0.55 s with a
    deviation of 0.4 octaves (Klapuri, Eronen & Astola 2006), which favours
    the half above about 154 BPM and the grid below. The drum pattern over
    the last 24 grid beats, read from how much more attack than body each
    beat has: snares and kicks taking turns on consecutive beats (the
    period-2 component of the beats that stand out) speak for the grid, a
    snare on every fourth beat (the period-4 component) does not; the two
    are compared in power, which chance gives equally to both. And the
    accents: the stronger half of the weaker beats' onset heights as a share
    of the stronger beats', counted in proportion to the logarithm of how
    far it falls short of 0.45. The level changes when the odds have passed
    ±1 for 8 grid beats in a row. At half level only the beats of one parity
    are given out: the one with the stronger accents and the snares. A grid
    on which every other beat is all but empty is halved at any tempo (down
    to a pulse of 30 BPM), which is also how a 6/8 found at two thirds of
    its eighths ends up on its dotted quarters.
  - _Phase._ When the half-beats carry more than the beats (trust falls from
    1.05 times, and is gone above 1.25 times until the two are level again),
    the grid sits between the beats. This counts while the model's own beat
    is given out, not while a line is held through an off-beat passage. It
    takes trust away; it never moves the grid.
  - _Triple feel._ When the accents of the last 8 s recur every 1.5 beats
    and every 3 beats more than every 2 and 4 (twice the weaker of the two
    against the sum of the others, from 1.25 times, fully at 1.5 times), the
    grid groups in twos what the music groups in threes (12/8 tracked at 1.5
    times its tempo): the grid is not trusted, a line gives way, and the
    model's belief in this tempo and its half is damped so it can find the
    real one. Both lags are required because a 6/8 counted in its eighths
    recurs every 3 beats but not every 1.5, and is on the beat; the double
    of the tempo is left alone for the same reason.
- **Confidence**: clear ODF peaks on the last 8 beats above the running mean
  (with a median-height consistency term so a couple of stray hits cannot
  lift the mean), concentrated HMM tempo and phase posteriors, and a steady
  tempo over the last 5 beats (dropping trust on rubato and drifting outros).
  A grid that is not established yet must also have the onset energy clearly
  denser on its beats than elsewhere (at least 1.2 times the mean, full trust
  from 2.2 times: a dense, even texture lines up with any grid); a line of
  16-48 beats is let off this in proportion to its length. Until there is a
  line at all, the beats must stand out from the off-beats too; after that
  they need not, which keeps trust where every eighth note is hit. A held
  line is trusted no more than it was when the model left it, less the
  younger it is, only while onsets keep landing on it, and not once the
  model has been at an unrelated tempo for three of its beats (the music
  changed). The accent checks
  above count as well. When the line breaks while the model's beat was being
  given out (the beats stopped fitting it), trust starts again from zero.
  One tempo reading of the five that is more than 10 % from their median is
  the reading before a tempo change and is left out of the steadiness.
  Confidence drops faster than it rises; under 0.35 the grid is not trusted.
- **Bar**: four beats per bar; the downbeat phase that best explains, over
  about 8 bars and with hysteresis, three centred beat-synchronous contrasts:
  kicks on 1 and 3 and snares on 2 and 4; a new bass note on 1; a new chord
  on 1. Both harmony cues are the change of the median whitened chroma from
  one beat to the next. The chord uses the main spectrum; the bass note needs
  finer pitch resolution than that has, so the signal is low-passed at 600 Hz,
  decimated to 3 kHz and analysed with a 1024-point window (2.9 Hz bins,
  55-330 Hz) every 20 ms. Each harmony cue counts by how clearly it picks one
  beat of the four, so a bass line that moves on every beat, or a chord that
  never moves, does not drown the other. The 2-beat model's alternation says
  which beats are alike but not which pair is the backbeat: the drum events
  settle that polarity while they are there, and the alternation then carries
  it through bars without them.
- **Section**: short-term loudness (0.4 s) against the song's long-term level (10 s):
  `energy` 0..1; `build` rises with hat density and high energy over 4-8 s; a
  `drop` event marks the low end returning after at least 2 s without it.
- **Colour cues**: spectral centroid (1 s), chroma over 2 s: key pitch class
  (Krumhansl profiles), major/minor and how tonal the music is.

### Measuring it: `beatbench`

`cargo run --release --features bench --bin beatbench -- track.mp3 --ref track.json [--skip 10]`
runs the analyser on a file exactly as live (same frames, same packets) and scores
it against reference beats (skipping the first `--skip` seconds, default 10 s;
4 s is used for 30 s previews): the share of beats within 70 ms of a reference
beat (all, and only those sent as trusted), beat F-measure at the same, half,
double and off-beat level, downbeat F, onset F and the median timing error.
`--dump` writes the events, the states and the confidence and bar evidence per
beat; `--odf` writes every onset function per
frame for offline analysis; `--lgau` every datagram as sent, which the engine
tests' simulator (`tests/support/music-light-sim.ts`) can play into a lamp.
Synthetic patterns with exact beats come from
`SYNTH_OUT=dir cargo test write_synthetic -- --ignored`.

Results (December 2026) on a development corpus of 100 real tracks (30 s
previews and full tracks: pop, hip-hop and trap, R&B, house, techno, EDM,
rock, funk, folk, drum and bass, slow and rubato ballads) and four
synthetic patterns, skipping the first 10 s. Each track is scored against
the better-fitting of two offline beat references, which often differ by a
tempo octave. Per track, `coverage` is the share of the scored music covered
by trusted beats and `precision` the share of those within 70 ms of a
reference beat:

- on beat: all beats given out within 70 ms of a reference beat (mean);
- right flashes: coverage × precision (mean);
- false-flash rate: the false trusted flashes of all tracks as a share of
  all trusted coverage (pooled);
- missed music: 1 − coverage (mean).

| Build                                     | On beat | Right flashes | False-flash rate | Missed music | Downbeat F |
| ----------------------------------------- | ------- | ------------- | ---------------- | ------------ | ---------- |
| 2-beat model alone                        | 91.0 %  | 76.2 %        | 3.35 %           | 21.2 %       | 0.38       |
| with established grid and accent rules    | 91.8 %  | 83.3 %        | 2.37 %           | 14.7 %       | 0.51       |
| with level odds, trusted holds (as built) | 93.1 %  | 85.1 %        | 0.77 %           | 14.3 %       | 0.51       |
| synthetic 96, 120, 128, 174 BPM (same)    | 99.5 %  | 99.5 %        | 0.50 %           | 0.0 %        | 0.99       |

The median timing error against the references is +10 ms in all three
builds, and the analysis runs at 220-270× real time in release. On two
halves of the corpus (alternate tracks) the false-flash rate of the build is
0.77 % and 0.77 % (model alone: 4.43 % and 2.32 %) and the missed music
17.2 % and 11.4 % (23.1 % and 19.3 %). The level decision gives the same
result with its margin between 1 and 1.5, its pattern weight between 2 and 3
and its accent weight between 2.5 and 4.5.

Three quarters of the false flashes that were left came from three tracks: two
songs at 87 and 93 BPM trusted at double tempo, which the level odds now
give out at their own tempo, and a 6/8 that the triple-feel rule had pushed
from its eighths to two thirds of them. The rest of the gain is from held
lines that end sooner when the music changes.

Against the model alone three tracks count as worse by a small margin
(false flashes up by 3 to 4 points of the music each): a ballad whose
coverage went from 56 % to 95 % with one late beat in it, a preview that
cuts to another song, where the line is held for two beats too long, and a
piano ballad tracked on its off-beats and trusted for a few seconds.

Still weak: coverage. Seven tracks with next to no trusted grid (drum and
bass, trap and sparse ballads on which the grid sits between the beats or
finds no pulse) are 6.7 points of the missed music, and sparse and
rubato ballads have a third to a half of the music trusted. Loosening any
single confidence term bought at most 1.4 points of coverage for 0.4 points
of false flashes, and a logistic calibration of the same terms on beat
labels did no better than their product, so more coverage has to come from
the model's phase on such music, not from the trust rule. A fast grid is
given out at half tempo until its drum pattern shows (real drum and bass at
174 mostly comes out at 87, which is on the beat); a change of level in the
middle of a song takes 8 grid beats; and downbeats remain weak in music
without a clear bass or drum pattern.

The 2-beat model itself replaced an earlier 1-beat tracker (84.0 % on beat,
84.3 % / 83.8 % trusted precision, 4 non-octave tempo errors and downbeat F
0.09 on an earlier set of 38 of these tracks): it ended off-beat locks on
syncopated bass grooves and cut false flashes on sparse breakdowns, slow rubato ballads and
beatless outros. Beat-synchronous drum gating and density-scaled snare ring
detection lifted kick/snare recall across the real corpus from 0.65/0.36 to
0.72/0.62 events/s and 8th-grid alignment from 75 % to 82 %. On its own the
model paid for this with trusted coverage, which the established grid wins
back. Where the grid is untrusted the lamps take the drum events as they
come instead of flashing beside the beat.

## LGAU v2 datagram

72 bytes, little endian. Sent every 10 ms while music plays, at once when an event
is found, twice a second while silent.

| Byte  | Field                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------------------- |
| 0..4  | `LGAU`                                                                                                              |
| 4     | version `2`                                                                                                         |
| 5     | flags: bit 0 silent, bit 1 beat grid trusted, bit 2 bar trusted                                                     |
| 6..8  | sequence u16                                                                                                        |
| 8..12 | sender time of sending, ms u32 (sender's monotonic clock, wraps)                                                    |
| 12-13 | tempo, BPM × 100, u16 (0 = none)                                                                                    |
| 14    | beat confidence 0..255                                                                                              |
| 15    | bar confidence 0..255                                                                                               |
| 16-17 | next beat: ms after the sending time, u16                                                                           |
| 18    | next beat's index in the bar 0..3                                                                                   |
| 19    | loudness, (dBFS + 90) × 2.5                                                                                         |
| 20-21 | beat counter u16 (the next beat's number, wraps)                                                                    |
| 22-23 | reserved 0                                                                                                          |
| 24-47 | the last 4 events, newest first, 6 bytes each (below)                                                               |
| 48    | energy 0..255 (section loudness)                                                                                    |
| 49    | build 0..255                                                                                                        |
| 50-52 | slow band levels low, mid, high 0..255 (300 ms, for colour, not motion)                                             |
| 53    | spectral centroid: 0 = 100 Hz .. 255 = 10 kHz (log)                                                                 |
| 54    | key: bits 0-3 pitch class (0 = C), bit 4 minor, bits 5-7 tonal 0..7                                                 |
| 55    | percussiveness 0..255                                                                                               |
| 56-63 | band flux 8 × u8: max since the last datagram, bands 30-60, 60-120, 120-250, 250-500, 500-1k, 1-2k, 2-5k, 5-16k Hz  |
| 64-71 | band levels 8 × u8, same bands: loudest frame since the last datagram, 0..255 over the 45 dB below the loudest band |

Event (6 bytes): type u8 (0 none, 1 kick, 2 snare, 3 hat, 4 note, 5 drop, 6 beat,
7 downbeat), strength u8, age u16 (ms before the sending time; events are
sent several times, so a lost datagram loses nothing), id u16 (counter per
sender, wraps; dedupe on it). A `beat` event is the emitted grid beat at its
predicted time (it may lie a few ms in the future: age is then 0 and the
`next beat` field says when).

Band levels (64-71) are for a spectrum or level display, not for beats. Each is the
band's power in dB plus 3 dB per octave (so pink noise reads flat), relative to a
top that jumps to the loudest band at once and falls 3 dB/s, so the display uses its
range at any volume; 0 when silent. Band flux (56-63) is the rise per band, normalised
per band, for flashes.

## Lugn side

- **Clock map**: `offset = min(receivedAt − senderMs)` over the last 5 s (the
  fastest datagram has the least network delay); a sender restart or a jump of
  more than 50 ms resets it. Event time in Lugn = `senderMs − age + offset`.
- **Delay**: each lamp is drawn at `event time + delayMs`, where `delayMs` is the
  speaker's delay after the computer's output minus the lamp's own latency
  (`musicReactive.lamps.<target>.delayMs`, default from
  `musicReactive.speakerDelayMs` − 15 ms). Events are held in a queue until due.
- **BeatClock**: beat phase (beats since a reference, fractional) and bar phase
  extrapolated from the last datagram's `next beat` and tempo, slewed (not jumped)
  towards each new estimate (at most 8 % of a beat per beat). Confidence fades the
  grid-locked layers in and out over 2 s.
- **Light programs** (modes) are data: layers that react to triggers with effects;
  every lamp can scale or override the numbers.

| Mode (Hub name)        | What it does                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `album` (Albumfärger)  | the calm artwork look; nothing follows the music                                                                             |
| `andas` (Andas i takt) | the look breathes with the beat (dips 8-12 % between beats, a little more before the downbeat)                               |
| `puls` (Mjuk puls)     | a soft swell on the kick or the beat, half a beat long; snare a faint warm accent                                            |
| `trummor` (Trummor)    | kick: flash from the bar's ends inwards; snare: accent colour in the middle; hi-hat: faint sparkles                          |
| `snurr` (Snurr)        | the artwork gradient turns along the bar in time (one turn per two bars), a step on every beat, next colours on the downbeat |
| `fest` (Fest)          | colour on every beat, chases, sparkles, a burst on a drop; scaled by section energy                                          |
| `hihat` (Hi-hat)       | the hi-hats and other short high sounds as sparkles on the sixteenths, with a faint lift each                                |
| `spektrum` (Spektrum)  | a spectrum display: band levels mirrored from the middle (bass) to the ends (highs), in the palette's colours                |
| `niva` (Nivå)          | a level meter from the middle outwards with the loudness, a falling peak marker                                              |

A one-zone lamp (LB100) uses the same programs reduced to one colour (spatial
effects become level and colour). Every program respects the lamp's caps
(`maxBoost`, `minLevel`) and, on the LB100, the supply-step guard.

### As built (`src/core/music-light/`)

Pure TypeScript (no Node imports), so a browser workbench can bundle it:
`MusicFeed` (one per sender: clock map, deduplicated events, grid
observations, section values), `MusicLamp` (one per lamp: its BeatClock,
delay queue and the hits its mode scheduled; `renderBar`, `renderZone`),
modes as data in `modes.ts`; the decoder and an encoder are in
`src/adapters/lgau.ts`. Details the notes above leave open, as settled:

- **Clock map.** A sample more than 50 ms under the offset (the sender's clock
  jumped ahead) resets at once; one more than 50 ms over it must stay so for
  0.5 s (a delay spike is not a jump); a sender clock going back more than 1 s
  is a restart. Event ids are forgotten on a reset and after a 2 s pause.
- **Lamp time.** Each lamp runs at `now − delayMs`; grid observations and
  events are applied when due on that timeline. Grid beats are scheduled
  120 ms ahead, so an attack peaks on the beat. The wire's `beat` and
  `downbeat` events are not used: grid triggers come from the BeatClock.
- **Quantize.** While the grid is trusted (weight ≥ 0.5), an event within
  0.3 of a grid slot (beat, eighth or sixteenth, per layer) snaps to it and
  one further off is dropped; otherwise events play as they come. Hits of one
  layer within 30 ms are one hit (a kick on the beat and the grid beat make
  one swell). Layers ignore events under their `minStrength`.
- **Relock.** A phase error over half a beat fades the grid out in 0.25 s and
  then jumps; a new bar position waits until the bar-locked layers have faded
  out.
- **Meter.** `spektrum` and `niva` are displays, not rhythm: each lamp reads
  the band levels and loudness of the newest datagram due at its time and
  smooths them (rise 30 ms, fall 250 ms time constants), so they move
  smoothly and never flash. The loudness is shown over the 30 dB below its
  recent top (which falls 2 dB/s); the peak marker falls 0.6 of the bar per
  second. A one-zone lamp shows the bass level (spectrum) or the loudness
  (level), coloured by where the sound sits.
- **Layers are open.** A configuration may change a layer's triggers (`hat`
  instead of `kick`, say), colour, curve, direction and effect, and add a layer
  of its own with an `effect`; `loudness` (0..1) scales any layer with the
  loudness, as `energy` does with the section energy.
- **Stale.** Once no datagram arrived for 300 ms (or silent), nothing new is
  scheduled; everything already scheduled fades with `liveness` (1 s), so the
  calm look returns exactly.
