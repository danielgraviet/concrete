import type { BackendCapabilities } from '../backend/types';

export type SettingsSection =
  | 'general'
  | 'appearance'
  | 'editor'
  | 'quiz'
  | 'review'
  | 'ai'
  | 'agent'
  | 'vault'
  | 'metrics'
  | 'activity';

const SECTIONS: ReadonlyArray<readonly [SettingsSection, string]> = [
  ['general', 'General'],
  ['appearance', 'Appearance'],
  ['editor', 'Editor'],
  ['quiz', 'Quiz'],
  ['review', 'Review'],
  ['ai', 'Tutor AI'],
  ['agent', 'Agent'],
  ['vault', 'Vault'],
  ['metrics', 'User metrics'],
  ['activity', 'AI Activity'],
];

/** Settings tabs this platform can back: Agent needs a runner; AI Activity needs a telemetry store. */
export function visibleSettingsSections(
  capabilities: Pick<BackendCapabilities, 'localAgents' | 'localTelemetry'>,
  owner = false,
): ReadonlyArray<readonly [SettingsSection, string]> {
  return SECTIONS.filter(([id]) =>
    id === 'metrics' ? owner : id === 'agent' ? capabilities.localAgents : id === 'activity' ? capabilities.localTelemetry : true,
  );
}
