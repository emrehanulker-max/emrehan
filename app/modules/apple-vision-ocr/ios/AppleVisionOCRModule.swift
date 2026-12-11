import CoreGraphics
import ExpoModulesCore
import Foundation
import UIKit
import Vision

public enum AppleVisionOCRError: LocalizedError, Sendable {
  case invalidImageUri(String)
  case failedToDecodeImage(String)
  case invalidCropBounds
  case failedToCropImage
  case failedToEncodePng

  public var errorDescription: String? {
    switch self {
    case .invalidImageUri(let uri):
      return "Geçersiz yerel görsel yolu: \(uri)"
    case .failedToDecodeImage(let uri):
      return "Görsel açılamadı veya bozuk: \(uri)"
    case .invalidCropBounds:
      return "Kırpma koordinatları geçersiz"
    case .failedToCropImage:
      return "Kanıt şeridi kırpılamadı"
    case .failedToEncodePng:
      return "Kırpılan kanıt şeridi PNG olarak kodlanamadı"
    }
  }
}

public final class AppleVisionOCRModule: Module {
  private let ocrQueue = DispatchQueue(label: "com.kartpilot.applevision.ocr", qos: .userInitiated)

  public func definition() -> ModuleDefinition {
    Name("AppleVisionOCR")

    AsyncFunction("recognizeImage") { (localUri: String) async throws -> [String: Any] in
      let (cgImage, width, height) = try Self.loadUprightCGImage(from: localUri)
      return try await withCheckedThrowingContinuation { continuation in
        self.ocrQueue.async {
          do {
            let blocks = try Self.performVisionOCR(on: cgImage)
            continuation.resume(returning: [
              "blocks": blocks,
              "width": width,
              "height": height,
            ])
          } catch {
            continuation.resume(throwing: error)
          }
        }
      }
    }

    AsyncFunction("cropRegion") { (localUri: String, x: Double, y: Double, w: Double, h: Double) async throws -> String in
      let (cgImage, width, height) = try Self.loadUprightCGImage(from: localUri)
      return try await withCheckedThrowingContinuation { continuation in
        self.ocrQueue.async {
          do {
            let dataUri = try Self.cropNormalizedRegion(
              cgImage: cgImage,
              width: width,
              height: height,
              x: x,
              y: y,
              w: w,
              h: h
            )
            continuation.resume(returning: dataUri)
          } catch {
            continuation.resume(throwing: error)
          }
        }
      }
    }
  }

  private static func loadUprightCGImage(from localUri: String) throws -> (cgImage: CGImage, width: Int, height: Int) {
    let trimmed = localUri.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw AppleVisionOCRError.invalidImageUri(localUri)
    }

    let fileURL: URL
    if let parsed = URL(string: trimmed), parsed.isFileURL {
      fileURL = parsed
    } else if trimmed.hasPrefix("file://") {
      let stripped = String(trimmed.dropFirst("file://".count))
      fileURL = URL(fileURLWithPath: stripped)
    } else if !trimmed.contains("://") {
      fileURL = URL(fileURLWithPath: trimmed)
    } else {
      throw AppleVisionOCRError.invalidImageUri(localUri)
    }

    guard FileManager.default.fileExists(atPath: fileURL.path),
          let image = UIImage(contentsOfFile: fileURL.path) else {
      throw AppleVisionOCRError.failedToDecodeImage(localUri)
    }

    let uprightCG = try normalizeToUprightCGImage(image)
    return (uprightCG, uprightCG.width, uprightCG.height)
  }

  private static func normalizeToUprightCGImage(_ image: UIImage) throws -> CGImage {
    if image.imageOrientation == .up, let cg = image.cgImage {
      return cg
    }

    let targetSize = image.size
    guard targetSize.width > 0 && targetSize.height > 0 else {
      throw AppleVisionOCRError.failedToDecodeImage("empty_size")
    }

    let format = UIGraphicsImageRendererFormat.default()
    format.scale = image.scale
    format.opaque = false

    let rendered = UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
      image.draw(in: CGRect(origin: .zero, size: targetSize))
    }
    guard let normalizedCG = rendered.cgImage else {
      throw AppleVisionOCRError.failedToDecodeImage("render_failed")
    }
    return normalizedCG
  }

  private static func performVisionOCR(on cgImage: CGImage) throws -> [[String: Any]] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["tr-TR", "en-US"]
    request.usesLanguageCorrection = false

    let handler = VNImageRequestHandler(cgImage: cgImage, orientation: .up, options: [:])
    try handler.perform([request])

    guard let observations = request.results else {
      return []
    }

    var blocks: [(y: Double, x: Double, dict: [String: Any])] = []
    blocks.reserveCapacity(observations.count)

    for observation in observations {
      guard let topCandidate = observation.topCandidates(1).first else {
        continue
      }
      let text = topCandidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty {
        continue
      }

      // Vision normalized coordinates use bottom-left origin; flip Y to top-left origin [0, 1].
      let box = observation.boundingBox
      let x = clamp01(Double(box.minX))
      let y = clamp01(1.0 - Double(box.maxY))
      let w = clamp01(Double(box.width))
      let h = clamp01(Double(box.height))

      let block: [String: Any] = [
        "text": text,
        "bbox": [x, y, w, h],
        "confidence": Double(topCandidate.confidence),
        "source_image_index": 0,
      ]
      blocks.append((y: y, x: x, dict: block))
    }

    blocks.sort { lhs, rhs in
      if abs(lhs.y - rhs.y) > 0.008 {
        return lhs.y < rhs.y
      }
      return lhs.x < rhs.x
    }

    return blocks.map(\.dict)
  }

  private static func cropNormalizedRegion(
    cgImage: CGImage,
    width: Int,
    height: Int,
    x: Double,
    y: Double,
    w: Double,
    h: Double
  ) throws -> String {
    guard width > 0,
          height > 0,
          x.isFinite && y.isFinite && w.isFinite && h.isFinite,
          w > 0,
          h > 0 else {
      throw AppleVisionOCRError.invalidCropBounds
    }

    let paddingX = 0.04
    let paddingY = 0.015

    var x1 = max(0.0, x - paddingX)
    let y1 = max(0.0, y - paddingY)
    var x2 = min(1.0, x + w + paddingX)
    let y2 = min(1.0, y + h + paddingY)

    // Widen across single-row field strips so both label and value appear in proof crops.
    if w < 0.40 && h <= 0.08 {
      x1 = min(x1, 0.04)
      x2 = max(x2, 0.96)
    }

    let imgW = Double(width)
    let imgH = Double(height)
    let px1 = max(0, min(width - 1, Int((x1 * imgW).rounded())))
    let py1 = max(0, min(height - 1, Int((y1 * imgH).rounded())))
    let px2 = max(px1 + 1, min(width, Int((x2 * imgW).rounded())))
    let py2 = max(py1 + 1, min(height, Int((y2 * imgH).rounded())))

    let cropRect = CGRect(x: px1, y: py1, width: px2 - px1, height: py2 - py1)
    guard let cropped = cgImage.cropping(to: cropRect) else {
      throw AppleVisionOCRError.failedToCropImage
    }
    guard let pngData = UIImage(cgImage: cropped).pngData() else {
      throw AppleVisionOCRError.failedToEncodePng
    }

    return "data:image/png;base64,\(pngData.base64EncodedString())"
  }

  private static func clamp01(_ value: Double) -> Double {
    return min(1.0, max(0.0, value))
  }
}
