import type { Metadata } from "next";
import { LegalPage } from "@/components/ui/LegalPage";
import { Mail, OperatorIdentity } from "@/components/legal/Operator";
import { company } from "@/content/company";
import { RegistrationText } from "@/components/legal/RegistrationText";
import { SharePreviewText } from "@/components/legal/SharePreviewText";

export const metadata: Metadata = {
  title: "Terms and Conditions | mawica.",
  description: "The terms for creating, publishing and sharing digital greeting cards with Mawica.",
  alternates: { canonical: "/terms" },
};

/**
 * Free-only public launch. Every statement here is meant to match the code (accounts: src/lib/auth.ts; allowance: wallet migration
 * `free` plan = 10 sends per monthly period + 1 lifetime welcome premium credit; reports: /api/cards/[slug]/report; AR: arSupport.ts).
 * Do not describe paid plans, passes or scheduling here until they are offered.
 */
export default function TermsPage() {
  return (
    <LegalPage title="Terms and Conditions" updated={<SharePreviewText on="24 December 2026 (draft)" off="10 December 2026 (draft)" />}>
      <section>
        <h2>1. About these terms</h2>
        <OperatorIdentity />
        <p>
          These terms apply when you use {company.name} to preview, create, publish or view digital greeting cards. By creating an account or
          publishing a card you agree to them. Please also read our <a href="/privacy">Privacy Policy</a>, which explains how we handle personal
          information.
        </p>
      </section>

      <section>
        <h2>2. Who can use Mawica</h2>
        <ul>
          <li><RegistrationText open={null} invite="This is a private beta for invited adults. " />You must be at least 18 years old to create an account or publish a card. The checkbox is your own declaration; Mawica does not check a date of birth.</li>
          <li><RegistrationText open="Anyone aged 18 or over can create an account with their own email address." invite="An account can be created only for an email address we have invited." /> Anyone with the link can open a published card without an account.</li>
          <li>Do not publish a card about a child, or upload a photograph of a child, while our children&rsquo;s privacy review is still open.</li>
          <li>You must not use {company.name} if the law that applies to you does not allow it.</li>
        </ul>
      </section>

      <section>
        <h2>3. Your account</h2>
        <p>
          Anyone can open the card designer and preview a card without an account. To publish a card you need <RegistrationText open="an" invite="an invited" /> account. You sign in with
          your email address: we email you a six-digit code that works for 5 minutes. {company.name} does not use passwords. Paid plans,
          Premium Pass purchases, scheduled delivery and automatic delivery emails are not offered <RegistrationText open="at the moment" invite="in this beta" />.
        </p>
        <ul>
          <li>Use an email address that belongs to you and that you can access.</li>
          <li>Anyone who can read your email can sign in to your account, so keep your email account secure.</li>
          <li>You are responsible for what is published from your account. Tell us at <Mail to={company.email} /> if you think someone else has used it.</li>
          <li>You can sign out at any time. Signing in keeps you signed in on that browser for up to 14 days without activity.</li>
        </ul>
      </section>

      <section>
        <h2>4. What a free account includes</h2>
        <ul>
          <li>
            <strong>10 card sends in each monthly period.</strong> Your monthly periods are counted from the date and time your account was set
            up, not from the start of the calendar month. Publishing a card uses one send. Unused sends do not carry over to the next period.
          </li>
          <li>
            <strong>One welcome premium credit.</strong> An eligible new account receives one premium credit, which lets you publish one card with a
            premium design. It is a one-off gift, not a monthly allowance. It is given once per email address only, including if an account is
            deleted and created again with the same address. Publishing a premium card also uses one of your monthly sends.
          </li>
          <li>Previewing cards is free and does not use a send.</li>
        </ul>
        <p>
          The free service is provided without charge. We may change what a free account includes in the future; if we do, we will update these
          terms first.
        </p>
      </section>

      <section>
        <h2>5. Your cards and content</h2>
        <p>
          Your content includes the names and message you write, the design and music you choose, and any photo you upload to a design that allows
          one. You keep ownership of your content.
        </p>
        <p>
          You give {company.name} a non-exclusive, royalty-free, worldwide licence to store, copy, process (for example, resizing and re-encoding
          photos), display and transmit your content, only as needed to operate the service: to show your card to you and to anyone who opens its
          link, to generate its QR code, and to keep the service secure. The licence ends when your card is removed or your account is deleted,
          except for copies we must keep as described in our Privacy Policy.
        </p>
        <p>When you publish a card, you confirm that:</p>
        <ul>
          <li>you have the right to use everything in it, including any photo;</li>
          <li>everyone who can be identified in a photo you upload has agreed to it being used in the card (or, for a child, their parent or guardian has agreed);</li>
          <li>the card does not break the law or these terms.</li>
        </ul>
      </section>

      <section>
        <h2>6. Sharing and public links</h2>
        <p>
          Each published card has its own web address (link) made of a long, random code, and a QR code that contains the same link. Cards are not
          listed or searchable on {company.name}, and we ask search engines not to index them. However,{" "}
          <strong>anyone who has the link or QR code can open the card</strong>, and they can pass it on. You choose who you share it with. Do not
          put information in a card that you would not want others to see.
        </p>
        <p>
          A published card stays available at its link until it is removed, either by us (see section 9) or because your account is deleted. We
          cannot recall copies, screenshots or downloads that someone has already made.
        </p>
        <SharePreviewText on={<p>
          When you share a link, messaging apps show a preview of it. You choose whether the preview shows names, a short wish or a photo. Only
          choose to show another person&rsquo;s name or photo if you are entitled to and they would be comfortable with it. The apps may keep a
          preview after you change your choice or the card is removed, and we cannot recall it.
        </p>} />
      </section>

      <section>
        <h2>7. Augmented reality and device support</h2>
        <p>
          Some card designs offer a &ldquo;View in AR&rdquo; option. It uses features built into your device: on supported Android phones, the
          browser&rsquo;s own augmented reality support; on supported iPhones and iPads, Apple&rsquo;s AR Quick Look. Whether AR works depends on
          your device, operating system and browser; it may not work in apps&rsquo; built-in browsers or on computers. Animations, music and 3D
          effects may also look or behave differently between devices. Please be aware of your surroundings when using AR.
        </p>
      </section>

      <section>
        <h2>8. Acceptable use</h2>
        <p>You must not use {company.name} to create or share:</p>
        <ul>
          <li>harassment, bullying, threats, hate speech, or content that promotes violence;</li>
          <li>sexual content, or any content that sexualises, exploits or endangers children;</li>
          <li>scams, phishing, malware, spam or unsolicited commercial messages;</li>
          <li>another person&rsquo;s private or sensitive information, or their photo, without their permission;</li>
          <li>content that infringes someone else&rsquo;s copyright, trade marks or other rights;</li>
          <li>content that impersonates another person or organisation, or is otherwise misleading or unlawful.</li>
        </ul>
        <p>You must also not:</p>
        <ul>
          <li>create cards in bulk or by automated means, or try to get around sends, limits or security controls;</li>
          <li>create accounts to claim extra welcome credits;</li>
          <li>interfere with, probe, overload or disrupt the service or other people&rsquo;s use of it;</li>
          <li>copy, scrape or reverse engineer the service, except as the law allows.</li>
        </ul>
      </section>

      <section>
        <h2>9. Reporting and moderation</h2>
        <p>
          Every published card has a &ldquo;Report this card&rdquo; option. Reports are reviewed by a person; we do not moderate cards
          automatically. If we decide a card breaks these terms or the law, we may remove it without notice, and a removed card stops working at
          its link straight away. You can also report a card, or ask us to remove a card that contains your information, by emailing{" "}
          <Mail to={company.email} /> with the card&rsquo;s link.
        </p>
        {/* OWNER-PENDING: review process details and any response time for reports and removal requests (none promised). */}
      </section>

      <section>
        <h2>10. Suspension and ending your use</h2>
        <p>
          You can stop using {company.name} at any time and ask us to delete your account (see{" "}
          <a href="/account/delete">Delete your account</a>). We may suspend or close an account, or remove cards, if we reasonably believe it is
          being used in breach of these terms or the law, to protect other people or the service, or if the law requires it.
        </p>
      </section>

      <section>
        {/* Owner declared Suno Pro/Premier commercial rights on 8 Dec 2026. Invoices and the Suno terms copy are not filed. See MAWICA-ASSET-LICENSING-REGISTER.md section 11. */}
        <h2>11. Our intellectual property</h2>
        <p>
          The {company.name} name and logo, card designs, artwork, animations, 3D models we created, website and software belong to us or to our
          licensors. You may use them only to create, publish and share cards through the service. Third-party materials are used under
          their own licences, listed below.
        </p>
      </section>

      <section>
        <h2>12. Third-party services</h2>
        <p>
          We use other providers to run {company.name}, including Microsoft Azure (hosting and database, in Australia) and Resend (sending sign-in
          code emails). AR features open tools provided by your device or browser maker, such as Apple AR Quick Look. Their own terms may apply to
          your use of those tools. Our <a href="/privacy">Privacy Policy</a> explains what information these providers handle.
        </p>
      </section>

      <section>
        <h2>13. Availability of the service</h2>
        <p>
          We work to keep {company.name} available and your cards working, but we do not promise that the service will be uninterrupted or
          error-free. We may change, pause or stop parts of the service, including card designs or features. To the extent the law allows, the
          service is provided &ldquo;as is&rdquo; and &ldquo;as available&rdquo;.
        </p>
      </section>

      <section>
        <h2>14. Australian Consumer Law and your rights</h2>
        <p>
          Nothing in these terms excludes, restricts or changes any right or remedy you have under the Australian Consumer Law or any other law
          that cannot lawfully be excluded, including consumer guarantees. If you live outside Australia, you keep the protections that the
          consumer laws of your country give you and that cannot be excluded by agreement.
        </p>
      </section>

      <section>
        <h2>15. Limitation of liability</h2>
        <p>
          To the extent the law allows, and subject to section 14, we are not liable for any indirect or consequential loss, or for loss of data,
          content or opportunity, arising from your use of the free service. You are responsible for the content you publish and how you share
          it.
        </p>
      </section>

      <section>
        <h2>16. Governing law</h2>
        <p>
          These terms are governed by the laws of Victoria, Australia. You and we submit to the non-exclusive jurisdiction of the courts of
          Victoria and the courts that can hear appeals from them. This does not take away any mandatory protection given to you by the law of
          the country where you live.
        </p>
      </section>

      <section>
        <h2>17. Changes to these terms</h2>
        <p>
          We may update these terms, for example when we change features or when the law changes. We will publish the new version on this page
          with a new &ldquo;Last updated&rdquo; date. If you keep using {company.name} after a change takes effect, the new terms apply.
        </p>
      </section>

      <section>
        <h2>18. Contact</h2>
        <p>
          General enquiries and support: <Mail to={company.email} />. Privacy enquiries: <Mail to={company.privacyEmail} />.
        </p>
      </section>

      <section id="credits">
        <h2>Credits: 3D models and fonts</h2>
        <p>
          The Christmas Snow Globe card includes third-party 3D models used under Creative Commons licences, modified by {company.name} (resized,
          decimated and restyled): &ldquo;Scandinavian Log Cabin&rdquo; by rivetech and &ldquo;Realistic Animated Elk 3D Model&rdquo; by WildMesh
          3D, both under{" "}
          <a href="https://creativecommons.org/licenses/by/4.0/" rel="noopener noreferrer" target="_blank">CC BY 4.0</a>, and CC0 (public domain)
          assets from Poly Haven. Full credits: <a href="/models/snow-globe/CREDITS.md">3D model credits</a>.
        </p>
        <p>
          The website uses the Fraunces, Plus Jakarta Sans and Caveat typefaces, licensed under the SIL Open Font License, served from our own
          website.
        </p>
      </section>
    </LegalPage>
  );
}
