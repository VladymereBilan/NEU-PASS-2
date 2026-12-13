import { headers } from "next/headers";

// Shown by middleware.ts (as a 403 rewrite) when a request arrives from
// outside the configured NEU network ranges. Deliberately says nothing about
// which ranges are allowed or what the system does — the one concrete detail
// is the caller's own IP, which they already know, and which is what NEU IT
// needs in order to allowlist a legitimate location.
export const metadata = {
  title: "Access Restricted · NEU PASS"
};

export default async function AccessRestrictedPage() {
  const requestHeaders = await headers();
  const clientIp = requestHeaders.get("x-neu-pass-client-ip")?.trim();

  return (
    <main
      className="flex min-h-screen flex-col items-center justify-center bg-[#040f0a] px-6 text-center text-white"
      style={{
        backgroundImage:
          "linear-gradient(rgba(3, 15, 9, 0.82), rgba(3, 15, 9, 0.88)), url('/NEWERABG.jpg')",
        backgroundPosition: "center",
        backgroundSize: "cover",
        backgroundRepeat: "no-repeat",
        backgroundAttachment: "fixed"
      }}
    >
      <div className="w-full max-w-md rounded-[22px] border border-emerald-500/25 bg-[#0a1f14]/85 p-8 shadow-[0_25px_70px_rgba(0,0,0,0.55)] backdrop-blur-md">
        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            className="h-7 w-7"
          >
            <rect x="5" y="10.5" width="14" height="9" rx="2" />
            <path strokeLinecap="round" d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
          </svg>
        </div>

        <div className="text-[11px] font-bold uppercase tracking-[0.28em] text-emerald-400">
          Network Restricted
        </div>
        <h1 className="mt-2 text-2xl font-extrabold tracking-tight text-white">
          Access restricted to the NEU network
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-gray-400">
          NEU PASS can only be opened from inside New Era University&apos;s network. Please
          reconnect to NEU Wi-Fi or a campus workstation and try again.
        </p>

        {clientIp ? (
          <div className="mt-6 rounded-xl border border-emerald-500/20 bg-[#04150c]/70 px-4 py-3">
            <div className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-500">
              Your IP address
            </div>
            <div className="mt-1 font-mono text-sm text-emerald-300">{clientIp}</div>
          </div>
        ) : null}

        <p className="mt-6 text-xs leading-relaxed text-gray-500">
          If you are on campus and still seeing this, give the address above to the NEU IT office
          so it can be added to the allowed ranges.
        </p>
      </div>

      <div className="mt-8 text-xs text-gray-500">
        © 2026 New Era University · NEU PASS · All rights reserved
      </div>
    </main>
  );
}
