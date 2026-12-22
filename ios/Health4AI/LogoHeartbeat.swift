import SwiftUI

// MARK: - LogoHeartbeat

/// The app logo with one heartbeat travelling along its own ECG line.
///
/// The logo image is never recoloured. The beat is a short white segment drawn over the
/// existing trace, plus a small swell on the peak dot as it passes. It plays once each time
/// `beat` changes and never loops. The website's `BrandLogo.astro` draws the same path.
struct LogoHeartbeat: View {
    /// The size of the launch screen image, so the hand-off from it does not move.
    static let launchSize: CGFloat = 120
    static let duration: TimeInterval = 0.7
    /// When the segment reaches the peak of the line.
    static let peakTime: TimeInterval = duration * 0.38

    var size: CGFloat = launchSize
    /// Change this to play one beat.
    let beat: Int

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Image("LaunchLogo")
            .resizable()
            .frame(width: size, height: size)
            .overlay {
                if !reduceMotion {
                    Color.clear
                        .keyframeAnimator(initialValue: BeatPhase(), trigger: beat) { _, phase in
                            BeatOverlay(phase: phase)
                        } keyframes: { _ in
                            Self.keyframes()
                        }
                }
            }
            .accessibilityHidden(true)
    }

    @KeyframesBuilder<BeatPhase>
    static func keyframes() -> some Keyframes<BeatPhase> {
        KeyframeTrack(\.travel) {
            // A later beat starts from the value the last one ended on, so go back to the start.
            MoveKeyframe(0)
            LinearKeyframe(1, duration: duration)
        }
        KeyframeTrack(\.swell) {
            LinearKeyframe(0, duration: peakTime - duration * 0.14)
            CubicKeyframe(1, duration: duration * 0.14)
            CubicKeyframe(0, duration: duration * 0.32)
        }
    }
}

/// A decorative logo that beats once when tapped, with a soft haptic at the peak.
/// Taps during a beat are ignored. With Reduce Motion a tap does nothing.
struct TappableLogoHeartbeat: View {
    let size: CGFloat

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var beat = 0
    @State private var peaks = 0
    @State private var isBeating = false

    var body: some View {
        LogoHeartbeat(size: size, beat: beat)
            .onTapGesture { play() }
            .sensoryFeedback(.impact(flexibility: .soft), trigger: peaks)
    }

    private func play() {
        guard !isBeating, !reduceMotion else { return }
        isBeating = true
        beat += 1
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(LogoHeartbeat.peakTime))
            peaks += 1
            try? await Task.sleep(for: .seconds(LogoHeartbeat.duration - LogoHeartbeat.peakTime))
            isBeating = false
        }
    }
}

struct BeatPhase {
    /// 0 before the segment enters the line, 1 after it leaves. Both ends draw nothing.
    var travel: CGFloat = 0
    var swell: CGFloat = 0
}

private struct BeatOverlay: View {
    let phase: BeatPhase
    private let segment: CGFloat = 0.14

    var body: some View {
        GeometryReader { geo in
            let unit = geo.size.width / LogoTrace.canvas
            let head = phase.travel * (1 + segment)
            ZStack {
                LogoTrace()
                    .trim(from: min(max(head - segment, 0), 1), to: min(head, 1))
                    .stroke(.white, style: StrokeStyle(lineWidth: 22 * unit, lineCap: .round, lineJoin: .round))
                    // A round cap on an empty trim still draws a dot at either end.
                    .opacity(phase.travel > 0 && phase.travel < 1 ? 1 : 0)
                Circle()
                    .fill(.white)
                    .frame(width: 38 * unit, height: 38 * unit)
                    .scaleEffect(1 + 0.9 * phase.swell)
                    .opacity(phase.swell)
                    .position(x: LogoTrace.peak.x * unit, y: LogoTrace.peak.y * unit)
            }
        }
        .allowsHitTesting(false)
    }
}

/// The ECG line in the logo artwork, in the artwork's own 1024-unit coordinates.
struct LogoTrace: Shape {
    static let canvas: CGFloat = 1024
    static let peak = CGPoint(x: 440, y: 312)

    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: 120, y: 532))
        p.addLine(to: CGPoint(x: 300, y: 532))
        p.addCurve(to: CGPoint(x: 340, y: 532), control1: CGPoint(x: 317, y: 492), control2: CGPoint(x: 323, y: 492))
        p.addLine(to: CGPoint(x: 400, y: 532))
        p.addLine(to: CGPoint(x: 420, y: 562))
        p.addLine(to: Self.peak)
        p.addLine(to: CGPoint(x: 460, y: 582))
        p.addLine(to: CGPoint(x: 480, y: 532))
        p.addCurve(to: CGPoint(x: 560, y: 532), control1: CGPoint(x: 514, y: 460), control2: CGPoint(x: 526, y: 460))
        p.addLine(to: CGPoint(x: 904, y: 532))
        return p.applying(CGAffineTransform(scaleX: rect.width / Self.canvas, y: rect.height / Self.canvas))
    }
}

// MARK: - LaunchBeat

/// Covers the first frame after a cold launch with the launch screen's own picture, plays one
/// beat, then fades to the app: 0.9 seconds in total.
///
/// iOS launch screens cannot animate, so this continues from one. The app is already mounted
/// and working underneath; nothing waits for this view, and it never waits for loading. A tap
/// skips it. With Reduce Motion it goes away without a beat. It is not used before onboarding
/// is complete, because the welcome page shows the logo itself.
struct LaunchBeat: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isShowing = LaunchBeat.isEnabled
    @State private var hasStarted = false
    @State private var beat = 0

    func body(content: Content) -> some View {
        content.overlay {
            if isShowing {
                ZStack {
                    Color(.systemBackground)
                    LogoHeartbeat(beat: beat)
                }
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { finish() }
                .accessibilityHidden(true)
                .transition(.opacity)
                // iOS can launch the app in the background to sync; the beat waits until it is seen.
                .onChange(of: scenePhase, initial: true) { _, phase in
                    if phase == .active { start() }
                }
            }
        }
    }

    private func start() {
        guard !hasStarted else { return }
        hasStarted = true
        guard !reduceMotion else {
            isShowing = false
            return
        }
        beat += 1
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(LogoHeartbeat.duration))
            finish()
        }
    }

    private func finish() {
        withAnimation(.easeOut(duration: 0.2)) { isShowing = false }
    }

    private static var isEnabled: Bool {
        #if DEBUG
        // Design-gate screenshots capture the screen underneath.
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-h4aiScreenshot") }) { return false }
        #endif
        return UserDefaults.standard.bool(forKey: "hkb.onboardingComplete")
    }
}
