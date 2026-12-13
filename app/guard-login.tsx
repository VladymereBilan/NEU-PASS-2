import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { Redirect, useRouter } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useAuth } from "../src/context/AuthContext";
import { guardUsernameToEmail } from "../src/lib/guardAuth";
import { supabase } from "../src/lib/supabaseClient";
import { AuthScreen } from "../src/components/auth/AuthScreen";
import { BrandHeader } from "../src/components/auth/BrandHeader";
import { AuthField } from "../src/components/auth/AuthField";
import { authStyles } from "../src/components/auth/authStyles";
import BackButton from "../src/components/BackButton";
import { NEU_DARK } from "../src/theme/brand";

export default function GuardLoginScreen() {
  const router = useRouter();
  const { role, loading: authLoading } = useAuth();
  const [isHovered, setIsHovered] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // Ticks `now` every second while a lockout is active so the "Try again in
  // Xs" message actually counts down instead of showing a value frozen at
  // whatever it was when the lockout started.
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!lockedUntil) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [lockedUntil]);

  const lockedSecondsLeft = lockedUntil ? Math.max(0, Math.ceil((lockedUntil - now) / 1000)) : 0;
  const isLocked = lockedSecondsLeft > 0;

  useEffect(() => {
    if (lockedUntil && !isLocked) {
      setLockedUntil(null);
      setError("");
    }
  }, [lockedUntil, isLocked]);

  if (authLoading) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator />
      </View>
    );
  }

  if (role === "guard") {
    return <Redirect href="/(guard)/home" />;
  }

  const handleLogin = async () => {
    if (!username.trim() || !password.trim()) {
      setError("Enter your username and password.");
      return;
    }

    try {
      setLoading(true);
      setError("");

      const { data: attemptRows, error: attemptError } = await supabase.rpc("guard_login_attempt", {
        p_username: username,
        p_password: password
      });
      if (attemptError) throw new Error("Unable to reach the login service. Please try again.");

      const attempt = attemptRows?.[0];
      if (attempt?.status === "locked") {
        setLockedUntil(new Date(attempt.locked_until).getTime());
        setNow(Date.now());
        Alert.alert("Guard Login", "Too many failed attempts. Please wait before trying again.");
        return;
      }
      if (attempt?.status === "blocked") {
        throw new Error("This guard account is blocked by admin.");
      }
      // guard_login_attempt returns 'network' when the source-IP gate is switched
      // on and this device is outside the allowed ranges (see
      // supabase/guard-login-network-gate-migration.sql). Handled explicitly
      // because the fall-through below would otherwise tell a guard standing on
      // campus with correct credentials that their password is wrong.
      if (attempt?.status === "network") {
        throw new Error(
          "Guard sign-in is only allowed from the NEU network. Connect to campus Wi-Fi and try again, or contact your administrator."
        );
      }
      if (attempt?.status !== "ok") {
        throw new Error("Invalid guard username or password.");
      }

      const { data, error: authError } = await supabase.auth.signInWithPassword({
        email: guardUsernameToEmail(username),
        password
      });
      if (authError || !data.user) throw new Error("Invalid guard username or password.");

      const { data: profile } = await supabase
        .from("profiles")
        .select("account_status")
        .eq("id", data.user.id)
        .maybeSingle();

      if (profile?.account_status === "Blocked") {
        await supabase.auth.signOut();
        throw new Error("This guard account is blocked by admin.");
      }

      router.replace("/(guard)/home");
    } catch (exception) {
      const message = exception instanceof Error ? exception.message : "Unable to log in.";
      setError(message);
      Alert.alert("Guard Login", message);
    } finally {
      setLoading(false);
    }
  };

  const displayError = isLocked ? `Too many failed attempts. Try again in ${lockedSecondsLeft}s.` : error;

  return (
    <AuthScreen>
      <BackButton />
      <BrandHeader
        eyebrow="NEU PASS · STAFF ACCESS"
        title="Guard Sign In"
        subtitle="Enter the account details provided by your NEU administrator."
      />

      <AuthField
        label="Username"
        value={username}
        onChangeText={setUsername}
        icon="account"
        autoCapitalize="none"
        placeholder="Enter your guard username"
        helperText="Use the username given to you by your administrator."
      />
      <AuthField
        label="Password"
        value={password}
        onChangeText={setPassword}
        icon="lock"
        secureTextEntry
        placeholder="Enter your password"
      />

      {displayError ? <Text style={authStyles.error}>{displayError}</Text> : null}

      <Pressable
        style={({ pressed }) => [
          authStyles.primaryButton,
          isHovered && authStyles.primaryButtonHover,
          pressed && authStyles.primaryButtonPressed,
          (loading || isLocked) && authStyles.primaryButtonDisabled
        ]}
        onPress={handleLogin}
        onHoverIn={() => setIsHovered(true)}
        onHoverOut={() => setIsHovered(false)}
        disabled={loading || isLocked}
      >
        <Text style={authStyles.primaryButtonText}>
          {loading ? "Signing in..." : isLocked ? `Try again in ${lockedSecondsLeft}s` : "Sign In"}
        </Text>
      </Pressable>

      <View style={styles.helpBox}>
        <MaterialCommunityIcons name="information-outline" size={16} color={NEU_DARK.emerald} />
        <Text style={styles.helpText}>
          Having trouble signing in? Ask your shift supervisor or NEU administrator to check your
          account.
        </Text>
      </View>
    </AuthScreen>
  );
}

const styles = StyleSheet.create({
  helpBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    marginTop: 4,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: NEU_DARK.border,
    backgroundColor: NEU_DARK.emeraldSoft
  },
  helpText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    color: NEU_DARK.textMuted
  }
});
