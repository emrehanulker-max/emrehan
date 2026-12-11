Pod::Spec.new do |s|
  s.name             = 'SelfHostedPatcher'
  s.version          = '1.0.0'
  s.summary          = 'Self-hosted HTTP Range + SHA-256 live bundle patcher with SwiftUI glassmorphism overlay and Boot Watchdog rollback for KartPilot iOS.'
  s.description      = 'iOS-only Expo native module for KartPilot providing persistent ApplicationSupport storage excluded from iCloud backup, resumable HTTP Range downloads, CryptoKit SHA-256 verification, 2-strike 5s Boot Watchdog rollback, and live RCT reload.'
  s.homepage         = 'https://github.com/kartpilot/kartpilot'
  s.license          = 'MIT'
  s.author           = 'KartPilot'
  s.source           = { :path => '.' }

  s.platform = :ios, '15.1'
  s.swift_version    = '5.9'
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'React-Core'

  s.frameworks = 'Foundation', 'UIKit', 'SwiftUI', 'CryptoKit', 'Combine'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
  s.user_target_xcconfig = {
    'HEADER_SEARCH_PATHS' => '"${PODS_CONFIGURATION_BUILD_DIR}/SelfHostedPatcher/Swift Compatibility Header"'
  }

  s.source_files = 'ios/**/*.swift'
end
