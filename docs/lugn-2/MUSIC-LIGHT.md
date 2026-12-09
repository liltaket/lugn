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
  the model only drifted off (less than 0.3 beat: the tempo moved), after
  twice its own length (128 beats at most), after a quarter of its length
  (8 beats at most) at another tempo, or when the model is sure of itself and
  its beats carry three times the onsets of the line's, or when the kicks
  and snares of the last 16 held beats fell between the line's beats, twice
  as strongly as on them. Half a second of silence ends the piece and the
  line with it.
- **Accents on the grid**: three checks on the onset heights of the last 16
  grid beats and the half-beats between them, none of which the model can
  make itself because both readings explain the onsets equally well.
  - _Metrical level._ With busy sixteenth notes the model can settle on the
    eighths of a slow song. When every other grid beat carries less than a
    share of the accents of the others (0.3 at 120 BPM, more the faster the
    grid, since a fast grid is the likelier to be a double) and that lasts 16
    beats, only the stronger beats are given out, at half the tempo; both
    are beats again when the weaker ones recover.
  - _Phase._ When the half-beats carry more than the beats (trust falls from
    1.05 times, and is gone above 1.25 times until the two are level again),
    the grid sits between the beats. This counts while the model's own beat
    is given out, not while a line is held through an off-beat passage.
  - _Triple feel._ When the accents of the last 8 s recur every 1.5 and 3
    beats more than every 2 and 4 (from 1.25 times, fully at 1.5 times), the
    music is in threes (12/8, 6/8) and a grid in twos is not its pulse: the
    grid is not trusted, a line gives way, and the model's belief in this
    tempo and its double and half is damped so it can find the real one.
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
  younger it is, and only while onsets keep landing on it. The accent checks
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

Results (December 2026) on a development corpus of 56 real tracks (30 s
previews and full tracks: pop, hip-hop, house, techno, rock, funk, folk,
drum and bass, slow and rubato ballads) and four synthetic patterns, skipping
10 s on full tracks and synthetic songs and 4 s on previews. Each track is
scored against the better-fitting of two offline beat references. Per track,
`coverage` is the share of the scored music covered by trusted beats and
`precision` the share of those within 70 ms of a reference beat; the columns
are means over the tracks:

- on beat: all beats given out within 70 ms of a reference beat;
- right flashes: coverage × precision; false flashes: coverage × (1 −
  precision); missed music: 1 − coverage.

| Build                                  | On beat | Right flashes | False flashes | Missed music | Downbeat F |
| -------------------------------------- | ------- | ------------- | ------------- | ------------ | ---------- |
| 2-beat model alone                     | 92.0 %  | 77.1 %        | 2.54 %        | 20.9 %       | 0.35       |
| with established grid, bass downbeat   | 93.5 %  | 84.3 %        | 2.06 %        | 14.0 %       | 0.50       |
| with accent checks (as built)          | 94.1 %  | 84.8 %        | 0.48 %        | 14.8 %       | 0.51       |
| synthetic 96, 120, 128, 174 BPM (same) | 99.5 %  | 99.5 %        | 0.50 %        | 0.0 %        | 0.99       |

The median timing error against the references is 0 ms and +10 ms (one
reference each) in all three builds, and the analysis runs at 225-245× real
time in release.

The established grid holds the pulse through breakdowns, off-beat stabs and
eighth-note passages that used to flip the phase or double the tempo, which
gave most of the coverage. The accent checks then removed three quarters of
the remaining false flashes: a ballad tracked at 1.5 times its tempo is now
tracked at its own, a track whose line sat on the off-beats throughout is no
longer trusted, and most of a rubato ballad's beats between the beats are
gone. They
cost a little coverage (0.8 points) where a line is rebuilt after a change.
Against the model alone one track lost right flashes: a house track with a
12/8 intro, where the earlier 55 % right came with 14 % false and is now
49 % right and none false.

Still weak: coverage, most of all on sparse and rubato ballads (a third to
a half of the music trusted) and on two tracks with no trackable pulse,
which alone are 3.5 points of the missed music; swung 12/8 passages, which
are untrusted rather than followed; a double-tempo lock where the eighths
are nearly as strong as the beats, which the level check does not see, and
which otherwise takes 8-15 s to correct; and downbeats in music without a
clear bass or drum pattern.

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
