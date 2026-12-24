import type { Metadata } from "next";
import { LegalPage } from "@/components/ui/LegalPage";
import { Mail, OperatorIdentity } from "@/components/legal/Operator";
import { company } from "@/content/company";
import { RegistrationText } from "@/components/legal/RegistrationText";
import { SharePreviewText } from "@/components/legal/SharePreviewText";

export const metadata: Metadata = {
  title: "Privacy Policy | mawica.",
  description: "What personal information Mawica collects, why, who it is shared with, how long it is kept and how to contact us.",
  alternates: { canonical: "/privacy" },
};

/**
 * Free-only public launch. Sources for each statement: prisma/schema.prisma (User, Session, Profile, AuthRateLimit, AuditLog, Card, CardMedia,
 * Report, RateLimit, WelcomeGrantTombstone), src/lib/auth.ts (email OTP, cookie, 14-day rolling session), src/modules/media/process.ts
 * (re-encode, metadata stripped), src/modules/share-preview (link previews, shown only while MAWICA_SHARE_PREVIEWS is on), src/modules/account/deletion.ts (removePersonalData), next.config.ts (CSP, HSTS),
 * infra/production/main.json (Australia East, private database network, 35-day backups, 30-day Log Analytics retention).
 */
export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy" updated={<SharePreviewText on="24 December 2026 (draft)" off="10 December 2026 (draft)" />}>
      <section>
        <h2>1. Who we are</h2>
        <OperatorIdentity />
        <p>
          This policy explains what personal information we collect when you use {company.name}, why we collect it, who we share it with, how long
          we keep it and the choices you have. For support, privacy and account-deletion requests, email <Mail to={company.privacyEmail} />.
          We do not publish a residential address.
        </p>
      </section>

      <section>
        <h2>2. The short version</h2>
        <ul>
          <li><RegistrationText open="Accounts are for adults aged 18 or over." invite="This is a private beta for invited adults aged 18 or over." /> You can preview cards without an account. Publishing needs <RegistrationText open="an" invite="an invited" /> account.</li>
          <li>A published card can be opened by anyone who has its link or QR code.</li>
          <SharePreviewText on={<li>When you share a card&rsquo;s link, messaging apps show a preview of it. You choose whether that preview shows names. Those apps may keep it even after the card is removed.</li>} />
          <li>We use one cookie, only to keep you signed in. We have no advertising, no analytics and no third-party tracking scripts.</li>
          <li>Our website, database and logs are hosted by Microsoft Azure in Australia. Sign-in code emails are sent by Resend, a provider based in the United States.</li>
          <li>We do not sell personal information.</li>
        </ul>
      </section>

      <section>
        <h2>3. Information we collect</h2>
        <p><strong>Your account.</strong> When you sign in for the first time we create an account with:</p>
        <ul>
          <li>your email address, and a record that it was confirmed by a sign-in code;</li>
          <li>the dates your account was created and last updated;</li>
          <li>the time you first continued past the sign-in notice that links to our Terms and this policy;</li>
          <li>an optional display name and time zone, if you add them in your account settings.</li>
        </ul>

        <p><strong>Sign-in codes.</strong> We email you a six-digit code to sign in. We store the code only in a scrambled (hashed) form. It expires after 5 minutes and stops working after a few wrong attempts. We do not use passwords.</p>

        <p><strong>Your session and cookie.</strong> When you sign in we set one cookie, <code>__Secure-mawica.session_token</code>. It is strictly necessary to keep you signed in, cannot be read by scripts on the page (HttpOnly), is sent only over secure connections (Secure) and is not sent with requests started by other websites, except when you follow a link to us (SameSite=Lax). It lasts 14 days and is renewed while you keep using {company.name}. Alongside it we store a session record with:</p>
        <ul>
          <li>the IP address of your connection when you signed in;</li>
          <li>your browser and device information as your browser reports it (the &ldquo;user agent&rdquo;);</li>
          <li>when the session started and when it expires.</li>
        </ul>
        <p>We do not set cookies for people who are not signed in, including people viewing a card.</p>

        <p><strong>Your cards.</strong> When you publish a card we store the design you chose, the recipient&rsquo;s name and the sender name you typed, your message, the music you chose (or no music), the card&rsquo;s link code, when it was published and whether it is still live. We do not ask for the recipient&rsquo;s email address, phone number or other contact details: you share the card yourself.</p>

        <SharePreviewText on={<p><strong>Your link&rsquo;s preview.</strong> When you choose how a card&rsquo;s link looks in messaging apps, we store your choice (Personalised, Surprise or Private), the short wish you add, whether to show your name or photo, and, if the preview shows any of these, when you agreed to that and which wording you saw. We never copy your private message into the preview. We draw the preview picture when it is requested and may hold it in our server&rsquo;s memory for a while; we do not save it to our database.</p>} />

        <p><strong>Photos.</strong> Some premium designs let you add a photo. When you upload one we decode it and save a new, smaller copy (at most 1280 pixels on its longest side). This removes the original file&rsquo;s hidden metadata, such as camera details, dates and location. We store the photo, its size and a checksum in our database. Until the card is published only you can see it; once the card is published, anyone with the card&rsquo;s link can see it while the card is live. A photo you upload but do not use can be removed by you before publishing, and we delete unused uploads when we run our clean-up process.</p>

        <p><strong>Your card allowance.</strong> We keep a record of your free sends and welcome premium credit: when credits were given, used or expired, and which card they were used for.</p>

        <p><strong>Welcome credit record.</strong> To give the welcome premium credit only once per email address, we keep a keyed, one-way hash of your email address and the date the credit was given. The hash does not contain your email address and is not used for anything else.</p>

        <p><strong>Security and abuse prevention.</strong> To stop misuse and keep the service available:</p>
        <ul>
          <li>We count requests (for example, sign-in attempts, card publishing and reports) using a keyed, one-way hash of your IP address or email address, never the address itself. These counters are deleted after they expire.</li>
          <li>Our sign-in software keeps its own rate-limit records, which contain your IP address and the sign-in step you used, with a count and time. These records are not currently deleted automatically. {/* OWNER-PENDING: retention period for authRateLimit rows (raw IP) and a clean-up for them. */}</li>
          <li>We keep an activity record of account events (account created, signed in, signed out, profile updated), with the time and a keyed hash of the IP address.</li>
        </ul>

        <p><strong>Reports.</strong> Anyone viewing a card can report it, without an account. We store the reason chosen, any details the reporter writes (up to 300 characters), the card reported, the time and a keyed hash of the reporter&rsquo;s IP address.</p>

        <p><strong>Technical logs.</strong> Our hosting platform and application record technical logs, such as error reports and service events, to keep the service running and secure. Our error reports record the type of page that failed, not the page address, and mask email addresses and long codes. These logs are kept for 30 days.</p>

        <p><strong>Temporary browser storage.</strong> If you start a card and then sign in to publish it, your unfinished card is kept in your browser tab&rsquo;s temporary storage (session storage) so you can continue. It is deleted when you return to the card designer or close the tab, and it is not sent to us until you publish.</p>

        <p><strong>When you contact us.</strong> If you email us, we receive your email address, your message and anything you attach, and we keep that correspondence to answer you and keep a record of what was agreed.</p>

        <p><strong>Older records.</strong> If your account holds saved recipients or scheduled cards from an earlier version of {company.name}, we keep them in your account only, and they are deleted with it. Scheduling cards is not currently offered.</p>
      </section>

      <section>
        <h2>4. How we use information</h2>
        <ul>
          <li>To create your account, send you sign-in codes and keep you signed in.</li>
          <li>To create, store and show your cards, their photos and music, and to generate QR codes.</li>
          <li>To apply your free allowance and the one-off welcome credit.</li>
          <li>To prevent spam, abuse and fraud, to review reported cards and to keep the service secure and working.</li>
          <li>To answer your questions and requests.</li>
          <li>To meet our legal obligations.</li>
        </ul>
        <p>We do not use your information for advertising, we do not build marketing profiles and we do not sell personal information.</p>
      </section>

      <section>
        <h2>5. Who can see your cards</h2>
        <p>
          Each card&rsquo;s link contains a long, random code, and its QR code contains the same link. Cards are not listed or searchable on{" "}
          {company.name}, and we ask search engines not to index them. Anyone who has the link or QR code can open the card, including its names,
          message, music and photo, and can pass the link on. Please do not put sensitive information in a card. When a card is removed or your
          account is deleted, the link stops working, but we cannot recall copies or screenshots someone has already made.
        </p>
        <SharePreviewText on={<>
          <p>
            <strong>Link previews.</strong> When a link is shared, the app it is shared in (for example WhatsApp, Messages or Facebook) usually
            fetches a preview from us: a picture, a title and a short description. Anyone who sees the link in that app can see the preview
            without opening the card. What it shows depends on the sender&rsquo;s choice:
          </p>
          <ul>
            <li><strong>Personalised:</strong> the names of the recipient and sender, the card&rsquo;s artwork, and the short wish and photo if the sender added them.</li>
            <li><strong>Surprise:</strong> a gift picture, and the sender&rsquo;s name only if they chose to show it.</li>
            <li><strong>Private:</strong> an envelope picture and no names. A card whose owner has made no choice shows a general {company.name} preview with no names.</li>
          </ul>
          <p>
            Card owners can change this in their wallet at any time. The apps are run by other companies, which may keep a copy of a preview
            under their own privacy policies, in any country. If you change your choice, remove a card or delete your account, we stop
            providing the old preview, but we cannot delete copies those apps already hold.
          </p>
        </>} />
        <p>
          If you use &ldquo;View in AR&rdquo;, the 3D scene is prepared in your browser and opened by your device&rsquo;s own AR tools (for
          example, Apple AR Quick Look). We do not receive camera images from AR.
        </p>
      </section>

      <section>
        <h2>6. Who we share information with</h2>
        <p>We share personal information only with service providers that help us run {company.name}, and only what they need:</p>
        <ul>
          <li><strong>Microsoft Azure</strong> hosts our website, database, backups and logs in its Australia East region.</li>
          <li><strong>Resend</strong> sends our sign-in code emails. It receives your email address and the email containing your code.</li>
          <li><strong>Zoho Mail</strong> hosts our {company.email} and {company.privacyEmail} mailboxes, so it holds emails you send us. Our account uses Zoho&rsquo;s Australian data centre.</li>
        </ul>
        <p>We may also disclose information if the law requires it, or where it is reasonably necessary to protect someone&rsquo;s safety or to deal with unlawful activity.</p>
      </section>

      <section>
        <h2>7. Information sent outside Australia</h2>
        <p>
          Resend is based in the United States, so your email address and sign-in emails are handled there when we send you a code. Our hosting,
          database, backups and logs are in Australia. People you share a card with may open it from any country.<SharePreviewText on=" Messaging apps that fetch a link preview may also handle it in other countries (see section 5)." />
        </p>
      </section>

      <section>
        <h2>8. How we protect information</h2>
        <ul>
          <li>Our website is served only over encrypted connections (HTTPS), and browsers are told to always use HTTPS for it.</li>
          <li>Our database is on a private network and cannot be reached directly from the internet. Application secrets are kept in a managed key store.</li>
          <li>Sign-in codes are stored only as hashes, and most security records store keyed hashes of IP addresses rather than the addresses.</li>
          <li>Uploaded photos are re-encoded and stripped of metadata, and are only served while the rules above allow.</li>
          <li>Our website loads no scripts, fonts or trackers from other websites.</li>
        </ul>
        <p>No system is completely secure. If you think your account has been misused, contact us at <Mail to={company.privacyEmail} />.</p>
      </section>

      <section>
        <h2>9. How long we keep information</h2>
        <ul>
          <li><strong>Your account, cards and photos:</strong> while your account exists, unless a card is removed earlier. When your account is deleted we remove them as described in section 10.</li>
          <li><strong>Sessions:</strong> a session ends when you sign out (we delete its record) or when it expires. Expired session records are deleted when we run our clean-up process.</li>
          <li><strong>Sign-in codes:</strong> stored only as a hash and stop working after 5 minutes.</li>
          <li><strong>Request counters:</strong> deleted after they expire.</li>
          <li><strong>Reports and activity records:</strong> for as long as we need them to review cards, deal with misuse and keep the service secure.</li>
          <li><strong>Technical logs:</strong> 30 days.</li>
          <li><strong>Database backups:</strong> our hosting keeps automatic database backups for 35 days, after which they are overwritten.</li>
          <li><strong>Welcome credit record:</strong> kept after account deletion, so the credit cannot be claimed again with the same email address.</li>
          <li><strong>Emails you send us:</strong> as long as needed to deal with your request and keep a record of it.</li>
        </ul>
        {/* OWNER-PENDING: fixed retention periods for reports, activity (audit) records, expired sessions, sign-in rate-limit records and correspondence. */}
      </section>

      <section>
        <h2>10. Deleting your account</h2>
        <p>
          You can ask us to delete your account by email. See <a href="/account/delete">Delete your account</a> for how. When we delete an
          account, its published card links stop working; the names, messages and photos in its cards<SharePreviewText on=", and its link preview settings and wishes," /> are erased; and the account, profile,
          settings and sessions are deleted. We keep the welcome credit record, a record that each card existed (its design, link code,
          music choice and dates, without names, messages or photos), your allowance history linked only to an internal number, a
          deletion record with counts only, account activity records no longer linked to you, and anything the law requires us to keep.
          Backups and logs that contain your information are overwritten as described in section 9.
        </p>
      </section>

      <section>
        <h2>11. Your choices and rights</h2>
        <ul>
          <li>You can update your display name and time zone in your account settings.</li>
          <li>You can ask for a copy of the personal information we hold about you, or ask us to correct it. We may need to confirm the request comes from you, for example by replying to your account&rsquo;s email address. We will never ask for your password (we do not use them).</li>
          <li>If you are in the European Union, the United Kingdom or another place with its own privacy law, you may have further rights, such as to object to some uses or to receive your information in a portable form. Contact us and we will respond as that law requires.</li>
        </ul>
        <p>
          To make a request or a complaint, email <Mail to={company.privacyEmail} />. If you are not satisfied with our response, you can
          complain to the Office of the Australian Information Commissioner (OAIC) at{" "}
          <a href="https://www.oaic.gov.au" rel="noopener noreferrer" target="_blank">oaic.gov.au</a>, or to the privacy regulator where you live.
        </p>
        {/* OWNER-PENDING: response time for privacy requests and complaints (none promised). */}
      </section>

      <section>
        <h2>12. Children</h2>
        <p>
          This beta is for adults. You must be at least 18 to have an account or publish a card. We do not knowingly offer accounts to
          children. Please do not upload a photograph of a child, or publish a card about a child, while our children&rsquo;s privacy review
          is still open. If you believe a child has created an account, contact us at <Mail to={company.privacyEmail} /> and we will delete it.
        </p>
      </section>

      <section>
        <h2>13. Changes to this policy</h2>
        <p>We will update this page, and its &ldquo;Last updated&rdquo; date, when our practices change.</p>
      </section>

      <section>
        <h2>14. Contact</h2>
        <p>
          Privacy enquiries: <Mail to={company.privacyEmail} />. General enquiries and support: <Mail to={company.email} />.
        </p>
      </section>
    </LegalPage>
  );
}
