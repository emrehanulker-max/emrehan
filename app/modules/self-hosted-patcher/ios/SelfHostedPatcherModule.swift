import CryptoKit
import ExpoModulesCore
import Foundation
import React
import SwiftUI
import UIKit

@objc(SelfHostedPatcherStorage)
public final class SelfHostedPatcherStorage: NSObject {
  private static let stateLock = NSRecursiveLock()
  private static let watchdogQueue = DispatchQueue(label: "com.kartpilot.patcher.watchdog", qos: .userInitiated)
  private static var watchdogWorkItem: DispatchWorkItem?
  private static var didRegisterLifecycleObserver = false
  private static var didBecomeActiveObserver: NSObjectProtocol?

  private static let serverUrlDefaultsKey = "kartpilot.patcher.serverUrl"
  private static let authTokenDefaultsKey = "kartpilot.patcher.authToken"
  private static let fallbackDefaultServerUrl = "http://raspberrypi.local:8420"
  private static let isoFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  private static func nowIsoString() -> String {
    return isoFormatter.string(from: Date())
  }

  public static func defaultInfoPlistServerUrl() -> String {
    if let raw = Bundle.main.object(forInfoDictionaryKey: "KartPilotDefaultServerURL") as? String {
      let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !cleaned.isEmpty {
        return cleaned.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
      }
    }
    return fallbackDefaultServerUrl
  }

  public static func getServerConfigValues() -> PatcherServerConfig {
    let defaults = UserDefaults.standard
    let storedUrl = defaults.string(forKey: serverUrlDefaultsKey)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveUrl: String
    if let storedUrl, !storedUrl.isEmpty {
      effectiveUrl = storedUrl.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
    } else {
      effectiveUrl = defaultInfoPlistServerUrl()
    }
    let token = defaults.string(forKey: authTokenDefaultsKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return PatcherServerConfig(serverUrl: effectiveUrl, authToken: token)
  }

  public static func saveServerConfigValues(serverUrl: String, authToken: String) throws {
    let trimmedUrl = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
    guard !trimmedUrl.isEmpty,
          let parsed = URL(string: trimmedUrl),
          let scheme = parsed.scheme?.lowercased(),
          (scheme == "http" || scheme == "https"),
          parsed.host != nil else {
      throw PatcherError.invalidServerUrl(serverUrl)
    }

    let defaults = UserDefaults.standard
    defaults.set(trimmedUrl, forKey: serverUrlDefaultsKey)
    defaults.set(authToken.trimmingCharacters(in: .whitespacesAndNewlines), forKey: authTokenDefaultsKey)
    defaults.synchronize()
  }

  public static func liveBundleRootURL() throws -> URL {
    guard let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
      throw PatcherError.storageUnavailable("ApplicationSupport dizini bulunamadı")
    }
    let root = appSupport.appendingPathComponent("LiveBundle", isDirectory: true)
    try ensureDirectoryExcludedFromBackup(root)
    return root
  }

  public static func ensureDirectoryExcludedFromBackup(_ directoryURL: URL) throws {
    let fm = FileManager.default
    if !fm.fileExists(atPath: directoryURL.path) {
      try fm.createDirectory(at: directoryURL, withIntermediateDirectories: true, attributes: nil)
    }
    var targetURL = directoryURL
    var resourceValues = URLResourceValues()
    resourceValues.isExcludedFromBackup = true
    try targetURL.setResourceValues(resourceValues)
  }

  public static func cacheDirectoryURL() throws -> URL {
    let dir = try liveBundleRootURL().appendingPathComponent("cache", isDirectory: true)
    try ensureDirectoryExcludedFromBackup(dir)
    return dir
  }

  public static func partialsDirectoryURL() throws -> URL {
    let dir = try liveBundleRootURL().appendingPathComponent("partials", isDirectory: true)
    try ensureDirectoryExcludedFromBackup(dir)
    return dir
  }

  public static func releasesDirectoryURL() throws -> URL {
    let dir = try liveBundleRootURL().appendingPathComponent("releases", isDirectory: true)
    try ensureDirectoryExcludedFromBackup(dir)
    return dir
  }

  private static func activeStateURL() throws -> URL {
    return try liveBundleRootURL().appendingPathComponent("active.json", isDirectory: false)
  }

  public static func readActiveState() -> ActiveReleaseState {
    stateLock.lock()
    defer { stateLock.unlock() }

    guard let stateURL = try? activeStateURL(),
          let data = try? Data(contentsOf: stateURL) else {
      return .empty(now: nowIsoString())
    }
    let decoder = JSONDecoder()
    return (try? decoder.decode(ActiveReleaseState.self, from: data)) ?? .empty(now: nowIsoString())
  }

  public static func writeActiveState(_ state: ActiveReleaseState) throws {
    stateLock.lock()
    defer { stateLock.unlock() }

    let root = try liveBundleRootURL()
    try ensureDirectoryExcludedFromBackup(root)

    var mutableState = state
    mutableState.updatedAt = nowIsoString()

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let encoded = try encoder.encode(mutableState)

    let targetURL = try activeStateURL()
    let tempURL = root.appendingPathComponent(".active-\(UUID().uuidString).tmp", isDirectory: false)
    try encoded.write(to: tempURL, options: [.atomic])
    defer {
      try? FileManager.default.removeItem(at: tempURL)
    }

    if FileManager.default.fileExists(atPath: targetURL.path) {
      _ = try FileManager.default.replaceItemAt(targetURL, withItemAt: tempURL)
    } else {
      try FileManager.default.moveItem(at: tempURL, to: targetURL)
    }
    try ensureDirectoryExcludedFromBackup(root)
  }

  public static func releaseDirectoryKey(
    version: String,
    buildNumber: Int?,
    releaseHash: String?
  ) throws -> String {
    let safeVersion = try UpdateManifest.validateVersion(version)
    if let buildNumber,
       let releaseHash,
       UpdateManifest.isValidSha256Hex(releaseHash) {
      let candidate = "\(safeVersion)-b\(buildNumber)-\(releaseHash.prefix(8))"
      return try UpdateManifest.validateVersion(candidate)
    }
    return safeVersion
  }

  public static func bundleURL(
    forVersion version: String,
    buildNumber: Int? = nil,
    releaseHash: String? = nil,
    entryRelativePath: String
  ) -> URL? {
    guard let releasesRoot = try? releasesDirectoryURL(),
          let safeVersion = try? UpdateManifest.validateVersion(version),
          let safeRelative = try? UpdateManifest.validateRelativePath(entryRelativePath, field: "entryBundleRelativePath") else {
      return nil
    }
    var candidateKeys: [String] = []
    if let uniqueKey = try? releaseDirectoryKey(
      version: safeVersion,
      buildNumber: buildNumber,
      releaseHash: releaseHash
    ) {
      candidateKeys.append(uniqueKey)
    }
    if !candidateKeys.contains(safeVersion) {
      candidateKeys.append(safeVersion)
    }

    let releasesPrefix = releasesRoot.standardizedFileURL.path
    for key in candidateKeys {
      let releaseDir = releasesRoot.appendingPathComponent(key, isDirectory: true)
      let releasePrefix = releaseDir.standardizedFileURL.path
      guard releasePrefix.hasPrefix(releasesPrefix + "/") else {
        continue
      }
      let candidate = releaseDir.appendingPathComponent(safeRelative, isDirectory: false).standardizedFileURL
      guard candidate.path.hasPrefix(releasePrefix + "/") else {
        continue
      }
      if FileManager.default.fileExists(atPath: candidate.path) {
        return candidate
      }
    }
    return nil
  }

  public static func stageAndActivateRelease(
    manifest: UpdateManifest,
    iosManifest: IosPlatformManifest
  ) throws -> URL {
    stateLock.lock()
    defer { stateLock.unlock() }

    let root = try liveBundleRootURL()
    let cacheDir = try cacheDirectoryURL()
    let releasesDir = try releasesDirectoryURL()
    try ensureDirectoryExcludedFromBackup(root)

    let stagingDir = releasesDir.appendingPathComponent(".staging-\(UUID().uuidString)", isDirectory: true)
    let fm = FileManager.default
    try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true, attributes: nil)
    defer {
      try? fm.removeItem(at: stagingDir)
    }

    let standardizedStagingPath = stagingDir.standardizedFileURL.path
    for entry in iosManifest.files {
      let safeRelative = try UpdateManifest.validateRelativePath(entry.path, field: "files[].path")
      let cachedBlobURL = cacheDir.appendingPathComponent(entry.sha256, isDirectory: false)
      guard fm.fileExists(atPath: cachedBlobURL.path) else {
        throw PatcherError.storageUnavailable("Önbellek dosyası bulunamadı: \(entry.path)")
      }

      let destURL = stagingDir.appendingPathComponent(safeRelative, isDirectory: false).standardizedFileURL
      guard destURL.path.hasPrefix(standardizedStagingPath + "/") else {
        throw PatcherError.invalidManifest("Geçersiz hedef dosya yolu: \(entry.path)")
      }
      try fm.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: nil)
      try fm.copyItem(at: cachedBlobURL, to: destURL)
    }

    let stagedEntryURL = stagingDir.appendingPathComponent(iosManifest.entryBundle, isDirectory: false)
    guard fm.fileExists(atPath: stagedEntryURL.path) else {
      throw PatcherError.invalidManifest("Giriş JS paketi oluşturulamadı: \(iosManifest.entryBundle)")
    }

    let safeVersion = try UpdateManifest.validateVersion(manifest.version)
    let releaseKey = try releaseDirectoryKey(
      version: safeVersion,
      buildNumber: manifest.buildNumber,
      releaseHash: manifest.releaseHash
    )
    let targetReleaseDir = releasesDir.appendingPathComponent(releaseKey, isDirectory: true)
    guard targetReleaseDir.standardizedFileURL.path.hasPrefix(releasesDir.standardizedFileURL.path + "/") else {
      throw PatcherError.invalidManifest("Geçersiz sürüm dizini: \(releaseKey)")
    }
    if fm.fileExists(atPath: targetReleaseDir.path) {
      _ = try fm.replaceItemAt(targetReleaseDir, withItemAt: stagingDir)
    } else {
      try fm.moveItem(at: stagingDir, to: targetReleaseDir)
    }

    try ensureDirectoryExcludedFromBackup(root)

    let previousState = readActiveState()
    var nextState = previousState
    if let existingVersion = previousState.currentVersion {
      let isDifferentRelease =
        existingVersion != safeVersion ||
        previousState.buildNumber != manifest.buildNumber ||
        previousState.releaseHash != manifest.releaseHash
      if isDifferentRelease {
        nextState.previousVersion = existingVersion
        nextState.previousBuildNumber = previousState.buildNumber
        nextState.previousReleaseHash = previousState.releaseHash
        nextState.previousEntryBundleRelativePath = previousState.entryBundleRelativePath
      }
    }
    nextState.currentVersion = safeVersion
    nextState.buildNumber = manifest.buildNumber
    nextState.releaseHash = manifest.releaseHash
    nextState.entryBundleRelativePath = iosManifest.entryBundle
    nextState.rolledBackFrom = nil
    nextState.rolledBackReleaseHash = nil
    nextState.pendingBoot = PendingBootState(
      version: safeVersion,
      buildNumber: manifest.buildNumber,
      releaseHash: manifest.releaseHash,
      attempts: 0,
      startedAt: nowIsoString()
    )

    try writeActiveState(nextState)

    guard let activatedURL = bundleURL(
      forVersion: safeVersion,
      buildNumber: manifest.buildNumber,
      releaseHash: manifest.releaseHash,
      entryRelativePath: iosManifest.entryBundle
    ) else {
      throw PatcherError.storageUnavailable("Etkin paket dosyası doğrulanamadı")
    }
    return activatedURL
  }

  /// Called on every `AppDelegate.bundleURL()` invocation to enforce 2-strike 5s Boot Watchdog rollback.
  @objc
  public static func resolveActiveBundleURL() -> URL? {
    stateLock.lock()
    defer { stateLock.unlock() }

    _ = try? liveBundleRootURL()
    var state = readActiveState()

    if var pending = state.pendingBoot {
      pending.attempts += 1
      if pending.attempts >= 2 {
        // 2 consecutive boots failed to confirm health -> roll back before executing broken JS.
        state = applyRollbackMutation(
          to: state,
          badVersion: pending.version,
          badReleaseHash: pending.releaseHash
        )
        try? writeActiveState(state)
        cancelWatchdogTimerLocked()
      } else {
        state.pendingBoot = pending
        try? writeActiveState(state)
        armBootWatchdogLocked(expectedVersion: pending.version, expectedReleaseHash: pending.releaseHash)
      }
    }

    if let version = state.currentVersion,
       let relativePath = state.entryBundleRelativePath,
       let liveURL = bundleURL(
         forVersion: version,
         buildNumber: state.buildNumber,
         releaseHash: state.releaseHash,
         entryRelativePath: relativePath
       ) {
      RCTReloadCommandSetBundleURL(liveURL)
      return liveURL
    }

    if let fallbackVersion = state.previousVersion,
       let fallbackRelativePath = state.previousEntryBundleRelativePath,
       let fallbackURL = bundleURL(
         forVersion: fallbackVersion,
         buildNumber: state.previousBuildNumber,
         releaseHash: state.previousReleaseHash,
         entryRelativePath: fallbackRelativePath
       ) {
      state = applyRollbackMutation(
        to: state,
        badVersion: state.currentVersion,
        badReleaseHash: state.releaseHash
      )
      try? writeActiveState(state)
      RCTReloadCommandSetBundleURL(fallbackURL)
      return fallbackURL
    }

    return nil
  }

  @objc
  @discardableResult
  public static func markBundleHealthy() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }

    cancelWatchdogTimerLocked()
    var state = readActiveState()
    if state.pendingBoot != nil {
      state.pendingBoot = nil
      try? writeActiveState(state)
    } else {
      _ = try? liveBundleRootURL()
    }
    return true
  }

  @objc
  @discardableResult
  public static func rollbackToPrevious() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }

    cancelWatchdogTimerLocked()
    let current = readActiveState()
    guard let badVersion = current.currentVersion else {
      return false
    }

    let reverted = applyRollbackMutation(
      to: current,
      badVersion: badVersion,
      badReleaseHash: current.releaseHash
    )
    do {
      try writeActiveState(reverted)
    } catch {
      return false
    }

    let nextBundleURL: URL?
    if let prevVersion = reverted.currentVersion,
       let prevEntry = reverted.entryBundleRelativePath {
      nextBundleURL = bundleURL(
        forVersion: prevVersion,
        buildNumber: reverted.buildNumber,
        releaseHash: reverted.releaseHash,
        entryRelativePath: prevEntry
      )
    } else {
      nextBundleURL = Bundle.main.url(forResource: "main", withExtension: "jsbundle")
    }

    DispatchQueue.main.async {
      if let nextBundleURL {
        RCTReloadCommandSetBundleURL(nextBundleURL)
      }
      RCTTriggerReloadCommandListeners("SelfHostedWatchdogRollback")
    }
    return true
  }

  @objc
  public static func registerDidBecomeActiveObserver() {
    stateLock.lock()
    defer { stateLock.unlock() }

    if didRegisterLifecycleObserver {
      return
    }
    didRegisterLifecycleObserver = true
    didBecomeActiveObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { _ in
      Task { @MainActor in
        SelfHostedPatcherCoordinator.shared.handleAppDidBecomeActive()
      }
    }
  }

  private static func applyRollbackMutation(
    to state: ActiveReleaseState,
    badVersion: String?,
    badReleaseHash: String?
  ) -> ActiveReleaseState {
    var next = state
    next.rolledBackFrom = badVersion
    next.rolledBackReleaseHash = badReleaseHash
    next.currentVersion = state.previousVersion
    next.buildNumber = state.previousBuildNumber
    next.releaseHash = state.previousReleaseHash
    next.entryBundleRelativePath = state.previousEntryBundleRelativePath
    next.previousVersion = nil
    next.previousBuildNumber = nil
    next.previousReleaseHash = nil
    next.previousEntryBundleRelativePath = nil
    next.pendingBoot = nil
    return next
  }

  private static func cancelWatchdogTimerLocked() {
    watchdogWorkItem?.cancel()
    watchdogWorkItem = nil
  }

  private static func armBootWatchdogLocked(expectedVersion: String, expectedReleaseHash: String) {
    cancelWatchdogTimerLocked()
    let item = DispatchWorkItem {
      stateLock.lock()
      let current = readActiveState()
      let stillPendingSameRelease =
        current.pendingBoot?.version == expectedVersion &&
        current.pendingBoot?.releaseHash == expectedReleaseHash
      stateLock.unlock()

      guard stillPendingSameRelease else {
        return
      }
      // Boot did not confirm health within 5.0 seconds: reload once so resolveActiveBundleURL() triggers strike #2 rollback.
      DispatchQueue.main.async {
        RCTTriggerReloadCommandListeners("SelfHostedWatchdogTimeout")
      }
    }
    watchdogWorkItem = item
    watchdogQueue.asyncAfter(deadline: .now() + 5.0, execute: item)
  }
}

private final class RangeTransferAttempt: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private let url: URL
  private let authToken: String
  private let partialURL: URL
  private let onChunkProgress: @Sendable (Int64, Double) -> Void

  private var session: URLSession?
  private var continuation: CheckedContinuation<Void, Error>?
  private var fileHandle: FileHandle?
  private var currentOffset: Int64 = 0
  private var sessionTransferredBytes: Int64 = 0
  private var startTimestamp: CFAbsoluteTime = 0
  private var lastProgressEmitTime: CFAbsoluteTime = 0
  private var emaSpeedBytesPerSec: Double = 0
  private var needsRestartFromZero: Bool = false
  private var completed = false

  init(
    url: URL,
    authToken: String,
    partialURL: URL,
    onChunkProgress: @escaping @Sendable (Int64, Double) -> Void
  ) {
    self.url = url
    self.authToken = authToken
    self.partialURL = partialURL
    self.onChunkProgress = onChunkProgress
  }

  func performTransfer(rangeStart: Int64) async throws {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.timeoutIntervalForRequest = 30
    config.timeoutIntervalForResource = 300

    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 30)
    request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
    if !authToken.isEmpty {
      request.setValue(authToken, forHTTPHeaderField: "X-Auth-Token")
      request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
    }
    if rangeStart > 0 {
      request.setValue("bytes=\(rangeStart)-", forHTTPHeaderField: "Range")
    }

    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
      lock.lock()
      self.continuation = cont
      self.currentOffset = rangeStart
      self.sessionTransferredBytes = 0
      self.startTimestamp = CFAbsoluteTimeGetCurrent()
      self.lastProgressEmitTime = 0
      self.emaSpeedBytesPerSec = 0
      self.needsRestartFromZero = false
      self.completed = false
      let createdSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
      self.session = createdSession
      let task = createdSession.dataTask(with: request)
      lock.unlock()
      task.resume()
    }
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    lock.lock()
    let isActiveSession = (session === self.session) && !completed
    lock.unlock()
    guard isActiveSession else {
      completionHandler(.cancel)
      return
    }

    guard let http = response as? HTTPURLResponse else {
      finish(with: .failure(PatcherError.httpError(0, "Geçersiz HTTP yanıtı")), fromSession: session)
      completionHandler(.cancel)
      return
    }

    let statusCode = http.statusCode
    if statusCode == 416 {
      lock.lock()
      if session === self.session {
        needsRestartFromZero = true
      }
      lock.unlock()
      finish(with: .failure(StreamRangeDownloader.PatcherTransferRetry.restartFromZero), fromSession: session)
      completionHandler(.cancel)
      return
    }
    if statusCode == 401 || statusCode == 403 {
      finish(with: .failure(PatcherError.unauthorized), fromSession: session)
      completionHandler(.cancel)
      return
    }
    guard statusCode == 200 || statusCode == 206 else {
      finish(with: .failure(PatcherError.httpError(statusCode, "Paket indirilemedi")), fromSession: session)
      completionHandler(.cancel)
      return
    }

    let fm = FileManager.default
    var openError: Error?
    lock.lock()
    if session === self.session && !completed {
      do {
        if statusCode == 206 && fm.fileExists(atPath: partialURL.path) {
          let handle = try FileHandle(forUpdating: partialURL)
          let endOffset = try handle.seekToEnd()
          self.currentOffset = Int64(endOffset)
          self.fileHandle = handle
        } else {
          if fm.fileExists(atPath: partialURL.path) {
            try fm.removeItem(at: partialURL)
          }
          fm.createFile(atPath: partialURL.path, contents: nil, attributes: nil)
          let handle = try FileHandle(forWritingTo: partialURL)
          self.currentOffset = 0
          self.fileHandle = handle
        }
      } catch {
        openError = error
      }
    } else {
      lock.unlock()
      completionHandler(.cancel)
      return
    }
    lock.unlock()

    if let openError {
      finish(with: .failure(PatcherError.storageUnavailable(openError.localizedDescription)), fromSession: session)
      completionHandler(.cancel)
      return
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    lock.lock()
    guard session === self.session, !completed, let handle = fileHandle else {
      lock.unlock()
      return
    }
    do {
      try handle.write(contentsOf: data)
    } catch {
      lock.unlock()
      dataTask.cancel()
      finish(with: .failure(PatcherError.storageUnavailable(error.localizedDescription)), fromSession: session)
      return
    }

    currentOffset += Int64(data.count)
    sessionTransferredBytes += Int64(data.count)
    let now = CFAbsoluteTimeGetCurrent()
    let elapsed = max(0.05, now - startTimestamp)
    let dt = max(0.01, now - (lastProgressEmitTime == 0 ? startTimestamp : lastProgressEmitTime))
    let instantSpeed = Double(data.count) / dt
    let avgSpeed = Double(sessionTransferredBytes) / elapsed
    if emaSpeedBytesPerSec == 0 {
      emaSpeedBytesPerSec = avgSpeed
    } else {
      emaSpeedBytesPerSec = (0.35 * instantSpeed) + (0.65 * emaSpeedBytesPerSec)
    }

    let shouldEmit = lastProgressEmitTime == 0 || (now - lastProgressEmitTime) >= 0.08
    if shouldEmit {
      lastProgressEmitTime = now
      let offsetSnapshot = currentOffset
      let speedSnapshot = emaSpeedBytesPerSec
      lock.unlock()
      onChunkProgress(offsetSnapshot, speedSnapshot)
    } else {
      lock.unlock()
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    guard session === self.session, !completed else {
      lock.unlock()
      return
    }
    if let error {
      let restarting = needsRestartFromZero
      lock.unlock()
      if restarting {
        finish(with: .failure(StreamRangeDownloader.PatcherTransferRetry.restartFromZero), fromSession: session)
      } else {
        finish(with: .failure(error), fromSession: session)
      }
      return
    }
    let finalOffset = currentOffset
    let finalSpeed = emaSpeedBytesPerSec
    lock.unlock()
    onChunkProgress(finalOffset, finalSpeed)
    finish(with: .success(()), fromSession: session)
  }

  private func finish(with result: Result<Void, Error>, fromSession callingSession: URLSession) {
    lock.lock()
    guard callingSession === self.session, !completed else {
      lock.unlock()
      return
    }
    completed = true
    try? fileHandle?.close()
    fileHandle = nil
    let cont = continuation
    continuation = nil
    let activeSession = session
    session = nil
    lock.unlock()

    activeSession?.finishTasksAndInvalidate()
    cont?.resume(with: result)
  }
}

private final class StreamRangeDownloader: @unchecked Sendable {
  fileprivate enum PatcherTransferRetry: Error {
    case restartFromZero
  }

  private let url: URL
  private let authToken: String
  private let partialURL: URL
  private let expectedSha256: String
  private let expectedSize: Int64
  private let onChunkProgress: @Sendable (Int64, Double) -> Void

  init(
    url: URL,
    authToken: String,
    partialURL: URL,
    expectedSha256: String,
    expectedSize: Int64,
    onChunkProgress: @escaping @Sendable (Int64, Double) -> Void
  ) {
    self.url = url
    self.authToken = authToken
    self.partialURL = partialURL
    self.expectedSha256 = expectedSha256.lowercased()
    self.expectedSize = expectedSize
    self.onChunkProgress = onChunkProgress
  }

  func downloadAndVerify(into cachedBlobURL: URL) async throws {
    let fm = FileManager.default
    var existingSize = Self.fileSizeIfExists(partialURL)

    if existingSize > expectedSize {
      try? fm.removeItem(at: partialURL)
      existingSize = 0
    } else if existingSize == expectedSize && expectedSize >= 0 && fm.fileExists(atPath: partialURL.path) {
      if (try? Self.verifyFileSha256(at: partialURL, expectedSha256: expectedSha256, expectedSize: expectedSize)) == true {
        try Self.promoteVerifiedPartial(partialURL, to: cachedBlobURL)
        onChunkProgress(expectedSize, 0)
        return
      }
      try? fm.removeItem(at: partialURL)
      existingSize = 0
    }

    do {
      let initialAttempt = RangeTransferAttempt(
        url: url,
        authToken: authToken,
        partialURL: partialURL,
        onChunkProgress: onChunkProgress
      )
      try await initialAttempt.performTransfer(rangeStart: existingSize)
    } catch PatcherTransferRetry.restartFromZero {
      try? fm.removeItem(at: partialURL)
      let restartAttempt = RangeTransferAttempt(
        url: url,
        authToken: authToken,
        partialURL: partialURL,
        onChunkProgress: onChunkProgress
      )
      try await restartAttempt.performTransfer(rangeStart: 0)
    }

    do {
      try Self.verifyFileSha256(at: partialURL, expectedSha256: expectedSha256, expectedSize: expectedSize)
    } catch {
      try? fm.removeItem(at: partialURL)
      throw error
    }

    try Self.promoteVerifiedPartial(partialURL, to: cachedBlobURL)
  }

  static func fileSizeIfExists(_ url: URL) -> Int64 {
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
          let sizeNumber = attrs[.size] as? NSNumber else {
      return 0
    }
    return sizeNumber.int64Value
  }

  @discardableResult
  static func verifyFileSha256(at fileURL: URL, expectedSha256: String, expectedSize: Int64) throws -> Bool {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer {
      try? handle.close()
    }
    var hasher = SHA256()
    var actualSize: Int64 = 0
    while true {
      let chunk = try handle.read(upToCount: 65_536) ?? Data()
      if chunk.isEmpty {
        break
      }
      hasher.update(data: chunk)
      actualSize += Int64(chunk.count)
    }
    guard actualSize == expectedSize else {
      throw PatcherError.sizeMismatch(file: fileURL.lastPathComponent, expected: expectedSize, actual: actualSize)
    }
    let actualHex = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    guard actualHex == expectedSha256.lowercased() else {
      throw PatcherError.checksumMismatch(file: fileURL.lastPathComponent, expected: expectedSha256, actual: actualHex)
    }
    return true
  }

  static func promoteVerifiedPartial(_ partialURL: URL, to cachedBlobURL: URL) throws {
    let fm = FileManager.default
    if fm.fileExists(atPath: cachedBlobURL.path) {
      _ = try fm.replaceItemAt(cachedBlobURL, withItemAt: partialURL)
    } else {
      try fm.moveItem(at: partialURL, to: cachedBlobURL)
    }
    if let root = try? SelfHostedPatcherStorage.liveBundleRootURL() {
      try? SelfHostedPatcherStorage.ensureDirectoryExcludedFromBackup(root)
    }
  }
}

@MainActor
public final class SelfHostedPatcherCoordinator {
  public static let shared = SelfHostedPatcherCoordinator()

  private weak var activeModule: SelfHostedPatcherModule?
  private let overlayState = PatcherOverlayState()
  private let overlayPresenter = PatcherOverlayWindowPresenter()
  private var isUpdating = false
  private var lastActiveCheckAt: Date = .distantPast

  private init() {
    overlayState.onSaveServerConfig = { [weak self] url, token in
      guard let self else { return }
      do {
        try SelfHostedPatcherStorage.saveServerConfigValues(serverUrl: url, authToken: token)
        self.overlayState.settingsFeedback = "Pi 4 sunucu ayarları kaydedildi."
      } catch {
        self.overlayState.settingsFeedback = error.localizedDescription
      }
    }
    overlayState.onRetryUpdate = { [weak self] in
      guard let self else { return }
      Task { @MainActor in
        _ = try? await self.checkAndApplyUpdate(force: true, interactiveOverlay: true)
      }
    }
    overlayState.onDismiss = { [weak self] in
      guard let self else { return }
      Task { @MainActor in
        await self.overlayPresenter.dismissAnimated(state: self.overlayState)
      }
    }
  }

  public func attach(module: SelfHostedPatcherModule) {
    self.activeModule = module
  }

  public func detach(module: SelfHostedPatcherModule) {
    if self.activeModule === module {
      self.activeModule = nil
    }
  }

  public func openServerConfigOverlay() {
    let cfg = SelfHostedPatcherStorage.getServerConfigValues()
    let active = SelfHostedPatcherStorage.readActiveState()
    overlayState.editableServerUrl = cfg.serverUrl
    overlayState.editableAuthToken = cfg.authToken
    overlayState.settingsFeedback = nil
    overlayState.isSettingsExpanded = true
    overlayState.isCompletedCelebration = false
    overlayState.snapshot = PatcherProgressSnapshot(
      phase: .idle,
      version: active.currentVersion,
      buildNumber: active.buildNumber,
      currentFile: nil,
      filesCompleted: 0,
      totalFiles: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: 0,
      statusText: "Pi 4 bağlantı ayarları",
      errorMessage: nil
    )
    overlayPresenter.present(state: overlayState)
  }

  public func handleAppDidBecomeActive() {
    let now = Date()
    guard now.timeIntervalSince(lastActiveCheckAt) >= 2.0 else {
      return
    }
    lastActiveCheckAt = now
    guard !isUpdating else {
      return
    }
    let cfg = SelfHostedPatcherStorage.getServerConfigValues()
    guard !cfg.authToken.isEmpty else {
      return
    }
    Task { @MainActor in
      _ = try? await self.checkAndApplyUpdate(force: false, interactiveOverlay: false)
    }
  }

  public func checkAndApplyUpdate(force: Bool, interactiveOverlay: Bool) async throws -> [String: Any] {
    if isUpdating {
      throw PatcherError.updateInProgress
    }
    isUpdating = true
    defer { isUpdating = false }

    let cfg = SelfHostedPatcherStorage.getServerConfigValues()
    let active = SelfHostedPatcherStorage.readActiveState()
    overlayState.editableServerUrl = cfg.serverUrl
    overlayState.editableAuthToken = cfg.authToken
    overlayState.settingsFeedback = nil
    overlayState.isCompletedCelebration = false

    guard let baseURL = URL(string: cfg.serverUrl) else {
      let err = PatcherError.invalidServerUrl(cfg.serverUrl)
      presentErrorState(err, version: active.currentVersion, buildNumber: active.buildNumber, showOverlay: interactiveOverlay)
      throw err
    }

    if interactiveOverlay {
      emitAndRender(
        PatcherProgressSnapshot(
          phase: .checking,
          version: active.currentVersion,
          buildNumber: active.buildNumber,
          currentFile: "manifest.json",
          filesCompleted: 0,
          totalFiles: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
          statusText: "Pi 4 güncellemesi kontrol ediliyor...",
          errorMessage: nil
        ),
        showOverlay: true
      )
    }

    let manifest: UpdateManifest
    let iosManifest: IosPlatformManifest
    do {
      manifest = try await fetchManifest(baseURL: baseURL, authToken: cfg.authToken)
      iosManifest = try manifest.validatedIosPlatform()
    } catch {
      presentErrorState(error, version: active.currentVersion, buildNumber: active.buildNumber, showOverlay: interactiveOverlay)
      throw error
    }

    let isAlreadyActive =
      active.currentVersion == manifest.version &&
      active.releaseHash == manifest.releaseHash &&
      SelfHostedPatcherStorage.bundleURL(
        forVersion: manifest.version,
        buildNumber: manifest.buildNumber,
        releaseHash: manifest.releaseHash,
        entryRelativePath: iosManifest.entryBundle
      ) != nil

    let isKnownBrokenRollback: Bool
    if let rolledHash = active.rolledBackReleaseHash, !rolledHash.isEmpty {
      isKnownBrokenRollback = (manifest.releaseHash == rolledHash)
    } else if let rolledVersion = active.rolledBackFrom, !rolledVersion.isEmpty {
      isKnownBrokenRollback = (manifest.version == rolledVersion)
    } else {
      isKnownBrokenRollback = false
    }

    if !force && (isAlreadyActive || isKnownBrokenRollback) {
      let idleSnapshot = PatcherProgressSnapshot(
        phase: isKnownBrokenRollback ? .rollback : .idle,
        version: manifest.version,
        buildNumber: manifest.buildNumber,
        currentFile: nil,
        filesCompleted: isAlreadyActive ? iosManifest.files.count : 0,
        totalFiles: isAlreadyActive ? iosManifest.files.count : 0,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: isAlreadyActive ? 100 : 0,
        speedBytesPerSec: 0,
        statusText: isKnownBrokenRollback
          ? "Hatalı sürüm (v\(manifest.version)) geri alındı; yeni yama bekleniyor"
          : "Uygulama güncel",
        errorMessage: nil
      )
      emitProgress(idleSnapshot)
      if interactiveOverlay {
        await overlayPresenter.dismissAnimated(state: overlayState)
      }
      return [
        "updated": false,
        "version": manifest.version,
        "buildNumber": manifest.buildNumber,
        "downloadedFiles": 0,
        "skippedFiles": isAlreadyActive ? iosManifest.files.count : 0,
      ]
    }

    // Always display glassmorphism overlay once an actual download/update starts.
    overlayPresenter.present(state: overlayState)

    do {
      let cacheDir = try SelfHostedPatcherStorage.cacheDirectoryURL()
      let partialsDir = try SelfHostedPatcherStorage.partialsDirectoryURL()
      let totalFiles = iosManifest.files.count
      let totalBytes = iosManifest.files.reduce(Int64(0)) { $0 + $1.size }

      var cachedBytesCompleted: Int64 = 0
      var filesCompleted = 0
      var downloadedFiles = 0
      var skippedFiles = 0
      var pendingDownloads: [ManifestFileEntry] = []

      for entry in iosManifest.files {
        let cachedURL = cacheDir.appendingPathComponent(entry.sha256, isDirectory: false)
        if FileManager.default.fileExists(atPath: cachedURL.path),
           (try? StreamRangeDownloader.verifyFileSha256(at: cachedURL, expectedSha256: entry.sha256, expectedSize: entry.size)) == true {
          skippedFiles += 1
          filesCompleted += 1
          cachedBytesCompleted += entry.size
        } else {
          pendingDownloads.append(entry)
        }
      }

      for entry in pendingDownloads {
        guard let fileURL = resolveEntryURL(entry.url, relativeTo: baseURL) else {
          throw PatcherError.invalidManifest("Geçersiz dosya URL'si: \(entry.url)")
        }
        let partialURL = partialsDir.appendingPathComponent("\(entry.sha256).part", isDirectory: false)
        let cachedURL = cacheDir.appendingPathComponent(entry.sha256, isDirectory: false)
        let baseBytesBeforeFile = cachedBytesCompleted
        let completedBeforeFile = filesCompleted

        emitAndRender(
          PatcherProgressSnapshot(
            phase: .downloading,
            version: manifest.version,
            buildNumber: manifest.buildNumber,
            currentFile: entry.path,
            filesCompleted: completedBeforeFile,
            totalFiles: totalFiles,
            downloadedBytes: baseBytesBeforeFile,
            totalBytes: totalBytes,
            percent: computePercent(downloaded: baseBytesBeforeFile, total: totalBytes),
            speedBytesPerSec: 0,
            statusText: "Canlı paket indiriliyor...",
            errorMessage: nil
          ),
          showOverlay: true
        )

        let downloader = StreamRangeDownloader(
          url: fileURL,
          authToken: cfg.authToken,
          partialURL: partialURL,
          expectedSha256: entry.sha256,
          expectedSize: entry.size
        ) { [weak self] fileDownloadedBytes, speed in
          let aggregateBytes = min(totalBytes, baseBytesBeforeFile + fileDownloadedBytes)
          let pct = Self.computePercentStatic(downloaded: aggregateBytes, total: totalBytes)
          let snapshot = PatcherProgressSnapshot(
            phase: .downloading,
            version: manifest.version,
            buildNumber: manifest.buildNumber,
            currentFile: entry.path,
            filesCompleted: completedBeforeFile,
            totalFiles: totalFiles,
            downloadedBytes: aggregateBytes,
            totalBytes: totalBytes,
            percent: pct,
            speedBytesPerSec: speed,
            statusText: "Canlı paket indiriliyor...",
            errorMessage: nil
          )
          Task { @MainActor [weak self] in
            self?.emitAndRender(snapshot, showOverlay: true)
          }
        }

        try await downloader.downloadAndVerify(into: cachedURL)
        downloadedFiles += 1
        filesCompleted += 1
        cachedBytesCompleted += entry.size
      }

      emitAndRender(
        PatcherProgressSnapshot(
          phase: .verifying,
          version: manifest.version,
          buildNumber: manifest.buildNumber,
          currentFile: iosManifest.entryBundle,
          filesCompleted: totalFiles,
          totalFiles: totalFiles,
          downloadedBytes: totalBytes,
          totalBytes: totalBytes,
          percent: 100,
          speedBytesPerSec: 0,
          statusText: "SHA-256 doğrulandı, paket hazırlanıyor...",
          errorMessage: nil
        ),
        showOverlay: true
      )

      let newBundleURL = try SelfHostedPatcherStorage.stageAndActivateRelease(
        manifest: manifest,
        iosManifest: iosManifest
      )

      overlayState.isCompletedCelebration = true
      emitAndRender(
        PatcherProgressSnapshot(
          phase: .completed,
          version: manifest.version,
          buildNumber: manifest.buildNumber,
          currentFile: iosManifest.entryBundle,
          filesCompleted: totalFiles,
          totalFiles: totalFiles,
          downloadedBytes: totalBytes,
          totalBytes: totalBytes,
          percent: 100,
          speedBytesPerSec: 0,
          statusText: "✨ Güncelleme Tamamlandı!",
          errorMessage: nil
        ),
        showOverlay: true
      )

      // Hold "✨ Güncelleme Tamamlandı!" for EXACTLY 2.0 seconds, trigger live hot-swap, then fade out.
      await overlayPresenter.completeAndHoldThenReload(
        state: overlayState,
        holdNanoseconds: 2_000_000_000
      ) {
        self.emitAndRender(
          PatcherProgressSnapshot(
            phase: .applying,
            version: manifest.version,
            buildNumber: manifest.buildNumber,
            currentFile: iosManifest.entryBundle,
            filesCompleted: totalFiles,
            totalFiles: totalFiles,
            downloadedBytes: totalBytes,
            totalBytes: totalBytes,
            percent: 100,
            speedBytesPerSec: 0,
            statusText: "Yeni sürüm canlı uygulanıyor...",
            errorMessage: nil
          ),
          showOverlay: true
        )

        RCTReloadCommandSetBundleURL(newBundleURL)
        RCTTriggerReloadCommandListeners("SelfHostedHotUpdate")
      }

      return [
        "updated": true,
        "version": manifest.version,
        "buildNumber": manifest.buildNumber,
        "downloadedFiles": downloadedFiles,
        "skippedFiles": skippedFiles,
      ]
    } catch {
      presentErrorState(error, version: manifest.version, buildNumber: manifest.buildNumber, showOverlay: true)
      throw error
    }
  }

  private func fetchManifest(baseURL: URL, authToken: String) async throws -> UpdateManifest {
    let timestampMs = Int64(Date().timeIntervalSince1970 * 1000.0)
    guard var components = URLComponents(url: baseURL.appendingPathComponent("updates/manifest.json"), resolvingAgainstBaseURL: false) else {
      throw PatcherError.invalidServerUrl(baseURL.absoluteString)
    }
    components.queryItems = [URLQueryItem(name: "t", value: String(timestampMs))]
    guard let requestURL = components.url else {
      throw PatcherError.invalidServerUrl(baseURL.absoluteString)
    }

    var request = URLRequest(url: requestURL, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10)
    request.setValue("no-store, no-cache, must-revalidate", forHTTPHeaderField: "Cache-Control")
    request.setValue("no-cache", forHTTPHeaderField: "Pragma")
    if !authToken.isEmpty {
      request.setValue(authToken, forHTTPHeaderField: "X-Auth-Token")
      request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
    }

    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    let session = URLSession(configuration: config)
    defer {
      session.finishTasksAndInvalidate()
    }

    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw PatcherError.httpError(0, "Geçersiz HTTP yanıtı")
    }
    if http.statusCode == 401 || http.statusCode == 403 {
      throw PatcherError.unauthorized
    }
    if http.statusCode == 404 {
      throw PatcherError.manifestUnavailable
    }
    guard (200..<300).contains(http.statusCode) else {
      let body = String(data: data, encoding: .utf8) ?? ""
      throw PatcherError.httpError(http.statusCode, body)
    }

    let decoder = JSONDecoder()
    return try decoder.decode(UpdateManifest.self, from: data)
  }

  private func resolveEntryURL(_ rawEntryUrl: String, relativeTo baseURL: URL) -> URL? {
    let trimmed = rawEntryUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
      return URL(string: trimmed)
    }
    return URL(string: trimmed, relativeTo: baseURL)?.absoluteURL
  }

  private func computePercent(downloaded: Int64, total: Int64) -> Double {
    return Self.computePercentStatic(downloaded: downloaded, total: total)
  }

  nonisolated private static func computePercentStatic(downloaded: Int64, total: Int64) -> Double {
    guard total > 0 else { return 100.0 }
    return min(100.0, max(0.0, (Double(downloaded) / Double(total)) * 100.0))
  }

  private func emitAndRender(_ snapshot: PatcherProgressSnapshot, showOverlay: Bool) {
    overlayState.snapshot = snapshot
    if showOverlay && !overlayState.isPresented {
      overlayPresenter.present(state: overlayState)
    }
    emitProgress(snapshot)
  }

  private func emitProgress(_ snapshot: PatcherProgressSnapshot) {
    activeModule?.sendEvent("onPatcherProgress", snapshot.toDictionary())
  }

  private func presentErrorState(
    _ error: Error,
    version: String?,
    buildNumber: Int?,
    showOverlay: Bool
  ) {
    let snapshot = PatcherProgressSnapshot(
      phase: .error,
      version: version,
      buildNumber: buildNumber,
      currentFile: overlayState.snapshot.currentFile,
      filesCompleted: overlayState.snapshot.filesCompleted,
      totalFiles: overlayState.snapshot.totalFiles,
      downloadedBytes: overlayState.snapshot.downloadedBytes,
      totalBytes: overlayState.snapshot.totalBytes,
      percent: overlayState.snapshot.percent,
      speedBytesPerSec: 0,
      statusText: "Güncelleme hatası",
      errorMessage: error.localizedDescription
    )
    overlayState.isCompletedCelebration = false
    emitAndRender(snapshot, showOverlay: showOverlay)
  }
}

public final class SelfHostedPatcherModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SelfHostedPatcher")

    Events("onPatcherProgress")

    OnCreate {
      _ = try? SelfHostedPatcherStorage.liveBundleRootURL()
      SelfHostedPatcherStorage.registerDidBecomeActiveObserver()
      Task { @MainActor [weak self] in
        guard let self else { return }
        SelfHostedPatcherCoordinator.shared.attach(module: self)
      }
    }

    OnDestroy {
      Task { @MainActor [weak self] in
        guard let self else { return }
        SelfHostedPatcherCoordinator.shared.detach(module: self)
      }
    }

    Function("getServerConfig") { () -> [String: Any] in
      let config = SelfHostedPatcherStorage.getServerConfigValues()
      let active = SelfHostedPatcherStorage.readActiveState()
      let storagePath = (try? SelfHostedPatcherStorage.liveBundleRootURL().path) ?? ""
      return [
        "serverUrl": config.serverUrl,
        "authToken": config.authToken,
        "currentVersion": active.currentVersion ?? NSNull(),
        "buildNumber": active.buildNumber ?? NSNull(),
        "releaseHash": active.releaseHash ?? NSNull(),
        "rolledBackFrom": active.rolledBackFrom ?? NSNull(),
        "rolledBackReleaseHash": active.rolledBackReleaseHash ?? NSNull(),
        "storagePath": storagePath,
      ]
    }

    Function("setServerConfig") { (serverUrl: String, authToken: String) throws -> Bool in
      try SelfHostedPatcherStorage.saveServerConfigValues(serverUrl: serverUrl, authToken: authToken)
      return true
    }

    AsyncFunction("checkAndApplyUpdate") { (force: Bool?) async throws -> [String: Any] in
      let shouldForce = force ?? false
      return try await SelfHostedPatcherCoordinator.shared.checkAndApplyUpdate(
        force: shouldForce,
        interactiveOverlay: shouldForce
      )
    }

    Function("markBundleHealthy") { () -> Bool in
      return SelfHostedPatcherStorage.markBundleHealthy()
    }

    AsyncFunction("rollbackToPrevious") { () -> Bool in
      return SelfHostedPatcherStorage.rollbackToPrevious()
    }

    Function("openServerConfigOverlay") { () -> Void in
      _ = Task { @MainActor in
        SelfHostedPatcherCoordinator.shared.openServerConfigOverlay()
      }
    }
  }
}
