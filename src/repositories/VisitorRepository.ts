import { supabase } from "../lib/supabaseClient";
import type {
  FaceCheckoutVerificationStatus,
  VisitorRegistration
} from "../types/VisitorRegistration";

function mapRow(row: any): VisitorRegistration {
  return {
    id: row.id,
    fullName: row.full_name,
    address: row.address,
    contactNumber: row.contact_number,
    email: row.email,
    idType: row.id_type,
    idNumber: row.id_number,
    idImageUri: row.id_image_path || "",
    purposeOfVisit: row.purpose_of_visit,
    otherAgenda: row.other_agenda || "",
    building: row.building || "",
    accompanyingMinors: row.accompanying_minors || 0,
    consentAccepted: !!row.consent_accepted,
    ocrReviewed: !!row.ocr_reviewed,
    faceVerificationStatus: row.face_verification_status,
    idFaceMatchScore:
      typeof row.id_face_match_score === "number" ? row.id_face_match_score : null,
    faceImageUri: row.face_image_path || "",
    registrationStatus: row.registration_status,
    rejectionReason: row.rejection_reason || "",
    timeIn: row.time_in || "",
    visitorPassNumber: row.visitor_pass_number || "",
    qrStatus: row.qr_status,
    expirationTime: row.expiration_time || "",
    checkoutStatus: row.checkout_status,
    checkoutRequestedAt: row.checkout_requested_at || "",
    timeOut: row.time_out || "",
    faceCheckoutVerificationStatus: row.face_checkout_verification_status || "",
    redListFaceMatchScore:
      typeof row.red_list_face_match_score === "number" ? row.red_list_face_match_score : null,
    redListFaceMatchEntryId: row.red_list_face_match_entry_id || "",
    createdAt: row.created_at
  };
}

function unwrap<T>(data: T | null, error: { message: string } | null): T {
  if (error) throw new Error(error.message);
  if (data === null) throw new Error("No data returned.");
  return data;
}

export async function getVisitorById(id: string) {
  const { data, error } = await supabase
    .from("visitor_registrations")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return data ? mapRow(data) : null;
}

export type VisitorStatsRow = {
  purposeOfVisit: string;
  building: string;
  registrationStatus: string;
  checkoutStatus: string;
  qrStatus: string;
  timeIn: string;
  timeOut: string;
  expirationTime: string;
  createdAt: string;
};

// Reports screens only aggregate counts by status/purpose/building/date —
// selecting just those columns (instead of select("*")) keeps names,
// addresses, contact info, ID numbers, and image paths for every visitor
// ever registered off the wire, since nothing here needs them.
export async function getVisitorStatsRows(): Promise<VisitorStatsRow[]> {
  // PostgREST silently caps one response at 1,000 rows, which would quietly
  // truncate every report total once the table grows past that — so page
  // through in a stable order until a short page comes back.
  const PAGE_SIZE = 1000;
  const rows: any[] = [];

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("visitor_registrations")
      .select(
        "purpose_of_visit, building, registration_status, checkout_status, qr_status, time_in, time_out, expiration_time, created_at"
      )
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }

  return rows.map((row) => ({
    purposeOfVisit: row.purpose_of_visit,
    building: row.building || "",
    registrationStatus: row.registration_status,
    checkoutStatus: row.checkout_status,
    qrStatus: row.qr_status,
    timeIn: row.time_in || "",
    timeOut: row.time_out || "",
    expirationTime: row.expiration_time || "",
    createdAt: row.created_at
  }));
}

export async function getPendingVisitors() {
  const { data, error } = await supabase
    .from("visitor_registrations")
    .select("*")
    .eq("registration_status", "Pending")
    .order("created_at", { ascending: false });

  if (error) throw new Error(error.message);
  return (data || []).map(mapRow);
}

export async function getActiveVisitors() {
  const { data, error } = await supabase
    .from("visitor_registrations")
    .select("*")
    .eq("registration_status", "Active")
    .order("time_in", { ascending: false });

  if (error) throw new Error(error.message);
  return (data || []).map(mapRow);
}

// Fetches one page of completed visitors, requesting one extra row over
// `limit` so the caller can tell whether more pages remain without a
// separate (more expensive) exact-count query. Paginated by a `time_out`
// cursor rather than a numeric offset — the table keeps growing as other
// guards complete checkouts, and a numeric offset into a DESC-ordered list
// that's actively growing at the front skips/duplicates rows across pages.
export type CompletedVisitorsCursor = { timeOut: string; id: string };

export async function getCompletedVisitorsPage(
  cursor: CompletedVisitorsCursor | null,
  limit: number
) {
  let query = supabase
    .from("visitor_registrations")
    .select("*")
    .eq("checkout_status", "Completed")
    .order("time_out", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);

  if (cursor) {
    // A plain `.lt("time_out", cursor)` drops any row sharing the exact
    // same time_out as the page-boundary row (plausible at whole-second
    // resolution during rapid/bulk checkouts). Break ties with `id` so
    // every row is visited exactly once across pages: strictly earlier
    // time_out, OR the same time_out with a strictly earlier id.
    query = query.or(
      `time_out.lt.${cursor.timeOut},and(time_out.eq.${cursor.timeOut},id.lt.${cursor.id})`
    );
  }

  const { data, error } = await query;

  if (error) throw new Error(error.message);
  const rows = data || [];
  return {
    visitors: rows.slice(0, limit).map(mapRow),
    hasMore: rows.length > limit
  };
}

// Guards have a SELECT-only policy on visitor_red_list (see
// supabase/red-list-migration.sql); there is no insert/update/delete policy
// for them, so this is the only thing the guard app can do with the table.
// `removed_at is null` is the "still barred" filter — entries are lifted, not
// deleted.
export async function getActiveRedListEntries() {
  const { data, error } = await supabase
    .from("visitor_red_list")
    .select("id, full_name, id_type, id_number, id_number_normalized, reason, added_by_label, created_at")
    .is("removed_at", null)
    .order("created_at", { ascending: false });

  if (error) throw new Error(error.message);

  return (data || []).map((row: any) => ({
    id: row.id,
    fullName: row.full_name,
    idType: row.id_type,
    idNumber: row.id_number,
    idNumberNormalized: row.id_number_normalized || "",
    reason: row.reason,
    addedByLabel: row.added_by_label,
    createdAt: row.created_at
  }));
}

export async function approveVisitor(id: string) {
  const { data, error } = await supabase.rpc("approve_visitor", { p_id: id });
  return mapRow(unwrap(data, error));
}

export async function rejectVisitor(id: string, reason: string) {
  const { data, error } = await supabase.rpc("reject_visitor", {
    p_id: id,
    p_rejection_reason: reason
  });
  return mapRow(unwrap(data, error));
}

export async function requestCheckout(id: string) {
  const { data, error } = await supabase.rpc("request_checkout", { p_id: id });
  return mapRow(unwrap(data, error));
}

// There is no logCheckoutOverride wrapper any more. It existed for the
// "Complete Without Face Verification" escalation, which was the way out of a
// failed checkout-time face comparison — and there is no checkout-time face
// comparison to fail now that verification happens once, at registration. The
// log_checkout_override RPC itself is kept for the rows it already wrote, with
// its EXECUTE grant revoked (see
// supabase/registration-face-match-migration.sql).

// `verificationStatus` is "" for every checkout completed since facial
// verification moved to registration, which maps to a NULL p_face_status: no
// automated comparison runs at checkout, so recording 'Matched' would assert a
// check that never happened. The parameter stays because the column and its
// enum stay, for rows written before the change.
export async function completeCheckout(
  id: string,
  verificationStatus: FaceCheckoutVerificationStatus
) {
  const { data, error } = await supabase.rpc("complete_checkout", {
    p_id: id,
    p_face_status: verificationStatus || null
  });
  return mapRow(unwrap(data, error));
}
