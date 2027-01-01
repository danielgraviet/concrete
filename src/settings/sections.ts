import type { BackendCapabilities } from '../backend/types';

export type SettingsSection =
  | 'general'
  | 'account'
  | 'backups'
  | 'appearance'
  | 'editor'
  | 'vault'
  | 'quiz'
  | 'review'
  | 'ai'
  | 'agent'
  | 'integrations'
  | 'metrics'
  | 'activity';

export type SettingsSectionGroup = {
  id: string;
  label: string;
  items: ReadonlyArray<readonly [SettingsSection, string]>;
};

const SECTION_GROUPS: ReadonlyArray<SettingsSectionGroup> = [
  {
    id: 'workspace',
    label: 'Workspace',
    items: [
      ['general', 'General'],
      ['account', 'Account'],
      ['backups', 'Backups'],
      ['appearance', 'Appearance'],
      ['editor', 'Editor'],
      ['vault', 'Vault'],
    ],
  },
  {
    id: 'learning',
    label: 'Learning',
    items: [
      ['quiz', 'Quiz'],
      ['review', 'Review'],
    ],
  },
  {
    id: 'ai',
    label: 'AI & Integrations',
    items: [
      ['ai', 'Tutor AI'],
      ['agent', 'Agent'],
      ['integrations', 'Integrations'],
    ],
  },
  {
    id: 'insights',
    label: 'Insights',
    items: [
      ['metrics', 'User metrics'],
      ['activity', 'AI Activity'],
    ],
  },
];

function isSectionVisible(
  id: SettingsSection,
  capabilities: Pick<BackendCapabilities, 'localAgents' | 'localTelemetry' | 'diskImport'>,
  owner: boolean,
  showAccount: boolean,
): boolean {
  if (id === 'account' || id === 'backups') return showAccount;
  if (id === 'metrics') return owner;
  if (id === 'vault') return capabilities.diskImport;
  if (id === 'agent') return capabilities.localAgents;
  if (id === 'activity') return capabilities.localTelemetry;
  return true;
}

/** Grouped settings tabs this platform can back, omitting empty groups. */
export function visibleSettingsSectionGroups(
  capabilities: Pick<BackendCapabilities, 'localAgents' | 'localTelemetry' | 'diskImport'>,
  owner = false,
  showAccount = false,
): ReadonlyArray<SettingsSectionGroup> {
  return SECTION_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(([id]) => isSectionVisible(id, capabilities, owner, showAccount)),
  })).filter((group) => group.items.length > 0);
}

/** Flat list of visible settings tabs this platform can back. */
export function visibleSettingsSections(
  capabilities: Pick<BackendCapabilities, 'localAgents' | 'localTelemetry' | 'diskImport'>,
  owner = false,
  showAccount = false,
): ReadonlyArray<readonly [SettingsSection, string]> {
  return visibleSettingsSectionGroups(capabilities, owner, showAccount).flatMap((group) => group.items);
}
