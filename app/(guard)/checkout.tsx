import { useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  Modal,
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
  getVisitorPassByVisitorId,
  logCheckoutOverride
} from "../../src/services/PrototypeRegistrationStore";
import { getExpirationStatus, isOverdue } from "../../src/services/ExpirationService";
import { getVisitorImageSignedUrls } from "../../src/lib/imageUpload";
import { compareFaces } from "../../src/services/FaceMatchService";
import { parseQRValue } from "../../src/services/QRService";
import { AppBackground } from "../../src/components/AppBackground";
import BackButton from "../../src/components/BackButton";
import { StationFilterBar } from "../../src/components/dashboard/StationFilterBar";
import { useStationFilter } from "../../src/hooks/useStationFilter";
import { NEU_DARK } from "../../src/theme/brand";
import type {
  FaceCheckoutVerificationStatus,
  VisitorRegistration
} from "../../src/types/VisitorRegistration";

type ScannerState = "idle" | "camera";

export default function CheckoutVerificationScreen() {
  const [activeVisitors, setActiveVisitors] = useState<VisitorRegistration[]>([]);
  const [faceUrls, setFaceUrls] = useState<Record<string, string | null>>({});
  // Why there is no "selected status" state any more: the Matched /
  // Not Matched / Manual Review buttons are gone. A checkout is completed
  // either automatically by a high-confidence Rekognition match, or by the
  // explicit, reason-carrying override below. A guard no longer records a
  // face-match verdict by hand.
  //
  // attemptState tracks, per visitor, whether face verification has been
  // tried and how it ended. The override is only offered once an attempt has
  // actually failed, so the normal path stays "verify the face", not "skip".
  const [attemptState, setAttemptState] = useState<
    Record<string, "unmatched" | "error">
  >({});
  const [overrideFor, setOverrideFor] = useState<string | null>(null);
  const [overrideReason, setOverrideReason] = useState("");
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
  const [liveCaptureFor, setLiveCaptureFor] = useState<string | null>(null);
  const [liveCameraReady, setLiveCameraReady] = useState(false);
  const [matchingFor, setMatchingFor] = useState<string | null>(null);
  const [completingId, setCompletingId] = useState<string | null>(null);
  const [matchScores, setMatchScores] = useState<Record<string, number | null>>({});
  const [matchReasons, setMatchReasons] = useState<Record<string, string | undefined>>({});
  const [refreshHovered, setRefreshHovered] = useState(false);
  const [scanHovered, setScanHovered] = useState(false);
  const [captureHovered, setCaptureHovered] = useState(false);
  const [secondaryHovered, setSecondaryHovered] = useState(false);
  const { station, setStation } = useStationFilter();
  const liveCameraRef = useRef<any>(null);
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
    // from this list so its face-match controls (live camera, match state)
    // aren't rendered twice for the same id at once, which previously caused
    // two simultaneous CameraViews fighting over one shared camera ref.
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

  // `status` is always explicit now — "Matched" from an automatic
  // high-confidence comparison, or "Manual Review" from the documented
  // override. "Not Matched" is never written any more: a non-match does not
  // complete a checkout at all, it sends the guard back to retry or to
  // escalate. The enum value stays in the schema for rows written before this
  // change.
  const handleComplete = async (
    id: string,
    status: FaceCheckoutVerificationStatus,
    completionMessage = "Checkout completed.",
    overrideReasonText?: string
  ) => {
    if (completingId) return;
    try {
      setCompletingId(id);
      await completeCheckout(id, status);
    } catch (err) {
      const reason = err instanceof Error && err.message ? `

${err.message}` : "";
      Alert.alert(`Unable to complete checkout.${reason}`);
      // The visitor may have been checked out by another guard in the
      // meantime — reload so a stale card doesn't linger, and drop the
      // spotlight card if they're no longer active.
      try {
        const latest = await getActiveVisitors();
        setActiveVisitors(latest);
        void loadFaceUrls(latest);
        setScannedVisitor((current) =>
          current && !latest.some((visitor) => visitor.id === current.id) ? null : current
        );
      } catch {
        // Best effort; the guard can pull Refresh.
      }
      setCompletingId(null);
      return;
    }

    // The checkout itself already succeeded server-side at this point — a
    // failure here is just a stale-list refresh, not a failed checkout, so
    // it must not surface as "Unable to complete checkout."

    // Record the typed justification for an override. Best effort and
    // deliberately after the fact: the checkout has already happened, so
    // failing here must not tell the guard it did not. The checkout event
    // itself is logged regardless by the log_visitor_registration_change
    // trigger; only the reason would be missing.
    if (overrideReasonText) {
      try {
        await logCheckoutOverride(id, overrideReasonText);
      } catch {
        setError(
          "Checkout completed, but the override reason could not be saved to the audit log."
        );
      }
    }

    setScannedVisitor(null);
    setScanMessage("");
    Alert.alert(completionMessage);
    await refresh().catch(() => setError("Checkout completed, but the list failed to refresh."));
    setCompletingId(null);
  };

  const openLiveCapture = async (id: string) => {
    // Keep one comparison in flight at a time so the guard cannot start
    // multiple expensive image uploads from the same checkout screen.
    if (matchingFor) {
      Alert.alert("Please wait for the current face comparison to finish.");
      return;
    }
    // Also block opening a second visitor's camera while one is already
    // open — otherwise tapping another row silently swaps whose camera is
    // showing, with no message, risking confusion about who is being
    // photographed.
    if (liveCaptureFor && liveCaptureFor !== id) {
      Alert.alert("Please finish or cancel the current live photo capture first.");
      return;
    }
    const result = permission?.granted ? permission : await requestPermission();
    if (!result?.granted) {
      // Counts as a failed attempt: without a camera the guard can never
      // reach a match, so the override has to become available or the visitor
      // could never be checked out at all.
      setAttemptState((prev) => ({ ...prev, [id]: "error" }));
      Alert.alert(
        "Camera unavailable",
        "Camera permission was denied, so face verification cannot run. You can complete this checkout without face verification, giving a reason."
      );
      return;
    }
    // Clear any prior comparison result for this visitor — otherwise, if the
    // new capture's compareFaces call fails before setMatchScores/setMatchReasons
    // run, the old result stays on screen looking like it's still current.
    setMatchScores((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setMatchReasons((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setAttemptState((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setLiveCameraReady(false);
    setLiveCaptureFor(id);
  };

  const captureLivePhoto = async (id: string) => {
    if (!liveCameraRef.current || !liveCameraReady) return;

    try {
      const photo = await liveCameraRef.current.takePictureAsync({
        quality: 0.7
      });
      setLiveCaptureFor(null);
      if (!photo?.uri) {
        Alert.alert("No photo was captured. Please tap \"Verify Face\" and try again.");
        return;
      }

      // Set the lock as soon as we have a photo so a second comparison cannot
      // start while this request is preparing the live image.
      setMatchingFor(id);

      const result = await compareFaces(id, photo.uri);
      setMatchScores((prev) => ({ ...prev, [id]: result.score }));
      setMatchReasons((prev) => ({ ...prev, [id]: result.reason }));

      if (result.autoComplete) {
        const similarityPercent = Math.round(result.score as number);
        await handleComplete(
          id,
          "Matched",
          `Face verified (${similarityPercent}% similarity) — checkout completed.`
        );
        return;
      }

      // Not a match, or a technical failure. Either way the guard is offered
      // a retry first and the reasoned override second — never a button that
      // silently records "Not Matched" and completes anyway.
      setAttemptState((prev) => ({
        ...prev,
        [id]: result.result === "ERROR" ? "error" : "unmatched"
      }));
    } catch {
      setAttemptState((prev) => ({ ...prev, [id]: "error" }));
      Alert.alert(
        "Face verification failed",
        "The comparison could not be completed. You can retry, or complete this checkout without face verification and give a reason."
      );
    } finally {
      setMatchingFor(null);
    }
  };

  const openOverrideDialog = (id: string) => {
    if (completingId) return;
    setOverrideReason("");
    setOverrideFor(id);
  };

  const closeOverrideDialog = () => {
    if (completingId) return;
    setOverrideFor(null);
    setOverrideReason("");
  };

  const handleOverrideComplete = async () => {
    if (!overrideFor || completingId) return;
    const reason = overrideReason.trim();
    if (!reason) {
      Alert.alert(
        "Reason required",
        "Enter why this checkout is being completed without face verification."
      );
      return;
    }

    const id = overrideFor;
    setOverrideFor(null);
    setOverrideReason("");
    // Recorded as "Manual Review", not "Not Matched": nothing here establishes
    // that the faces failed to match, only that verification did not complete.
    await handleComplete(
      id,
      "Manual Review",
      "Checkout completed without face verification. The reason has been logged.",
      reason
    );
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
        setScanMessage("This QR is expired. Verify this visitor's face before checkout.");
        Alert.alert(
          "Expired pass",
          "This visitor's pass has expired. Verify their face before completing checkout."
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
    setScanMessage("Manual visitor lookup loaded.");
  };

  const renderFaceMatchControls = (id: string) => {
    if (liveCaptureFor === id) {
      return (
        <View style={styles.cameraShell}>
          <CameraView
            key={id}
            ref={liveCameraRef}
            style={styles.camera}
            facing="front"
            onCameraReady={() => setLiveCameraReady(true)}
            onMountError={(error) => {
              setLiveCameraReady(false);
              setLiveCaptureFor(null);
              Alert.alert(`Unable to start camera: ${error.message}`);
            }}
          />
          <Pressable
            style={({ pressed }) => [
              styles.scanButton,
              (pressed || captureHovered) && styles.scanButtonActive,
              !liveCameraReady && styles.scanButtonDisabled
            ]}
            onPress={() => void captureLivePhoto(id)}
            onHoverIn={() => setCaptureHovered(true)}
            onHoverOut={() => setCaptureHovered(false)}
            disabled={!liveCameraReady}
          >
            <Text style={[styles.scanButtonText, captureHovered && styles.scanButtonTextActive]}>
              {liveCameraReady ? "Capture" : "Starting Camera..."}
            </Text>
          </Pressable>
          <Pressable
            style={({ pressed }) => [
              styles.secondaryButton,
              (pressed || secondaryHovered) && styles.secondaryButtonActive
            ]}
            onPress={() => setLiveCaptureFor(null)}
            onHoverIn={() => setSecondaryHovered(true)}
            onHoverOut={() => setSecondaryHovered(false)}
          >
            <Text style={[styles.secondaryText, (secondaryHovered || false) && styles.secondaryTextActive]}>Cancel</Text>
          </Pressable>
        </View>
      );
    }

    if (matchingFor === id) {
      return (
        <View style={styles.matchingRow}>
          <ActivityIndicator />
          <Text style={styles.matchingText}>Comparing faces...</Text>
        </View>
      );
    }

    const attempt = attemptState[id];

    return (
      <View style={styles.matchSection}>
        {attempt ? (
          <View style={styles.matchFailedBox}>
            <Text style={styles.matchFailedTitle}>
              {attempt === "unmatched" ? "Face did not match" : "Face verification unavailable"}
            </Text>
            <Text style={styles.matchFailedText}>
              {attempt === "unmatched"
                ? `The live photo did not match this visitor's registered photo${
                    typeof matchScores[id] === "number"
                      ? ` (${Number(matchScores[id]).toFixed(1)}% similarity)`
                      : ""
                  }. Check that you photographed the right person and retry.`
                : `The comparison could not be completed${
                    matchReasons[id] ? `: ${matchReasons[id]}` : "."
                  } This is a technical problem, not a failed match.`}
            </Text>
            {attempt === "unmatched" ? (
              <Text style={styles.matchFailedNote}>
                If this is not the visitor the pass belongs to, do not complete the checkout —
                escalate to your supervisor.
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Retry is always the primary action, and is offered before the
            override below — the override exists so a visitor is never trapped
            on campus by a camera or an AWS outage, not as a quicker path. */}
        <Pressable
          style={({ pressed }) => [
            styles.secondaryButton,
            (pressed || secondaryHovered) && styles.secondaryButtonActive
          ]}
          onPress={() => void openLiveCapture(id)}
          onHoverIn={() => setSecondaryHovered(true)}
          onHoverOut={() => setSecondaryHovered(false)}
        >
          <Text style={[styles.secondaryText, (secondaryHovered || false) && styles.secondaryTextActive]}>
            {attempt ? "Retry Face Verification" : "Verify Face"}
          </Text>
        </Pressable>

        {attempt ? (
          <Pressable
            style={({ pressed }) => [styles.overrideButton, pressed && styles.overrideButtonActive]}
            disabled={!!completingId}
            onPress={() => openOverrideDialog(id)}
          >
            <Text style={styles.overrideText}>
              {completingId === id ? "Completing..." : "Complete Without Face Verification"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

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
              <Text style={styles.itemTitle}>{scannedVisitor.fullName}</Text>
              <Text style={styles.itemText}>
                Purpose: {scannedVisitor.purposeOfVisit}
              </Text>
              <Text style={styles.itemText}>Building: {scannedVisitor.building}</Text>
              {scannedVisitor.accompanyingMinors > 0 ? (
                <Text style={styles.itemText}>
                  Accompanying Minors: {scannedVisitor.accompanyingMinors}
                </Text>
              ) : null}
              <Text style={styles.itemText}>
                Visitor Pass: {scannedVisitor.visitorPassNumber}
              </Text>
              <Text style={styles.itemText}>
                Time In: {formatDate(scannedVisitor.timeIn)}
              </Text>
              <Text style={styles.itemText}>
                Expiration: {formatDate(scannedVisitor.expirationTime)}
              </Text>
              <Text style={styles.itemText}>QR Status: {scannedVisitor.qrStatus}</Text>
              {faceUrls[scannedVisitor.id] ? (
                <Image source={{ uri: faceUrls[scannedVisitor.id]! }} style={styles.thumbnail} />
              ) : null}
              {renderFaceMatchControls(scannedVisitor.id)}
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

                    {renderFaceMatchControls(visitor.id)}
                  </View>
                  );
                })
              )}
            </View>
          )}

        </View>
      </ScrollView>
      </KeyboardAvoidingView>

      {/* The only way to complete a checkout other than an automatic face
          match. It exists so a camera fault or an AWS outage can never trap a
          visitor on campus as permanently "Active" — not as a faster path, so
          it is gated behind a failed attempt and a written reason that lands
          in the audit log. */}
      <Modal
        visible={!!overrideFor}
        transparent
        animationType="fade"
        onRequestClose={closeOverrideDialog}
      >
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Complete without face verification</Text>
            <Text style={styles.modalBody}>
              Face verification did not succeed for this visitor. Enter why you are completing
              their checkout anyway — this is recorded in the audit log against your account.
            </Text>
            <TextInput
              value={overrideReason}
              onChangeText={setOverrideReason}
              placeholder="e.g. Camera fault; identity confirmed against ID photo by SO Reyes"
              placeholderTextColor={NEU_DARK.textMuted}
              multiline
              maxLength={500}
              autoFocus
              style={styles.reasonInput}
            />
            <View style={styles.modalActions}>
              <Pressable style={styles.cancelButton} onPress={closeOverrideDialog}>
                <Text style={styles.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={styles.confirmOverrideButton}
                disabled={!!completingId}
                onPress={() => void handleOverrideComplete()}
              >
                <Text style={styles.confirmOverrideText}>
                  {completingId ? "Completing..." : "Complete Checkout"}
                </Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
      </SafeAreaView>
    </AppBackground>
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
  scanButtonDisabled: {
    opacity: 0.6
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
  searchInput: {
    fontSize: 14,
    color: NEU_DARK.textMuted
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
  matchSection: {
    gap: 8,
    marginTop: 4
  },
  matchingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4
  },
  matchingText: {
    fontSize: 13,
    color: NEU_DARK.textMuted
  },
  matchFailedBox: {
    borderWidth: 1,
    borderColor: NEU_DARK.amber,
    backgroundColor: NEU_DARK.amberSoft,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4
  },
  matchFailedTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: NEU_DARK.amber
  },
  matchFailedText: {
    fontSize: 12,
    lineHeight: 17,
    color: NEU_DARK.white
  },
  matchFailedNote: {
    fontSize: 11,
    lineHeight: 16,
    color: NEU_DARK.textMuted
  },
  // Muted and outlined rather than a filled primary button: completing a
  // checkout without verification is the exception, and should not look like
  // the obvious thing to tap.
  overrideButton: {
    borderWidth: 1,
    borderColor: NEU_DARK.amber,
    borderRadius: 12,
    paddingVertical: 10,
    alignItems: "center",
    backgroundColor: "transparent"
  },
  overrideButtonActive: {
    backgroundColor: NEU_DARK.amberSoft
  },
  overrideText: {
    fontSize: 13,
    fontWeight: "700",
    color: NEU_DARK.amber
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(3, 15, 9, 0.75)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24
  },
  modalCard: {
    width: "100%",
    maxWidth: 420,
    borderWidth: 1,
    borderColor: NEU_DARK.cardBorder,
    borderRadius: 16,
    padding: 20,
    gap: 12,
    backgroundColor: "#0A1F14"
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: "800",
    color: NEU_DARK.white
  },
  modalBody: {
    fontSize: 13,
    lineHeight: 18,
    color: NEU_DARK.textMuted
  },
  reasonInput: {
    minHeight: 84,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    textAlignVertical: "top",
    backgroundColor: NEU_DARK.inputBg,
    color: NEU_DARK.white,
    fontSize: 13
  },
  modalActions: {
    flexDirection: "row",
    gap: 12
  },
  cancelButton: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    alignItems: "center"
  },
  cancelText: {
    fontSize: 13,
    fontWeight: "700",
    color: NEU_DARK.white
  },
  confirmOverrideButton: {
    flex: 1,
    paddingVertical: 11,
    borderRadius: 12,
    backgroundColor: NEU_DARK.amberStrong,
    alignItems: "center"
  },
  confirmOverrideText: {
    fontSize: 13,
    fontWeight: "700",
    color: "#04150C"
  }
});
