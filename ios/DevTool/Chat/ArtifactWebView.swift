import SwiftUI
import WebKit

/// No shared cookies, project URLs or app APIs. The thumbnail has no message handler.
/// Keep the document policy aligned with main/artifact-preview.ts.
struct ArtifactWebView: UIViewRepresentable {
    let html: Data
    var failed: (() -> Void)?
    var snapshot: ((UIImage?) -> Void)?
    var select: ((String, String) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.mediaTypesRequiringUserActionForPlayback = .all
        let controller = config.userContentController
        if select != nil {
            // Keep the native handler in a separate JS world. Only a recent user
            // gesture can produce a draft, even if a page dispatches its own event.
            let isolated = WKContentWorld.world(name: "ArtifactChoices")
            controller.add(context.coordinator, contentWorld: isolated, name: "choice")
            let receive = """
            addEventListener('devtool-choice', e => {
              if (navigator.userActivation.isActive && typeof e.detail === 'string' && e.detail.length <= 1024)
                webkit.messageHandlers.choice.postMessage(e.detail)
            })
            """
            controller.addUserScript(WKUserScript(source: receive, injectionTime: .atDocumentStart,
                                                  forMainFrameOnly: true, in: isolated))
        }
        let bridge = """
        window.devtool = { select(label, group = '') {
          dispatchEvent(new CustomEvent('devtool-choice', {detail: JSON.stringify({label, group})}))
        }}
        """
        controller.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.allowsLinkPreview = false
        let policy = """
        <!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        """
        view.loadHTMLString(policy + String(decoding: html, as: UTF8.self), baseURL: nil)
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.capture?.cancel()
        view.stopLoading()
        view.configuration.userContentController.removeAllScriptMessageHandlers()
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let parent: ArtifactWebView
        var capture: Task<Void, Never>?
        private var initial = true

        init(_ parent: ArtifactWebView) { self.parent = parent }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard initial, action.targetFrame?.isMainFrame == true, action.request.url?.absoluteString == "about:blank"
            else { return .cancel }
            initial = false
            return .allow
        }

        func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                     initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision { .deny }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let json = message.body as? String, json.utf16.count <= 1024,
                  let fields = try? JSONDecoder().decode([String: String].self, from: Data(json.utf8)),
                  let label = fields["label"], let group = fields["group"] else { return }
            parent.select?(label, group)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            capture?.cancel()
            parent.failed?()
            parent.snapshot?(nil)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
            parent.failed?()
            parent.snapshot?(nil)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard let snapshot = parent.snapshot else { return }
            capture = Task {
                try? await Task.sleep(for: .milliseconds(300))
                guard !Task.isCancelled else { return }
                let config = WKSnapshotConfiguration()
                config.rect = CGRect(origin: .zero, size: CGSize(width: webView.bounds.width, height: 182))
                let image = try? await webView.takeSnapshot(configuration: config)
                if !Task.isCancelled { snapshot(image) }
            }
        }
    }
}
