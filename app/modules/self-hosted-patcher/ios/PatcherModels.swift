import Combine
import Foundation

public enum PatcherPhase: String, Codable, Sendable {
  case idle
  case checking
  case downloading
  case verifying
  case completed
  case applying
  case rollback
  case error
}

/// Mirrors `PatcherProgressSnapshot` in `app/src/domain/types.ts` 1:1.
public struct PatcherProgressSnapshot: Codable, Sendable, Equatable {
  public var phase: PatcherPhase
  public var version: String?
  public var buildNumber: Int?
  public var currentFile: String?
  public var filesCompleted: Int
  public var totalFiles: Int
  public var downloadedBytes: Int64
  public var totalBytes: Int64
  public var percent: Double
  public var speedBytesPerSec: Double
  public var statusText: String
  public var errorMessage: String?

  public init(
    phase: PatcherPhase,
    version: String?,
    buildNumber: Int?,
    currentFile: String?,
    filesCompleted: Int,
    totalFiles: Int,
    downloadedBytes: Int64,
    totalBytes: Int64,
    percent: Double,
    speedBytesPerSec: Double,
    statusText: String,
    errorMessage: String? = nil
  ) {
    self.phase = phase
    self.version = version
    self.buildNumber = buildNumber
    self.currentFile = currentFile
    self.filesCompleted = filesCompleted
    self.totalFiles = totalFiles
    self.downloadedBytes = downloadedBytes
    self.totalBytes = totalBytes
    self.percent = percent
    self.speedBytesPerSec = speedBytesPerSec
    self.statusText = statusText
    self.errorMessage = errorMessage
  }

  public static let idle = PatcherProgressSnapshot(
    phase: .idle,
    version: nil,
    buildNumber: nil,
    currentFile: nil,
    filesCompleted: 0,
    totalFiles: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBytesPerSec: 0,
    statusText: "Güncelleme kontrolüne hazır",
    errorMessage: nil
  )

  public func toDictionary() -> [String: Any] {
    return [
      "phase": phase.rawValue,
      "version": version ?? NSNull(),
      "buildNumber": buildNumber ?? NSNull(),
      "currentFile": currentFile ?? NSNull(),
      "filesCompleted": filesCompleted,
      "totalFiles": totalFiles,
      "downloadedBytes": downloadedBytes,
      "totalBytes": totalBytes,
      "percent": percent,
      "speedBytesPerSec": speedBytesPerSec,
      "statusText": statusText,
      "errorMessage": errorMessage ?? NSNull(),
    ]
  }
}

public struct ManifestFileEntry: Codable, Sendable, Equatable {
  public let path: String
  public let url: String
  public let sha256: String
  public let size: Int64
  public let mimeType: String
}

public struct IosPlatformManifest: Codable, Sendable, Equatable {
  public let entryBundle: String
  public let files: [ManifestFileEntry]
}

public struct ManifestPlatforms: Codable, Sendable, Equatable {
  public let ios: IosPlatformManifest?

  private struct DynamicCodingKey: CodingKey {
    var stringValue: String
    var intValue: Int? { nil }

    init?(stringValue: String) {
      self.stringValue = stringValue
    }

    init?(intValue: Int) {
      return nil
    }
  }

  public init(ios: IosPlatformManifest?) {
    self.ios = ios
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: DynamicCodingKey.self)
    for key in container.allKeys {
      if key.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "android" {
        throw PatcherError.forbiddenArtifact("android")
      }
    }
    if let iosKey = DynamicCodingKey(stringValue: "ios"), container.contains(iosKey) {
      self.ios = try container.decode(IosPlatformManifest.self, forKey: iosKey)
    } else {
      self.ios = nil
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: DynamicCodingKey.self)
    if let ios, let iosKey = DynamicCodingKey(stringValue: "ios") {
      try container.encode(ios, forKey: iosKey)
    }
  }
}

public struct UpdateManifest: Codable, Sendable, Equatable {
  public let schemaVersion: Int
  public let version: String
  public let buildNumber: Int
  public let releasedAt: String
  public let releaseHash: String
  public let minNativeShellVersion: String
  public let releaseNotes: String
  public let platforms: ManifestPlatforms

  public func validatedIosPlatform() throws -> IosPlatformManifest {
    guard schemaVersion == 1 else {
      throw PatcherError.invalidManifest("Desteklenmeyen manifest sürümü: \(schemaVersion)")
    }
    _ = try Self.validateVersion(version)
    guard Self.isValidSha256Hex(releaseHash) else {
      throw PatcherError.invalidManifest("Manifest releaseHash SHA-256 biçimi geçersiz")
    }
    guard let ios = platforms.ios else {
      throw PatcherError.invalidManifest("Manifest içinde iOS paket tanımı bulunamadı")
    }
    guard !ios.files.isEmpty else {
      throw PatcherError.invalidManifest("iOS dosya listesi boş olamaz")
    }

    let cleanEntryBundle = try Self.validateRelativePath(ios.entryBundle, field: "entryBundle")
    for entry in ios.files {
      _ = try Self.validateRelativePath(entry.path, field: "files[].path")
      let cleanUrl = entry.url.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !cleanUrl.isEmpty else {
        throw PatcherError.invalidManifest("Dosya indirme adresi boş: \(entry.path)")
      }
      if Self.containsForbiddenApkReference(cleanUrl) {
        throw PatcherError.forbiddenArtifact(".apk")
      }
      guard Self.isValidSha256Hex(entry.sha256) else {
        throw PatcherError.invalidManifest("Geçersiz dosya SHA-256 özeti: \(entry.path)")
      }
      guard entry.size >= 0 else {
        throw PatcherError.invalidManifest("Negatif dosya boyutu geçersiz: \(entry.path)")
      }
    }

    guard ios.files.contains(where: { $0.path == cleanEntryBundle }) else {
      throw PatcherError.invalidManifest("entryBundle dosya listesinde yer almıyor: \(cleanEntryBundle)")
    }

    return ios
  }

  public static func isValidSha256Hex(_ candidate: String) -> Bool {
    guard candidate.count == 64 else { return false }
    return candidate.unicodeScalars.allSatisfy { scalar in
      (scalar >= "0" && scalar <= "9") || (scalar >= "a" && scalar <= "f")
    }
  }

  public static func containsForbiddenApkReference(_ value: String) -> Bool {
    let lowered = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lowered.contains(".apk") {
      return true
    }
    if lowered == "android" || lowered.hasPrefix("android/") || lowered.contains("/android/") {
      return true
    }
    return false
  }

  public static func validateVersion(_ rawVersion: String) throws -> String {
    let cleaned = rawVersion.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else {
      throw PatcherError.invalidManifest("Manifest sürüm alanı boş olamaz")
    }
    guard !cleaned.hasPrefix("."),
          !cleaned.contains(".."),
          !cleaned.contains("/"),
          !cleaned.contains("\\"),
          !cleaned.contains("\0") else {
      throw PatcherError.invalidManifest("Geçersiz sürüm yolu karakteri: \(cleaned)")
    }
    let isSafeAscii = cleaned.unicodeScalars.allSatisfy { scalar in
      (scalar >= "A" && scalar <= "Z") ||
      (scalar >= "a" && scalar <= "z") ||
      (scalar >= "0" && scalar <= "9") ||
      scalar == "." || scalar == "_" || scalar == "+" || scalar == "-"
    }
    guard isSafeAscii else {
      throw PatcherError.invalidManifest("Sürüm adı yalnızca güvenli karakterler içerebilir: \(cleaned)")
    }
    return cleaned
  }

  public static func validateRelativePath(_ rawPath: String, field: String) throws -> String {
    let cleaned = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else {
      throw PatcherError.invalidManifest("\(field) boş olamaz")
    }
    guard !cleaned.contains("\0") else {
      throw PatcherError.invalidManifest("\(field) geçersiz null karakter içeriyor")
    }
    if cleaned.hasPrefix("/") || cleaned.hasPrefix("\\") {
      throw PatcherError.invalidManifest("\(field) göreli yol olmalıdır: \(cleaned)")
    }
    if containsForbiddenApkReference(cleaned) {
      throw PatcherError.forbiddenArtifact(".apk")
    }
    let segments = cleaned.split(whereSeparator: { $0 == "/" || $0 == "\\" })
    if segments.contains(where: { $0 == ".." }) {
      throw PatcherError.invalidManifest("\(field) '..' dizin atlaması içeremez")
    }
    return cleaned
  }
}

public struct PendingBootState: Codable, Sendable, Equatable {
  public var version: String
  public var buildNumber: Int
  public var releaseHash: String
  public var attempts: Int
  public var startedAt: String
}

public struct ActiveReleaseState: Codable, Sendable, Equatable {
  public var currentVersion: String?
  public var buildNumber: Int?
  public var releaseHash: String?
  public var entryBundleRelativePath: String?
  public var previousVersion: String?
  public var previousBuildNumber: Int?
  public var previousReleaseHash: String?
  public var previousEntryBundleRelativePath: String?
  public var rolledBackFrom: String?
  public var rolledBackReleaseHash: String?
  public var pendingBoot: PendingBootState?
  public var updatedAt: String

  public static func empty(now: String) -> ActiveReleaseState {
    return ActiveReleaseState(
      currentVersion: nil,
      buildNumber: nil,
      releaseHash: nil,
      entryBundleRelativePath: nil,
      previousVersion: nil,
      previousBuildNumber: nil,
      previousReleaseHash: nil,
      previousEntryBundleRelativePath: nil,
      rolledBackFrom: nil,
      rolledBackReleaseHash: nil,
      pendingBoot: nil,
      updatedAt: now
    )
  }
}

public struct PatcherServerConfig: Sendable, Equatable {
  public let serverUrl: String
  public let authToken: String
}

public enum PatcherError: LocalizedError, Sendable {
  case invalidServerUrl(String)
  case unauthorized
  case manifestUnavailable
  case httpError(Int, String)
  case invalidManifest(String)
  case forbiddenArtifact(String)
  case checksumMismatch(file: String, expected: String, actual: String)
  case sizeMismatch(file: String, expected: Int64, actual: Int64)
  case storageUnavailable(String)
  case updateInProgress

  public var errorDescription: String? {
    switch self {
    case .invalidServerUrl(let url):
      return "Geçersiz Raspberry Pi 4 sunucu adresi: \(url)"
    case .unauthorized:
      return "Pi 4 erişim anahtarı geçersiz veya eksik (HTTP 401)."
    case .manifestUnavailable:
      return "Sunucuda henüz yayınlanmış iOS paketi bulunamadı (HTTP 404)."
    case .httpError(let code, let detail):
      return "Sunucu hatası (HTTP \(code)): \(detail)"
    case .invalidManifest(let reason):
      return "Manifest doğrulama hatası: \(reason)"
    case .forbiddenArtifact(let artifact):
      return "İzin verilmeyen platform/paket reddedildi: \(artifact)"
    case .checksumMismatch(let file, let expected, let actual):
      return "SHA-256 doğrulama hatası (\(file)): beklenen \(expected.prefix(10)), okunan \(actual.prefix(10))"
    case .sizeMismatch(let file, let expected, let actual):
      return "Dosya boyutu uyuşmuyor (\(file)): beklenen \(expected) B, okunan \(actual) B"
    case .storageUnavailable(let detail):
      return "Kalıcı depolama hatası: \(detail)"
    case .updateInProgress:
      return "Başka bir canlı güncelleme işlemi zaten sürüyor."
    }
  }
}

@MainActor
public final class PatcherOverlayState: ObservableObject {
  @Published public var isPresented: Bool = false
  @Published public var opacity: Double = 0.0
  @Published public var snapshot: PatcherProgressSnapshot = .idle
  @Published public var isSettingsExpanded: Bool = false
  @Published public var editableServerUrl: String = ""
  @Published public var editableAuthToken: String = ""
  @Published public var settingsFeedback: String? = nil
  @Published public var isCompletedCelebration: Bool = false

  public var onSaveServerConfig: ((String, String) -> Void)?
  public var onRetryUpdate: (() -> Void)?
  public var onDismiss: (() -> Void)?

  public init() {}
}
