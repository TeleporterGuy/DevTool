import SwiftUI

/// The Inbox's Working icon, as on the desktop: a green pulse line that a ball
/// per working task (up to three) rolls over every few seconds. Still under
/// Reduce Motion.
struct WorkingIcon: View {
    let working: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// When the current burst began and its balls; nothing redraws between bursts.
    @State private var burst: (start: Date, balls: Int)?

    private static let every: Duration = .seconds(4)
    private static let maxBalls = 3
    private static let ride = 1.05
    private static let gap = 0.3
    /// The drawing's grid: the 24-unit icon with room for a ball on its peak.
    private static let grid: CGFloat = 28

    private static let line = Path { path in
        path.addLines([
            CGPoint(x: 2, y: 12), CGPoint(x: 5.6, y: 12), CGPoint(x: 9, y: 2.4),
            CGPoint(x: 15, y: 21.6), CGPoint(x: 18.4, y: 12), CGPoint(x: 22, y: 12),
        ])
    }

    var body: some View {
        TimelineView(.animation(paused: burst == nil)) { context in
            Canvas { canvas, size in
                canvas.scaleBy(x: size.width / Self.grid, y: size.height / Self.grid)
                canvas.translateBy(x: 2, y: 2)
                draw(in: canvas, at: context.date)
            }
        }
        .frame(width: 18, height: 18)
        .accessibilityHidden(true)
        .task(id: Play(balls: min(working, Self.maxBalls), still: reduceMotion)) {
            burst = nil
            let balls = min(working, Self.maxBalls)
            guard balls > 0, !reduceMotion else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.every)
                guard !Task.isCancelled else { return }
                burst = (Date(), balls)
                try? await Task.sleep(for: .seconds(Self.length(balls)))
                guard !Task.isCancelled else { return }
                burst = nil
            }
        }
    }

    private struct Play: Equatable {
        let balls: Int
        let still: Bool
    }

    private static func length(_ balls: Int) -> Double { ride + gap * Double(balls - 1) }

    private func draw(in canvas: GraphicsContext, at date: Date) {
        let elapsed = burst.map { date.timeIntervalSince($0.start) } ?? 0
        let balls = burst?.balls ?? 0
        var opacity = 1.0
        if balls > 0 {
            let done = min(max(elapsed / Self.length(balls), 0), 1)
            opacity = 1 - 0.6 * min(done / 0.12, (1 - done) / 0.15, 1)
        }
        canvas.stroke(Self.line, with: .color(.green.opacity(opacity)), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
        for ball in 0..<balls {
            let progress = (elapsed - Self.gap * Double(ball)) / Self.ride
            guard progress > 0, progress < 1 else { continue }
            // Slow up the peak, fast down the other side.
            let along = progress < 0.56 ? progress / 1.4 : 0.4 + (progress - 0.56) * 0.6 / 0.44
            guard let point = Self.line.trimmedPath(from: 0, to: along).currentPoint else { continue }
            canvas.fill(Path(ellipseIn: CGRect(x: point.x - 2.7, y: point.y - 2.7, width: 5.4, height: 5.4)), with: .color(.green))
        }
    }
}
