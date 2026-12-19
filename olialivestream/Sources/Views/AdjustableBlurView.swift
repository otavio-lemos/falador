import SwiftUI

#if os(macOS)
import AppKit

/// Pure behind-window blur whose radius follows the Blur percentage.
///
/// Uses `NSVisualEffectView`'s private backdrop layer, but strips every tint
/// layer, the desktop tint (`CAChameleonLayer`) and the saturation filter so
/// only the gaussian blur remains: colors behind the panel stay unchanged.
/// This relies on undocumented layer internals (macOS 26/27 verified); if a
/// future macOS renames them, the strip degrades to the system material.
struct AdjustableBlurView: NSViewRepresentable {
    var radius: Double

    func makeNSView(context: Context) -> AdjustableBlurNSView {
        let view = AdjustableBlurNSView()
        view.material = .popover
        view.blendingMode = .behindWindow
        view.state = .active
        view.blurRadius = radius
        return view
    }

    func updateNSView(_ nsView: AdjustableBlurNSView, context: Context) {
        nsView.blurRadius = radius
    }
}

final class AdjustableBlurNSView: NSVisualEffectView {
    var blurRadius: Double = 30 {
        didSet {
            guard blurRadius != oldValue else { return }
            refreshLayerFilters()
        }
    }

    override func updateLayer() {
        super.updateLayer()
        refreshLayerFilters()
    }

    /// Rewrites every layer in the view's tree: the material's tint layers
    /// (backgrounds, Chameleon, saturation) are removed and the gaussian
    /// blur filter gets the current radius. Rebuilding the filter list makes
    /// the new radius take effect (mutating `inputRadius` on the existing
    /// filter object does not).
    private func refreshLayerFilters() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let layer = self.layer else { return }
            var filtersToApply = false
            func walk(_ layer: CALayer) {
                layer.backgroundColor = nil
                if NSStringFromClass(type(of: layer)).contains("Chameleon") {
                    layer.isHidden = true
                }
                if var filters = layer.filters, !filters.isEmpty {
                    var newFilters: [AnyObject] = []
                    for filter in filters {
                        let object = filter as AnyObject
                        if Self.isBlurFilter(filter) {
                            let cls = NSClassFromString("CAFilter") as! NSObject.Type
                            let fresh = cls.perform(NSSelectorFromString("filterWithName:"), with: "gaussianBlur")!.takeUnretainedValue() as! NSObject
                            fresh.setValue(blurRadius, forKey: "inputRadius")
                            newFilters.append(fresh)
                            filtersToApply = true
                        } else if !Self.isSaturationFilter(filter) {
                            newFilters.append(object)
                        }
                    }
                    layer.setValue(newFilters, forKey: "filters")
                }
                for sublayer in layer.sublayers ?? [] {
                    walk(sublayer)
                }
            }
            walk(layer)

        }
    }

    private static func isBlurFilter(_ filter: Any) -> Bool {
        let object = filter as AnyObject
        let name = object.value(forKey: "name") as? String ?? ""
        return name.lowercased().contains("blur")
            || String(describing: filter).lowercased().contains("gaussianblur")
    }

    private static func isSaturationFilter(_ filter: Any) -> Bool {
        let object = filter as AnyObject
        let name = object.value(forKey: "name") as? String ?? ""
        return name.lowercased().contains("saturat")
            || String(describing: filter).lowercased().contains("saturat")
    }
}
#endif
