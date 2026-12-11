Pod::Spec.new do |s|
  s.name             = 'AppleVisionOCR'
  s.version          = '1.0.0'
  s.summary          = 'On-device Apple Vision OCR and crop proof generator for KartPilot iOS.'
  s.description      = 'iOS-only Expo native module wrapping VNRecognizeTextRequest (.accurate, tr-TR, usesLanguageCorrection = false) with top-left normalized bounding boxes and local PNG proof strip cropping.'
  s.homepage         = 'https://github.com/kartpilot/kartpilot'
  s.license          = 'MIT'
  s.author           = 'KartPilot'
  s.source           = { :path => '.' }

  s.platform = :ios, '15.1'
  s.swift_version    = '5.9'
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.frameworks = 'Foundation', 'UIKit', 'Vision', 'CoreGraphics', 'ImageIO'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = 'ios/**/*.swift'
end
