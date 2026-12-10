import { LegalShell } from '@/components/layout/LegalShell';
import { CONTACT_EMAIL } from '@/lib/legal';

export default function TermsPage() {
  return (
    <LegalShell title="Terms of Service" updated="December 11, 2026">
      <p>
        These terms cover your use of RANKED. By using the app, you agree to them. If you do not agree, please do
        not use RANKED.
      </p>

      <section>
        <h2>What RANKED is</h2>
        <p>
          RANKED is a collaborative ranking app for friends. You create boards, add people and pictures, and invite
          others to rank them together. It is for fun; the rankings are opinions, not statements of fact.
        </p>
      </section>

      <section>
        <h2>Accounts and access</h2>
        <ul>
          <li>You can use RANKED as a guest or keep your account by signing in with Google.</li>
          <li>Guests are tied to the browser. Clearing site data can lock you out of boards you own, so link a Google account if you want to keep them.</li>
          <li>You are responsible for activity under your account and for keeping access to it.</li>
          <li>Invitation links grant access. Only share them with people you trust, and revoke links you no longer want active.</li>
        </ul>
      </section>

      <section>
        <h2>Your content</h2>
        <ul>
          <li>You keep ownership of the boards, names, descriptions, and pictures you add.</li>
          <li>You give us permission to store, display, and sync that content so RANKED can work for you and the people you invite.</li>
          <li>You confirm that you have the right to upload the pictures and personal details you add, including photos of your friends.</li>
          <li>Do not upload content that is illegal, abusive, hateful, or that violates someone else&apos;s privacy or intellectual property.</li>
        </ul>
      </section>

      <section>
        <h2>Acceptable use</h2>
        <ul>
          <li>Do not harass, threaten, dox, or impersonate anyone.</li>
          <li>Do not upload illegal content or content that sexualises minors.</li>
          <li>Do not try to break, overload, scrape, or bypass the security of RANKED or another user&apos;s board.</li>
          <li>Do not use RANKED to send spam or to distribute malware.</li>
          <li>Do not use another person&apos;s account or invitation without permission.</li>
        </ul>
        <p>We may remove content or suspend access that breaks these rules.</p>
      </section>

      <section>
        <h2>Boards shared with others</h2>
        <p>
          A board may have one owner, editors, and viewers. Owners control membership and can remove people or
          delete the board. Content you add to a shared board can be seen and changed by the people on it.
        </p>
      </section>

      <section>
        <h2>Availability and changes</h2>
        <p>
          RANKED is provided as-is. Features may change, break, or be removed, and the service may be unavailable
          from time to time. We do not guarantee that data will never be lost, so keep your own copies of anything
          important.
        </p>
      </section>

      <section>
        <h2>Disclaimer and limitation of liability</h2>
        <p>
          To the extent permitted by law, RANKED is provided without warranties of any kind, and we are not liable
          for indirect, incidental, or consequential losses, or for content posted by users. Nothing in these terms
          limits rights that cannot legally be limited.
        </p>
      </section>

      <section>
        <h2>Ending access</h2>
        <p>
          You can stop using RANKED at any time. We may suspend or end access if you break these terms or if we
          need to protect the service or other users. You can ask us to delete your account by email.
        </p>
      </section>

      <section>
        <h2>Changes to these terms</h2>
        <p>
          We may update these terms as the app changes. The date at the top shows the latest version. Continuing
          to use RANKED after a change means you accept the updated terms.
        </p>
      </section>

      <section>
        <h2>Contact</h2>
        <p>
          Questions about these terms: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
        </p>
      </section>
    </LegalShell>
  );
}
