#if canImport(UIKit)
import SwiftUI
import UIKit
import WebKit

/// Hosts the model's web view without WebKit's own "‹ › Done" bar, so the app's toolbar sits on the keyboard.
struct CollabEditorWebView: UIViewRepresentable {
    let model: CollabEditorModel

    func makeUIView(context: Context) -> WKWebView {
        let view = model.webView
        DispatchQueue.main.async { Self.removeInputAccessory(from: view) }
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    /// If WebKit's content view can't be found, its bar stays and editing works as before.
    private static func removeInputAccessory(from webView: WKWebView) {
        guard let content = webView.scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }),
            let base: AnyClass = object_getClass(content)
        else { return }
        let name = "\(NSStringFromClass(base))_CrowiNoAccessory"
        if let existing = NSClassFromString(name) {
            object_setClass(content, existing)
            return
        }
        guard let subclass = objc_allocateClassPair(base, name, 0) else { return }
        let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        class_addMethod(
            subclass, #selector(getter: UIResponder.inputAccessoryView), imp_implementationWithBlock(block), "@@:")
        objc_registerClassPair(subclass)
        object_setClass(content, subclass)
    }
}
#endif
