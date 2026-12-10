import { LegalShell } from '@/components/layout/LegalShell';
import { CONTACT_EMAIL } from '@/lib/legal';

export default function PrivacyPage() {
  return (
    <LegalShell title="Privacy Policy" updated="December 11, 2026">
      <p>
        RANKED is a collaborative friend-ranking app. This policy explains what we collect when you use it,
        why we collect it, and what you can do about it.
      </p>

      <section>
        <h2>What we collect</h2>
        <ul>
          <li>
            <strong>Google sign-in details.</strong> If you keep your account with Google, Google gives us your
            name, email address, and profile picture. We store your account with Supabase Auth. We never receive
            your Google password, and we do not request access to Gmail, Drive, Calendar, or any other Google
            service.
          </li>
          <li>
            <strong>Guest session.</strong> If you use RANKED without signing in, we create an anonymous account ID
            and store it in your browser. It contains no name or email address.
          </li>
          <li>
            <strong>Content you create.</strong> Board names, titles, tier names, friend names and descriptions,
            uploaded images, invitation links, and board membership.
          </li>
          <li>
            <strong>Technical data.</strong> Timestamps, board versions, and a small activity feed of recent
            changes. Your browser also stores your session, theme choice, and display name in local storage.
          </li>
        </ul>
      </section>

      <section>
        <h2>How we use it</h2>
        <ul>
          <li>To create and load your boards, and to show them to the people you invite.</li>
          <li>To sync changes live and restore them when you come back.</li>
          <li>To enforce owner, editor, and viewer permissions in the database.</li>
          <li>To keep the service secure, prevent abuse, and fix problems.</li>
        </ul>
        <p>We do not sell your personal information, and we do not use it for advertising.</p>
      </section>

      <section>
        <h2>Who can see your content</h2>
        <p>
          Boards are private by default. People you invite can see the board, the pictures on it, and the names
          you add. Anyone with an invitation link can join with the role that link grants. Do not upload pictures
          or personal details of other people unless you have their permission.
        </p>
      </section>

      <section>
        <h2>Where it is stored</h2>
        <p>
          Data is stored with Supabase (database, authentication, file storage, and realtime) and the app is
          hosted with Vercel. These providers process data on our behalf and may store it outside your country.
        </p>
      </section>

      <section>
        <h2>How long we keep it</h2>
        <p>
          Boards and their content stay until you delete them or ask us to delete your account. Anonymous guest
          accounts can be lost if you clear your browser data. Images removed from a board are deleted from
          storage by a background cleanup job, normally within a short time.
        </p>
      </section>

      <section>
        <h2>Cookies and local storage</h2>
        <p>
          We do not use advertising cookies. RANKED uses browser local storage for your sign-in session, your
          theme choice, and your display name. Clearing site data signs you out.
        </p>
      </section>

      <section>
        <h2>Your choices and rights</h2>
        <ul>
          <li>You can delete a board you own in its settings.</li>
          <li>You can ask us for a copy of your account data, or ask us to delete it, by email.</li>
          <li>You can stop using RANKED at any time. If you are a guest, clearing site data removes the local session.</li>
        </ul>
        <p>
          Contact <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> for any privacy request.
        </p>
      </section>

      <section>
        <h2>Children</h2>
        <p>
          RANKED is not intended for children under 13, or under the minimum age required in your country. Do not
          create an account or upload content if you are below that age.
        </p>
      </section>

      <section>
        <h2>Google user data</h2>
        <p>
          Our use of information received from Google APIs follows the Google API Services User Data Policy,
          including its Limited Use requirements. We only use the basic profile information needed to sign you in.
        </p>
      </section>

      <section>
        <h2>Changes</h2>
        <p>
          We may update this policy as RANKED changes. The date at the top shows the latest version. Material
          changes will be pointed out in the app.
        </p>
      </section>

      <section>
        <h2>Contact</h2>
        <p>
          Questions about this policy: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
        </p>
      </section>
    </LegalShell>
  );
}
