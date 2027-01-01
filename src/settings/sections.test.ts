import { describe, expect, it } from 'vitest';
import { visibleSettingsSectionGroups, visibleSettingsSections } from './sections';

const ids = (caps: { localAgents: boolean; localTelemetry: boolean; diskImport: boolean }) =>
  visibleSettingsSections(caps).map(([id]) => id);

describe('visibleSettingsSections', () => {
  it('shows every section when the platform has local agents, disk imports, and telemetry (desktop)', () => {
    expect(ids({ localAgents: true, localTelemetry: true, diskImport: true })).toEqual([
      'general', 'appearance', 'editor', 'vault', 'quiz', 'review', 'ai', 'agent', 'integrations', 'activity',
    ]);
  });

  it('hides Vault, Agent, and AI Activity when those capabilities are missing (web)', () => {
    expect(ids({ localAgents: false, localTelemetry: false, diskImport: false })).toEqual([
      'general', 'appearance', 'editor', 'quiz', 'review', 'ai', 'integrations',
    ]);
  });

  it('gates each section on its own capability and drops empty groups', () => {
    expect(ids({ localAgents: true, localTelemetry: false, diskImport: false })).toContain('agent');
    expect(ids({ localAgents: true, localTelemetry: false, diskImport: false })).not.toContain('activity');
    expect(ids({ localAgents: true, localTelemetry: false, diskImport: false })).not.toContain('vault');
    expect(ids({ localAgents: false, localTelemetry: true, diskImport: true })).not.toContain('agent');
    expect(ids({ localAgents: false, localTelemetry: true, diskImport: true })).toContain('activity');
    expect(ids({ localAgents: false, localTelemetry: true, diskImport: true })).toContain('vault');
    expect(
      visibleSettingsSectionGroups({ localAgents: false, localTelemetry: false, diskImport: false }).map((g) => g.id),
    ).not.toContain('insights');
  });
});

it('only adds User metrics after owner authorization', () => {
  const web = { localAgents: false, localTelemetry: false, diskImport: false };
  expect(visibleSettingsSections(web, true)).toContainEqual(['metrics', 'User metrics']);
  expect(ids(web)).not.toContain('metrics');
  expect(visibleSettingsSectionGroups(web, true).map((g) => g.id)).toContain('insights');
});

it('shows Account and Backups only when enabled for the web app', () => {
  const web = { localAgents: false, localTelemetry: false, diskImport: false };
  expect(ids(web)).not.toContain('account');
  expect(ids(web)).not.toContain('backups');
  const shown = visibleSettingsSections(web, false, true);
  expect(shown).toContainEqual(['account', 'Account']);
  expect(shown).toContainEqual(['backups', 'Backups']);
});
