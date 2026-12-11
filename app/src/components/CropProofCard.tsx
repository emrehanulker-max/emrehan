import React from "react";
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { CanonicalFieldKey, FieldValidationStatus } from "../domain/types";
import {
  FIELD_DISPLAY_LABELS,
  TABULAR_NUMS,
  triggerHaptic,
  type ThemeTokens,
} from "../theme/tokens";

export interface CropProofCardProps {
  fieldKey: CanonicalFieldKey;
  theme: ThemeTokens;
  status: FieldValidationStatus;
  confidence: number;
  reasons: readonly string[];
  rawText: string | null;
  cropDataUri: string | null;
  editedValueText: string;
  confirmedByUser: boolean;
  onChangeText: (nextText: string) => void;
  onConfirmField: () => void;
}

const DATE_FIELDS = new Set<CanonicalFieldKey>(["statement_date", "due_date"]);

export const CropProofCard: React.FC<CropProofCardProps> = ({
  fieldKey,
  theme,
  status,
  confidence,
  reasons,
  rawText,
  cropDataUri,
  editedValueText,
  confirmedByUser,
  onChangeText,
  onConfirmField,
}) => {
  const isDate = DATE_FIELDS.has(fieldKey);
  const label = FIELD_DISPLAY_LABELS[fieldKey];
  const effectiveVerified =
    status === "verified" || (status === "needs_review" && confirmedByUser);

  const badgeBg = effectiveVerified
    ? theme.successSoft
    : status === "needs_review"
      ? theme.warningSoft
      : theme.surfaceMuted;

  const badgeColor = effectiveVerified
    ? theme.success
    : status === "needs_review"
      ? theme.warning
      : theme.textMuted;

  const badgeText = effectiveVerified
    ? status === "needs_review" && confirmedByUser
      ? "✓ Onaylandı"
      : "✓ Doğrulandı"
    : status === "needs_review"
      ? "⚠ Kontrol Et"
      : "Veri Yok";

  const borderColor =
    status === "needs_review" && !confirmedByUser
      ? theme.warning
      : theme.border;

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.surface,
          borderColor,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.titleWrap}>
          <Text style={[styles.fieldTitle, { color: theme.text }]}>{label}</Text>
          {confidence > 0 && (
            <Text style={[styles.confidenceText, TABULAR_NUMS, { color: theme.textMuted }]}>
              Güven %{Math.round(confidence * 100)}
            </Text>
          )}
        </View>

        <View style={[styles.statusBadge, { backgroundColor: badgeBg }]}>
          <Text style={[styles.statusBadgeText, { color: badgeColor }]}>
            {badgeText}
          </Text>
        </View>
      </View>

      {/* Cropped original pixel strip beside the editable value */}
      <View style={styles.proofAndInputRow}>
        <View
          style={[
            styles.cropBox,
            {
              backgroundColor: theme.surfaceElevated,
              borderColor: theme.border,
            },
          ]}
        >
          {cropDataUri ? (
            <Image
              source={{ uri: cropDataUri }}
              style={styles.cropImage}
              resizeMode="contain"
            />
          ) : (
            <Text style={[styles.noCropText, { color: theme.textMuted }]}>
              {rawText ? `OCR: "${rawText}"` : "Kırpılmış kanıt şeridi yok"}
            </Text>
          )}
        </View>

        <View style={styles.inputColumn}>
          <View
            style={[
              styles.inputWrapper,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.borderStrong,
              },
            ]}
          >
            <TextInput
              value={editedValueText}
              onChangeText={onChangeText}
              placeholder={isDate ? "YYYY-AA-GG" : "0,00"}
              placeholderTextColor={theme.textMuted}
              keyboardType={isDate ? "numbers-and-punctuation" : "decimal-pad"}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.valueInput, TABULAR_NUMS, { color: theme.text }]}
            />
            {!isDate && (
              <Text style={[styles.currencySuffix, { color: theme.textSecondary }]}>
                TL
              </Text>
            )}
          </View>

          {status === "needs_review" && !confirmedByUser && (
            <Pressable
              onPress={() => {
                triggerHaptic("success");
                onConfirmField();
              }}
              style={({ pressed }) => [
                styles.confirmBtn,
                {
                  backgroundColor: theme.warningSoft,
                  borderColor: theme.warning,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text style={[styles.confirmBtnText, { color: theme.warning }]}>
                Değeri Onayla
              </Text>
            </Pressable>
          )}
        </View>
      </View>

      {reasons.length > 0 && (
        <View style={[styles.reasonsBox, { backgroundColor: theme.warningSoft }]}>
          {reasons.map((reason, idx) => (
            <Text
              key={`${fieldKey}-reason-${idx}`}
              style={[styles.reasonText, { color: theme.warning }]}
            >
              • {reason}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  titleWrap: {
    flex: 1,
    flexDirection: "row",
    alignItems: "baseline",
    gap: 8,
  },
  fieldTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  confidenceText: {
    fontSize: 11,
    fontWeight: "600",
  },
  statusBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  proofAndInputRow: {
    gap: 10,
  },
  cropBox: {
    minHeight: 52,
    borderRadius: 12,
    borderWidth: 1,
    padding: 6,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
  },
  cropImage: {
    width: "100%",
    height: 46,
  },
  noCropText: {
    fontSize: 11,
    fontWeight: "500",
    textAlign: "center",
  },
  inputColumn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  inputWrapper: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  valueInput: {
    flex: 1,
    fontSize: 15,
    fontWeight: "700",
    padding: 0,
  },
  currencySuffix: {
    fontSize: 13,
    fontWeight: "700",
    marginLeft: 6,
  },
  confirmBtn: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  confirmBtnText: {
    fontSize: 12,
    fontWeight: "700",
  },
  reasonsBox: {
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  reasonText: {
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 16,
  },
});
