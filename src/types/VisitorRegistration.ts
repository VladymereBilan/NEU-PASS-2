import type { FaceVerificationStatusType } from "../services/FaceVerificationService";

export const PURPOSE_OPTIONS = [
  { value: "Inquiries", label: "Inquiries — Open 7:00 AM–6:00 PM" },
  { value: "Enrollment", label: "Enrollment — Open 7:00 AM–4:45 PM" },
  { value: "Tuition Fee Payment", label: "Tuition Fee Payment — Open 7:00 AM–4:45 PM" },
  { value: "Other Payments", label: "Other Payments — Open 7:00 AM–4:45 PM" },
  { value: "Others", label: "Others — Open 7:00 AM–6:00 PM" }
] as const;

// Mirrors admin-web/src/lib/visitorRegistrationConstants.ts's BUILDING_OPTIONS
// ordering — captured from which gate's QR a visitor scans, never picked by
// the guard, so this is only used for iterating a fixed display order here.
export const BUILDING_OPTIONS = ["SOM", "PSB", "MAIN"] as const;

export type RegistrationStatus = "Pending" | "Active" | "Rejected" | "Completed";

export type QrStatus = "Active" | "Inactive" | "Used/Invalid";

export type CheckoutStatus = "None" | "Checkout Requested" | "Completed";

export type FaceCheckoutVerificationStatus =
  | "Matched"
  | "Not Matched"
  | "Manual Review"
  | "";

export type VisitorRegistration = {
  id: string;
  fullName: string;
  address: string;
  contactNumber: string;
  email: string;
  idType: string;
  idNumber: string;
  idImageUri: string;
  purposeOfVisit: string;
  otherAgenda: string;
  building: string;
  accompanyingMinors: number;
  consentAccepted: boolean;
  ocrReviewed: boolean;
  faceVerificationStatus: FaceVerificationStatusType;
  // AWS Rekognition similarity (0-100) between the registration selfie and the
  // face on the ID photo, written at registration by the compare-faces edge
  // function. Null means no comparison produced a score — no face found on the
  // ID, an AWS error, a rate limit, or a row predating this check. Read
  // alongside faceVerificationStatus, never instead of it: 'Matched' is the
  // verdict, this is only the number behind it.
  idFaceMatchScore: number | null;
  faceImageUri: string;
  registrationStatus: RegistrationStatus;
  rejectionReason: string;
  timeIn: string;
  visitorPassNumber: string;
  qrStatus: QrStatus;
  expirationTime: string;
  checkoutStatus: CheckoutStatus;
  checkoutRequestedAt: string;
  timeOut: string;
  faceCheckoutVerificationStatus: FaceCheckoutVerificationStatus;
  // Populated at registration time by the check-red-list-face edge function
  // when the visitor's face photo matched a red-list entry's stored photo.
  // Null/empty means no match, or that no face check ran (empty red list, or
  // no entry with a face photo). A warning for the guard, never an automatic
  // block — see supabase/red-list-migration.sql.
  redListFaceMatchScore: number | null;
  redListFaceMatchEntryId: string;
  createdAt: string;
};
