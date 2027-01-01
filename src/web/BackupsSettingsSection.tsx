import { setBackupAlert } from './backup/backupClient';
import { BackupsPanel } from './backup/BackupsDialog';

/**
 * Web-only Backups settings section: gives cloud backups, ZIP export, and
 * checksum-verified restore their own top-level tab in Settings.
 */
export function BackupsSettingsSection() {
  return (
    <>
      <header className="mv-settings-page-head">
        <h2>Backups</h2>
        <p>
          Save a ZIP snapshot of all notes, folders, and flashcard data (<code>.vault/</code>). Automatic backups run once a day when you open the app.
        </p>
      </header>

      <section className="mv-settings-card">
        <div className="mv-settings-card-head">
          <h3>Snapshots &amp; Restore</h3>
        </div>
        <div className="mv-settings-card-padded">
          <BackupsPanel active onBackupAlertChange={setBackupAlert} />
        </div>
      </section>
    </>
  );
}
