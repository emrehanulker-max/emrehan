import type { ConfigContext, ExpoConfig } from "expo/config";

export default ({ config }: ConfigContext): ExpoConfig => {
  const defaultServerUrl =
    process.env.KARTPILOT_DEFAULT_SERVER_URL?.trim() ||
    "http://raspberrypi.local:8420";

  return {
    ...config,
    name: "KartPilot",
    slug: "kartpilot",
    version: "1.0.0",
    orientation: "portrait",
    scheme: "kartpilot",
    userInterfaceStyle: "automatic",
    platforms: ["ios"],
    ios: {
      bundleIdentifier: "com.kartpilot.personal",
      buildNumber: "1",
      supportsTablet: false,
      infoPlist: {
        ITSAppUsesNonExemptEncryption: false,
        NSAllowsLocalNetworking: true,
        NSAppTransportSecurity: {
          NSAllowsLocalNetworking: true,
          NSAllowsArbitraryLoads: false,
        },
        NSLocalNetworkUsageDescription:
          "KartPilot, ev ağınızdaki Raspberry Pi 4 sunucusuna bağlanarak ekran görüntüsü analizi, finansal senkronizasyon ve canlı güncellemeleri indirir.",
        NSPhotoLibraryUsageDescription:
          "KartPilot, banka mobil uygulamalarından aldığınız kredi kartı ekran görüntülerini okuyup doğrulamak için fotoğraf galerinize erişir.",
        NSCameraUsageDescription:
          "KartPilot, kart ekstresi veya belge taramak için kameranıza erişir.",
        NSFaceIDUsageDescription:
          "KartPilot, kart ve borç bilgilerinizi Face ID ile kilitleyip korumak için biyometrik doğrulama kullanır.",
      },
    },
    plugins: ["./plugins/withSelfHostedPatcher"],
    extra: {
      defaultServerUrl,
    },
  };
};
