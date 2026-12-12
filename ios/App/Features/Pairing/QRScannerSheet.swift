import LugnDesign
import LugnKit
import SwiftUI
import VisionKit

/// Scans the control panel's pairing QR code. The payload is handed to
/// `AppModel.handle(scannedText:)`, which validates it and asks for
/// confirmation; nothing is sent from here.
struct QRScannerSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// The last QR text that was not a Lugn pairing code.
    @State private var foreignCode = false

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                    QRDataScanner { payload in
                        if case .success = PairingLink.parse(payload) {
                            dismiss()
                            model.handle(scannedText: payload)
                        } else if payload.lowercased().hasPrefix("lugn:") {
                            dismiss()
                            model.handle(scannedText: payload)
                        } else {
                            foreignCode = true
                        }
                    }
                    .ignoresSafeArea()
                    Group {
                        if foreignCode {
                            Text("Det där är inte en Lugn-kod.")
                        } else {
                            Text("Rikta kameran mot koden i Lugns kontrollpanel.")
                        }
                    }
                    .font(LugnFont.label)
                    .foregroundStyle(LugnColor.ink)
                    .padding(LugnSpacing.s)
                    .background(.regularMaterial, in: .capsule)
                    .padding(.bottom, LugnSpacing.xl)
                } else {
                    ContentUnavailableView {
                        Label {
                            Text("Ingen kamera")
                        } icon: {
                            Image(systemName: "camera")
                        }
                    } description: {
                        Text("Kameran går inte att använda här. Ange adress och kod för hand, eller klistra in länken.")
                    }
                    .frame(maxHeight: .infinity)
                    .lugnBackground()
                }
            }
            .navigationTitle(Text("Skanna kod"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Text("Stäng") }
                }
            }
        }
    }
}

/// VisionKit's live QR scanner. Reports each distinct payload once.
private struct QRDataScanner: UIViewControllerRepresentable {
    let onPayload: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    func makeCoordinator() -> Coordinator { Coordinator(onPayload: onPayload) }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onPayload: @MainActor (String) -> Void
        private var seen: Set<String> = []

        init(onPayload: @escaping @MainActor (String) -> Void) {
            self.onPayload = onPayload
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in addedItems {
                guard case let .barcode(barcode) = item, let payload = barcode.payloadStringValue, seen.insert(payload).inserted else { continue }
                onPayload(payload)
            }
        }
    }
}
