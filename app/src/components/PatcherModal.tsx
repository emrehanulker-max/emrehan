import React, { useEffect, useRef } from "react";
import {
  Animated,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { PatcherProgressSnapshot } from "../domain/types";
import { TABULAR_NUMS, type ThemeTokens } from "../theme/tokens";

export interface PatcherModalProps {
  visible: boolean;
  snapshot: PatcherProgressSnapshot;
  theme: ThemeTokens;
  onRetry?: () => void;
  onDismiss?: () => void;
}

function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / 1_048_576;
  return `${mb.toFixed(2)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  const mbPerSec = Math.max(0, bytesPerSec) / 1_048_576;
  return `${mbPerSec.toFixed(2)} MB/s`;
}

export const PatcherModal: React.FC<PatcherModalProps> = ({
  visible,
  snapshot,
  theme,
  onRetry,
  onDismiss,
}) => {
  const progressAnim = useRef(new Animated.Value(0)).current;
  const clampedPercent = Math.min(100, Math.max(0, snapshot.percent));
  const isCompleted = snapshot.phase === "completed";
  const isError = snapshot.phase === "error" || snapshot.phase === "rollback";

  useEffect(() => {
    Animated.timing(progressAnim, {
      toValue: clampedPercent,
      duration: 180,
      useNativeDriver: false,
    }).start();
  }, [clampedPercent, progressAnim]);

  const progressWidth = progressAnim.interpolate({
    inputRange: [0, 100],
    outputRange: ["0%", "100%"],
  });

  const barColor = isCompleted
    ? theme.success
    : isError
      ? theme.danger
      : theme.accent;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onDismiss}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.surfaceFrosted,
              borderColor: theme.borderStrong,
              shadowColor: theme.shadowColor,
            },
          ]}
        >
          <View style={styles.headerRow}>
            <View
              style={[
                styles.iconCircle,
                {
                  backgroundColor: isCompleted
                    ? theme.successSoft
                    : isError
                      ? theme.dangerSoft
                      : theme.accentSoft,
                },
              ]}
            >
              <Text style={[styles.iconGlyph, { color: barColor }]}>
                {isCompleted ? "✓" : isError ? "!" : "✦"}
              </Text>
            </View>

            <View style={styles.headerText}>
              <Text style={[styles.title, { color: theme.text }]}>
                KartPilot Canlı Yama
              </Text>
              <View style={styles.subtitleRow}>
                {snapshot.version && (
                  <View
                    style={[
                      styles.versionPill,
                      { backgroundColor: theme.surfaceMuted },
                    ]}
                  >
                    <Text
                      style={[
                        styles.versionText,
                        TABULAR_NUMS,
                        { color: theme.text },
                      ]}
                    >
                      v{snapshot.version}
                    </Text>
                  </View>
                )}
                <Text
                  style={[styles.statusText, { color: theme.textSecondary }]}
                  numberOfLines={1}
                >
                  {snapshot.statusText}
                </Text>
              </View>
            </View>
          </View>

          {isCompleted ? (
            <View style={styles.completedSection}>
              <Text style={[styles.completedBanner, { color: theme.success }]}>
                ✨ Güncelleme Tamamlandı!
              </Text>
              <View
                style={[styles.track, { backgroundColor: theme.surfaceMuted }]}
              >
                <View
                  style={[
                    styles.fillStatic,
                    { width: "100%", backgroundColor: theme.success },
                  ]}
                />
              </View>
              <View style={styles.statsRow}>
                <Text
                  style={[
                    styles.percentLabel,
                    TABULAR_NUMS,
                    { color: theme.success },
                  ]}
                >
                  100%
                </Text>
                <Text
                  style={[
                    styles.detailLabel,
                    TABULAR_NUMS,
                    { color: theme.textSecondary },
                  ]}
                >
                  {formatMegabytes(snapshot.downloadedBytes)} /{" "}
                  {formatMegabytes(snapshot.totalBytes)}
                </Text>
              </View>
            </View>
          ) : (
            <View style={styles.progressSection}>
              <View
                style={[styles.track, { backgroundColor: theme.surfaceMuted }]}
              >
                <Animated.View
                  style={[
                    styles.fillStatic,
                    {
                      width: progressWidth,
                      backgroundColor: barColor,
                    },
                  ]}
                />
              </View>

              <View style={styles.statsRow}>
                <Text
                  style={[
                    styles.percentLabel,
                    TABULAR_NUMS,
                    { color: theme.text },
                  ]}
                >
                  {Math.round(clampedPercent)}%
                </Text>
                <Text
                  style={[
                    styles.detailLabel,
                    TABULAR_NUMS,
                    { color: theme.textSecondary },
                  ]}
                >
                  {formatMegabytes(snapshot.downloadedBytes)} /{" "}
                  {formatMegabytes(snapshot.totalBytes)} •{" "}
                  {formatSpeed(snapshot.speedBytesPerSec)}
                </Text>
              </View>

              <View style={styles.fileRow}>
                <Text
                  style={[styles.fileName, { color: theme.textMuted }]}
                  numberOfLines={1}
                >
                  {snapshot.currentFile ?? "Pi 4 ile senkronize ediliyor..."}
                </Text>
                {snapshot.totalFiles > 0 && (
                  <Text
                    style={[
                      styles.fileCount,
                      TABULAR_NUMS,
                      { color: theme.textSecondary },
                    ]}
                  >
                    {snapshot.filesCompleted}/{snapshot.totalFiles}
                  </Text>
                )}
              </View>
            </View>
          )}

          {snapshot.errorMessage && isError && (
            <View
              style={[styles.errorBox, { backgroundColor: theme.dangerSoft }]}
            >
              <Text style={[styles.errorText, { color: theme.danger }]}>
                {snapshot.errorMessage}
              </Text>
              <View style={styles.errorActions}>
                {onRetry && (
                  <Pressable
                    onPress={onRetry}
                    style={[
                      styles.actionBtn,
                      { backgroundColor: theme.accentSoft },
                    ]}
                  >
                    <Text style={[styles.actionBtnText, { color: theme.accent }]}>
                      Tekrar Dene
                    </Text>
                  </Pressable>
                )}
                {onDismiss && (
                  <Pressable
                    onPress={onDismiss}
                    style={[
                      styles.actionBtn,
                      { backgroundColor: theme.surfaceMuted },
                    ]}
                  >
                    <Text style={[styles.actionBtnText, { color: theme.text }]}>
                      Kapat
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.52)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 380,
    borderRadius: 26,
    borderWidth: 1,
    padding: 22,
    gap: 16,
    shadowOpacity: 0.3,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 14 },
    elevation: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  iconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: "center",
    alignItems: "center",
  },
  iconGlyph: {
    fontSize: 20,
    fontWeight: "800",
  },
  headerText: {
    flex: 1,
    gap: 4,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  versionPill: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  versionText: {
    fontSize: 11,
    fontWeight: "700",
  },
  statusText: {
    fontSize: 12,
    fontWeight: "500",
    flex: 1,
  },
  completedSection: {
    gap: 10,
  },
  completedBanner: {
    fontSize: 18,
    fontWeight: "800",
  },
  progressSection: {
    gap: 10,
  },
  track: {
    height: 10,
    borderRadius: 999,
    overflow: "hidden",
  },
  fillStatic: {
    height: "100%",
    borderRadius: 999,
  },
  statsRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
  },
  percentLabel: {
    fontSize: 20,
    fontWeight: "800",
  },
  detailLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  fileRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  fileName: {
    fontSize: 11,
    fontWeight: "500",
    flex: 1,
  },
  fileCount: {
    fontSize: 11,
    fontWeight: "700",
  },
  errorBox: {
    borderRadius: 14,
    padding: 12,
    gap: 10,
  },
  errorText: {
    fontSize: 12,
    fontWeight: "600",
  },
  errorActions: {
    flexDirection: "row",
    gap: 10,
  },
  actionBtn: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 10,
    alignItems: "center",
  },
  actionBtnText: {
    fontSize: 13,
    fontWeight: "700",
  },
});
