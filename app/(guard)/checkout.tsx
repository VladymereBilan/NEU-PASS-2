import { useCallback, useMemo, useRef, useState } from "react";
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useFocusEffect } from "expo-router";
import {
  completeCheckout,
  getActiveVisitors,
  getVisitorPassByVisitorId
} from "../../src/services/PrototypeRegistrationStore";
import { getExpirationStatus, isOverdue } from "../../src/services/ExpirationService";
import { getVisitorImageSignedUrls } from "../../src/lib/imageUpload";
import { parseQRValue } from "../../src/services/QRService";
import { AppBackground } from "../../src/components/AppBackground";
import BackButton from "../../src/components/BackButton";
import { StationFilterBar } from "../../src/components/dashboard/StationFilterBar";
import { useStationFilter } from "../../src/hooks/useStationFilter";
import { NEU_DARK } from "../../src/theme/brand";
import type { VisitorRegistration } from "../../src/types/VisitorRegistration";

type ScannerState = "idle" | "camera";

// Why there is no face capture on this screen any more.
//
// Facial verification happens once, at registration: the visitor's selfie is
// compared against the face printed on their ID photo before the registration
// is even inserted (see the compare-faces edge function), and the result is on
// the guard's Pending card at approval time. Photographing the same person a
// second time at the exit was the longest step in a checkout and verified
// nothing that had not already been verified — which is the revision the panel
// asked for.
//
// What a checkout is now: scan the pass (or find the visitor by name/pass
// number), look at the selfie this screen shows large, and complete it. The
// guard's own eyes are the check at the exit; the automated comparison was
// already done at the entrance. The audit row is unchanged — it comes from the
// trigger on visitor_registrations, which complete_checkout still fires.
//
// Gone with it: the live CameraView for faces, FaceMatchService, the
// Retry/Complete-Without-Face-Verification escalation, and the override reason
// dialog. CameraView survives here for the QR scanner only.
export default function CheckoutVerificationScreen() {
  const [activeVisitors, setActiveVisitors] = useState<VisitorRegistration[]>([]);
  const [faceUrls, setFaceUrls] = useState<Record<string, string | null>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [scannerState, setScannerState] = useState<ScannerState>("idle");
  const [permission, requestPermission] = useCameraPermissions();
  const [scanMessage, setScanMessage] = useState("");
  const [scannedVisitor, setScannedVisitor] = useState<VisitorRegistration | null>(
    null
  );
  const [scannerBusy, setScannerBusy] = useState(false);
  const [manualQuery, setManualQuery] = useState("");
  const [completingId, setCompletingId] = useState<string | null>(null);
  const [refreshHovered, setRefreshHovered] = useState(false);
  const [scanHovered, setScanHovered] = useState(false);
  const [secondaryHovered, setSecondaryHovered] = useState(false);
  const { station, setStation } = useStationFilter();
  // onBarcodeScanned fires on consecutive camera frames before a state
  // update re-renders, so a state-only busy flag lets the same QR through
  // two or three times (stacked duplicate alerts). A ref flips synchronously.
  const scanLockRef = useRef(false);

  // Signed URLs live 5 minutes; reuse any signed under 4 minutes ago so
  // re-focusing this screen doesn't re-sign every visitor each time.
  const faceUrlSignedAtRef = useRef<Record<string, number>>({});

  const loadFaceUrls = useCallback(async (registrations: VisitorRegistration[]) => {
    const now = Date.now();
    const stale = registrations.filter(
      (registration) => now - (faceUrlSignedAtRef.current[registration.id] ?? 0) > 4 * 60_000
    );
    if (stale.length === 0) return;

    const urlsByPath = await getVisitorImageSignedUrls(
      "visitor-faces",
      stale.map((registration) => registration.faceImageUri)
    ).catch(() => ({}) as Record<string, string>);

    const next: Record<string, string | null> = {};
    for (const registration of stale) {
      const url = urlsByPath[registration.faceImageUri] ?? null;
      next[registration.id] = url;
      if (url) faceUrlSignedAtRef.current[registration.id] = now;
    }
    setFaceUrls((prev) => ({ ...prev, ...next }));
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await getActiveVisitors();
      setActiveVisitors(data);
      void loadFaceUrls(data);
    } catch {
      setError("Unable to load active visitors.");
    } finally {
      setLoading(false);
    }
  }, [loadFaceUrls]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
      return undefined;
    }, [refresh])
  );

  const filteredActiveVisitors = useMemo(() => {
    const query = manualQuery.trim().toLowerCase();
    const byQuery = query
      ? activeVisitors.filter((visitor) => matchesManualQuery(visitor, query))
      : activeVisitors;

    // Station view is a display-only convenience for a rotating guard — it
    // only narrows this rendered list. QR scan resolution (handleBarcodeScanned)
    // and manual lookup (manualLookup) both read from the full activeVisitors
    // array above, not this filtered one, so a guard can still scan/checkout
    // a visitor from any station regardless of which station is selected here.
    const base = station === "All" ? byQuery : byQuery.filter((visitor) => visitor.building === station);

    // A scanned/looked-up visitor gets its own spotlight card below — drop it
    // from this list so the same visitor doesn't appear twice with two
    // Complete Checkout buttons.
    const withoutScanned = scannedVisitor
      ? base.filter((visitor) => visitor.id !== scannedVisitor.id)
      : base;

    // Overdue visitors (past pass expiration, still not checked out) surface
    // first so a guard working this list checks them out before newer
    // arrivals.
    return [...withoutScanned].sort((a, b) => {
      const aOverdue = isOverdue(a.expirationTime);
      const bOverdue = isOverdue(b.expirationTime);
      if (aOverdue === bOverdue) return 0;
      return aOverdue ? -1 : 1;
    });
  }, [manualQuery, activeVisitors, scannedVisitor, station]);

  // No face status is passed any more. "" maps to a NULL p_face_status in the
  // complete_checkout RPC: no automated comparison runs at checkout, so
  // recording 'Matched' would assert a check that never happened. The column
  // and its enum stay for rows written before this change.
  const handleComplete = async (visitor: VisitorRegistration) => {
    if (completingId) return;
    const id = visitor.id;

    try {
      setCompletingId(id);
      await completeCheckout(id, "");
    } catch (err) {
      const reason = err instanceof Error && err.message ? `\n\n${err.message}` : "";
      Alert.alert(`Unable to complete checkout.${reason}`);
      // The visitor may have been checked out by another guard in the
      // meantime — reload so a stale card doesn't linger, and drop the
      // spotlight card if they're no longer active.
      try {
        const latest = await getActiveVisitors();
        setActiveVisitors(latest);
        void loadFaceUrls(latest);
        setScannedVisitor((current) =>
          current && !latest.some((item) => item.id === current.id) ? null : current
        );
      } catch {
        // Best effort; the guard can pull Refresh.
      }
      setCompletingId(null);
      return;
    }

    // The checkout itself already succeeded server-side at this point — a
    // failure below is just a stale-list refresh, not a failed checkout, so it
    // must not surface as "Unable to complete checkout."
    setScannedVisitor(null);
    setScanMessage("");
    Alert.alert(`Checkout completed — ${visitor.fullName} (${visitor.visitorPassNumber}).`);
    await refresh().catch(() => setError("Checkout completed, but the list failed to refresh."));
    setCompletingId(null);
  };

  const openScanner = async () => {
    const result = permission?.granted ? permission : await requestPermission();

    if (!result?.granted) {
      setScannerState("idle");
      setScanMessage(
        "Camera permission was denied. You can continue with manual checkout."
      );
      return;
    }

    setScanMessage("");
    setScannerState("camera");
  };

  const closeScanner = () => {
    setScannerState("idle");
    setScannerBusy(false);
    scanLockRef.current = false;
  };

  const handleBarcodeScanned = async ({ data }: { data: string }) => {
    if (scanLockRef.current || scannerBusy) return;
    scanLockRef.current = true;
    setScannerBusy(true);

    try {
      const payload = parseQRValue(data);
      if (!payload?.visitorId || !payload.visitorPassNumber) {
        setScannerState("idle");
        Alert.alert("Invalid or expired QR.");
        return;
      }

      let visitor: VisitorRegistration | null;
      try {
        visitor = await getVisitorPassByVisitorId(payload.visitorId);
      } catch {
        setScannerState("idle");
        Alert.alert("Unable to look up this visitor. Please check your connection and try again.");
        return;
      }

      if (
        !visitor ||
        visitor.registrationStatus !== "Active" ||
        visitor.qrStatus !== "Active" ||
        visitor.visitorPassNumber !== payload.visitorPassNumber
      ) {
        setScannerState("idle");
        Alert.alert("Invalid or expired QR.");
        return;
      }

      const expirationStatus = getExpirationStatus(visitor.expirationTime);
      setScannedVisitor(visitor);
      void loadFaceUrls([visitor]);

      if (expirationStatus === "Expired") {
        setScanMessage("This QR is expired. Check the photo against the person in front of you.");
        Alert.alert(
          "Expired pass",
          "This visitor's pass has expired. Compare the photo on screen with the person in front of you before completing checkout."
        );
      } else {
        setScanMessage("QR scanned successfully.");
      }

      setScannerState("idle");
    } catch {
      setScannerState("idle");
      Alert.alert("Invalid or expired QR.");
    } finally {
      setScannerBusy(false);
      scanLockRef.current = false;
    }
  };

  const manualLookup = async () => {
    const query = manualQuery.trim().toLowerCase();
    if (!query) {
      setScanMessage("Enter a name or pass number to search manually.");
      return;
    }

    const found = activeVisitors.find((visitor) => matchesManualQuery(visitor, query));

    if (!found) {
      setScanMessage("No matching active visitor found.");
      return;
    }

    setScannedVisitor(found);
    void loadFaceUrls([found]);
    setScanMessage("Manual visitor lookup loaded.");
  };

  const renderCompleteButton = (visitor: VisitorRegistration) => (
    <Pressable
      style={({ pressed }) => [
        styles.completeButton,
        pressed && styles.completeButtonActive,
        !!completingId && styles.completeButtonDisabled
      ]}
      disabled={!!completingId}
      onPress={() => void handleComplete(visitor)}
    >
      <Text style={styles.completeButtonText}>
        {completingId === visitor.id ? "Completing..." : "Complete Checkout"}
      </Text>
    </Pressable>
  );

  return (
    <AppBackground>
      <SafeAreaView style={styles.flex} edges={["top", "bottom", "left", "right"]}>
      <View style={styles.screenHeader}>
        <BackButton />
        <Text style={styles.screenHeaderTitle}>Checkout Verification</Text>
      </View>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={loading}
            onRefresh={() => void refresh()}
            tintColor={NEU_DARK.emerald}
            colors={[NEU_DARK.emerald]}
          />
        }
      >
        <View style={styles.card}>
          <Pressable
            style={({ pressed }) => [
              styles.refreshButton,
              (pressed || refreshHovered) && styles.refreshButtonActive
            ]}
            onPress={() => void refresh()}
            onHoverIn={() => setRefreshHovered(true)}
            onHoverOut={() => setRefreshHovered(false)}
          >
            <Text style={[styles.refreshText, (refreshHovered || false) && styles.refreshTextActive]}>Refresh</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.scanButton,
              (pressed || scanHovered) && styles.scanButtonActive
            ]}
            onPress={openScanner}
            onHoverIn={() => setScanHovered(true)}
            onHoverOut={() => setScanHovered(false)}
          >
            <Text style={[styles.scanButtonText, (scanHovered || false) && styles.scanButtonTextActive]}>Scan Visitor QR</Text>
          </Pressable>

          {scanMessage ? <Text style={styles.note}>{scanMessage}</Text> : null}

          <StationFilterBar value={station} onChange={setStation} />

          {scannerState === "camera" ? (
            <View style={styles.cameraShell}>
              <CameraView
                style={styles.camera}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                onBarcodeScanned={handleBarcodeScanned}
              />
              <Pressable
                style={({ pressed }) => [
                  styles.secondaryButton,
                  (pressed || secondaryHovered) && styles.secondaryButtonActive
                ]}
                onPress={closeScanner}
                onHoverIn={() => setSecondaryHovered(true)}
                onHoverOut={() => setSecondaryHovered(false)}
              >
                <Text style={[styles.secondaryText, (secondaryHovered || false) && styles.secondaryTextActive]}>Close Scanner</Text>
              </Pressable>
            </View>
          ) : null}

          <Text style={styles.sectionTitle}>Manual Checkout Search</Text>
          <View style={styles.searchRow}>
            <TextInput
              value={manualQuery}
              onChangeText={setManualQuery}
              placeholder="Type a name or pass number"
              placeholderTextColor={NEU_DARK.textMuted}
              style={styles.searchBox}
            />
            <Pressable
              style={({ pressed }) => [
                styles.secondaryButton,
                (pressed || secondaryHovered) && styles.secondaryButtonActive
              ]}
              onPress={manualLookup}
              onHoverIn={() => setSecondaryHovered(true)}
              onHoverOut={() => setSecondaryHovered(false)}
            >
              <Text style={[styles.secondaryText, (secondaryHovered || false) && styles.secondaryTextActive]}>Search</Text>
            </Pressable>
          </View>

          {/* The spotlight card: whoever was just scanned or looked up. Name,
              pass number and the registered selfie are deliberately the three
              biggest things on it — this photo, against the person standing
              there, is the identity check at the exit. */}
          {scannedVisitor ? (
            <View
              style={[
                styles.scannedCard,
                isOverdue(scannedVisitor.expirationTime) && styles.itemCardOverdue
              ]}
            >
              <View style={styles.badgeRow}>
                <Text style={styles.sectionTitle}>Scanned Visitor</Text>
                {isOverdue(scannedVisitor.expirationTime) ? (
                  <View style={styles.overdueBadge}>
                    <Text style={styles.overdueBadgeText}>Overdue</Text>
                  </View>
                ) : null}
              </View>
              {isOverdue(scannedVisitor.expirationTime) ? (
                <Text style={styles.overdueNote}>
                  Past pass expiration and not checked out — please follow up.
                </Text>
              ) : null}

              <Text style={styles.spotlightName}>{scannedVisitor.fullName}</Text>
              <Text style={styles.spotlightPass}>{scannedVisitor.visitorPassNumber}</Text>

              {faceUrls[scannedVisitor.id] ? (
                <Image
                  source={{ uri: faceUrls[scannedVisitor.id]! }}
                  style={styles.spotlightPhoto}
                  resizeMode="cover"
                />
              ) : (
                <View style={[styles.spotlightPhoto, styles.spotlightPhotoEmpty]}>
                  <Text style={styles.itemText}>Photo unavailable — tap Refresh</Text>
                </View>
              )}

              <Text style={styles.spotlightPrompt}>
                Does this photo match the person in front of you?
              </Text>
              <RegistrationCheckBadge visitor={scannedVisitor} />

              <Text style={styles.itemText}>Purpose: {scannedVisitor.purposeOfVisit}</Text>
              <Text style={styles.itemText}>Building: {scannedVisitor.building}</Text>
              {scannedVisitor.accompanyingMinors > 0 ? (
                <Text style={styles.itemText}>
                  Accompanying Minors: {scannedVisitor.accompanyingMinors}
                </Text>
              ) : null}
              <Text style={styles.itemText}>
                Time In: {formatDate(scannedVisitor.timeIn)}
              </Text>
              <Text style={styles.itemText}>
                Expiration: {formatDate(scannedVisitor.expirationTime)}
              </Text>
              <Text style={styles.itemText}>QR Status: {scannedVisitor.qrStatus}</Text>

              {renderCompleteButton(scannedVisitor)}
            </View>
          ) : null}

          {loading && activeVisitors.length === 0 ? (
            <Text style={styles.body}>Loading active visitors...</Text>
          ) : error ? (
            <Text style={styles.body}>{error}</Text>
          ) : activeVisitors.length === 0 ? (
            <Text style={styles.body}>No active visitors.</Text>
          ) : (
            <View style={styles.listGap}>
              {filteredActiveVisitors.length === 0 ? (
                <Text style={styles.body}>No matching visitors.</Text>
              ) : (
                filteredActiveVisitors.map((visitor) => {
                  const overdue = isOverdue(visitor.expirationTime);
                  return (
                  <View key={visitor.id} style={[styles.itemCard, overdue && styles.itemCardOverdue]}>
                    <View style={styles.badgeRow}>
                      <Text style={styles.itemTitle}>{visitor.fullName}</Text>
                      {overdue ? (
                        <View style={styles.overdueBadge}>
                          <Text style={styles.overdueBadgeText}>Overdue</Text>
                        </View>
                      ) : null}
                    </View>
                    {overdue ? (
                      <Text style={styles.overdueNote}>
                        Past pass expiration and not checked out — please follow up.
                      </Text>
                    ) : null}
                    <Text style={styles.itemText}>
                      Purpose: {visitor.purposeOfVisit}
                    </Text>
                    <Text style={styles.itemText}>Building: {visitor.building}</Text>
                    {visitor.accompanyingMinors > 0 ? (
                      <Text style={styles.itemText}>
                        Accompanying Minors: {visitor.accompanyingMinors}
                      </Text>
                    ) : null}
                    <Text style={styles.itemText}>
                      Visitor Pass: {visitor.visitorPassNumber}
                    </Text>
                    <Text style={styles.itemText}>
                      Time In: {formatDate(visitor.timeIn)}
                    </Text>
                    <Text style={styles.itemText}>
                      Expiration: {formatDate(visitor.expirationTime)}
                    </Text>

                    {faceUrls[visitor.id] ? (
                      <Image source={{ uri: faceUrls[visitor.id]! }} style={styles.thumbnail} />
                    ) : null}

                    {renderCompleteButton(visitor)}
                  </View>
                  );
                })
              )}
            </View>
          )}

        </View>
      </ScrollView>
      </KeyboardAvoidingView>
      </SafeAreaView>
    </AppBackground>
  );
}

// What the automated comparison concluded when this visitor registered, so the
// guard knows whether the photo they are looking at was machine-matched to the
// ID or passed on a human's judgement at approval. Not a gate on anything —
// both states complete a checkout the same way.
function RegistrationCheckBadge({ visitor }: { visitor: VisitorRegistration }) {
  const matched = visitor.faceVerificationStatus === "Matched";
  const score = visitor.idFaceMatchScore;

  return (
    <View style={matched ? styles.checkBadgeOk : styles.checkBadgeNeutral}>
      <Text style={matched ? styles.checkBadgeOkText : styles.checkBadgeNeutralText}>
        {matched && typeof score === "number"
          ? `Face matched ID at registration — ${Math.round(score)}%`
          : matched
            ? "Face matched ID at registration"
            : "Verified by guard at approval"}
      </Text>
    </View>
  );
}

function matchesManualQuery(request: VisitorRegistration, lowerCaseQuery: string) {
  return (
    request.fullName.toLowerCase().includes(lowerCaseQuery) ||
    request.visitorPassNumber.toLowerCase().includes(lowerCaseQuery)
  );
}

function formatDate(value: string) {
  if (!value) return "-";
  return new Date(value).toLocaleString();
}

const styles = StyleSheet.create({
  flex: {
    flex: 1
  },
  screenHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 4
  },
  screenHeaderTitle: {
    fontSize: 18,
    fontWeight: "800",
    color: NEU_DARK.white
  },
  scrollContent: {
    padding: 20,
    paddingBottom: 32
  },
  card: {
    backgroundColor: NEU_DARK.card,
    padding: 20,
    borderRadius: 20,
    gap: 12,
    borderWidth: 1,
    borderColor: NEU_DARK.cardBorder
  },
  body: {
    fontSize: 14,
    color: NEU_DARK.textMuted
  },
  note: {
    fontSize: 12,
    color: NEU_DARK.textFaint
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: NEU_DARK.white,
    marginTop: 4
  },
  cameraShell: {
    gap: 12,
    marginTop: 4
  },
  camera: {
    height: 280,
    borderRadius: 12,
    overflow: "hidden"
  },
  scanButton: {
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: NEU_DARK.emeraldStrong,
    alignItems: "center"
  },
  scanButtonActive: {
    backgroundColor: "#0C8A62"
  },
  scanButtonText: {
    color: "#04150C",
    fontSize: 15,
    fontWeight: "700"
  },
  scanButtonTextActive: {
    color: "#04150C"
  },
  refreshButton: {
    paddingVertical: 10,
    borderRadius: 12,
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
  refreshTextActive: {
    color: NEU_DARK.emerald
  },
  secondaryButton: {
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    backgroundColor: "rgba(255,255,255,0.05)",
    alignItems: "center"
  },
  secondaryButtonActive: {
    borderColor: NEU_DARK.emerald,
    backgroundColor: NEU_DARK.emeraldSoft
  },
  secondaryText: {
    color: NEU_DARK.white,
    fontSize: 14,
    fontWeight: "600"
  },
  secondaryTextActive: {
    color: NEU_DARK.emerald
  },
  searchRow: {
    flexDirection: "row",
    gap: 12,
    alignItems: "center"
  },
  searchBox: {
    flex: 1,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 12,
    backgroundColor: NEU_DARK.inputBg,
    color: NEU_DARK.white
  },
  listGap: {
    gap: 12
  },
  itemCard: {
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    borderRadius: 12,
    padding: 16,
    gap: 6,
    backgroundColor: NEU_DARK.card
  },
  itemCardOverdue: {
    borderColor: "#ef4444"
  },
  badgeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8
  },
  overdueBadge: {
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 999,
    backgroundColor: "rgba(239, 68, 68, 0.15)"
  },
  overdueBadgeText: {
    fontSize: 12,
    color: "#ef4444",
    fontWeight: "700"
  },
  overdueNote: {
    fontSize: 12,
    color: "#ef4444",
    fontWeight: "600"
  },
  scannedCard: {
    borderWidth: 1,
    borderColor: NEU_DARK.emerald,
    borderRadius: 12,
    padding: 16,
    gap: 6,
    backgroundColor: NEU_DARK.emeraldSoft
  },
  spotlightName: {
    fontSize: 22,
    fontWeight: "800",
    color: NEU_DARK.white
  },
  spotlightPass: {
    fontSize: 18,
    fontWeight: "700",
    color: NEU_DARK.emerald,
    letterSpacing: 1
  },
  // Large on purpose: at the exit this photo is the identity check, so it is
  // sized to be compared at arm's length rather than squinted at.
  spotlightPhoto: {
    width: "100%",
    height: 320,
    borderRadius: 12,
    backgroundColor: "rgba(255,255,255,0.08)",
    marginTop: 6,
    marginBottom: 2
  },
  spotlightPhotoEmpty: {
    alignItems: "center",
    justifyContent: "center"
  },
  spotlightPrompt: {
    fontSize: 15,
    fontWeight: "700",
    color: NEU_DARK.white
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
  thumbnail: {
    width: 120,
    height: 120,
    borderRadius: 8,
    backgroundColor: "rgba(255,255,255,0.08)",
    marginTop: 4
  },
  checkBadgeOk: {
    borderWidth: 1,
    borderColor: NEU_DARK.emeraldStrong,
    backgroundColor: NEU_DARK.emeraldSoft,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8
  },
  checkBadgeOkText: {
    fontSize: 12,
    fontWeight: "700",
    color: NEU_DARK.emerald
  },
  checkBadgeNeutral: {
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    backgroundColor: "rgba(255,255,255,0.05)",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8
  },
  checkBadgeNeutralText: {
    fontSize: 12,
    fontWeight: "700",
    color: NEU_DARK.textMuted
  },
  completeButton: {
    marginTop: 8,
    paddingVertical: 14,
    borderRadius: 12,
    backgroundColor: NEU_DARK.emeraldStrong,
    alignItems: "center"
  },
  completeButtonActive: {
    backgroundColor: "#0C8A62"
  },
  completeButtonDisabled: {
    opacity: 0.6
  },
  completeButtonText: {
    color: "#04150C",
    fontSize: 15,
    fontWeight: "800"
  }
});
