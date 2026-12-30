import SwiftUI
import HealthKit
import Security

// MARK: - Root view

// MARK: - TabRouter

/// Lets a view outside `MainTabView` (Home's "Connect your database" button) switch tabs
/// without owning the `TabView`'s own selection state. A single shared instance, injected
/// alongside `syncState`/`authManager`.
final class TabRouter: ObservableObject {
    @Published var selectedTab: Int = 0
}

struct ContentView: View {
    @EnvironmentObject var syncState: SyncState
    @EnvironmentObject var authManager: AuthManager
    @StateObject private var tabRouter = TabRouter()
    @AppStorage("hkb.onboardingComplete") private var onboardingComplete = false

    var body: some View {
        Group {
            #if DEBUG
            // Design-gate screenshots only: jumps straight past onboarding and, for the new
            // screens added in 1.0.1, straight past their own tab too, since a simulator
            // screenshot run has no UI-automation harness to tap through to them. Same
            // DEBUG + launch-argument gating as every other `-h4aiScreenshot…` fixture in
            // this app; none of this compiles into Release.
            if let screen = Self.debugDirectScreen() {
                NavigationStack { screen }
            } else if onboardingComplete || Self.isScreenshotRun {
                MainTabView()
            } else {
                OnboardingView()
            }
            #else
            if onboardingComplete {
                MainTabView()
            } else {
                OnboardingView()
            }
            #endif
        }
        .environmentObject(syncState)
        .environmentObject(authManager)
        .environmentObject(tabRouter)
    }

    #if DEBUG
    private static var isScreenshotRun: Bool {
        ProcessInfo.processInfo.arguments.contains { $0.hasPrefix("-h4aiScreenshot") }
    }

    @MainActor
    private static func debugDirectScreen() -> AnyView? {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("-h4aiScreenshotSyncHistory") { return AnyView(SyncHistoryView()) }
        if args.contains("-h4aiScreenshotSources") { return AnyView(SourcesView()) }
        if args.contains("-h4aiScreenshotConnectAI") { return AnyView(ConnectAIView()) }
        if args.contains("-h4aiScreenshotMCPSetup") { return AnyView(MCPSetupView()) }
        if args.contains("-h4aiScreenshotPrivacy") { return AnyView(PrivacyView()) }
        if args.contains("-h4aiScreenshotSetupChecklist") { return AnyView(ConnectionView()) }
        #if H4A_SHEETS
        if args.contains("-h4aiScreenshotNetlifySection") { return AnyView(ConnectionView()) }
        if args.contains("-h4aiScreenshotSheetsConnect") { return AnyView(ConnectionView()) }
        // At accessibility sizes the Sheets section sits below the fold of the full
        // Connection screen, and simctl cannot scroll; this shows the section on its own.
        if args.contains("-h4aiScreenshotSheetsSection") { return AnyView(List { SheetsConnectSection() }) }
        if args.contains("-h4aiScreenshotSaveChoices") {
            let target: String? = args.contains("-h4aiScrollToRD") ? "sheetsRD"
                : args.contains("-h4aiScrollToBP") ? "sheetsBP" : nil
            return AnyView(ScrollViewReader { proxy in
                List { SheetsSaveChoicesSection() }
                    .onAppear { if let target { proxy.scrollTo(target, anchor: .top) } }
            })
        }
        if args.contains("-h4aiScreenshotNoticesCard") {
            return AnyView(ScrollView { SheetsHomeCard().padding() }.background(Color(.systemGroupedBackground)))
        }
        #endif
        return nil
    }
    #endif
}

// MARK: - Tab container

struct MainTabView: View {
    @EnvironmentObject var syncState: SyncState
    @EnvironmentObject var authManager: AuthManager
    @EnvironmentObject var tabRouter: TabRouter

    var body: some View {
        TabView(selection: $tabRouter.selectedTab) {
            HomeView()
                .tabItem {
                    Label("Home", systemImage: "waveform.path.ecg")
                }
                .environmentObject(syncState)
                .environmentObject(tabRouter)
                .tag(0)

            ConnectionView()
                .tabItem {
                    Label("Connect", systemImage: "server.rack")
                }
                .environmentObject(syncState)
                .environmentObject(authManager)
                .tag(1)

            PrivacyView()
                .tabItem {
                    Label("Privacy", systemImage: "lock.shield")
                }
                .tag(2)
        }
    }
}

// MARK: - CredentialKeychain

/// Keychain storage for sensitive credential strings (anon key, bearer token, API key).
/// Uses the same kSecClassGenericPassword pattern as AuthManager.
enum CredentialKeychain {
    static let service = "com.healthkitbridge.credentials"

    static let sensitiveKeys: Set<String> = [
        "hkb.supabaseAnonKey",
        "hkb.restBearerToken",
        "hkb.restApiKeyValue",
        "hkb.googleRefreshToken",
        AuthManager.netlifyDeviceKey,
    ]

    static func save(_ value: String, forKey key: String) {
        guard let data = value.data(using: .utf8) else { return }
        let deleteQuery: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service as CFString,
            kSecAttrAccount: key as CFString,
        ]
        SecItemDelete(deleteQuery as CFDictionary)
        if !value.isEmpty {
            let addQuery: [CFString: Any] = [
                kSecClass: kSecClassGenericPassword,
                kSecAttrService: service as CFString,
                kSecAttrAccount: key as CFString,
                kSecValueData: data as CFData,
                kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            SecItemAdd(addQuery as CFDictionary, nil)
        }
    }

    static func load(forKey key: String) -> String? {
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: service as CFString,
            kSecAttrAccount: key as CFString,
            kSecReturnData: kCFBooleanTrue!,
            kSecMatchLimit: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func deleteAll() {
        for key in sensitiveKeys {
            let query: [CFString: Any] = [
                kSecClass: kSecClassGenericPassword,
                kSecAttrService: service as CFString,
                kSecAttrAccount: key as CFString,
            ]
            SecItemDelete(query as CFDictionary)
        }
    }
}

// MARK: - SecureFieldToggle (shared across views)

/// Togglable secure/plain text field.
/// Keys in `CredentialKeychain.sensitiveKeys` persist to iOS Keychain; others to UserDefaults.
struct SecureFieldToggle: View {
    let placeholder: String
    let userDefaultsKey: String
    /// Called after every persisted change, in addition to the Keychain/UserDefaults write
    /// below — so a caller that needs to know "is this field non-empty right now" (the
    /// Connect setup checklist) can hold that in its own @State instead of re-reading
    /// Keychain from an unobserved computed property, which SwiftUI never re-evaluates.
    var onValueChange: ((String) -> Void)? = nil

    @State private var value: String
    @State private var isVisible = false

    private var isSensitive: Bool { CredentialKeychain.sensitiveKeys.contains(userDefaultsKey) }

    init(placeholder: String, userDefaultsKey: String, onValueChange: ((String) -> Void)? = nil) {
        self.placeholder = placeholder
        self.userDefaultsKey = userDefaultsKey
        self.onValueChange = onValueChange
        let sensitive = CredentialKeychain.sensitiveKeys.contains(userDefaultsKey)
        let storedValue = sensitive
            ? CredentialKeychain.load(forKey: userDefaultsKey) ?? ""
            : UserDefaults.standard.string(forKey: userDefaultsKey) ?? ""
        #if DEBUG
        // A render-only value: never stored or passed to the authentication manager.
        let fixture = userDefaultsKey == AuthManager.netlifyDeviceKey
            && ProcessInfo.processInfo.arguments.contains("-h4aiScreenshotNetlifySection")
        _value = State(initialValue: fixture ? "h4a_SYNTHETIC_UI_FIXTURE" : storedValue)
        #else
        _value = State(initialValue: storedValue)
        #endif
    }

    var body: some View {
        HStack {
            Group {
                if isVisible {
                    TextField(placeholder, text: $value)
                } else {
                    SecureField(placeholder, text: $value)
                }
            }
            .autocorrectionDisabled()
            .multilineTextAlignment(.trailing)
            .font(.system(.caption, design: .monospaced))
            .onChange(of: value) { _, newValue in
                if isSensitive {
                    CredentialKeychain.save(newValue, forKey: userDefaultsKey)
                } else {
                    UserDefaults.standard.set(newValue, forKey: userDefaultsKey)
                }
                onValueChange?(newValue)
            }
            .onAppear { onValueChange?(value) }
            Button {
                isVisible.toggle()
            } label: {
                Image(systemName: isVisible ? "eye.slash" : "eye")
                    .foregroundStyle(.secondary)
            }
            // Without this VoiceOver reads the raw symbol name — "eye" — which says
            // nothing about what the control does or what it is guarding.
            .accessibilityLabel(isVisible ? "Hide value" : "Show value")
        }
    }
}

// MARK: - SignInView (Supabase)

struct SignInView: View {
    @EnvironmentObject var authManager: AuthManager
    @EnvironmentObject var syncState: SyncState
    @Environment(\.dismiss) var dismiss

    @State private var email: String = ""
    @State private var password: String = ""
    @State private var isSigningIn = false
    @State private var signInTask: Task<Void, Never>?
    @State private var error: String? = nil

    var body: some View {
        NavigationStack {
            Form {
                Section("Supabase Account") {
                    Text("Sign in with an account in your own Supabase project. health4ai does not create or operate this account.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    TextField("Email", text: $email)
                        .autocapitalization(.none)
                        .autocorrectionDisabled()
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                    SecureField("Password", text: $password)
                        .textContentType(.password)
                }
                if let error {
                    Section {
                        Label(error, systemImage: "xmark.circle")
                            .foregroundStyle(.red)
                    }
                }
                Section {
                    Button {
                        signIn()
                    } label: {
                        Group {
                            if isSigningIn {
                                HStack {
                                    ProgressView().scaleEffect(0.8)
                                    Text("Signing In…")
                                }
                            } else {
                                Text("Sign In")
                                    .fontWeight(.semibold)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                    }
                    .disabled(email.isEmpty || password.isEmpty || isSigningIn)
                }
            }
            .navigationTitle("Sign In")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        signInTask?.cancel()
                        if isSigningIn { authManager.signOut() }
                        dismiss()
                    }
                }
            }
        }
        .onDisappear {
            signInTask?.cancel()
            if isSigningIn { authManager.signOut() }
        }
    }

    private func signIn() {
        isSigningIn = true
        error = nil
        let endpoint = syncState.resolvedEndpointURL
        let type = syncState.connectionType
        let revision = syncState.connectionRevision
        let generation = authManager.signOutGeneration
        @MainActor func isCurrent() -> Bool {
            !Task.isCancelled && syncState.connectionRevision == revision
                && authManager.signOutGeneration == generation
                && syncState.connectionType == type && syncState.resolvedEndpointURL == endpoint
        }
        signInTask = Task { @MainActor in
            defer { isSigningIn = false }
            do {
                let response = try await authManager.signIn(
                    email: email, password: password, serverURL: endpoint, isCurrent: isCurrent)
                // Records the account id too, in the same step as the position it owns.
                guard await SyncEngine.shared.adoptSyncPosition(
                    endpoint: endpoint, isSupabase: type == .supabase, account: response.user.id,
                    isCurrent: isCurrent),
                      isCurrent() else { return }
                syncState.isAuthenticated = true
                syncState.userEmail = response.user.email
                isSigningIn = false
                try? await HealthKitManager.shared.requestAuthorization()
                guard isCurrent() else { return }
                SyncEngine.shared.startObserving()
                if BulkExportManager.shared.backfillNeeded {
                    BulkExportManager.shared.startBackfill(syncState: syncState)
                } else {
                    SyncEngine.shared.performForegroundSync()
                }
                await MainActor.run { dismiss() }
            } catch {
                await MainActor.run {
                    isSigningIn = false
                    self.error = error.localizedDescription
                }
            }
        }
    }
}

#Preview {
    ContentView()
        .environmentObject(SyncState())
        .environmentObject(AuthManager())
}
