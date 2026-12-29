import AppKit

/// Text size and appearance of the conversation window, remembered across launches.
enum WindowStyle {
    enum Appearance: String, CaseIterable {
        case system, light, dark

        var title: String {
            switch self {
            case .system: "System"
            case .light: "Light"
            case .dark: "Dark"
            }
        }

        var nsAppearance: NSAppearance? {
            switch self {
            case .system: nil
            case .light: NSAppearance(named: .aqua)
            case .dark: NSAppearance(named: .darkAqua)
            }
        }
    }

    static let scaleSteps: [CGFloat] = [0.85, 0.9, 1.0, 1.1, 1.25, 1.4, 1.6]
    static let minScale: CGFloat = 0.85
    static let maxScale: CGFloat = 1.6
    static let defaultScale: CGFloat = 1.0
    private static let scaleKey = "windowTextScale"
    private static let appearanceKey = "windowAppearance"

    static func clamp(_ value: CGFloat) -> CGFloat {
        min(maxScale, max(minScale, value))
    }

    /// The next preset above `scale`.
    static func larger(than scale: CGFloat) -> CGFloat {
        scaleSteps.first { $0 > scale + 0.001 } ?? maxScale
    }

    /// The next preset below `scale`.
    static func smaller(than scale: CGFloat) -> CGFloat {
        scaleSteps.last { $0 < scale - 0.001 } ?? minScale
    }

    static func savedScale(_ defaults: UserDefaults = .standard) -> CGFloat {
        let saved = defaults.double(forKey: scaleKey)
        return saved > 0 ? clamp(CGFloat(saved)) : defaultScale
    }

    static func save(_ scale: CGFloat, to defaults: UserDefaults = .standard) {
        defaults.set(Double(clamp(scale)), forKey: scaleKey)
    }

    static func savedAppearance(_ defaults: UserDefaults = .standard) -> Appearance {
        defaults.string(forKey: appearanceKey).flatMap(Appearance.init(rawValue:)) ?? .system
    }

    static func save(_ appearance: Appearance, to defaults: UserDefaults = .standard) {
        defaults.set(appearance.rawValue, forKey: appearanceKey)
    }
}
