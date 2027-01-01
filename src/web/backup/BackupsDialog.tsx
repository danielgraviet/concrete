import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Badge, Button, Callout, Dialog, Flex, IconButton, Spinner, Text } from '@radix-ui/themes';
import { CheckCircledIcon, DownloadIcon, ExclamationTriangleIcon, ResetIcon, TrashIcon, UploadIcon } from '@radix-ui/react-icons';
import { getWebAccount } from '../../backend/web/session';
import { formatBackupFilename, parseBackupZip, restoreBackupToRepository } from './archive';
import { getBackupClient, type BackupListResponse, type BackupSummary } from './backupClient';
import { downloadBackupArchive, downloadWorkspaceZip, runCloudBackup, triggerBrowserDownload, type BackupProgress } from './backupRunner';
import './backup.css';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'no-cloud' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: BackupListResponse };

export function BackupsPanel({
  active = true,
  onBackupAlertChange,
}: {
  active?: boolean;
  onBackupAlertChange?: (hasFailure: boolean) => void;
}) {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [busy, setBusy] = useState<'backup' | 'download' | 'restore' | string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const client = getBackupClient();

  const refresh = useCallback(async () => {
    if (!client) {
      setState({ status: 'no-cloud' });
      return;
    }
    try {
      const data = await client.list();
      setState({ status: 'ready', data });
      onBackupAlertChange?.(data.status.lastStatus === 'failed');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not load backup history.';
      setState({ status: 'error', message });
    }
  }, [client, onBackupAlertChange]);

  useEffect(() => {
    if (!active) return;
    setActionError(null);
    setActionNotice(null);
    setProgress(null);
    setState({ status: 'loading' });
    void refresh();
  }, [active, refresh]);

  const handleCloudBackup = async () => {
    const account = getWebAccount();
    if (!account?.user) {
      setActionError('Sign in to back up your workspace.');
      return;
    }
    if (!client) {
      setActionError('Cloud backups are not configured in this build. Use Download ZIP instead.');
      return;
    }
    setBusy('backup');
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await runCloudBackup({
        account,
        client,
        trigger: 'manual',
        onProgress: setProgress,
      });
      if (res.status === 'created') {
        setActionNotice(`Backup saved (${formatBytes(res.backup.sizeBytes)}).`);
      }
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Backup failed. Please wait and try again.');
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadLocal = async () => {
    const account = getWebAccount();
    if (!account?.user) {
      setActionError('Sign in to download a backup.');
      return;
    }
    setBusy('download');
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await downloadWorkspaceZip(account, setProgress);
      setActionNotice(`Downloaded ${res.filename} (${formatBytes(res.sizeBytes)}).`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not create backup ZIP.');
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadCloud = async (backup: BackupSummary) => {
    if (!client) return;
    setBusy(`dl:${backup.id}`);
    setActionError(null);
    try {
      const bytes = await downloadBackupArchive(client, backup);
      triggerBrowserDownload(bytes, formatBackupFilename(backup.createdAt));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not download backup.');
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteCloud = async (backup: BackupSummary) => {
    if (!client) return;
    if (!window.confirm('Delete this cloud backup snapshot? This cannot be undone.')) return;
    setBusy(`rm:${backup.id}`);
    setActionError(null);
    try {
      await client.remove(backup.id);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not delete backup.');
    } finally {
      setBusy(null);
    }
  };

  const applyRestoreBytes = async (bytes: Uint8Array, label: string) => {
    const account = getWebAccount();
    if (!account?.user) {
      setActionError('Sign in to restore a backup.');
      return;
    }
    const parsed = await parseBackupZip(bytes);
    const { notes, folders, data } = parsed.manifest.counts;
    const confirmed = window.confirm(
      `Restore ${label} (${notes} notes, ${folders} folders, ${data} data files)?\n\n` +
        'All checksums passed. Current notes and files not in this snapshot will be replaced.',
    );
    if (!confirmed) return;

    await account.flush();
    await restoreBackupToRepository(account.repo, account.user.uid, parsed.workspace, { replace: true });
    setActionNotice('Restore complete. Reload the page to see all restored files and flashcards.');
  };

  const handleRestoreCloud = async (backup: BackupSummary) => {
    if (!client) return;
    setBusy(`restore:${backup.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const bytes = await downloadBackupArchive(client, backup);
      await applyRestoreBytes(bytes, `snapshot from ${new Date(backup.createdAt).toLocaleString()}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Restore failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleRestoreFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy('restore');
    setActionError(null);
    setActionNotice(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await applyRestoreBytes(bytes, file.name);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Restore failed.');
    } finally {
      setBusy(null);
    }
  };

  const lastStatus = state.status === 'ready' ? state.data.status : null;

  return (
    <>
      {lastStatus?.lastStatus === 'failed' && !actionError ? (
          <Callout.Root color="red" size="1" mb="3">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>
              Last backup failed{lastStatus.lastError ? `: ${lastStatus.lastError}` : '.'} Please wait a moment and try again.
            </Callout.Text>
          </Callout.Root>
        ) : null}

        {actionError ? (
          <Callout.Root color="red" size="1" mb="3">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{actionError}</Callout.Text>
          </Callout.Root>
        ) : null}

        {actionNotice ? (
          <Callout.Root color="green" size="1" mb="3">
            <Callout.Icon>
              <CheckCircledIcon />
            </Callout.Icon>
            <Callout.Text>{actionNotice}</Callout.Text>
          </Callout.Root>
        ) : null}

        <Flex gap="2" wrap="wrap" mb="3">
          {client ? (
            <Button type="button" onClick={() => void handleCloudBackup()} disabled={busy !== null}>
              {busy === 'backup' ? <Spinner size="1" /> : <UploadIcon />}
              Back up now
            </Button>
          ) : null}
          <Button type="button" variant="soft" onClick={() => void handleDownloadLocal()} disabled={busy !== null}>
            {busy === 'download' ? <Spinner size="1" /> : <DownloadIcon />}
            Download ZIP
          </Button>
          <Button
            type="button"
            variant="outline"
            color="gray"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy !== null}
          >
            {busy === 'restore' ? <Spinner size="1" /> : <ResetIcon />}
            Restore from ZIP
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip"
            className="backup-file-input"
            onChange={(e) => void handleRestoreFile(e)}
          />
        </Flex>

        {busy === 'backup' || busy === 'download' ? (
          <Flex direction="column" gap="2" mb="3" p="3" style={{ borderRadius: 8, background: 'var(--gray-a2)' }}>
            <Flex justify="between" align="center">
              <Text size="2" weight="medium">{progress?.label ?? 'Working…'}</Text>
              <Text size="1" color="gray">{progress?.percent ?? 0}%</Text>
            </Flex>
            <div className="backup-progress-bar" role="progressbar" aria-valuenow={progress?.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
              <div className="backup-progress-fill" style={{ width: `${progress?.percent ?? 0}%` }} />
            </div>
            <Text size="1" color="gray">
              Preparing snapshot — edits made after you clicked Backup will be included next time.
            </Text>
          </Flex>
        ) : null}

        {state.status === 'loading' ? (
          <Flex justify="center" py="4">
            <Spinner />
          </Flex>
        ) : state.status === 'no-cloud' ? (
          <Text as="p" size="2" color="gray">
            Cloud backup storage is not configured in this build. You can still download and restore ZIP backups locally.
          </Text>
        ) : state.status === 'error' ? (
          <Callout.Root color="red" size="1">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{state.message}</Callout.Text>
          </Callout.Root>
        ) : state.data.backups.length === 0 ? (
          <Text as="p" size="2" color="gray">
            No cloud snapshots yet. Click &ldquo;Back up now&rdquo; to create your first snapshot.
          </Text>
        ) : (
          <>
          {state.data.stats && state.data.stats.blobCount > 0 ? (
            <Text as="p" size="1" color="gray" mb="2">
              {formatBytes(state.data.stats.totalStoredBytes)} stored across {state.data.stats.blobCount} unique file{state.data.stats.blobCount === 1 ? '' : 's'}
              {state.data.stats.savedBytes > 0 ? ` · ${formatBytes(state.data.stats.savedBytes)} saved via deduplication` : ''}
            </Text>
          ) : null}
          <ul className="backup-list">
            {state.data.backups.map((backup) => {
              const created = new Date(backup.createdAt);
              return (
                <li key={backup.id} className="backup-row">
                  <div className="backup-info">
                    <Flex gap="2" align="center">
                      <Text size="2" weight="medium">
                        {Number.isNaN(created.getTime()) ? backup.createdAt : created.toLocaleString()}
                      </Text>
                      <Badge size="1" color={backup.trigger === 'manual' ? 'blue' : 'gray'} variant="soft">
                        {backup.trigger === 'manual' ? 'Manual' : 'Auto'}
                      </Badge>
                      <Badge size="1" color={backup.format === 'cas' ? 'green' : 'gray'} variant="outline">
                        {backup.format === 'cas' ? 'Incremental' : 'ZIP'}
                      </Badge>
                    </Flex>
                    <Text size="1" color="gray">
                      {formatBytes(backup.logicalBytes ?? backup.sizeBytes)} · {backup.noteCount} notes · {backup.folderCount} folders · {backup.dataCount} data files
                    </Text>
                  </div>
                  <Flex gap="1" align="center">
                    <IconButton
                      size="1"
                      variant="ghost"
                      color="gray"
                      aria-label="Download snapshot"
                      disabled={busy !== null}
                      onClick={() => void handleDownloadCloud(backup)}
                    >
                      <DownloadIcon />
                    </IconButton>
                    <IconButton
                      size="1"
                      variant="ghost"
                      color="gray"
                      aria-label="Restore snapshot"
                      disabled={busy !== null}
                      onClick={() => void handleRestoreCloud(backup)}
                    >
                      <ResetIcon />
                    </IconButton>
                    <IconButton
                      size="1"
                      variant="ghost"
                      color="red"
                      aria-label="Delete snapshot"
                      disabled={busy !== null}
                      onClick={() => void handleDeleteCloud(backup)}
                    >
                      <TrashIcon />
                    </IconButton>
                  </Flex>
                </li>
              );
            })}
          </ul>
          </>
        )}

      <Flex justify="between" align="center" mt="3">
        <Text size="1" color="gray">
          Keeps up to 7 daily, 4 weekly, and 3 monthly snapshots.
        </Text>
      </Flex>
    </>
  );
}

export function BackupsDialog({
  open,
  onOpenChange,
  onBackupAlertChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onBackupAlertChange?: (hasFailure: boolean) => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content maxWidth="600px" aria-describedby={undefined}>
        <Dialog.Title>Backups</Dialog.Title>
        <Text as="p" size="2" color="gray" mb="3">
          Save a ZIP snapshot of all notes, folders, and flashcard data (.vault/). Automatic backups run once a day when you open the app.
        </Text>
        <BackupsPanel active={open} onBackupAlertChange={onBackupAlertChange} />
        <Flex justify="end" mt="4">
          <Dialog.Close>
            <Button variant="soft" color="gray">
              Close
            </Button>
          </Dialog.Close>
        </Flex>
      </Dialog.Content>
    </Dialog.Root>
  );
}
