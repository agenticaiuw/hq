import SwiftUI

@main
struct TheHubApp: App {
    @StateObject private var store: Store
    @Environment(\.scenePhase) private var phase

    init() {
        let s = Store()
        _store = StateObject(wrappedValue: s)
        Store.registerRefresh(s)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(store)
                .preferredColorScheme(.dark)
                .tint(Theme.accent)
        }
        .onChange(of: phase) { _, p in
            if p == .active { Task { await store.sync() } }
            if p == .background { Store.scheduleRefresh() }
        }
    }
}

struct RootView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        Group {
            if store.signedIn { MainTabView() } else { LoginView() }
        }
        .background(Theme.bg.ignoresSafeArea())
        .alert("Something went wrong", isPresented: Binding(get: { store.error != nil }, set: { if !$0 { store.error = nil } })) {
            Button("OK") { store.error = nil }
        } message: {
            Text(store.error ?? "")
        }
        .overlay(alignment: .bottom) {
            if let t = store.toast {
                Text(t)
                    .font(.footnote.weight(.semibold))
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .background(.ultraThinMaterial, in: Capsule())
                    .padding(.bottom, 64)
                    .task { try? await Task.sleep(nanoseconds: 2_500_000_000); store.toast = nil }
            }
        }
    }
}

struct MainTabView: View {
    @EnvironmentObject var store: Store
    @State private var tab: AppTab = MainTabView.initialTab

    enum AppTab: String {
        case tasks, meetings, club, settings
    }

    private static var initialTab: AppTab {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "--screenshot-tab"), idx + 1 < args.count,
           let parsed = AppTab(rawValue: args[idx + 1]) {
            return parsed
        }
        #endif
        return .tasks
    }

    var body: some View {
        TabView(selection: $tab) {
            TasksView()
                .tabItem { Label("Tasks", systemImage: "checklist") }
                .tag(AppTab.tasks)
            MeetingsView()
                .tabItem { Label("Meetings", systemImage: "calendar") }
                .tag(AppTab.meetings)
            HubView()
                .tabItem { Label("Club", systemImage: "person.3") }
                .tag(AppTab.club)
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
                .tag(AppTab.settings)
        }
        .task { if store.feed == nil { await store.sync() } }
    }
}
