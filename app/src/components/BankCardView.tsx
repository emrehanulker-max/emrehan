import React, { useRef } from "react";
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { formatTryKurus } from "../domain/financeEngine";
import type { Card } from "../domain/types";
import {
  TABULAR_NUMS,
  getBankPalette,
  triggerHaptic,
  type ThemeTokens,
} from "../theme/tokens";

export interface BankCardViewProps {
  card: Card;
  theme: ThemeTokens;
  statementDebtKurus?: number;
  remainingMinKurus?: number;
  unbilledSpendingKurus?: number;
  onPress?: () => void;
  onEditPress?: () => void;
  selected?: boolean;
  compact?: boolean;
}

export const BankCardView: React.FC<BankCardViewProps> = ({
  card,
  theme,
  statementDebtKurus = 0,
  remainingMinKurus = 0,
  unbilledSpendingKurus = 0,
  onPress,
  onEditPress,
  selected = false,
  compact = false,
}) => {
  const scaleAnim = useRef(new Animated.Value(1)).current;
  const palette = getBankPalette(card.bank_key);

  const totalLimit = Math.max(0, card.total_limit_kurus);
  const availLimit = Math.max(0, card.available_limit_kurus);
  const usedLimit = Math.max(0, totalLimit - availLimit);
  const utilizationRatio =
    totalLimit > 0 ? Math.min(1, Math.max(0, usedLimit / totalLimit)) : 0;

  const handlePressIn = () => {
    Animated.spring(scaleAnim, {
      toValue: 0.98,
      useNativeDriver: true,
      speed: 32,
      bounciness: 4,
    }).start();
  };

  const handlePressOut = () => {
    Animated.spring(scaleAnim, {
      toValue: 1,
      useNativeDriver: true,
      speed: 28,
      bounciness: 6,
    }).start();
  };

  const content = (
    <Animated.View
      style={[
        styles.cardShell,
        {
          backgroundColor: palette.startColor,
          borderColor: selected ? "#FFFFFF" : "rgba(255,255,255,0.22)",
          borderWidth: selected ? 2 : 1,
          shadowColor: theme.shadowColor,
          transform: [{ scale: scaleAnim }],
          padding: compact ? 16 : 20,
        },
      ]}
    >
      {/* Layered visual gradient depth compatible with both UIKit & Web */}
      <View
        pointerEvents="none"
        style={[
          styles.orbTopRight,
          { backgroundColor: palette.endColor, opacity: 0.82 },
        ]}
      />
      <View
        pointerEvents="none"
        style={[
          styles.orbBottomLeft,
          { backgroundColor: palette.accentColor, opacity: 0.16 },
        ]}
      />

      <View style={styles.topRow}>
        <View style={styles.brandBlock}>
          <View style={styles.badgeRow}>
            <Text style={styles.bankTitle}>{palette.displayName}</Text>
            <View style={styles.appBadge}>
              <Text style={styles.appBadgeText}>{palette.appBadge}</Text>
            </View>
          </View>
          <Text style={styles.cardAlias} numberOfLines={1}>
            {card.card_alias}
          </Text>
        </View>

        <View style={styles.topRightActions}>
          {!card.is_active && (
            <View style={styles.inactiveBadge}>
              <Text style={styles.inactiveBadgeText}>Pasif</Text>
            </View>
          )}
          {onEditPress && (
            <Pressable
              onPress={(e) => {
                e.stopPropagation?.();
                triggerHaptic("light");
                onEditPress();
              }}
              style={({ pressed }) => [
                styles.editPill,
                { opacity: pressed ? 0.72 : 1 },
              ]}
            >
              <Text style={styles.editPillText}>Düzenle</Text>
            </Pressable>
          )}
        </View>
      </View>

      <View style={styles.chipAndNumberRow}>
        <View style={[styles.emvChip, { borderColor: palette.chipColor }]}>
          <View style={[styles.emvLine, { backgroundColor: palette.chipColor }]} />
        </View>
        <Text style={[styles.maskedDigits, TABULAR_NUMS]}>
          ••••  ••••  ••••  {card.last4 ? card.last4.padStart(4, "•") : "••••"}
        </Text>
      </View>

      <View style={styles.metricsGrid}>
        <View style={styles.metricCell}>
          <Text style={styles.metricLabel}>Kalan Ekstre</Text>
          <Text style={[styles.metricValue, TABULAR_NUMS]}>
            {formatTryKurus(statementDebtKurus)}
          </Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={styles.metricLabel}>Kalan Asgari</Text>
          <Text style={[styles.metricValue, TABULAR_NUMS]}>
            {formatTryKurus(remainingMinKurus)}
          </Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={styles.metricLabel}>Dönem İçi</Text>
          <Text style={[styles.metricValue, TABULAR_NUMS]}>
            {formatTryKurus(unbilledSpendingKurus)}
          </Text>
        </View>
      </View>

      {!compact && (
        <View style={styles.limitSection}>
          <View style={styles.limitHeader}>
            <Text style={[styles.limitText, TABULAR_NUMS]}>
              Kullanılabilir: {formatTryKurus(availLimit)}
            </Text>
            <Text style={[styles.limitText, TABULAR_NUMS]}>
              Limit: {formatTryKurus(totalLimit)}
            </Text>
          </View>
          <View style={styles.progressTrack}>
            <View
              style={[
                styles.progressFill,
                {
                  width: `${Math.round(utilizationRatio * 100)}%`,
                  backgroundColor:
                    utilizationRatio > 0.85 ? "#FBBF24" : "#FFFFFF",
                },
              ]}
            />
          </View>
          <View style={styles.cycleRow}>
            <Text style={[styles.cycleText, TABULAR_NUMS]}>
              Hesap Kesim: Ayın {card.statement_day}. günü
            </Text>
            <Text style={[styles.cycleText, TABULAR_NUMS]}>
              Son Ödeme: +{card.due_day_offset} gün
            </Text>
          </View>
        </View>
      )}
    </Animated.View>
  );

  if (!onPress) {
    return content;
  }

  return (
    <Pressable
      onPress={() => {
        triggerHaptic("light");
        onPress();
      }}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
    >
      {content}
    </Pressable>
  );
};

const styles = StyleSheet.create({
  cardShell: {
    borderRadius: 22,
    overflow: "hidden",
    position: "relative",
    shadowOpacity: 0.28,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 6,
  },
  orbTopRight: {
    position: "absolute",
    top: -60,
    right: -45,
    width: 230,
    height: 230,
    borderRadius: 115,
  },
  orbBottomLeft: {
    position: "absolute",
    bottom: -75,
    left: -40,
    width: 190,
    height: 190,
    borderRadius: 95,
  },
  topRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
  },
  brandBlock: {
    flex: 1,
    gap: 4,
  },
  badgeRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  bankTitle: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "700",
    letterSpacing: -0.2,
  },
  appBadge: {
    backgroundColor: "rgba(255,255,255,0.20)",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  appBadgeText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "600",
  },
  cardAlias: {
    color: "rgba(255,255,255,0.85)",
    fontSize: 13,
    fontWeight: "500",
  },
  topRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inactiveBadge: {
    backgroundColor: "rgba(0,0,0,0.40)",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
  },
  inactiveBadgeText: {
    color: "#FDE68A",
    fontSize: 11,
    fontWeight: "600",
  },
  editPill: {
    backgroundColor: "rgba(255,255,255,0.20)",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  editPillText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "600",
  },
  chipAndNumberRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 16,
    marginBottom: 16,
  },
  emvChip: {
    width: 34,
    height: 24,
    borderRadius: 6,
    borderWidth: 1.3,
    backgroundColor: "rgba(255,255,255,0.16)",
    justifyContent: "center",
    alignItems: "center",
  },
  emvLine: {
    width: 22,
    height: 1.2,
    opacity: 0.75,
  },
  maskedDigits: {
    color: "rgba(255,255,255,0.92)",
    fontSize: 14,
    fontWeight: "600",
    letterSpacing: 0.8,
  },
  metricsGrid: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 10,
    backgroundColor: "rgba(0,0,0,0.22)",
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  metricCell: {
    flex: 1,
    gap: 3,
  },
  metricLabel: {
    color: "rgba(255,255,255,0.74)",
    fontSize: 11,
    fontWeight: "500",
  },
  metricValue: {
    color: "#FFFFFF",
    fontSize: 13,
    fontWeight: "700",
  },
  limitSection: {
    marginTop: 14,
    gap: 6,
  },
  limitHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  limitText: {
    color: "rgba(255,255,255,0.84)",
    fontSize: 11,
    fontWeight: "600",
  },
  progressTrack: {
    height: 6,
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,0.22)",
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 999,
  },
  cycleRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 2,
  },
  cycleText: {
    color: "rgba(255,255,255,0.76)",
    fontSize: 11,
    fontWeight: "500",
  },
});
