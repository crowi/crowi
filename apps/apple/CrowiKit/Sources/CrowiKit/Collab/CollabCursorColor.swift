import Foundation

/// A peer's cursor color as RGB components in 0...1. Only the two shapes the script's sanitizer lets through are
/// read: `hsl(H S% L%)` and `#rrggbb`.
public struct CollabCursorColor: Sendable, Equatable {
    public let red: Double
    public let green: Double
    public let blue: Double

    public init?(_ value: String) {
        if let match = value.wholeMatch(of: #/#([0-9a-fA-F]{6})/#), let number = Int(match.1, radix: 16) {
            red = Double((number >> 16) & 0xff) / 255
            green = Double((number >> 8) & 0xff) / 255
            blue = Double(number & 0xff) / 255
            return
        }
        guard let match = value.wholeMatch(of: #/hsl\(([0-9]{1,3}) ([0-9]{1,3})% ([0-9]{1,3})%\)/#),
            let hue = Double(match.1), let saturation = Double(match.2), let lightness = Double(match.3),
            hue < 360, saturation <= 100, lightness <= 100
        else {
            return nil
        }
        let light = lightness / 100
        let amplitude = saturation / 100 * min(light, 1 - light)
        func channel(_ offset: Double) -> Double {
            let k = (offset + hue / 30).truncatingRemainder(dividingBy: 12)
            return light - amplitude * max(-1, min(k - 3, 9 - k, 1))
        }
        red = channel(0)
        green = channel(8)
        blue = channel(4)
    }
}
