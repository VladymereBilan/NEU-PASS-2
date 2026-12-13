import { redirect } from "next/navigation";
import { AdminShell } from "@/components/AdminShell";
import { createClient } from "@/lib/supabase/server";

// Two roles reach this console since the superadmin split: 'admin' and
// 'superadmin'. See docs/ROLES_AND_PERMISSIONS.md. The role is read from
// profiles rather than inferred from the username — isSuperuserUsername() is no
// longer an authorization concept now that the role is real.
const CONSOLE_ROLES = ["admin", "superadmin"] as const;
type ConsoleRole = (typeof CONSOLE_ROLES)[number];

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("account_type, username, account_status")
    .eq("id", user.id)
    .maybeSingle();

  const role = profile?.account_type as ConsoleRole | undefined;

  if (!role || !CONSOLE_ROLES.includes(role)) {
    redirect("/login");
  }

  // The superadmin role is exempt from the Active requirement so break-glass
  // recovery still works if the account was blocked directly in the database.
  // requireAdmin() now applies the same exemption, which is what resolves the
  // inconsistency recorded in docs/ROLES_AND_PERMISSIONS.md section 4: before,
  // this layout let such an account in while every Server Action refused it.
  if (role !== "superadmin" && profile?.account_status !== "Active") {
    redirect("/login");
  }

  return (
    <AdminShell adminUsername={profile?.username ?? role} accountType={role}>
      {children}
    </AdminShell>
  );
}
