import SwiftUI
import UIKit

public struct PatcherOverlayView: View {
  @ObservedObject public var state: PatcherOverlayState
  @State private var pulseGlow: Bool = false

  public init(state: PatcherOverlayState) {
    self.state = state
  }

  private var progressFraction: CGFloat {
    let ratio = min(100.0, max(0.0, state.snapshot.percent)) / 100.0
    return CGFloat(ratio)
  }

  private var accentGradient: LinearGradient {
    if state.snapshot.phase == .completed || state.isCompletedCelebration {
      return LinearGradient(
        colors: [
          Color(red: 0.16, green: 0.85, blue: 0.58),
          Color(red: 0.22, green: 0.74, blue: 0.97),
        ],
        startPoint: .leading,
        endPoint: .trailing
      )
    }
    if state.snapshot.phase == .error || state.snapshot.phase == .rollback {
      return LinearGradient(
        colors: [
          Color(red: 0.98, green: 0.45, blue: 0.40),
          Color(red: 0.95, green: 0.62, blue: 0.24),
        ],
        startPoint: .leading,
        endPoint: .trailing
      )
    }
    return LinearGradient(
      colors: [
        Color(red: 0.22, green: 0.74, blue: 0.97),
        Color(red: 0.39, green: 0.40, blue: 0.95),
        Color(red: 0.20, green: 0.83, blue: 0.60),
      ],
      startPoint: .leading,
      endPoint: .trailing
    )
  }

  private var formattedProgressSize: String {
    return "\(Self.formatMegabytes(state.snapshot.downloadedBytes)) / \(Self.formatMegabytes(state.snapshot.totalBytes))"
  }

  private var formattedSpeed: String {
    let mbPerSec = max(0.0, state.snapshot.speedBytesPerSec) / 1_048_576.0
    return String(format: "%.2f MB/s", mbPerSec)
  }

  private var formattedPercent: String {
    let clamped = min(100.0, max(0.0, state.snapshot.percent))
    return "\(Int(clamped.rounded()))%"
  }

  private static func formatMegabytes(_ bytes: Int64) -> String {
    let mb = max(0.0, Double(bytes)) / 1_048_576.0
    return String(format: "%.2f MB", mb)
  }

  private var canShowSettingsButton: Bool {
    switch state.snapshot.phase {
    case .idle, .checking, .error, .rollback:
      return true
    case .downloading, .verifying, .completed, .applying:
      return state.isSettingsExpanded
    }
  }

  public var body: some View {
    ZStack {
      Color.black.opacity(0.36)
        .ignoresSafeArea()
        .onTapGesture {
          if state.snapshot.phase == .idle || state.snapshot.phase == .error {
            state.onDismiss?()
          }
        }

      VStack(alignment: .leading, spacing: 18) {
        headerRow
        if state.snapshot.phase == .completed || state.isCompletedCelebration {
          completionBanner
        } else {
          progressSection
        }

        if let errorMessage = state.snapshot.errorMessage, state.snapshot.phase == .error {
          errorBanner(message: errorMessage)
        }

        if state.isSettingsExpanded {
          serverSettingsSection
            .transition(.opacity.combined(with: .move(edge: .top)))
        }
      }
      .padding(22)
      .frame(maxWidth: 380)
      .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 28, style: .continuous)
          .strokeBorder(
            LinearGradient(
              colors: [
                Color.white.opacity(0.55),
                Color.white.opacity(0.14),
                Color(red: 0.22, green: 0.74, blue: 0.97).opacity(0.38),
              ],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            ),
            lineWidth: 1.2
          )
      )
      .shadow(color: Color.black.opacity(0.28), radius: 28, x: 0, y: 16)
      .padding(.horizontal, 20)
    }
    .opacity(state.opacity)
    .onAppear {
      withAnimation(.easeInOut(duration: 1.2).repeatForever(autoreverses: true)) {
        pulseGlow = true
      }
    }
  }

  private var headerRow: some View {
    HStack(spacing: 12) {
      ZStack {
        Circle()
          .fill(accentGradient)
          .opacity(0.24)
          .frame(width: 44, height: 44)
        Image(systemName: headerIconName)
          .font(.system(size: 19, weight: .semibold))
          .foregroundStyle(accentGradient)
          .scaleEffect(state.isCompletedCelebration ? 1.15 : 1.0)
          .animation(.spring(response: 0.42, dampingFraction: 0.62), value: state.isCompletedCelebration)
      }

      VStack(alignment: .leading, spacing: 3) {
        Text("KartPilot Canlı Yama")
          .font(.system(size: 17, weight: .bold, design: .rounded))
          .foregroundColor(.primary)

        HStack(spacing: 6) {
          if let version = state.snapshot.version, !version.isEmpty {
            Text("v\(version)")
              .font(.system(size: 12, weight: .semibold, design: .monospaced))
              .padding(.horizontal, 8)
              .padding(.vertical, 2)
              .background(Color.primary.opacity(0.09), in: Capsule())
          }
          Text(state.snapshot.statusText)
            .font(.system(size: 12, weight: .medium))
            .foregroundColor(.secondary)
            .lineLimit(1)
        }
      }

      Spacer(minLength: 8)

      if canShowSettingsButton {
        Button {
          withAnimation(.spring(response: 0.32, dampingFraction: 0.8)) {
            state.isSettingsExpanded.toggle()
          }
        } label: {
          Image(systemName: state.isSettingsExpanded ? "xmark.circle.fill" : "gearshape.fill")
            .font(.system(size: 18, weight: .semibold))
            .foregroundColor(.secondary)
            .frame(width: 36, height: 36)
            .background(Color.primary.opacity(0.07), in: Circle())
        }
        .accessibilityLabel("Pi 4 Sunucu Ayarları")
      }
    }
  }

  private var headerIconName: String {
    if state.snapshot.phase == .completed || state.isCompletedCelebration {
      return "checkmark.seal.fill"
    }
    if state.snapshot.phase == .error || state.snapshot.phase == .rollback {
      return "exclamationmark.triangle.fill"
    }
    return "sparkles"
  }

  private var completionBanner: some View {
    VStack(spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 26, weight: .bold))
          .foregroundColor(Color(red: 0.16, green: 0.85, blue: 0.58))
          .scaleEffect(state.isCompletedCelebration ? 1.08 : 0.85)
          .animation(.spring(response: 0.4, dampingFraction: 0.58), value: state.isCompletedCelebration)

        Text("✨ Güncelleme Tamamlandı!")
          .font(.system(size: 18, weight: .bold, design: .rounded))
          .foregroundColor(.primary)

        Spacer()
      }

      GeometryReader { geo in
        Capsule()
          .fill(accentGradient)
          .frame(width: geo.size.width, height: 10)
          .shadow(color: Color(red: 0.16, green: 0.85, blue: 0.58).opacity(0.55), radius: 8)
      }
      .frame(height: 10)

      HStack {
        Text("100%")
          .font(.system(size: 13, weight: .bold, design: .monospaced))
          .foregroundColor(Color(red: 0.16, green: 0.85, blue: 0.58))
        Spacer()
        Text(formattedProgressSize)
          .font(.system(size: 12, weight: .medium, design: .monospaced))
          .foregroundColor(.secondary)
      }
    }
    .padding(.vertical, 4)
  }

  private var progressSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule()
            .fill(Color.primary.opacity(0.10))
            .frame(height: 10)

          Capsule()
            .fill(accentGradient)
            .frame(width: max(progressFraction > 0 ? 12 : 0, geo.size.width * progressFraction), height: 10)
            .shadow(
              color: Color(red: 0.22, green: 0.74, blue: 0.97).opacity(pulseGlow ? 0.60 : 0.25),
              radius: pulseGlow ? 10 : 4
            )
            .animation(.easeInOut(duration: 0.16), value: state.snapshot.percent)
        }
      }
      .frame(height: 10)

      HStack(alignment: .firstTextBaseline) {
        Text(formattedPercent)
          .font(.system(size: 20, weight: .bold, design: .monospaced))
          .foregroundColor(.primary)

        Spacer()

        Text(formattedProgressSize)
          .font(.system(size: 12, weight: .semibold, design: .monospaced))
          .foregroundColor(.secondary)

        Text("•")
          .foregroundColor(.secondary)

        Text(formattedSpeed)
          .font(.system(size: 12, weight: .semibold, design: .monospaced))
          .foregroundColor(Color(red: 0.22, green: 0.74, blue: 0.97))
      }

      HStack(spacing: 8) {
        if let currentFile = state.snapshot.currentFile, !currentFile.isEmpty {
          Text(currentFile)
            .font(.system(size: 11, weight: .medium, design: .monospaced))
            .foregroundColor(.secondary)
            .lineLimit(1)
            .truncationMode(.middle)
        } else {
          Text("Pi 4 ile senkronize ediliyor...")
            .font(.system(size: 11, weight: .medium))
            .foregroundColor(.secondary)
        }

        Spacer()

        if state.snapshot.totalFiles > 0 {
          Text("\(state.snapshot.filesCompleted)/\(state.snapshot.totalFiles)")
            .font(.system(size: 11, weight: .bold, design: .monospaced))
            .foregroundColor(.secondary)
        }
      }
    }
  }

  private func errorBanner(message: String) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(message)
        .font(.system(size: 12, weight: .medium))
        .foregroundColor(Color(red: 0.98, green: 0.45, blue: 0.40))
        .fixedSize(horizontal: false, vertical: true)

      HStack(spacing: 10) {
        Button {
          state.onRetryUpdate?()
        } label: {
          Text("Tekrar Dene")
            .font(.system(size: 13, weight: .semibold))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
            .background(Color(red: 0.22, green: 0.74, blue: 0.97).opacity(0.22), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }

        Button {
          state.onDismiss?()
        } label: {
          Text("Kapat")
            .font(.system(size: 13, weight: .semibold))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 9)
            .background(Color.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
      }
      .foregroundColor(.primary)
    }
  }

  private var serverSettingsSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      Divider()

      Text("Raspberry Pi 4 Sunucu Adresi")
        .font(.system(size: 12, weight: .semibold))
        .foregroundColor(.secondary)

      TextField("http://raspberrypi.local:8420", text: $state.editableServerUrl)
        .textInputAutocapitalization(.never)
        .disableAutocorrection(true)
        .keyboardType(.URL)
        .font(.system(size: 13, weight: .medium, design: .monospaced))
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

      Text("Erişim Anahtarı (Token)")
        .font(.system(size: 12, weight: .semibold))
        .foregroundColor(.secondary)

      SecureField("KartPilot App Token", text: $state.editableAuthToken)
        .textInputAutocapitalization(.never)
        .disableAutocorrection(true)
        .font(.system(size: 13, weight: .medium, design: .monospaced))
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

      if let feedback = state.settingsFeedback, !feedback.isEmpty {
        Text(feedback)
          .font(.system(size: 11, weight: .medium))
          .foregroundColor(Color(red: 0.16, green: 0.85, blue: 0.58))
      }

      HStack(spacing: 10) {
        Button {
          state.onSaveServerConfig?(state.editableServerUrl, state.editableAuthToken)
        } label: {
          Text("Kaydet")
            .font(.system(size: 13, weight: .semibold))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .background(Color.primary.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }

        Button {
          state.onSaveServerConfig?(state.editableServerUrl, state.editableAuthToken)
          state.onRetryUpdate?()
        } label: {
          Text("Kaydet ve Güncelle")
            .font(.system(size: 13, weight: .bold))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
            .background(accentGradient, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .foregroundColor(.white)
        }
      }
      .foregroundColor(.primary)
    }
  }
}

@MainActor
public final class PatcherOverlayWindowPresenter {
  private var overlayWindow: UIWindow?
  private var hostingController: UIHostingController<PatcherOverlayView>?

  public init() {}

  public func present(state: PatcherOverlayState) {
    if overlayWindow == nil {
      guard let scene = activeWindowScene() else {
        return
      }
      let controller = UIHostingController(rootView: PatcherOverlayView(state: state))
      controller.view.backgroundColor = .clear

      let window = UIWindow(windowScene: scene)
      window.frame = scene.coordinateSpace.bounds
      window.windowLevel = .alert + 1
      window.backgroundColor = .clear
      window.rootViewController = controller
      window.isHidden = false
      window.makeKeyAndVisible()

      self.hostingController = controller
      self.overlayWindow = window
    } else {
      overlayWindow?.isHidden = false
      overlayWindow?.makeKeyAndVisible()
    }

    state.isPresented = true
    withAnimation(.easeOut(duration: 0.22)) {
      state.opacity = 1.0
    }
  }

  public func completeAndHoldThenReload(
    state: PatcherOverlayState,
    holdNanoseconds: UInt64 = 2_000_000_000,
    onTriggerReload: @MainActor () -> Void
  ) async {
    present(state: state)
    state.isCompletedCelebration = true
    try? await Task.sleep(nanoseconds: holdNanoseconds)
    onTriggerReload()
    await dismissAnimated(state: state)
  }

  public func dismissAnimated(state: PatcherOverlayState) async {
    withAnimation(.easeOut(duration: 0.32)) {
      state.opacity = 0.0
    }
    try? await Task.sleep(nanoseconds: 340_000_000)
    state.isPresented = false
    state.isCompletedCelebration = false
    overlayWindow?.isHidden = true
    overlayWindow?.rootViewController = nil
    overlayWindow = nil
    hostingController = nil
  }

  private func activeWindowScene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    if let foregroundActive = scenes.first(where: { $0.activationState == .foregroundActive }) {
      return foregroundActive
    }
    if let foregroundInactive = scenes.first(where: { $0.activationState == .foregroundInactive }) {
      return foregroundInactive
    }
    return scenes.first
  }
}
