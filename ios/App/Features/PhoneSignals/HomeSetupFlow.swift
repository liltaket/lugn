import CoreLocation
import LugnSignals
import MapKit
import SwiftUI

/// Place the home zone, asking for location in two steps: When-In-Use first,
/// then Always on its own screen (iOS decides whether it shows that prompt
/// again, so a denial goes to Settings).
struct HomeSetupFlow: View {
    enum Step { case intro, map, always }

    let model: PhoneSignalsModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var step: Step = .intro
    @State private var center: CLLocationCoordinate2D
    @State private var radius: Double
    @State private var camera: MapCameraPosition

    init(model: PhoneSignalsModel) {
        self.model = model
        let home = model.status?.preferences.home
        // Stockholm until the user moves the map or uses their location.
        let start = CLLocationCoordinate2D(latitude: home?.latitude ?? 59.3293, longitude: home?.longitude ?? 18.0686)
        _center = State(initialValue: start)
        _radius = State(initialValue: home?.radius ?? HomeZone.defaultRadius)
        _camera = State(initialValue: .region(MKCoordinateRegion(center: start, latitudinalMeters: 1_200, longitudinalMeters: 1_200)))
    }

    private var permission: LocationPermission { model.location?.permission ?? .notDetermined }

    var body: some View {
        NavigationStack {
            Group {
                switch step {
                case .intro: intro
                case .map: map
                case .always: always
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Text("Avbryt") }
                }
            }
        }
        .onChange(of: permission) { _, new in
            if step == .intro, new == .whenInUse || new == .always { step = .map }
        }
        .onChange(of: model.location?.currentCoordinate?.latitude) { _, _ in
            guard let coordinate = model.location?.currentCoordinate else { return }
            center = coordinate
            camera = .region(MKCoordinateRegion(center: coordinate, latitudinalMeters: 1_200, longitudinalMeters: 1_200))
        }
    }

    // MARK: Step 1: When-In-Use

    private var intro: some View {
        Form {
            Section {
                Text("Lugn lägger en osynlig cirkel runt ditt hem. När du korsar den får servern veta \"hemma\" eller \"borta\" – inget annat. Koordinater lämnar aldrig telefonen.")
                Label { Text("Förtänd lampor när du är på väg hem") } icon: { Image(systemName: "lightbulb") }
                Label { Text("Släck och pausa musik tidigare när du gått") } icon: { Image(systemName: "moon.zzz") }
                Label { Text("Rummets sensor har alltid sista ordet") } icon: { Image(systemName: "sensor") }
            } header: {
                Text("Märk när du kommer hem")
            }
            Section {
                switch permission {
                case .denied, .restricted:
                    Text("Lugn har inte tillgång till din plats. Hemma/borta är avstängt tills du ändrar det i Inställningar.")
                    Button { openSettings() } label: { Text("Öppna Inställningar") }
                case .whenInUse, .always:
                    Button { step = .map } label: { Text("Fortsätt") }
                        .accessibilityIdentifier("home-continue")
                default:
                    Button { model.location?.requestWhenInUse() } label: { Text("Fortsätt") }
                        .accessibilityIdentifier("home-continue")
                }
                Button { dismiss() } label: { Text("Hoppa över") }
            }
        }
        .navigationTitle(Text("Hemma/borta"))
    }

    // MARK: Map

    private var map: some View {
        VStack(spacing: 0) {
            Map(position: $camera) {
                MapCircle(center: center, radius: radius)
                    .foregroundStyle(.mint.opacity(0.2))
                    .stroke(.mint, lineWidth: 2)
                UserAnnotation()
            }
            .onMapCameraChange(frequency: .continuous) { context in
                center = context.region.center
            }
            .overlay {
                Image(systemName: "mappin")
                    .font(.title)
                    .foregroundStyle(.mint)
                    .offset(y: -14)
                    .allowsHitTesting(false)
            }
            .accessibilityIdentifier("home-map")
            Form {
                Section {
                    Text("Dra kartan så att nålen hamnar på ditt hem. Mindre än 100 meter blir opålitligt.")
                        .font(.callout)
                    LabeledContent { Text("\(Int(radius)) m") } label: { Text("Cirkel") }
                    Slider(value: $radius, in: HomeZone.minimumRadius...500, step: 25) { Text("Cirkel") }
                    Button { model.location?.requestCurrentLocation() } label: { Text("Använd nuvarande plats") }
                    Button { save() } label: { Text("Spara") }
                        .accessibilityIdentifier("home-save")
                }
            }
            .frame(maxHeight: 300)
        }
        .navigationTitle(Text("Var ligger hemmet?"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func save() {
        model.setHome(HomeZone(latitude: center.latitude, longitude: center.longitude, radius: radius))
        if model.status?.preferences.signals[.geofence] == false { model.setSignal(.geofence, on: true) }
        if permission == .always { dismiss() } else { step = .always }
    }

    // MARK: Step 2: Always

    private var always: some View {
        Form {
            Section {
                Text("För att märka att du kommer hem behöver Lugn få veta det även när appen inte är öppen. Välj \"Ändra till Tillåt alltid\" i nästa ruta. Du kan ändra detta när som helst i Inställningar.")
            } header: {
                Text("Även när appen är stängd")
            }
            Section {
                Button {
                    model.location?.requestAlways()
                    dismiss()
                } label: { Text("Fortsätt") }
                    .accessibilityIdentifier("home-always")
                Button { dismiss() } label: { Text("Bara när appen används") }
            } footer: {
                Text("Med \"Bara när appen används\" fungerar hemma/borta bara när Lugn är öppen. Svep inte bort appen: då kan iOS sluta väcka den när du kommer hem.")
            }
        }
        .navigationTitle(Text("Hemma/borta"))
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
    }
}
