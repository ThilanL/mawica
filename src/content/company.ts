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
  /** Legal entity that operates Mawica, shown only when non-empty. */
  legalEntity: string;
  abn: string;
  city: string;
  phone: string;
  country: string;
} = {
  name: "Mawica",
  website: "https://www.mawica.com",
  email: "hello@mawica.com",
  // OWNER-PENDING: confirm the privacy@ alias delivers to the support mailbox before launch.
  privacyEmail: "privacy@mawica.com",
  // OWNER-PENDING: how to present the legal entity (ABN Lookup lists a family partnership; no "Mawica" business name is listed). Leave empty until confirmed.
  legalEntity: "",
  abn: "50 916 688 357",
  city: "", // OWNER-PENDING: optional public city
  phone: "", // OWNER-PENDING: optional public phone, international format
  country: "Australia",
};
