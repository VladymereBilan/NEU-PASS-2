import { useCallback, useMemo, useState } from "react";
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { useAuth } from "../../src/context/AuthContext";
import {
  getPendingRegistrations,
  markVisitorActive,
  rejectRegistration
} from "../../src/services/PrototypeRegistrationStore";
import { getVisitorImageSignedUrl } from "../../src/lib/imageUpload";
import {
  findRedListFlag,
  getActiveRedList,
  type RedListEntry,
  type RedListFlag
} from "../../src/services/RedListService";
import { DashboardScreen } from "../../src/components/dashboard/DashboardScreen";
import { StationFilterBar } from "../../src/components/dashboard/StationFilterBar";
import { useStationFilter } from "../../src/hooks/useStationFilter";
import type { BottomNavTab } from "../../src/components/dashboard/BottomNavBar";
import { NEU_DARK } from "../../src/theme/brand";
import type { VisitorRegistration } from "../../src/types/VisitorRegistration";

const GUARD_TABS: BottomNavTab[] = [
  { key: "home", label: "Home", icon: "home-variant", route: "/(guard)/home" },
  { key: "pending", label: "Pending", icon: "account-clock-outline", route: "/(guard)/pending" },
  { key: "active-visitors", label: "Active", icon: "account-group-outline", route: "/(guard)/active-visitors" },
  { key: "reports", label: "Reports", icon: "chart-bar", route: "/(guard)/reports" }
];

type ImageState = { url: string | null; failed: boolean };
type ImageUrls = { id: ImageState; face: ImageState };

// Distinguishes "nothing to show" (empty path / legacy prototype:// sentinel
// — getVisitorImageSignedUrl resolves these to null on purpose) from a real
// failure to fetch a signed URL for an actual photo, so the two don't both
// collapse into the same misleading "Sample image" placeholder.
async function resolveImage(bucket: "visitor-ids" | "visitor-faces", path: string): Promise<ImageState> {
  try {
    return { url: await getVisitorImageSignedUrl(bucket, path), failed: false };
  } catch {
    return { url: null, failed: true };
  }
}

export default function PendingVerificationsScreen() {
  const router = useRouter();
  const { email, signOut } = useAuth();
  const [pending, setPending] = useState<VisitorRegistration[]>([]);
  const [imageUrls, setImageUrls] = useState<Record<string, ImageUrls>>({});
  const [redList, setRedList] = useState<RedListEntry[]>([]);
  const [redListUnavailable, setRedListUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refreshHovered, setRefreshHovered] = useState(false);
  const [processing, setProcessing] = useState<
    { id: string; action: "approve" | "reject" } | null
  >(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState("");
  const { station, setStation } = useStationFilter();

  const visiblePending = useMemo(
    () => (station === "All" ? pending : pending.filter((r) => r.building === station)),
    [pending, station]
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await getPendingRegistrations();
      setPending(data);

      // Loaded here rather than in its own effect so one Refresh re-reads
      // both — a visitor red-listed a minute ago must not stay unflagged on a
      // screen the guard has already open. Failure is tolerated: an
      // unreachable red list must not blank out the pending queue the guard
      // needs to work, so the flags are simply absent and the screen says so.
      try {
        setRedList(await getActiveRedList());
        setRedListUnavailable(false);
      } catch {
        setRedList([]);
        setRedListUnavailable(true);
      }

      const entries = await Promise.all(
        data.map(async (registration) => {
          const [id, face] = await Promise.all([
            resolveImage("visitor-ids", registration.idImageUri),
            resolveImage("visitor-faces", registration.faceImageUri)
          ]);
          return [registration.id, { id, face }] as const;
        })
      );
      setImageUrls(Object.fromEntries(entries));
    } catch (err) {
      setError("Unable to load pending registrations.");
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refresh();
      return undefined;
    }, [refresh])
  );

  const approveNow = async (id: string) => {
    setProcessing({ id, action: "approve" });
    try {
      await markVisitorActive(id);
    } catch (err) {
      Alert.alert("Unable to approve visitor.");
      setProcessing(null);
      return;
    }
    Alert.alert("Visitor approved.");
    await refresh().catch(() => setError("Visitor approved, but the list failed to refresh."));
    setProcessing(null);
  };

  // A red-list flag does not disable Approve outright — a guard may have been
  // told by their superior to admit someone, and a face flag can simply be a
  // Rekognition false positive. It does force one deliberate confirmation that
  // restates who and why, so admitting a barred visitor can never be a
  // mis-tap.
  const handleApprove = async (id: string, flag: RedListFlag | null) => {
    if (processing) return;

    if (!flag) {
      await approveNow(id);
      return;
    }

    Alert.alert(
      flag.kind === "id" ? "This visitor is on the red list" : "Possible red list match",
      `${flag.entry.fullName} — ${flag.entry.reason}

Approving will admit them. Reject instead unless you have been instructed otherwise.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Approve anyway",
          style: "destructive",
          onPress: () => void approveNow(id)
        }
      ]
    );
  };

  const openRejectDialog = (id: string) => {
    if (processing) return;
    setRejectionReason("");
    setRejectingId(id);
  };

  const closeRejectDialog = () => {
    if (processing) return;
    setRejectingId(null);
    setRejectionReason("");
  };

  const handleReject = async () => {
    if (!rejectingId || processing) return;
    const reason = rejectionReason.trim();
    if (!reason) {
      Alert.alert("Reason required", "Please enter a reason for rejecting this visitor.");
      return;
    }

    const id = rejectingId;
    setRejectingId(null);
    setProcessing({ id, action: "reject" });
    try {
      await rejectRegistration(id, reason);
    } catch (err) {
      Alert.alert("Unable to reject visitor.");
      setProcessing(null);
      return;
    }
    Alert.alert("Visitor rejected.");
    await refresh().catch(() => setError("Visitor rejected, but the list failed to refresh."));
    setProcessing(null);
  };

  const handleSignOut = async () => {
    await signOut();
    router.replace("/");
  };

  const username = email ? email.split("@")[0] : null;
  const roleLabel = username ? `Guard · ${username}` : "Guard";

  return (
    <DashboardScreen
      roleLabel={roleLabel}
      onSignOut={() => void handleSignOut()}
      tabs={GUARD_TABS}
      refreshing={loading}
      onRefresh={() => void refresh()}
    >
      <Text style={styles.title}>Pending Verifications</Text>
      <Pressable
        style={({ pressed }) => [
          styles.refreshButton,
          (pressed || refreshHovered) && styles.refreshButtonActive
        ]}
        onPress={() => void refresh()}
        onHoverIn={() => setRefreshHovered(true)}
        onHoverOut={() => setRefreshHovered(false)}
      >
        <Text style={styles.refreshText}>Refresh</Text>
      </Pressable>

      <StationFilterBar value={station} onChange={setStation} />

      {redListUnavailable ? (
        <Text style={styles.redListWarning}>
          The red list could not be loaded, so red-list warnings are not shown below. Tap Refresh
          to try again.
        </Text>
      ) : null}

      {loading ? (
        <Text style={styles.body}>Loading pending registrations...</Text>
      ) : error ? (
        <Text style={styles.body}>{error}</Text>
      ) : pending.length === 0 ? (
        <Text style={styles.body}>No pending visitor registrations.</Text>
      ) : visiblePending.length === 0 ? (
        <Text style={styles.body}>No pending visitors at this station.</Text>
      ) : (
        visiblePending.map((registration) => {
          const redListFlag = findRedListFlag(registration, redList);
          return (
          <View
            key={registration.id}
            style={[styles.itemCard, redListFlag && styles.itemCardRedListed]}
          >
            {redListFlag ? <RedListBanner flag={redListFlag} /> : null}
            <Text style={styles.itemTitle}>{registration.fullName}</Text>
            <Text style={styles.itemText}>Purpose: {registration.purposeOfVisit}</Text>
            <Text style={styles.itemText}>Building: {registration.building}</Text>
            {registration.accompanyingMinors > 0 ? (
              <Text style={styles.itemText}>
                Accompanying Minors: {registration.accompanyingMinors}
              </Text>
            ) : null}
            <Text style={styles.itemText}>
              Created: {new Date(registration.createdAt).toLocaleString()}
            </Text>
            <Text style={styles.itemText}>Status: Pending</Text>

            <View style={styles.imageRow}>
              <View style={styles.imageSlot}>
                <Text style={styles.imageLabel}>ID Photo</Text>
                {imageUrls[registration.id]?.id.url ? (
                  <Image
                    source={{ uri: imageUrls[registration.id]!.id.url! }}
                    style={styles.thumbnail}
                  />
                ) : imageUrls[registration.id]?.id.failed ? (
                  <Text style={styles.imagePlaceholder}>Failed to load — tap Refresh</Text>
                ) : (
                  <Text style={styles.imagePlaceholder}>
                    {registration.idImageUri ? "Sample image" : "No image"}
                  </Text>
                )}
              </View>
              <View style={styles.imageSlot}>
                <Text style={styles.imageLabel}>Face Photo</Text>
                {imageUrls[registration.id]?.face.url ? (
                  <Image
                    source={{ uri: imageUrls[registration.id]!.face.url! }}
                    style={styles.thumbnail}
                  />
                ) : imageUrls[registration.id]?.face.failed ? (
                  <Text style={styles.imagePlaceholder}>Failed to load — tap Refresh</Text>
                ) : (
                  <Text style={styles.imagePlaceholder}>
                    {registration.faceImageUri ? "Sample image" : "No image"}
                  </Text>
                )}
              </View>
            </View>

            {/* The registration-time result for the two photos directly above:
                the selfie was compared against the face on the ID by AWS
                Rekognition when the visitor submitted. Stated next to the
                photos so the guard reads the verdict and the evidence
                together. Never a decision — approval is still the guard's. */}
            <FaceMatchBadge registration={registration} />

            {/* Visitors keep their own ID. Compare the two photos above to
                confirm identity and approve — there is nothing to collect from
                the visitor, and nothing to hand back at checkout, where the
                guard checks the same photo against the person in front of
                them. */}
            <Text style={styles.policyNote}>
              Do not collect the visitor&apos;s ID — they keep it. Compare the ID and face photos
              above to confirm identity. Facial verification happens here, at registration, not at
              checkout — so this is the check.
            </Text>

            <View style={styles.actionRow}>
              <Pressable
                style={[
                  styles.actionButton,
                  styles.approve,
                  processing?.id === registration.id && styles.actionDisabled
                ]}
                onPress={() => handleApprove(registration.id, redListFlag)}
                disabled={!!processing}
              >
                <Text style={[styles.actionText, styles.approveText]}>
                  {processing?.id === registration.id && processing.action === "approve"
                    ? "Approving..."
                    : "Approve"}
                </Text>
              </Pressable>
              <Pressable
                style={[
                  styles.actionButton,
                  styles.reject,
                  processing?.id === registration.id && styles.actionDisabled
                ]}
                onPress={() => openRejectDialog(registration.id)}
                disabled={!!processing}
              >
                <Text style={styles.actionText}>
                  {processing?.id === registration.id && processing.action === "reject"
                    ? "Rejecting..."
                    : "Reject"}
                </Text>
              </Pressable>
            </View>
          </View>
          );
        })
      )}

      <Modal
        visible={!!rejectingId}
        transparent
        animationType="fade"
        onRequestClose={closeRejectDialog}
      >
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Reject visitor</Text>
            <Text style={styles.modalBody}>
              Enter the reason the visitor should see on their registration status.
            </Text>
            <TextInput
              value={rejectionReason}
              onChangeText={setRejectionReason}
              placeholder="Reason for rejection"
              placeholderTextColor={NEU_DARK.textMuted}
              multiline
              maxLength={500}
              autoFocus
              style={styles.reasonInput}
            />
            <View style={styles.modalActions}>
              <Pressable style={styles.cancelButton} onPress={closeRejectDialog}>
                <Text style={styles.actionText}>Cancel</Text>
              </Pressable>
              <Pressable style={styles.confirmRejectButton} onPress={() => void handleReject()}>
                <Text style={styles.actionText}>Reject visitor</Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </DashboardScreen>
  );
}

// The registration-time selfie-vs-ID comparison, as the guard sees it.
//
// Two states, because there are only two the guard can act on: Rekognition
// scored the two faces at or above its threshold ('Matched'), or it did not
// and a person has to look. A score is shown whenever one exists — "Low match
// — 62%" tells a guard more than "not verified" — but its absence is not a
// worse result than a low score, just a comparison that produced no number
// (no face found on the ID, an AWS error, a rate limit).
function FaceMatchBadge({ registration }: { registration: VisitorRegistration }) {
  const score = registration.idFaceMatchScore;
  const scoreText = typeof score === "number" ? `${Math.round(score)}%` : null;
  const matched = registration.faceVerificationStatus === "Matched";

  return (
    <View style={matched ? styles.faceMatchOk : styles.faceMatchReview}>
      <Text style={matched ? styles.faceMatchOkText : styles.faceMatchReviewText}>
        {matched
          ? `Face matches ID${scoreText ? ` — ${scoreText}` : ""}`
          : `${scoreText ? `Low match — ${scoreText} — c` : "Not verified — c"}ompare photos`}
      </Text>
    </View>
  );
}

// An ID-number hit is a deterministic match on the document presented; a face
// hit is an AWS Rekognition similarity score that can be wrong. The two are
// worded differently on purpose — a guard acting on a face flag needs to know
// it is a lead to verify against the photos, not a verdict.
function RedListBanner({ flag }: { flag: RedListFlag }) {
  return (
    <View style={styles.redListBanner}>
      <Text style={styles.redListTitle}>
        {flag.kind === "id" ? "RED LIST — ID NUMBER MATCH" : "RED LIST — POSSIBLE FACE MATCH"}
      </Text>
      <Text style={styles.redListText}>
        {flag.entry.fullName} · {flag.entry.idType} {flag.entry.idNumber}
      </Text>
      <Text style={styles.redListText}>Reason: {flag.entry.reason}</Text>
      {flag.kind === "face" ? (
        <Text style={styles.redListNote}>
          Matched by facial comparison
          {flag.similarity !== null ? ` at ${flag.similarity.toFixed(1)}% similarity` : ""}, not by
          ID number. Compare the photos below before deciding.
        </Text>
      ) : null}
      <Text style={styles.redListNote}>Listed by {flag.entry.addedByLabel}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  title: {
    fontSize: 20,
    fontWeight: "800",
    color: NEU_DARK.white
  },
  body: {
    fontSize: 14,
    color: NEU_DARK.textMuted
  },
  itemCard: {
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    borderRadius: 12,
    padding: 16,
    gap: 6,
    backgroundColor: NEU_DARK.card
  },
  itemTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: NEU_DARK.white
  },
  itemText: {
    fontSize: 13,
    color: NEU_DARK.textMuted
  },
  imageRow: {
    flexDirection: "row",
    gap: 12,
    marginTop: 4
  },
  imageSlot: {
    flex: 1,
    gap: 4
  },
  imageLabel: {
    fontSize: 11,
    fontWeight: "600",
    color: NEU_DARK.textMuted
  },
  itemCardRedListed: {
    borderColor: NEU_DARK.red
  },
  redListBanner: {
    borderWidth: 1,
    borderColor: NEU_DARK.red,
    backgroundColor: NEU_DARK.redSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 3
  },
  redListTitle: {
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 0.6,
    color: NEU_DARK.red
  },
  redListText: {
    fontSize: 13,
    color: NEU_DARK.white
  },
  redListNote: {
    fontSize: 11,
    lineHeight: 16,
    color: NEU_DARK.textMuted
  },
  redListWarning: {
    fontSize: 12,
    lineHeight: 17,
    color: NEU_DARK.amber,
    borderWidth: 1,
    borderColor: NEU_DARK.amber,
    backgroundColor: NEU_DARK.amberSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10
  },
  faceMatchOk: {
    borderWidth: 1,
    borderColor: NEU_DARK.emeraldStrong,
    backgroundColor: NEU_DARK.emeraldSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10
  },
  faceMatchOkText: {
    fontSize: 13,
    fontWeight: "700",
    color: NEU_DARK.emerald
  },
  faceMatchReview: {
    borderWidth: 1,
    borderColor: NEU_DARK.amber,
    backgroundColor: NEU_DARK.amberSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10
  },
  faceMatchReviewText: {
    fontSize: 13,
    fontWeight: "700",
    color: NEU_DARK.amber
  },
  policyNote: {
    fontSize: 12,
    lineHeight: 17,
    color: NEU_DARK.emerald,
    borderWidth: 1,
    borderColor: NEU_DARK.cardBorder,
    backgroundColor: NEU_DARK.emeraldSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10
  },
  thumbnail: {
    width: "100%",
    height: 100,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.08)"
  },
  imagePlaceholder: {
    height: 100,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.05)",
    color: NEU_DARK.textMuted,
    fontSize: 12,
    textAlign: "center",
    textAlignVertical: "center"
  },
  actionRow: {
    flexDirection: "row",
    gap: 12,
    marginTop: 8
  },
  actionButton: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: "center"
  },
  approve: {
    backgroundColor: NEU_DARK.emeraldStrong
  },
  reject: {
    backgroundColor: "rgba(255,255,255,0.1)",
    borderWidth: 1,
    borderColor: NEU_DARK.border
  },
  actionDisabled: {
    opacity: 0.7
  },
  confirmReject: {
    backgroundColor: "#ef4444"
  },
  rejectReasonBox: {
    marginTop: 8,
    gap: 8
  },
  rejectReasonLabel: {
    fontSize: 12,
    fontWeight: "600",
    color: NEU_DARK.textMuted
  },
  rejectReasonInput: {
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 60,
    color: NEU_DARK.white,
    textAlignVertical: "top"
  },
  actionText: {
    color: NEU_DARK.white,
    fontSize: 14,
    fontWeight: "700"
  },
  approveText: {
    color: "#04150C"
  },
  refreshButton: {
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    backgroundColor: "rgba(255,255,255,0.05)",
    alignItems: "center"
  },
  refreshButtonActive: {
    borderColor: NEU_DARK.emerald,
    backgroundColor: NEU_DARK.emeraldSoft
  },
  refreshText: {
    color: NEU_DARK.white,
    fontSize: 14,
    fontWeight: "600"
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: "center",
    padding: 20,
    backgroundColor: "rgba(0,0,0,0.7)"
  },
  modalCard: {
    gap: 12,
    padding: 20,
    borderRadius: 14,
    backgroundColor: NEU_DARK.card,
    borderWidth: 1,
    borderColor: NEU_DARK.border
  },
  modalTitle: {
    color: NEU_DARK.white,
    fontSize: 18,
    fontWeight: "800"
  },
  modalBody: {
    color: NEU_DARK.textMuted,
    fontSize: 13,
    lineHeight: 19
  },
  reasonInput: {
    minHeight: 100,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    backgroundColor: "rgba(255,255,255,0.06)",
    color: NEU_DARK.white,
    textAlignVertical: "top"
  },
  modalActions: {
    flexDirection: "row",
    gap: 10
  },
  cancelButton: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: "center",
    backgroundColor: "rgba(255,255,255,0.1)"
  },
  confirmRejectButton: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: "center",
    backgroundColor: "#b4233c"
  }
});
