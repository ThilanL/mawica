/**
 * Public business details used by the About, Terms, Privacy and account deletion pages. Empty values are hidden, never shown as
 * placeholders. Mawica is not registered for GST: never add or imply a GST registration here.
 * The postal address is private and must never be added to this file.
 */
export const company: {
  /** Trading name used in the legal pages. */
  name: string;
  website: string;
  /** General enquiries and support. */
  email: string;
  /** Privacy enquiries and account deletion requests. */
  privacyEmail: string;
  /** Legal entity that operates Mawica (exactly as on ABN Lookup), shown only when non-empty. */
  legalEntity: string;
  /** Plain description of the entity type. */
  entityType: string;
  /** State and country shown publicly (never the postal address). */
  location: string;
  abn: string;
  city: string;
  phone: string;
  country: string;
} = {
  name: "Mawica",
  website: "https://www.mawica.com",
  email: "hello@mawica.com",
  // Beta: privacy@ is not confirmed to deliver. hello@ is the working support mailbox for privacy and deletion requests.
  privacyEmail: "hello@mawica.com",
  // Owner-confirmed 8 Dec 2026: the operator as registered on ABN Lookup (record extracted 8 Dec 2026). "Mawica" is the brand; ABN Lookup
  // lists no "Mawica" business name, so never describe it as a registered business name until the owner has evidence of registration.
  legalEntity: "T.L HETTIGE DON & S.U LIYANAARACHCHI",
  entityType: "an Australian family partnership",
  location: "Victoria, Australia",
  abn: "50 916 688 357",
  city: "", // OWNER-PENDING: optional public city
  phone: "", // OWNER-PENDING: optional public phone, international format
  country: "Australia",
};
