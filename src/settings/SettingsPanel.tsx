import { lazy, Suspense, useEffect, useState } from 'react';
import { Button, Checkbox, Flex, Heading, Link, Select, Text, TextField } from '@radix-ui/themes';
import { ArrowLeftIcon, ChevronDownIcon, ExclamationTriangleIcon, ExternalLinkIcon } from '@radix-ui/react-icons';
import type { SettingsStore } from './SettingsStore';
import type {
  AgentProviderId,
  AppSettings,
  QuizDifficulty,
  OpenAnswerGradingStyle,
  ThemePackId,
} from './types';
import { THEME_PACKS } from './themePacks';
import { BRAND_LOGOS } from './types';
import { BrandLogo } from '../branding/BrandLogo';
import { OPENROUTER_KEYS_URL, OPENROUTER_MODEL_OPTIONS } from '../ai/openRouterModels';
import { CLAUDE_MODEL_OPTIONS } from '../ai/claudeModels';
import { isChatBackendId, type ChatBackendId } from '../ai/ChatModelProvider';
import { getSandboxStatus, onSandboxProgress, prepareSandboxImage, type SandboxStatus } from '../sandbox';
import { DaytonaKeyField } from './DaytonaKeyField';
import { RubricDashboard } from './RubricDashboard';
import type { GradeReport } from '../quiz/types';
import { getBackend } from '../backend';
import { MetricsPanel, useMetricsAccess } from './MetricsPanel';
import { visibleSettingsSectionGroups, type SettingsSection } from './sections';
import { GeneralSection } from './GeneralSection';
import { WebAiSection } from './WebAiSection';
import { PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL } from '../web/legal';
import { getBackupAlert, subscribeBackupAlert } from '../web/backup/backupClient';

// Charts load only when the AI Activity tab is opened.
const TelemetryView = lazy(() =>
  import('../telemetry/TelemetryPage').then((m) => ({ default: m.TelemetryView })),
);

const AccountSettingsSection = lazy(() =>
  import('../web/AccountSettingsSection').then((m) => ({ default: m.AccountSettingsSection })),
);

const BackupsSettingsSection = lazy(() =>
  import('../web/BackupsSettingsSection').then((m) => ({ default: m.BackupsSettingsSection })),
);

type Props = {
  store: SettingsStore;
  vaultRoot?: string | null;
  onImportObsidian?: () => void;
  onImportNotion?: () => void;
  onReplayOnboarding?: () => void;
  onEvaluateRubric?: (rubric: string) => Promise<GradeReport>;
  rubricCalibrationSampleCount: number;
  providerOptions?: { id: string; label: string }[];
  onClose?: () => void;
};

/**
 * Full-window settings: section tabs down the left, the active section on the right.
 */
export function SettingsPanel({
  store,
  vaultRoot,
  onImportObsidian,
  onImportNotion,
  onReplayOnboarding,
  onEvaluateRubric,
  rubricCalibrationSampleCount,
  providerOptions = [
    { id: 'openrouter', label: 'OpenRouter' },
    { id: 'claude', label: 'Claude Code' },
    { id: 'codex', label: 'Codex' },
    { id: 'mock', label: 'Mock AI' },
    { id: 'local-echo', label: 'Local Echo' },
  ],
  onClose,
}: Props) {
  const [settings, setSettings] = useState<AppSettings>(() => store.get());
  const [agentStatus, setAgentStatus] = useState<string | null>(null);
  const [excalidrawStatus, setExcalidrawStatus] = useState<string | null>(null);
  const [checkingExcalidraw, setCheckingExcalidraw] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [keyStatus, setKeyStatus] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [sandboxProviders, setSandboxProviders] = useState<Array<{ id: string; label: string }>>([]);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [settingUp, setSettingUp] = useState<string | null>(null);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [section, setSection] = useState<SettingsSection>('general');
  const [rubricDashboard, setRubricDashboard] = useState(false);
  const [resetPanelOpen, setResetPanelOpen] = useState(false);
  const [resetStep, setResetStep] = useState<'idle' | 'confirm' | 'done'>('idle');
  const [resetPhrase, setResetPhrase] = useState('');
  const owner = useMetricsAccess();
  const capabilities = getBackend().capabilities;
  const isWeb = getBackend().target === 'web';
  const [backupAlert, setBackupAlertState] = useState(() => (isWeb ? getBackupAlert() : false));
  const sectionGroups = visibleSettingsSectionGroups(capabilities, owner, isWeb);

  useEffect(() => (isWeb ? subscribeBackupAlert(setBackupAlertState) : undefined), [isWeb]);

  useEffect(() => store.subscribe(setSettings), [store]);

  const backend: ChatBackendId | null = isChatBackendId(settings.providerId) ? settings.providerId : null;

  useEffect(() => {
    setAiStatus(null);
    setKeyStatus(null);
    const ai = getBackend().ai;
    if (isWeb || !backend || !ai?.status) return;
    let cancelled = false;
    void ai.status(backend).then((status) => {
      if (!cancelled) setAiStatus(status);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [backend, isWeb]);

  useEffect(() => {
    void getBackend().sandbox?.providers().then(setSandboxProviders).catch(() => setSandboxProviders([]));
  }, []);

  useEffect(() => {
    if (section !== 'quiz') return;
    let cancelled = false;
    setSandboxStatus(null);
    void getSandboxStatus(settings.sandboxProviderId).then((status) => {
      if (!cancelled) setSandboxStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [section, settings.sandboxProviderId]);

  useEffect(() => {
    if (settings.agentProviderId === 'off') {
      setAgentStatus(null);
      return;
    }
    let cancelled = false;
    void getBackend().ai?.agentStatus?.({ agentProviderId: settings.agentProviderId })
      .then((status) => {
        if (!cancelled) setAgentStatus(status.message);
      })
      .catch((error) => {
        if (!cancelled) {
          setAgentStatus(error instanceof Error ? error.message : 'Agent status failed');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [settings.agentProviderId]);

  return (
    <div className="mv-settings-panel mv-settings-page" role="dialog" aria-modal="true" aria-label="Settings">
      <aside className="mv-settings-sidebar">
        <div className="mv-settings-sidebar-head">
          {onClose ? (
            <button type="button" className="mv-settings-close" onClick={onClose} aria-label="Close settings" title="Close settings (Esc)">
              <ArrowLeftIcon />
            </button>
          ) : null}
          <Heading size="3">Settings</Heading>
        </div>
        <nav className="mv-settings-nav" role="tablist" aria-label="Settings sections" aria-orientation="vertical">
          {sectionGroups.map((group) => (
            <div key={group.id} className="mv-settings-nav-group">
              <span className="mv-settings-nav-label">{group.label}</span>
              {group.items.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={section === id}
                  className={section === id ? 'selected' : ''}
                  onClick={() => {
                    setSection(id);
                    setRubricDashboard(false);
                  }}
                >
                  {label}
                  {id === 'backups' && backupAlert ? (
                    <span
                      aria-label="Backup failed"
                      style={{
                        display: 'inline-block',
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        background: 'var(--red-9)',
                        marginLeft: 6,
                      }}
                    />
                  ) : null}
                </button>
              ))}
            </div>
          ))}
        </nav>
      </aside>

      <main className={`mv-settings-content${section === 'activity' || section === 'metrics' ? ' wide' : ''}`}>
      {rubricDashboard ? (
        <RubricDashboard
          style={settings.quiz.gradingStyle}
          customGuidance={settings.quiz.customRubric}
          sampleCount={rubricCalibrationSampleCount}
          onEvaluateRubric={onEvaluateRubric}
          onBack={() => setRubricDashboard(false)}
          onStyleChange={(gradingStyle: OpenAnswerGradingStyle) => store.setQuizSettings({ gradingStyle })}
          onGuidanceChange={(customRubric) => store.setQuizSettings({ customRubric })}
        />
      ) : (
        <>
      {section === 'metrics' && owner && <MetricsPanel />}
      {section === 'account' && isWeb ? (
        <div className="mv-settings-group mv-settings-stack active">
          <Suspense fallback={<Text size="2" color="gray">Loading account…</Text>}>
            <AccountSettingsSection />
          </Suspense>
        </div>
      ) : null}
      {section === 'backups' && isWeb ? (
        <div className="mv-settings-group mv-settings-stack active">
          <Suspense fallback={<Text size="2" color="gray">Loading backups…</Text>}>
            <BackupsSettingsSection />
          </Suspense>
        </div>
      ) : null}
      {section === 'activity' ? (
        <Suspense fallback={<Text size="2" color="gray">Loading activity…</Text>}>
          <TelemetryView />
        </Suspense>
      ) : null}

      <div className={`mv-settings-group mv-settings-stack ${section === 'general' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>General</h2>
          <p>App info, legal policies, and advanced reset controls.</p>
        </header>

        {onReplayOnboarding ? (
          <section className="mv-settings-card">
            <div className="mv-settings-row">
              <div className="mv-settings-row-copy">
                <strong>Getting started walkthrough</strong>
                <span>Replay the guided introduction to vaults, notes, and quizzes.</span>
              </div>
              <Button type="button" variant="soft" color="gray" size="2" onClick={onReplayOnboarding}>
                Replay walkthrough
              </Button>
            </div>
          </section>
        ) : null}

        <section className="mv-settings-card">
          <div className="mv-settings-card-head">
            <h3>About &amp; Legal</h3>
          </div>
          <div className="mv-settings-row">
            <div className="mv-settings-row-copy">
              <strong>Concrete</strong>
              <span>{isWeb ? 'Cloud-synced Markdown vault and study workspace.' : 'Local Markdown vault for knowledge you can build on.'}</span>
            </div>
          </div>
          {isWeb ? (
            <>
              <a
                className="mv-settings-link-row"
                href={TERMS_OF_SERVICE_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                <div className="mv-settings-row-copy">
                  <strong>Terms of Service</strong>
                  <span>Usage terms, account policies, and service conditions.</span>
                </div>
                <ExternalLinkIcon width={14} height={14} />
              </a>
              <a
                className="mv-settings-link-row"
                href={PRIVACY_POLICY_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                <div className="mv-settings-row-copy">
                  <strong>Privacy Policy</strong>
                  <span>How Concrete stores and handles your notes and account data.</span>
                </div>
                <ExternalLinkIcon width={14} height={14} />
              </a>
            </>
          ) : null}
        </section>

        <section className="mv-settings-card">
          <div className="mv-settings-row">
            <div className="mv-settings-row-copy">
              <strong>Remote Notes MCP</strong>
              <span>Connect external AI agents like Claude, ChatGPT, or Codex to your cloud vault.</span>
            </div>
            <Button type="button" variant="soft" color="gray" size="2" onClick={() => setSection('integrations')}>
              Manage
            </Button>
          </div>
        </section>

        <details
          className="mv-settings-danger-details"
          open={resetPanelOpen}
          onToggle={(event) => {
            const nextOpen = event.currentTarget.open;
            setResetPanelOpen(nextOpen);
            if (!nextOpen) {
              setResetStep('idle');
              setResetPhrase('');
            }
          }}
        >
          <summary className="mv-settings-danger-summary">
            <ChevronDownIcon className="mv-settings-danger-chevron" width={14} height={14} />
            <span>Advanced</span>
          </summary>
          <div className="mv-settings-danger-body">
            <div className="mv-settings-row">
              <div className="mv-settings-row-copy">
                <strong>Reset all settings</strong>
                <span>Restores theme, editor, quiz, review, and AI preferences to defaults. Your notes and quiz history are not deleted.</span>
              </div>
              {resetStep === 'idle' ? (
                <Button
                  type="button"
                  variant="outline"
                  color="red"
                  size="2"
                  onClick={() => setResetStep('confirm')}
                >
                  Reset…
                </Button>
              ) : null}
            </div>

            {resetStep === 'confirm' ? (
              <div className="mv-settings-reset-confirm" role="alert">
                <div className="mv-settings-reset-confirm-head">
                  <ExclamationTriangleIcon width={15} height={15} />
                  <span>Type <code>RESET</code> to confirm restoring all settings to defaults.</span>
                </div>
                <div className="mv-settings-reset-confirm-actions">
                  <input
                    type="text"
                    className="mv-settings-reset-input"
                    aria-label="Type RESET to confirm"
                    placeholder="RESET"
                    value={resetPhrase}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setResetPhrase(event.target.value)}
                  />
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    size="2"
                    onClick={() => {
                      setResetStep('idle');
                      setResetPhrase('');
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    color="red"
                    size="2"
                    disabled={resetPhrase.trim() !== 'RESET'}
                    onClick={() => {
                      store.reset();
                      setResetPhrase('');
                      setResetStep('done');
                    }}
                  >
                    Confirm reset
                  </Button>
                </div>
              </div>
            ) : null}

            {resetStep === 'done' ? (
              <Text size="1" color="green">
                All settings were restored to defaults.
              </Text>
            ) : null}
          </div>
        </details>
      </div>

      <div className={`mv-settings-group mv-settings-stack ${section === 'integrations' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Integrations</h2>
          <p>Connect external tools and AI agents to your Concrete vault.</p>
        </header>
        <section className="mv-settings-card mv-settings-card-padded">
          <GeneralSection />
        </section>
      </div>

      <Flex direction="column" gap="2" className={`mv-settings-group ${section === 'appearance' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Appearance</h2>
          <p>Visual packs for chrome, accents, and typography.</p>
        </header>
        <div className="mv-theme-packs">
          {THEME_PACKS.map((pack) => {
            const selected = settings.themePack === pack.id;
            return (
              <button
                key={pack.id}
                type="button"
                className={`mv-theme-pack${selected ? ' selected' : ''}`}
                aria-pressed={selected}
                onClick={() => store.setThemePack(pack.id as ThemePackId)}
              >
                <span className="mv-theme-swatch" aria-hidden>
                  {pack.swatches.map((color) => (
                    <span key={color} style={{ background: color }} />
                  ))}
                </span>
                <span className="mv-theme-pack-meta">
                  <strong>{pack.label}</strong>
                  <small>{pack.description}</small>
                </span>
              </button>
            );
          })}
        </div>
      </Flex>

      <Flex direction="column" gap="2" className={`mv-settings-group ${section === 'editor' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Editor</h2>
          <p>Writing and autosave preferences.</p>
        </header>
        <TextField.Root
          type="number"
          min={0}
          step={100}
          value={String(settings.autosaveMs)}
          onChange={(e) => store.setAutosaveMs(Number(e.target.value) || 0)}
        >
          <TextField.Slot side="right">
            <Text size="1" color="gray">
              ms
            </Text>
          </TextField.Slot>
        </TextField.Root>
        <Text size="1" color="gray">
          Autosave delay
        </Text>
      </Flex>

      <Flex direction="column" gap="3" className={`mv-settings-group ${section === 'review' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Review</h2>
          <p>Cards are scheduled with FSRS, the algorithm Anki uses. Higher retention means more reviews but fewer forgotten cards.</p>
        </header>
        <Flex gap="3" wrap="wrap">
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              Target retention %
            </Text>
            <TextField.Root
              type="number"
              min={70}
              max={97}
              value={String(Math.round(settings.review.retention * 100))}
              onChange={(e) => store.setReviewSettings({ retention: (Number(e.target.value) || 90) / 100 })}
            />
          </label>
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              New cards / day
            </Text>
            <TextField.Root
              type="number"
              min={0}
              value={String(settings.review.newPerDay)}
              onChange={(e) => store.setReviewSettings({ newPerDay: Number(e.target.value) || 0 })}
            />
          </label>
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              Max reviews / day
            </Text>
            <TextField.Root
              type="number"
              min={0}
              value={String(settings.review.maxReviewsPerDay)}
              onChange={(e) => store.setReviewSettings({ maxReviewsPerDay: Number(e.target.value) || 0 })}
            />
          </label>
        </Flex>
        <Text size="2" weight="medium">
          Answer flow
        </Text>
        <Select.Root
          value={settings.review.oneClickReview ? 'smart' : 'manual'}
          onValueChange={(value) => store.setReviewSettings({ oneClickReview: value === 'smart' })}
        >
          <Select.Trigger />
          <Select.Content>
            <Select.Item value="smart">One-click check &amp; smart rating</Select.Item>
            <Select.Item value="manual">Manual check &amp; rate</Select.Item>
          </Select.Content>
        </Select.Root>
        <Text size="2" weight="medium">
          Cloze answers
        </Text>
        <Select.Root
          value={settings.review.typeCloze ? 'type' : 'reveal'}
          onValueChange={(value) => store.setReviewSettings({ typeCloze: value === 'type' })}
        >
          <Select.Trigger />
          <Select.Content>
            <Select.Item value="reveal">Reveal the answer</Select.Item>
            <Select.Item value="type">Type the answer</Select.Item>
          </Select.Content>
        </Select.Root>
        <Text size="2" weight="medium">
          Explain in your own words (Feynman mode)
        </Text>
        <Select.Root
          value={settings.review.feynmanMode}
          onValueChange={(value) =>
            store.setReviewSettings({ feynmanMode: value as 'off' | 'smart' | 'always' })
          }
        >
          <Select.Trigger />
          <Select.Content>
            <Select.Item value="smart">Auto (smart — uses review history; F toggles)</Select.Item>
            <Select.Item value="always">Always on for basic / cloze</Select.Item>
            <Select.Item value="off">Off</Select.Item>
          </Select.Content>
        </Select.Root>
        <Text size="2" weight="medium">
          Dynamic card variants
        </Text>
        <Select.Root
          value={settings.review.dynamicVariants}
          onValueChange={(value) =>
            store.setReviewSettings({ dynamicVariants: value as 'off' | 'rotate' })
          }
        >
          <Select.Trigger />
          <Select.Content>
            <Select.Item value="rotate">Automatic (occasional)</Select.Item>
            <Select.Item value="off">Off</Select.Item>
          </Select.Content>
        </Select.Root>
        <Text size="1" color="gray">
          Write cards in any note: <code>Question :: Answer</code>, <code>Term ::: Definition</code>{' '}
          (both directions), or <code>{'{{cloze}}'}</code> blanks. Review history is saved in{' '}
          <code>.vault/srs-v2-*.json</code> inside your vault.
        </Text>
      </Flex>

      <Flex direction="column" gap="3" className={`mv-settings-group ${section === 'quiz' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Quiz</h2>
          <p>Default counts, difficulty, grading rubric, and code sandbox settings for new quizzes.</p>
        </header>

        <Flex gap="3" wrap="wrap">
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              MCQ
            </Text>
            <TextField.Root
              type="number"
              min={0}
              max={50}
              value={String(settings.quiz.mcqCount)}
              onChange={(e) =>
                store.setQuizSettings({ mcqCount: Number(e.target.value) || 0 })
              }
            />
          </label>
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              Cloze
            </Text>
            <TextField.Root
              type="number"
              min={0}
              max={50}
              value={String(settings.quiz.clozeCount)}
              onChange={(e) =>
                store.setQuizSettings({ clozeCount: Number(e.target.value) || 0 })
              }
            />
          </label>
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              Open
            </Text>
            <TextField.Root
              type="number"
              min={0}
              max={50}
              value={String(settings.quiz.openCount)}
              onChange={(e) =>
                store.setQuizSettings({ openCount: Number(e.target.value) || 0 })
              }
            />
          </label>
          <label className="mv-quiz-count-field">
            <Text size="1" color="gray">
              Code
            </Text>
            <TextField.Root
              type="number"
              min={0}
              max={50}
              value={String(settings.quiz.codeCount)}
              onChange={(e) =>
                store.setQuizSettings({ codeCount: Number(e.target.value) || 0 })
              }
            />
          </label>
        </Flex>

        <Text size="2" weight="medium">
          Difficulty
        </Text>
        <Select.Root
          value={settings.quiz.difficulty}
          onValueChange={(value) =>
            store.setQuizSettings({ difficulty: value as QuizDifficulty })
          }
        >
          <Select.Trigger placeholder="Difficulty" />
          <Select.Content>
            <Select.Item value="easy">Easy</Select.Item>
            <Select.Item value="medium">Medium</Select.Item>
            <Select.Item value="hard">Hard</Select.Item>
          </Select.Content>
        </Select.Root>

        <Text size="2" weight="medium">
          Open-answer grading
        </Text>
        <Text size="1" color="gray">
          {settings.quiz.gradingStyle === 'balanced'
            ? 'Balanced grading is active.'
            : `${settings.quiz.gradingStyle === 'supportive' ? 'Supportive' : 'Rigorous'} grading is active.`}{' '}
          Adjust strictness or add your own preferences.
        </Text>
        <Button type="button" variant="soft" onClick={() => setRubricDashboard(true)}>
          Customize grading rubric
        </Button>

        {capabilities.sandbox ? (
          <>
            <Text size="2" weight="medium">
              Code execution
            </Text>
            <Select.Root
              value={settings.sandboxProviderId}
              onValueChange={(value) => store.setSandboxProviderId(value)}
              disabled={sandboxProviders.length === 0}
            >
              <Select.Trigger placeholder="Code runner" />
              <Select.Content>
                {sandboxProviders.map((provider) => (
                  <Select.Item key={provider.id} value={provider.id}>
                    {provider.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
            <Text size="1" color="gray">
              {sandboxStatus
                ? `${sandboxStatus.available ? 'Ready' : 'Unavailable'} — ${sandboxStatus.detail ?? ''}`
                : 'Checking…'}{' '}
              Code questions run here to verify their answers; without a runner they are marked unverified.
            </Text>
            {settings.sandboxProviderId === 'daytona' ? (
              <DaytonaKeyField
                onChange={() => void getSandboxStatus('daytona').then(setSandboxStatus)}
              />
            ) : null}
            {sandboxStatus?.available
              ? sandboxStatus.images
                  ?.filter((image) => image.buildable)
                  .map((image) => (
                    <Flex key={image.id} align="center" justify="between" gap="3">
                      <Text size="1" color="gray">
                        {image.label}: {image.ready ? 'ready' : `not set up (${image.sizeHint ?? 'one-time build'})`}
                      </Text>
                      {image.ready ? null : (
                        <Button
                          size="1"
                          variant="soft"
                          disabled={settingUp !== null}
                          onClick={() => {
                            setSettingUp(image.id);
                            setSetupMessage(null);
                            const stop = onSandboxProgress(setSetupMessage);
                            void prepareSandboxImage(image.id, settings.sandboxProviderId)
                              .then((result) => {
                                setSetupMessage(result.ok ? null : result.error ?? 'Setup failed.');
                                return getSandboxStatus(settings.sandboxProviderId).then(setSandboxStatus);
                              })
                              .finally(() => {
                                stop();
                                setSettingUp(null);
                              });
                          }}
                        >
                          {settingUp === image.id ? 'Setting up…' : 'Set up now'}
                        </Button>
                      )}
                    </Flex>
                  ))
              : null}
            {setupMessage ? (
              <Text size="1" color="gray">
                {setupMessage}
              </Text>
            ) : null}
            <Text size="1" color="gray">
              Python code that imports numpy, pandas, scipy, scikit-learn or sympy runs in the data-science image
              automatically; everything else uses the small default image. Code still has no network access.
            </Text>
          </>
        ) : null}
      </Flex>

      <Flex direction="column" gap="2" className={`mv-settings-group ${section === 'ai' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Tutor AI</h2>
          <p>Model selection and AI provider settings for chat, quiz generation, and grading.</p>
        </header>
        {isWeb ? (
          <WebAiSection
            active={section === 'ai'}
            modelId={settings.openRouterModelId}
            onModelChange={(value) => store.setOpenRouterModelId(value)}
          />
        ) : (
        <>
        <Select.Root
          value={settings.providerId}
          onValueChange={(value) => store.setProviderId(value)}
        >
          <Select.Trigger placeholder="Provider" />
          <Select.Content>
            {providerOptions.map((p) => (
              <Select.Item key={p.id} value={p.id}>
                {p.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
        {backend ? (
          <>
            {backend === 'openrouter' ? (
              aiStatus?.configured ? (
                <Text size="1" color="green">
                  ✓ API key already set{aiStatus.keySuffix ? ` (ending …${aiStatus.keySuffix})` : ''} — ready to go.
                  {' '}Enter a new key below only if you want to replace it.
                </Text>
              ) : (
                <Text size="1" color="gray">
                  No API key configured yet. Add one below, or set OPENROUTER_API_KEY in the project .env.
                </Text>
              )
            ) : aiStatus?.message ? (
              <Text size="1" color={aiStatus.configured ? 'green' : 'gray'}>
                {aiStatus.configured ? '✓ ' : ''}{aiStatus.message}
              </Text>
            ) : null}
            {backend !== 'openrouter' ? (
              <Text size="1" color="gray">
                {backend === 'claude'
                  ? 'Uses your Claude Code login (Pro/Max subscription). An Anthropic API key, if set, is used instead.'
                  : 'Uses your Codex login (ChatGPT subscription) and the model from your Codex config. An OpenAI API key, if set, is used instead.'}
              </Text>
            ) : null}
            {capabilities.apiKeySettings ? (
              <>
                <TextField.Root
                  type="password"
                  placeholder={
                    aiStatus?.keySuffix
                      ? 'Replace saved key (optional)'
                      : backend === 'openrouter'
                        ? 'OpenRouter API key'
                        : backend === 'claude'
                          ? 'Anthropic API key (optional)'
                          : 'OpenAI API key (optional)'
                  }
                  value={apiKeyInput}
                  onChange={(event) => setApiKeyInput(event.target.value)}
                />
                <Flex align="center" gap="2" wrap="wrap">
                  <Button
                    type="button"
                    variant="soft"
                    disabled={!apiKeyInput.trim() || !getBackend().ai?.setApiKey}
                    onClick={() => {
                      void getBackend().ai?.setApiKey(apiKeyInput.trim(), backend).then((status) => {
                        setApiKeyInput('');
                        setAiStatus(status);
                        setKeyStatus('Key saved.');
                      }).catch((error) => setKeyStatus(error instanceof Error ? error.message : 'Could not save key.'));
                    }}
                  >
                    Save key
                  </Button>
                  {backend !== 'openrouter' && aiStatus?.keySuffix ? (
                    <Button
                      type="button"
                      variant="soft"
                      color="gray"
                      onClick={() => {
                        void getBackend().ai?.setApiKey('', backend).then((status) => {
                          setAiStatus(status);
                          setKeyStatus('Key removed. Using your CLI login.');
                        }).catch((error) => setKeyStatus(error instanceof Error ? error.message : 'Could not remove key.'));
                      }}
                    >
                      Use login instead
                    </Button>
                  ) : null}
                  {backend === 'openrouter' ? (
                    <Link size="1" href={OPENROUTER_KEYS_URL} target="_blank" rel="noreferrer">
                      Get an OpenRouter API key →
                    </Link>
                  ) : null}
                  {keyStatus ? <Text size="1" color="gray">{keyStatus}</Text> : null}
                </Flex>
                <Text size="1" color="gray">
                  Stored locally on this device and never shown again.
                </Text>
              </>
            ) : null}
          </>
        ) : null}
        {backend === 'openrouter' || backend === 'claude' ? (
          <Select.Root
            value={backend === 'openrouter' ? settings.openRouterModelId : settings.claudeModelId}
            onValueChange={(value) =>
              backend === 'openrouter' ? store.setOpenRouterModelId(value) : store.setClaudeModelId(value)
            }
          >
            <Select.Trigger placeholder="Model" />
            <Select.Content>
              {(backend === 'openrouter' ? OPENROUTER_MODEL_OPTIONS : CLAUDE_MODEL_OPTIONS).map((model) => (
                <Select.Item key={model.id} value={model.id}>
                  {model.label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        ) : null}
        </>
        )}
      </Flex>

      <Flex direction="column" gap="2" className={`mv-settings-group ${section === 'agent' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Agent</h2>
          <p>Bring-your-own agent edits notes on disk using your Codex or Claude Code CLI login. Tutor AI API keys are kept separate.</p>
        </header>
        <Select.Root
          value={settings.agentProviderId}
          onValueChange={(value) =>
            store.setAgentProviderId(value as AgentProviderId)
          }
        >
          <Select.Trigger placeholder="Agent" />
          <Select.Content>
            <Select.Item value="off">Off</Select.Item>
            <Select.Item value="codex">Codex (BYO)</Select.Item>
            <Select.Item value="claude">Claude (BYO)</Select.Item>
          </Select.Content>
        </Select.Root>
        {agentStatus ? (
          <Text size="1" color="gray">
            {agentStatus}
          </Text>
        ) : null}
        {settings.agentProviderId !== 'off' ? (
          <>
            <TextField.Root
              placeholder="Default (your CLI's own model)"
              value={settings.agentModelId}
              onChange={(event) => store.setAgentModelId(event.target.value)}
            />
            <Text size="1" color="gray">
              Model id or alias to request from your {settings.agentProviderId === 'claude' ? 'Claude Code' : 'Codex'} CLI
              {' '}(e.g. a custom profile like "terra"). Leave blank to use whatever your CLI defaults to.
            </Text>
          </>
        ) : null}
        <Flex align="center" gap="2">
          <Checkbox
            checked={settings.excalidrawMcpEnabled}
            onCheckedChange={(checked) => store.setExcalidrawMcpEnabled(checked === true)}
            aria-label="Enable Excalidraw MCP for agent runs"
          />
          <Text size="2">Enable Excalidraw MCP for agent runs</Text>
        </Flex>
        <Text size="1" color="gray">
          Connects the agent to https://mcp.excalidraw.com. Ask “use @excalidraw” to create or revise an editable diagram embedded in the open Markdown note.
        </Text>
        <Button
          type="button"
          variant="soft"
          loading={checkingExcalidraw}
          onClick={async () => {
            setCheckingExcalidraw(true);
            setExcalidrawStatus(null);
            try {
              const status = await getBackend().integrations?.checkExcalidrawMcp();
              setExcalidrawStatus(status?.available
                ? `Connected. ${status.tools.length} tools available.`
                : status?.message ?? 'MCP status bridge unavailable. Restart Concrete and try again.');
            } catch (error) {
              setExcalidrawStatus(error instanceof Error ? error.message : 'Could not check Excalidraw MCP.');
            } finally {
              setCheckingExcalidraw(false);
            }
          }}
        >
          Check Excalidraw connection
        </Button>
        {excalidrawStatus ? <Text size="1" color={excalidrawStatus.startsWith('Connected') ? 'green' : 'red'}>{excalidrawStatus}</Text> : null}
      </Flex>

      <Flex direction="column" gap="2" className={`mv-settings-group ${section === 'vault' ? 'active' : ''}`}>
        <header className="mv-settings-page-head">
          <h2>Vault</h2>
          <p>Manage where your Markdown files live and import notes from other apps.</p>
        </header>
        <Text size="1" color="gray">{vaultRoot ?? 'Documents/Concrete'}</Text>
        {onImportObsidian ? (
          <Button type="button" variant="soft" onClick={onImportObsidian}>
            Import Obsidian Vault
          </Button>
        ) : null}
        {onImportNotion ? (
          <Button type="button" variant="soft" onClick={onImportNotion}>
            Import Notion Export
          </Button>
        ) : null}
      </Flex>
        </>
      )}

      </main>
    </div>
  );
}
