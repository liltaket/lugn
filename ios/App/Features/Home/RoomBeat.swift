import AVFoundation
import Foundation
import Observation

/// An onset detector, not a metronome. Compare each buffer's bass-weighted
/// energy to its recent floor. A sustained note should only hit once.
struct BeatDetector {
    private var floor = 0.0
    private var previous = 0.0
    private var cooldown = 0.0

    mutating func ingest(energy: Double, duration: Double) -> Bool {
        cooldown -= duration
        let hit = cooldown <= 0 && energy > 0.000002 && energy > 2.4 * floor && energy > 1.45 * previous
        floor += (energy - floor) * (1 - exp(-duration / 0.32))
        previous = energy
        if hit { cooldown = 0.22 }
        return hit
    }

    /// Keep a little broadband energy for the snap of a snare. No audio
    /// leaves the input callback, including on a slow main thread.
    static func energy(_ samples: UnsafeBufferPointer<Float>, rate: Double) -> Double {
        let gain = 1 - exp(-2 * Double.pi * 180 / rate)
        var bass = 0.0
        var energy = 0.0
        for sample in samples {
            let value = Double(sample)
            bass += gain * (value - bass)
            energy += bass * bass + 0.08 * value * value
        }
        return energy / Double(max(1, samples.count))
    }
}

/// A session starts only on an explicit tap. Leaving the view, pausing
/// playback or losing focus discards it, even with permission granted.
@Observable @MainActor
final class RoomBeat {
    private(set) var listening = false
    private(set) var hit: Date?
    var failed = false
    private(set) var requested = false
    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var detector = BeatDetector()

    func toggle() {
        if requested { stop() } else { requested = true }
    }

    func requestPermission() async {
        let granted = await AVAudioApplication.requestRecordPermission()
        guard !Task.isCancelled, requested else { return }
        if !granted {
            stop()
            failed = true
        }
    }

    func startIfPermitted() {
        guard requested, !listening, AVAudioApplication.shared.recordPermission == .granted else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, options: [.mixWithOthers, .defaultToSpeaker])
            try session.setActive(true)
            let audio = AVAudioEngine()
            let input = audio.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else { throw CocoaError(.featureUnsupported) }
            let identity = ObjectIdentifier(audio)
            input.installTap(onBus: 0, bufferSize: 1024, format: nil, block: Self.tap { [weak self] energy, duration in
                Task { @MainActor in
                    guard let self, let active = self.engine, ObjectIdentifier(active) == identity else { return }
                    if self.detector.ingest(energy: energy, duration: duration) { self.hit = Date() }
                }
            })
            engine = audio
            try audio.start()
            listening = true
        } catch {
            stop()
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            failed = true
        }
    }

    nonisolated private static func tap(_ send: @escaping @Sendable (Double, Double) -> Void) -> AVAudioNodeTapBlock {
        { buffer, _ in
            guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
            let rate = buffer.format.sampleRate
            let values = UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength))
            send(BeatDetector.energy(values, rate: rate), Double(values.count) / rate)
        }
    }

    func stop() {
        requested = false
        listening = false
        hit = nil
        detector = BeatDetector()
        guard let engine else { return }
        self.engine = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
