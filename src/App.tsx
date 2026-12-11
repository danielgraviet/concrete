import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Button, Flex, IconButton, Text } from '@radix-ui/themes';
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClipboardIcon,
  Cross1Icon,
  LayersIcon,
  MagnifyingGlassIcon,
  EnterFullScreenIcon,
  ExitFullScreenIcon,
  FilePlusIcon,
  FileTextIcon,
  GearIcon,
  PlusCircledIcon,
  Share1Icon,
  TrashIcon,
  UpdateIcon,
} from '@radix-ui/react-icons';
import { WysiwygEditor, useEditorController, type WysiwygEditorHandle } from './editor';
import { registerPageExitFlush } from './editor/pageExitFlush';
import { normalizePastedMathMarkdown, preferOneLineDisplayMath } from './editor/math';
import { noteExportTitle } from './export/prepareNoteMarkdown';
import type { ChatInsertTarget } from './ai/chat/StudyChatPane';
import { useChatSessions } from './ai/chat/useChatSessions';
import { VaultHome } from './vault/VaultHome';
import {
  askText,
  canMkdir,
  canUseDiskVault,
  ensureFolderAncestors,
  FileTreeView,
  isDocumentFileName,
  isPdfFileName,
  isSlideDeckFileName,
  isHiddenVaultFile,
  joinFolderPath,
  joinNotePath,
  joinPdfPath,
  closeNoteTab,
  NoteBodyCache,
  noteTitle,
  openNoteInTabs,
  previewNoteInTabs,
  OpenTabsBar,
  PdfView,
  parentDir,
  renamePathsInTabs,
  tabAfterClose,
  useVault,
  VaultService,
  type TreeItemKind,
} from './vault';
import { shortcut, shortcutWithShift } from './platform';

const NOTE_BODY_CACHE_MAX = 24;
import { SearchIndex, SearchPalette, useSearch, type SearchResult } from './search';
import {
  applyTextHighlights,
  clearTextHighlights,
  findTextRanges,
  revealTextRange,
  waitForTextRanges,
} from './search/inFileFind';
import { splitFrontmatter } from './meta/frontmatter';
import {
  applyCardDelete,
  applyCardEdit,
  CreateCardsPanel,
  linkedCardEdit,
  pairCards,
  pendingUid,
  planNoteMigration,
  writeVaultData,
  deckFilter,
  quizQuestionForCard,
  NoteCardsPanel,
  QuizReviewToggle,
  ReviewSession,
  ReviewSidebar,
  ReviewView,
  useReviewSystem,
  ALL_DECK,
  cardsFromNote,
  type CardEdit,
  type Deck,
  type LinkedCardInput,
  type NotePlan,
  type ReviewCard,
} from './learn';
import { aiClient, truncateNoteContext } from './ai';
import { resolveAiProvider } from './ai/resolveAiProvider';
import {
  isQuizPath,
  nextQuizTitle,
  quizDocumentToMarkdown,
  parseQuizMarkdown,
  QuizShell,
  type GenerateQuizDialogResult,
  ProgressPanel,
  quizGradingJobs,
} from './quiz';
import { notePathKey, QuizFromNotePrompt, quizSourceFromMarkdown } from './quiz/QuizFromNotePrompt';
import { QuizHistoryStore } from './quiz';
import { DailyActivityStore } from './quiz/dailyActivity';
import { buildPdfContext, cleanPdfPages, parsePageRange } from './quiz/pdfContext';
import { importQuizSource, loadQuizSourceContext, type ImportedSource } from './quiz/quizSources';
import { verifyRecreatedQuiz } from './quiz/recreateQuiz';
import { quizSaveFolder } from './quiz/newQuiz';
import { useProgressSync } from './quiz/useProgressSync';
import { createVaultSourceStore, maxStoredSourceBytes } from './quiz/vaultSourceStore';
import { DeckView } from './quiz/DeckView';
import { AUTO_QUIZ_ANALYSIS_SYSTEM, parseAutoQuizCounts, type AutoQuizAnalysis, type AutoQuizCounts, type ExistingSourceQuiz } from './quiz/autoComposition';
import { settingsStore } from './settings';
import { buildOpenAnswerRubric } from './quiz/openAnswerRubric';
import { getRecentOpenAnswerSamples } from './quiz/rubricCalibration';
import { BrandLogo } from './branding/BrandLogo';
import { getSandboxStatus } from './sandbox';
import { verifyCodeQuestions } from './quiz/verifyCode';
import type { AgentProviderId } from './settings';
// Type-only: share UI lives in src/web/share and is injected by the web entry.
import type { RequestShare, ShareTarget } from './web/share/types';
import { ONBOARDING_ENABLED, ProductTour } from './onboarding';
import { getBackend } from './backend';

const SettingsPanel = lazy(() =>
  import('./settings/SettingsPanel').then((m) => ({ default: m.SettingsPanel })),
);
/** Total source text sent for quiz generation (the provider truncates at this too). */
const QUIZ_CONTEXT_CHARS = 12000;

const GenerateQuizDialog = lazy(() =>
  import('./quiz/GenerateQuizDialog').then((m) => ({ default: m.GenerateQuizDialog })),
);
const NewQuizDialog = lazy(() =>
  import('./quiz/NewQuizDialog').then((m) => ({ default: m.NewQuizDialog })),
);
const StudyChatPane = lazy(() =>
  import('./ai/chat/StudyChatPane').then((m) => ({ default: m.StudyChatPane })),
);

const demoNotes = [
  'Welcome.md',
  'Projects.md',
  'Ideas.md',
  'Stats/Overview.md',
  'Machine Learning/Notes.md',
];
const demoFolders = ['Stats', 'Machine Learning'];
const demoContent: Record<string, string> = {
  'Welcome.md':
    '# Welcome to your vault\n\nA fast, local-first home for your thinking.\n\n## Start here\n\n- Open a folder to work with real Markdown files\n- Create **folders** to organize topics (Stats, Machine Learning, …)\n- Create notes inside those folders\n- Link notes with [[Projects]] and [[Ideas]]\n\n> The best knowledge system is the one that gets out of your way.',
  'Projects.md':
    '# Projects\n\nA place for active work.\n\nSee also [[Welcome]].\n\n- [ ] Build the review queue\n- [ ] Design the quiz experience\n',
  'Ideas.md': '# Ideas\n\nCapture quickly. Organize later.\n\nBack to [[Welcome]].\n',
  'Stats/Overview.md':
    '# Stats\n\nNotes living under the **Stats** folder.\n\nCreate more `.md` files here to keep metrics and analysis together.\n',
  'Machine Learning/Notes.md':
    '# Machine Learning\n\nA topic folder for ML notes, papers, and experiments.\n',
};

type RailView = 'files' | 'review' | 'ai';
type Overlay = 'settings' | 'search' | null;

const LAYOUT_KEY = 'mv:layout';
const STUDY_CHAT_KEY = 'mv:study-chat';
const STUDY_CHAT_MIN_WIDTH = 320;
const STUDY_CHAT_DEFAULT_WIDTH = 440;
/** Keep at least this much room for the note beside the chat. */
const STUDY_CHAT_EDITOR_MIN = 320;

function loadStudyChatLayout(): { open: boolean; width: number } {
  try {
    const parsed = JSON.parse(localStorage.getItem(STUDY_CHAT_KEY) ?? '{}');
    return {
      open: parsed.open === true,
      width: typeof parsed.width === 'number' ? parsed.width : STUDY_CHAT_DEFAULT_WIDTH,
    };
  } catch {
    return { open: false, width: STUDY_CHAT_DEFAULT_WIDTH };
  }
}

const SIDEBAR_WIDTH_KEY = 'mv:sidebar-width';
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_DEFAULT_WIDTH = 248;
const SIDEBAR_MAX_WIDTH = 480;
/** Keep at least this much room for the editor beside the sidebar. */
const SIDEBAR_EDITOR_MIN = 360;

function loadSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(raw) && raw > 0 ? raw : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}
const NEW_QUIZZES_KEY = 'mv:new-quizzes';
const pinnedNotesStorageKey = (vaultRoot: string) => `mv:pinned-notes:${vaultRoot || 'demo'}`;

function readPinnedNotes(vaultRoot: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(pinnedNotesStorageKey(vaultRoot)) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

function readNewQuizzes(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(NEW_QUIZZES_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

function readRecentFiles(vaultRoot: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(`mv:recent-files:${vaultRoot}`) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

type LayoutState = {
  sidebarOpen: boolean;
  rightOpen: boolean;
  focusMode: boolean;
};

function loadLayout(): LayoutState {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return { sidebarOpen: true, rightOpen: false, focusMode: false };
    const parsed = JSON.parse(raw) as Partial<LayoutState>;
    return {
      sidebarOpen: parsed.sidebarOpen !== false,
      // Right panel starts collapsed unless user opened it.
      rightOpen: parsed.rightOpen === true,
      focusMode: false,
    };
  } catch {
    return { sidebarOpen: true, rightOpen: false, focusMode: false };
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const message = error instanceof Error ? error.message : String(error);
  return code === 'EEXIST' || /EEXIST|already exists/i.test(message);
}

export default function App({ accountSlot, onShare }: { accountSlot?: ReactNode; onShare?: RequestShare } = {}) {
  const vault = useVault(demoNotes, demoFolders);
  // Nothing is open until the vault restores, so a refresh goes straight to
  // the home screen instead of flashing the demo Welcome note.
  const [selected, setSelected] = useState('');
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  /** True until the startup vault restore settles; the main area stays blank meanwhile. */
  const [restoringVault, setRestoringVault] = useState(true);
  const [recentFiles, setRecentFiles] = useState<{ vaultRoot: string; paths: string[] } | null>(null);
  const [previewTab, setPreviewTab] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;
  // Editor text is asynchronous; track its note before using it for caching.
  const editorPathRef = useRef(selected);
  // Only remember the open note once the restored/initial selection is settled,
  // so the placeholder default never overwrites the saved one.
  const persistSelectionRef = useRef(false);
  // Generated quizzes the user hasn't opened yet; badged "New" in the tree.
  const [newQuizPaths, setNewQuizPaths] = useState<string[]>(readNewQuizzes);
  const [onboarding, setOnboarding] = useState(false);
  const [onboardingStep, setOnboardingStep] = useState(0);
  const [seededReviewCards, setSeededReviewCards] = useState(false);
  const [walkthroughNoteCreated, setWalkthroughNoteCreated] = useState(false);
  const [activeFolder, setActiveFolder] = useState('');
  const [pinnedNotes, setPinnedNotes] = useState<{ vault: string; paths: string[] }>({ vault: '', paths: [] });
  const [treeFocus, setTreeFocus] = useState<{
    kind: TreeItemKind;
    path: string;
  } | null>(null);
  const [contents, setContentsState] = useState<Record<string, string>>({ ...demoContent });
  const noteCacheRef = useRef(new NoteBodyCache(NOTE_BODY_CACHE_MAX));
  const setContents = (
    updater:
      | Record<string, string>
      | ((prev: Record<string, string>) => Record<string, string>),
  ) => {
    setContentsState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const cache = noteCacheRef.current;
      cache.clear();
      cache.clearPins();
      const pins = new Set(openTabsRef.current.filter(Boolean));
      if (selectedRef.current) pins.add(selectedRef.current);
      for (const pin of pins) cache.pin(pin);
      // Insert non-pinned first, then pins last so open tabs stay MRU and
      // never get lost when next has more keys than maxEntries.
      for (const [key, value] of Object.entries(next)) {
        if (pins.has(key)) continue;
        cache.set(key, value);
      }
      for (const pin of pins) {
        if (next[pin] !== undefined) cache.set(pin, next[pin]);
      }
      return cache.toRecord();
    });
  };
  const [query, setQuery] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const [findMatchCount, setFindMatchCount] = useState(0);
  const findRangesRef = useRef<Range[]>([]);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [rail, setRail] = useState<RailView>('files');
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [aiChatOpen, setAiChatOpen] = useState(() => loadStudyChatLayout().open);
  const [chatWidth, setChatWidth] = useState(() => loadStudyChatLayout().width);
  const [aiSeedPrompt, setAiSeedPrompt] = useState<string | null>(null);
  const [chatQuote, setChatQuote] = useState<string | null>(null);
  const [chatFocusToken, setChatFocusToken] = useState(0);
  const editorRef = useRef<WysiwygEditorHandle>(null);
  const editorSplitRef = useRef<HTMLDivElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSidebarWidth());
  const appShellRef = useRef<HTMLDivElement>(null);
  const [reviewRun, setReviewRun] = useState<{ id: number; session: ReviewSession; deck: Deck; paused: boolean } | null>(null);
  const [createCardsOpen, setCreateCardsOpen] = useState(false);
  const [createCardsStandalone, setCreateCardsStandalone] = useState(false);
  const [layout, setLayout] = useState<LayoutState>(() => loadLayout());
  const [generateQuizOpen, setGenerateQuizOpen] = useState(false);
  const [quizJob, setQuizJob] = useState<
    | { status: 'idle' }
    | { status: 'running'; title: string }
    | { status: 'done'; title: string; path: string; note?: string }
    | { status: 'error'; title: string; message: string }
  >({ status: 'idle' });
  const generatingQuiz = quizJob.status === 'running';
  const [exportingPdf, setExportingPdf] = useState(false);
  // Quizzes grading in the background keep going when another note is opened.
  const gradingJobs = useSyncExternalStore(quizGradingJobs.subscribe, quizGradingJobs.getAll);
  const quizStatus = useMemo(() => {
    const status: Record<string, 'grading' | 'graded'> = {};
    for (const job of gradingJobs) {
      if (job.status === 'grading') status[job.path] = 'grading';
      else if (job.status === 'graded' && job.unseen) status[job.path] = 'graded';
    }
    return status;
  }, [gradingJobs]);
  const quizJobRef = useRef(0);
  const [quizzedSources, setQuizzedSources] = useState<ReadonlySet<string>>(() => new Set());
  const [existingQuizSources, setExistingQuizSources] = useState<ReadonlyMap<string, ExistingSourceQuiz>>(() => new Map());
  const [quizSourceIndexReady, setQuizSourceIndexReady] = useState(false);
  const [quizSourceScan, setQuizSourceScan] = useState(0);
  const [agentProviderId, setAgentProviderId] = useState<AgentProviderId>(
    () => settingsStore.get().agentProviderId,
  );
  const [agentModelId, setAgentModelId] = useState(() => settingsStore.get().agentModelId);
  const [isOnline, setIsOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [editorRevision, setEditorRevision] = useState(0);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    setIsOnline(typeof navigator === 'undefined' || navigator.onLine);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const openAiChat = (seed?: string) => {
    if (seed?.trim()) setAiSeedPrompt(seed.trim());
    setAiChatOpen(true);
    setChatFocusToken((n) => n + 1);
  };

  useEffect(() => {
    try {
      localStorage.setItem(STUDY_CHAT_KEY, JSON.stringify({ open: aiChatOpen, width: chatWidth }));
    } catch {
      // Storage unavailable — layout resets next launch.
    }
  }, [aiChatOpen, chatWidth]);

  /** Drag the divider between note and chat. */
  const startChatResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const split = editorSplitRef.current;
    if (!split) return;
    event.preventDefault();
    const bounds = split.getBoundingClientRect();
    const onMove = (move: PointerEvent) => {
      const max = Math.max(STUDY_CHAT_MIN_WIDTH, bounds.width - STUDY_CHAT_EDITOR_MIN);
      setChatWidth(Math.round(Math.min(max, Math.max(STUDY_CHAT_MIN_WIDTH, bounds.right - move.clientX))));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.classList.remove('study-chat-resizing');
    };
    document.body.classList.add('study-chat-resizing');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    } catch {
      // Storage unavailable — width resets next launch.
    }
  }, [sidebarWidth]);

  /** Drag the divider between the file-tree sidebar and the editor. */
  const startSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const shell = appShellRef.current;
    if (!shell) return;
    event.preventDefault();
    const shellLeft = shell.getBoundingClientRect().left;
    const railWidth = 46;
    const onMove = (move: PointerEvent) => {
      const max = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(SIDEBAR_MAX_WIDTH, shell.clientWidth - railWidth - SIDEBAR_EDITOR_MIN),
      );
      const next = move.clientX - shellLeft - railWidth;
      setSidebarWidth(Math.round(Math.min(max, Math.max(SIDEBAR_MIN_WIDTH, next))));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.classList.remove('sidebar-resizing');
    };
    document.body.classList.add('sidebar-resizing');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const setSidebarOpen = (sidebarOpen: boolean) =>
    setLayout((current) => ({ ...current, sidebarOpen, focusMode: false }));
  const setRightOpen = (rightOpen: boolean) =>
    setLayout((current) => ({ ...current, rightOpen, focusMode: false }));
  const toggleFocusMode = () =>
    setLayout((current) => ({ ...current, focusMode: !current.focusMode }));

  useEffect(() => {
    if (!onboarding || onboardingStep !== 1) return;
    setRail('files');
    setLayout((current) => ({ ...current, sidebarOpen: true, focusMode: false }));
  }, [onboarding, onboardingStep]);

  useEffect(() => {
    localStorage.setItem(
      LAYOUT_KEY,
      JSON.stringify({
        sidebarOpen: layout.sidebarOpen,
        rightOpen: layout.rightOpen,
      }),
    );
  }, [layout.sidebarOpen, layout.rightOpen]);

  // Below these widths the sidebar/right-panel grid tracks no longer fit beside the
  // editor's 360px floor, so auto-collapse them (like a half-screen window snap) rather
  // than letting the layout clip. Only panels we closed automatically get reopened when
  // the window widens again — a manual collapse made by the user is left alone.
  useEffect(() => {
    const RIGHT_PANEL_COLLAPSE_WIDTH = 920;
    const SIDEBAR_COLLAPSE_WIDTH = 700;
    const autoCollapsed = { sidebar: false, right: false };

    const handleResize = () => {
      const width = window.innerWidth;
      setLayout((current) => {
        if (current.focusMode) return current;
        let { sidebarOpen, rightOpen } = current;

        if (width < RIGHT_PANEL_COLLAPSE_WIDTH && rightOpen) {
          rightOpen = false;
          autoCollapsed.right = true;
        } else if (width >= RIGHT_PANEL_COLLAPSE_WIDTH && !rightOpen && autoCollapsed.right) {
          rightOpen = true;
          autoCollapsed.right = false;
        }

        if (width < SIDEBAR_COLLAPSE_WIDTH && sidebarOpen) {
          sidebarOpen = false;
          autoCollapsed.sidebar = true;
        } else if (width >= SIDEBAR_COLLAPSE_WIDTH && !sidebarOpen && autoCollapsed.sidebar) {
          sidebarOpen = true;
          autoCollapsed.sidebar = false;
        }

        if (sidebarOpen === current.sidebarOpen && rightOpen === current.rightOpen) {
          return current;
        }
        return { ...current, sidebarOpen, rightOpen };
      });
    };

    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (meta && !event.shiftKey && event.key.toLowerCase() === 'f' && selectedRef.current) {
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
        return;
      }
      // Primary-modifier + P searches the whole vault.
      if (meta && !event.shiftKey && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        setOverlay((current) => (current === 'search' ? null : 'search'));
        return;
      }
      if (meta && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        toggleFocusMode();
        return;
      }
      // Primary-modifier + J toggles Study Chat.
      if (meta && !event.shiftKey && event.key.toLowerCase() === 'j') {
        event.preventDefault();
        setAiChatOpen((open) => {
          if (!open) setChatFocusToken((n) => n + 1);
          return !open;
        });
        return;
      }
      // Primary-modifier + L asks Study Chat about the selected note text.
      if (meta && !event.shiftKey && event.key.toLowerCase() === 'l') {
        const target = event.target as HTMLElement | null;
        if (!target?.closest?.('.editor-wrap')) return;
        event.preventDefault();
        const selection =
          editorRef.current?.getSelectionMarkdown().trim() ||
          window.getSelection()?.toString().trim() ||
          '';
        if (selection) setChatQuote(selection);
        setAiChatOpen(true);
        setChatFocusToken((n) => n + 1);
        return;
      }
      if (event.key === 'Escape') {
        if (overlay === 'settings' || overlay === 'search') {
          event.preventDefault();
          setOverlay(null);
          return;
        }
        if (layout.focusMode) {
          event.preventDefault();
          setLayout((current) => ({ ...current, focusMode: false }));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [layout.focusMode, overlay]);

  const selectRail = (next: RailView) => {
    if (next === 'ai') {
      if (aiChatOpen) setAiChatOpen(false);
      else openAiChat();
      return;
    }
    if (layout.focusMode) {
      setLayout((current) => ({ ...current, focusMode: false, sidebarOpen: true }));
      setRail(next);
      return;
    }
    if (rail === next && layout.sidebarOpen) {
      setSidebarOpen(false);
      return;
    }
    setRail(next);
    setSidebarOpen(true);
  };

  const root = vault.root;
  const pinVault = root ?? '';
  const files = vault.files;
  const pdfFiles = vault.pdfFiles;
  const pdfFilesRef = useRef(pdfFiles);
  pdfFilesRef.current = pdfFiles;
  /** Slide-deck storage (originals + cached slide text) for the open vault. */
  const sourceStore = useMemo(
    () => (root ? createVaultSourceStore(root, () => pdfFilesRef.current) : null),
    [root],
  );

  useEffect(() => {
    setPinnedNotes({ vault: pinVault, paths: readPinnedNotes(pinVault) });
  }, [pinVault]);

  const togglePinnedNote = (path: string) => {
    const current = pinnedNotes.vault === pinVault ? pinnedNotes.paths : readPinnedNotes(pinVault);
    const paths = current.includes(path)
      ? current.filter((pinnedPath) => pinnedPath !== path)
      : [...current, path];
    setPinnedNotes({ vault: pinVault, paths });
    try {
      localStorage.setItem(pinnedNotesStorageKey(pinVault), JSON.stringify(paths));
    } catch {
      // Pinning remains available for this session when storage is unavailable.
    }
  };

  const updatePinnedNotes = (update: (paths: string[]) => string[]) => {
    const current = pinnedNotes.vault === pinVault ? pinnedNotes.paths : readPinnedNotes(pinVault);
    const paths = update(current);
    setPinnedNotes({ vault: pinVault, paths });
    try {
      localStorage.setItem(pinnedNotesStorageKey(pinVault), JSON.stringify(paths));
    } catch {
      // Pin state remains valid for this session when storage is unavailable.
    }
  };

  const renamePinnedPath = (path: string, target: string, kind: TreeItemKind) => {
    updatePinnedNotes((current) => current.map((pinnedPath) => {
      if (kind === 'folder' && (pinnedPath === path || pinnedPath.startsWith(`${path}/`))) {
        return `${target}${pinnedPath.slice(path.length)}`;
      }
      return kind === 'file' && pinnedPath === path ? target : pinnedPath;
    }));
  };

  const removePinnedPath = (path: string, kind: TreeItemKind) => {
    updatePinnedNotes((current) => current.filter((pinnedPath) =>
      kind === 'folder'
        ? pinnedPath !== path && !pinnedPath.startsWith(`${path}/`)
        : pinnedPath !== path,
    ));
  };

  useEffect(() => {
    let cancelled = false;
    setQuizSourceIndexReady(false);
    const quizPaths = files.filter((path) => isQuizPath(path));
    void (async () => {
      const sources = new Set<string>();
      const sourceQuizzes = new Map<string, ExistingSourceQuiz>();
      const loadedQuizzes = await Promise.all(
        quizPaths.map(async (path) => {
          try {
            const cached = noteCacheRef.current.get(path);
            const body =
              cached ??
              (canUseDiskVault(root) ? await vault.read(path) : (demoContent[path] ?? ''));
            const source = quizSourceFromMarkdown(body);
            return source ? { path, body, source } : null;
          } catch {
            // A quiz that cannot be read leaves its note eligible again.
            return null;
          }
        }),
      );
      for (const quiz of loadedQuizzes) {
        if (!quiz) continue;
        sources.add(quiz.source);
        const parsed = parseQuizMarkdown(quiz.body);
        const counts: AutoQuizCounts = { mcqCount: 0, clozeCount: 0, openCount: 0, codeCount: 0 };
        for (const question of parsed.questions) counts[`${question.type}Count` as keyof AutoQuizCounts] += 1;
        const entry = { quizPath: quiz.path, markdown: quiz.body, counts };
        if (!sourceQuizzes.has(quiz.source)) sourceQuizzes.set(quiz.source, entry);
        sourceQuizzes.set(notePathKey(quiz.path), entry);
      }
      if (!cancelled) {
        setQuizzedSources(sources);
        setExistingQuizSources(sourceQuizzes);
        setQuizSourceIndexReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [files, root, quizSourceScan]);

  const quizHistory = useMemo(() => new QuizHistoryStore(root ?? ''), [root]);
  const dailyActivity = useMemo(() => new DailyActivityStore(root ?? ''), [root]);
  useEffect(() => {
    const recordActivity = () => {
      if (document.visibilityState === 'visible') dailyActivity.recordToday();
    };
    // Opening the app counts as use; further interactions catch days when the
    // app stays open across midnight. The store deduplicates each local day.
    recordActivity();
    void getBackend().ai?.telemetry?.().then((spans) => {
      const dates = spans
        .filter((span) => Number.isFinite(span.startedAt))
        .map((span) => {
          const date = new Date(span.startedAt);
          return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        });
      dailyActivity.mergeDays(dates);
    }).catch(() => {});
    document.addEventListener('pointerdown', recordActivity, { passive: true });
    document.addEventListener('keydown', recordActivity);
    document.addEventListener('visibilitychange', recordActivity);
    return () => {
      document.removeEventListener('pointerdown', recordActivity);
      document.removeEventListener('keydown', recordActivity);
      document.removeEventListener('visibilitychange', recordActivity);
    };
  }, [dailyActivity]);

  useProgressSync({
    root,
    history: quizHistory,
    activity: dailyActivity,
    recent: recentFiles?.vaultRoot === pinVault ? recentFiles.paths : readRecentFiles(pinVault),
    setRecent: (paths) => setRecentFiles({ vaultRoot: pinVault, paths }),
  });
  const rubricCalibrationSamples = getRecentOpenAnswerSamples(quizHistory.getAll(), 10);
  const review = useReviewSystem(root);
  const reviewIndex = review.index;
  const quizQuestionCard = (path: string, questionId: string) => reviewIndex.quizCard(path, questionId);
  const addQuizQuestionToFlashcards = (path: string, questionId: string) => {
    // Index the open quiz as shown, so a stale or still-warming index can't miss it.
    if (path === selected && editorPathRef.current === path) reviewIndex.update(path, controller.content);
    const card = quizQuestionCard(path, questionId);
    if (!card || !review.store.isLoaded) return false;
    review.store.enroll([card], Date.now());
    return true;
  };
  const isQuizQuestionInFlashcards = (path: string, questionId: string) => {
    const card = quizQuestionCard(path, questionId);
    return Boolean(card && review.store.isActive(card));
  };
  const searchIndex = useMemo(() => new SearchIndex(), [root]);
  const chatSessions = useChatSessions(root, files);

  useEffect(() => {
    const settings = settingsStore.hydrate();
    setAgentProviderId(settings.agentProviderId);
    setAgentModelId(settings.agentModelId);
    aiClient.setProvider(resolveAiProvider(settings));
    const unsub = settingsStore.subscribe((next) => {
      setAgentProviderId(next.agentProviderId);
      setAgentModelId(next.agentModelId);
      aiClient.setProvider(resolveAiProvider(next));
    });

    // Leave the mock for the first live backend that is ready: an OpenRouter
    // key, then a Claude Code or Codex login or API key.
    void (async () => {
      // Web always uses the proxy (see resolveAiProvider); nothing to pick.
      if (getBackend().target === 'web' || settingsStore.get().providerId !== 'mock') return;
      try {
        for (const backend of ['openrouter', 'claude', 'codex'] as const) {
          const status = await getBackend().ai?.status(backend);
          if (!status?.configured) continue;
          if (settingsStore.get().providerId === 'mock') settingsStore.setProviderId(backend);
          return;
        }
      } catch {
        // Browser demo / missing bridge — keep mock.
      }
    })();

    return unsub;
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(NEW_QUIZZES_KEY, JSON.stringify(newQuizPaths));
    } catch {
      // Storage unavailable — badges just won't survive a restart.
    }
  }, [newQuizPaths]);

  // Opening a quiz (from the tree, the toast, or anywhere) clears its badge.
  useEffect(() => {
    setNewQuizPaths((current) => (current.includes(selected) ? current.filter((p) => p !== selected) : current));
  }, [selected]);

  useEffect(() => {
    if (!persistSelectionRef.current || !selected) return;
    const vaultRoot = root ?? '';
    setRecentFiles((current) => {
      const paths = current?.vaultRoot === vaultRoot ? current.paths : readRecentFiles(vaultRoot);
      if (current?.vaultRoot === vaultRoot && paths[0] === selected) return current;
      return { vaultRoot, paths: [selected, ...paths.filter((path) => path !== selected)].slice(0, 50) };
    });
  }, [root, selected]);

  useEffect(() => {
    if (!recentFiles) return;
    try {
      localStorage.setItem(`mv:recent-files:${recentFiles.vaultRoot}`, JSON.stringify(recentFiles.paths));
    } catch {
      // Recents still work for this session.
    }
  }, [recentFiles]);

  // First launch always creates and opens Documents/Concrete before the required tour.
  // Returning users restore their existing vault as usual.
  useEffect(() => {
    if (vault.root) {
      setRestoringVault(false);
      return;
    }
    let cancelled = false;
    const firstRun = !localStorage.getItem('mv:onboarding-complete');
    const restore = () => {
      const opening = firstRun
        ? vault.openDefault()
        : (getBackend().vault?.restore ? vault.restore() : Promise.resolve(null));
      void opening.then(async (result) => {
        if (cancelled) return;
        if (!result) {
          // No vault to restore: show the demo Welcome note as before.
          setSelected('Welcome.md');
          setOpenTabs(['Welcome.md']);
          setRestoringVault(false);
          void getBackend().perf?.mark('renderer-interactive');
          return;
        }
        let seededPath = '';
        if (firstRun) {
          const notePaths = result.files.filter((file) => /\.md$/i.test(file) && !isHiddenVaultFile(file));
          const noteBodies = await Promise.all(notePaths.map(async (path) => {
            try {
              return [path, await VaultService.read(result.root, path)] as const;
            } catch {
              return [path, ''] as const;
            }
          }));
          const hasCards = noteBodies.some(([path, body]) => cardsFromNote(path, body).length > 0);
          if (!hasCards && !cancelled) {
            const occupied = new Set(result.files);
            let sampleName = 'Concrete Basics';
            for (let suffix = 2; occupied.has(`${sampleName}.md`); suffix += 1) {
              sampleName = `Concrete Basics ${suffix}`;
            }
            try {
              seededPath = await vault.create(sampleName);
              await VaultService.write(
                result.root,
                seededPath,
                '# Concrete Basics\n\nA few sample cards to try in Review. Edit or delete this note whenever you like.\n\nWhat kind of files does Concrete use? :: Plain Markdown files.\nWhere is the default vault? :: Documents/Concrete.\nHow do you link notes? :: Type [[Note title]].\n',
              );
              setSeededReviewCards(true);
            } catch (error) {
              console.warn('Could not add sample review cards', error);
            }
          }
        }
        if (cancelled) return;
        if (firstRun && ONBOARDING_ENABLED) {
          setOnboarding(true);
        } else {
          // With the tour off, still mark first run done so later launches restore the vault.
          if (firstRun) localStorage.setItem('mv:onboarding-complete', '1');
          setOnboarding(false);
        }
        setContents({});
        setActiveFolder('');
        // Always start on the home screen (streak, ranks, recents); nothing reopens.
        setSelected('');
        setOpenTabs([]);
        setRestoringVault(false);
        setPreviewTab(null);
        persistSelectionRef.current = true;
        void getBackend().perf?.mark('renderer-interactive');
      }).catch((error: unknown) => {
        // Never leave the main area blank if the restore fails.
        console.error('Vault restore failed', error);
        if (!cancelled) setRestoringVault(false);
      });
    };
    const idleId = window.setTimeout(restore, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(idleId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once when Electron vault API is ready
  }, []);

  // A different vault means different cards; drop any review in progress.
  useEffect(() => setReviewRun(null), [root]);

  const rootRef = useRef(root);
  const contentRef = useRef('');
  const markSavedRef = useRef<(content?: string) => void>(() => {});
  rootRef.current = root;

  const controller = useEditorController({
    initialContent: contents[selected] ?? '',
    autosaveMs: settingsStore.get().autosaveMs || 800,
    saveFn: async () => {
      const path = selectedRef.current;
      const vaultRoot = rootRef.current;
      const markdown = contentRef.current;
      if (isDocumentFileName(path)) return;
      // The editor still holds another note (e.g. startup placeholder text while
      // the selected note loads): saving now would overwrite the selected note.
      if (editorPathRef.current !== path) return;
      if (vaultRoot && path) {
        await VaultService.write(vaultRoot, path, markdown);
      }
      setContents((prev) => ({ ...prev, [path]: markdown }));
      markSavedRef.current(markdown);
    },
  });

  contentRef.current = controller.content;
  markSavedRef.current = controller.markSaved;

  // Closing/hiding the tab inside the autosave debounce must not drop the
  // edit: hand it to the vault synchronously (on web the cloud vault journals
  // it to localStorage in that call). On desktop this only saves sooner.
  const persistence = controller.persistence;
  useEffect(() => registerPageExitFlush(() => void persistence.flush()), [persistence]);

  // Keep open tabs pinned even when selection changes without a contents rewrite.
  useEffect(() => {
    const cache = noteCacheRef.current;
    cache.clearPins();
    for (const path of openTabs) {
      if (path) cache.pin(path);
    }
    if (selected) cache.pin(selected);
  }, [openTabs, selected]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // PDFs render in PdfView; keep editorPathRef on the last note so
      // note-only effects (card indexing, external reloads) skip them.
      if (!selected || isDocumentFileName(selected)) {
        controller.loadContent('');
        return;
      }
      if (root) {
        try {
          const text = await VaultService.read(root, selected);
          if (cancelled) return;
          setContents((prev) => ({ ...prev, [selected]: text }));
          editorPathRef.current = selected;
          controller.loadContent(text);
          setEditorRevision((n) => n + 1);
          return;
        } catch {
          /* fall through to cache */
        }
      }
      const fallback = contents[selected] ?? demoContent[selected] ?? '';
      editorPathRef.current = selected;
      controller.loadContent(fallback);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only on note/vault change
  }, [root, selected]);

  // External file changes for the open note (including Codex agent edits)
  useEffect(() => {
    if (!root) return;
    return VaultService.onWatch((event) => {
      if (event.root !== root || event.type !== 'change' || event.path !== selected) return;
      void VaultService.read(root, event.path).then((text) => {
        setContents((prev) => ({ ...prev, [event.path]: text }));
        // Chokidar also reports our own autosaves. Re-loading identical
        // content through MDXEditor resets Lexical's selection and scroll
        // position, which makes the cursor jump to the top while typing.
        if (!controller.isDirty && text !== controller.content) {
          controller.loadContent(text);
          controller.markSaved();
          setEditorRevision((n) => n + 1);
        }
      });
    });
  }, [root, selected, controller]);

  // Warm index: load missing note bodies when vault opens
  useEffect(() => {
    if (!root) return;
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(
        files.map(async (path) => {
          try {
            return [path, await VaultService.read(root, path)] as const;
          } catch {
            return [path, ''] as const;
          }
        }),
      );
      if (cancelled) return;
      const indexed = entries.map(([path, text]) =>
        path === selectedRef.current && editorPathRef.current === path && contentRef.current
          ? ([path, contentRef.current] as const)
          : ([path, text] as const),
      );
      reviewIndex.replaceAll(indexed);
      searchIndex.replaceAll(indexed);
      setContents((prev) => {
        const next = { ...prev };
        for (const [path, text] of entries) {
          if (
            path === selectedRef.current &&
            editorPathRef.current === path &&
            contentRef.current
          ) {
            next[path] = contentRef.current;
          } else {
            next[path] = text;
          }
        }
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [root, files]);

  // Demo mode has no disk to scan; index the in-memory notes instead.
  useEffect(() => {
    if (root) return;
    const entries = files.map((path) => [path, contents[path] ?? demoContent[path] ?? ''] as const);
    reviewIndex.replaceAll(entries);
    searchIndex.replaceAll(entries);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rebuild when the file list changes
  }, [root, files, reviewIndex, searchIndex]);

  // Keep cards and search current when notes change on disk (other apps, agents, sync).
  useEffect(() => {
    if (!root) return;
    return VaultService.onWatch((event) => {
      if (event.root !== root || !/\.md$/i.test(event.path)) return;
      if (event.type === 'unlink') {
        reviewIndex.remove(event.path);
        searchIndex.remove(event.path);
        return;
      }
      if (event.type !== 'add' && event.type !== 'change') return;
      // The open note is indexed from the editor instead.
      if (event.path === selectedRef.current) return;
      void VaultService.read(root, event.path).then((text) => {
        reviewIndex.update(event.path, text);
        searchIndex.update(event.path, text);
      });
    });
  }, [root, reviewIndex, searchIndex]);

  // Cards and search terms typed into the open note show up as you write.
  useEffect(() => {
    if (!selected || editorPathRef.current !== selected) return;
    const path = selected;
    const text = controller.content;
    const timer = window.setTimeout(() => {
      reviewIndex.update(path, text);
      searchIndex.update(path, text);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [selected, controller.content, reviewIndex, searchIndex]);

  const searchResults = useSearch(searchIndex, query);

  const filterPaths = (() => {
    if (query.trim()) return searchResults.map((r) => r.path);
    return null;
  })();

  const importObsidianVault = async () => {
    try {
      const result = root
        ? await VaultService.importObsidian(root)
        : await vault.openDefault();
      if (!result) return false;
      setContents({});
      setActiveFolder('');
      const first = result.files.find((file) => !isHiddenVaultFile(file)) ?? '';
      setSelected(first);
      setOpenTabs(first ? [first] : []);
      setPreviewTab(null);
      setOnboardingStep(1);
      return true;
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'Could not import the Obsidian vault.');
      return false;
    }
  };

  const importNotionExport = async () => {
    try {
      const result = await VaultService.importNotion(root);
      if (!result) return false;
      setContents({});
      setActiveFolder('');
      const first = result.files.find((file) => !isHiddenVaultFile(file)) ?? '';
      setSelected(first);
      setOpenTabs(first ? [first] : []);
      setPreviewTab(null);
      setOnboardingStep(1);
      const summary = result.importSummary;
      const warningText = summary.warnings.length ? `\nWarnings: ${summary.warnings.length}` : '';
      window.alert(
        `Notion import complete: ${summary.importedNotes.length} notes imported, `
        + `${summary.skippedNotes.length} existing notes skipped, `
        + `${summary.removedFiles.length} empty/broken files omitted, `
        + `${summary.uncertainFilesKept.length} uncertain files kept, `
        + `${summary.preservedFiles.length} other files preserved, `
        + `${summary.skippedFiles.length} existing files skipped.${warningText}`,
      );
      return true;
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'Could not import the Notion export.');
      return false;
    }
  };

  const select = (name: string, options?: { recordTab?: boolean; preview?: boolean }) => {
    persistSelectionRef.current = true;
    if (controller.isDirty) void controller.persistence.flush();
    // Opening a note sets a running review aside; its tab resumes it.
    setReviewRun((current) => (current && !current.paused ? { ...current, paused: true } : current));
    if (options?.preview) {
      const alreadyPinned = openTabsRef.current.includes(name) && previewTab !== name;
      if (!alreadyPinned) setPreviewTab(name);
      setOpenTabs((tabs) => previewNoteInTabs(tabs, previewTab, name));
    } else {
      if (previewTab === name) setPreviewTab(null);
      if (options?.recordTab !== false) setOpenTabs((tabs) => openNoteInTabs(tabs, name));
    }
    setSelected(name);
    setTreeFocus({ kind: 'file', path: name });
    if (isQuizPath(name)) setCreateCardsOpen(false);
    // Keep activeFolder as the last explicit folder/root click — don't
    // inherit a note's parent (that forced "New folder" into ML etc.).
    const cached = contents[name] ?? demoContent[name];
    if (cached !== undefined) {
      editorPathRef.current = name;
      controller.loadContent(cached);
    }
  };

  /** Open a search hit and, for heading/body matches, jump to the first match. */
  const openSearchResult = (path: string, result?: SearchResult) => {
    setOverlay(null);
    select(path);
    const needle = result && result.field !== 'title' ? result.matches[0] : undefined;
    if (!needle) return;
    setFindQuery(needle);
    setFindIndex(0);
    setFindOpen(true);
    const editorRoot = () => document.querySelector<HTMLElement>('.editor-wrap');
    void waitForTextRanges(
      editorRoot,
      needle,
      () => selectedRef.current === path && editorPathRef.current === path,
    ).then((ranges) => {
      const root = editorRoot();
      if (!root || !ranges.length || selectedRef.current !== path) return;
      findRangesRef.current = ranges;
      setFindMatchCount(ranges.length);
      applyTextHighlights(ranges, ranges[0]);
      revealTextRange(root, ranges[0]);
    });
  };

  const readNoteForSearch = async (path: string): Promise<string> => {
    if (path === selected && editorPathRef.current === path) return controller.content;
    const cached = contents[path] ?? demoContent[path];
    if (cached !== undefined) return cached;
    return root ? VaultService.read(root, path) : '';
  };

  const closeOpenTab = (path: string) => {
    const tabs = openTabsRef.current;
    if (!tabs.includes(path)) return;
    const nextTabs = closeNoteTab(tabs, path);
    setOpenTabs(nextTabs);
    if (previewTab === path) setPreviewTab(null);
    if (path !== selected) return;
    const next = tabAfterClose(tabs, path);
    if (next) select(next, { recordTab: false });
    else {
      if (controller.isDirty) void controller.persistence.flush();
      setFindOpen(false);
      setTreeFocus(null);
      setSelected('');
    }
  };

  /** Folder target for new notes: explicit selection, else sibling of current note. */
  const noteTargetFolder = activeFolder || parentDir(selected);

  const finishNewNote = (relative: string, body?: string) => {
    if (onboarding && onboardingStep === 1) setWalkthroughNoteCreated(true);
    const title = relative.split('/').pop()?.replace(/\.md$/i, '') ?? 'Untitled';
    const content = body ?? `# ${title}\n\n`;
    setContents((prev) => ({ ...prev, [relative]: content }));
    setOpenTabs((tabs) => openNoteInTabs(tabs, relative));
    setSelected(relative);
    setTreeFocus({ kind: 'file', path: relative });
    controller.loadContent(content);
  };

  const createDemoNote = (relative: string, body?: string) => {
    vault.setFiles((current) =>
      current.includes(relative)
        ? current
        : [...current, relative].sort((a, b) => a.localeCompare(b)),
    );
    const parent = parentDir(relative);
    if (parent) {
      vault.setFolders((current) => ensureFolderAncestors(current, parent));
    }
    finishNewNote(relative, body);
  };

  const create = async () => {
    if (controller.isDirty) await controller.persistence.flush();
    const name = await askText(
      noteTargetFolder ? `New note in ${noteTargetFolder}` : 'New note name',
      '',
      canUseDiskVault(root) && getBackend().capabilities.fileImport
        ? { extraAction: { label: 'Import file…', onClick: () => void importFileFromSidebar() } }
        : {},
    );
    if (!name) return;
    const relative = joinNotePath(noteTargetFolder, name);
    if (!relative) return;

    if (canUseDiskVault(root)) {
      try {
        const created = await vault.create(relative);
        finishNewNote(created, onboarding && onboardingStep === 1 ? '' : undefined);
        if (onboarding && onboardingStep === 1) setOnboardingStep(2);
        return;
      } catch (error) {
        console.error('Failed to create note on disk', error);
        window.alert(
          error instanceof Error
            ? error.message
            : 'Could not create that note. Try a simpler name.',
        );
        return;
      }
    }

    createDemoNote(relative, onboarding && onboardingStep === 1 ? '' : undefined);
    if (onboarding && onboardingStep === 1) setOnboardingStep(2);
  };

  const importFileFromSidebar = async () => {
    try {
      const imported = await importFile();
      if (imported) setTreeFocus({ kind: 'file', path: imported });
    } catch (error) {
      console.error('Failed to import file', error);
      window.alert(error instanceof Error ? error.message : 'Could not import that file.');
    }
  };

  const createQuiz = () => {
    setGenerateQuizOpen(true);
  };

  const exportNotePdf = async (path: string) => {
    if (!root || exportingPdf || isDocumentFileName(path)) return;
    setExportingPdf(true);
    try {
      if (path === selected && controller.isDirty) await controller.persistence.flush();
      const markdown = path === selected ? controller.content : await loadNoteBody(path);
      await VaultService.exportNotePdf(root, path, markdown, noteExportTitle(markdown, path));
    } catch (error) {
      console.error('PDF export failed', error);
      window.alert(error instanceof Error ? error.message : 'Could not export that note.');
    } finally {
      setExportingPdf(false);
    }
  };

  const loadNoteBody = async (path: string): Promise<string> => {
    if (contents[path] !== undefined) return contents[path];
    if (demoContent[path] !== undefined) return demoContent[path];
    if (canUseDiskVault(root)) {
      try {
        return await vault.read(path);
      } catch {
        return '';
      }
    }
    return '';
  };

  /** Source text for quiz generation, fitted to `budget` characters. */
  const loadSourceText = async (path: string, pageRange: string, budget: number): Promise<string> => {
    if (isSlideDeckFileName(path)) {
      if (!sourceStore) throw new Error('Open a vault folder to make quizzes from slide decks.');
      return loadQuizSourceContext(sourceStore, path, pageRange, budget);
    }
    if (!isPdfFileName(path)) return truncateNoteContext(await loadNoteBody(path), budget);
    if (!root) throw new Error('Open a vault folder to make quizzes from PDFs.');
    const { pages, totalPages } = await VaultService.extractPdfText(root, path);
    const selectedPages = parsePageRange(pageRange, totalPages);
    if (budget === Infinity && selectedPages.some((n) => n > pages.length)) {
      throw new Error(`Only the first ${pages.length} PDF pages can be extracted. Select a page range within those pages to recreate the quiz.`);
    }
    return buildPdfContext(cleanPdfPages(pages), selectedPages.filter((n) => n <= pages.length), budget);
  };

  const analyzeQuizSources = async (sourcePaths: string[], pageRanges: Record<string, string>): Promise<AutoQuizAnalysis> => {
    const perSource = Math.floor(QUIZ_CONTEXT_CHARS / sourcePaths.length) - 200;
    const chunks: string[] = [];
    for (const path of sourcePaths) {
      const body = await loadSourceText(path, pageRanges[path] ?? '', perSource);
      chunks.push(`### File: ${path}\n\n${body.trim()}`);
    }
    const response = await aiClient.chat({
      system: AUTO_QUIZ_ANALYSIS_SYSTEM,
      messages: [{
        role: 'user',
        content: `Quickly estimate question counts and choose the most likely quiz style for the selected source. Return JSON only with mcqCount, clozeCount, openCount, codeCount, and sourceIntent.\n\n${chunks.join('\n\n-----\n\n')}`,
      }],
      // Reasoning models otherwise spend a small budget thinking and return
      // finish_reason=length with an empty completion.
      maxTokens: 2048,
      reasoning: { enabled: false, effort: 'none' },
      operation: 'quiz_composition_analysis',
    });
    return parseAutoQuizCounts(response);
  };

  /**
   * Save a picked slide deck under Sources/ and cache its slides. When the deck
   * is over the web upload limit, its slide text is kept as a note instead.
   */
  const importSlideDeck = async (picked: PickedFile): Promise<string> => {
    if (!sourceStore) throw new Error('Open a vault folder to add slide decks.');
    const imported = await importQuizSource(sourceStore, picked, { maxStoredBytes: maxStoredSourceBytes() });
    if (imported.storedOriginal) {
      vault.setPdfFiles((current) => (current.includes(imported.path) ? current : [...current, imported.path].sort()));
      return imported.path;
    }
    const outline = await loadQuizSourceContext(sourceStore, imported.path, '', Number.MAX_SAFE_INTEGER);
    const stem = imported.path.replace(/\.pptx$/i, '');
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? `${stem} (slides)` : `${stem} (slides) ${n}`;
      if (vault.files.includes(`${name}.md`)) continue;
      const created = await vault.create(name);
      await VaultService.write(root ?? '', created, `# ${noteTitle(created)}\n\n${outline}\n`);
      return created;
    }
  };

  /** Save a deck or PDF added in the New quiz dialog under Sources/ and list it in the vault. */
  const addQuizSourceFile = async (file: PickedFile): Promise<ImportedSource> => {
    if (!sourceStore) throw new Error('Open a vault folder to add files.');
    if (file.bytes.length > 300 * 1024 * 1024) throw new Error('File is larger than 300 MB.');
    const imported = await importQuizSource(sourceStore, file, { maxStoredBytes: maxStoredSourceBytes() });
    if (imported.storedOriginal) {
      vault.setPdfFiles((current) => (current.includes(imported.path) ? current : [...current, imported.path].sort()));
    }
    return imported;
  };

  /** Import a note, PDF or slide deck into the folder the user is working in and show it in the tree. */
  const importFile = async (): Promise<string | null> => {
    if (!root) throw new Error('Open a vault folder to import files.');
    const imported = await VaultService.importFile(root, noteTargetFolder);
    if (!imported) return null;
    if (typeof imported !== 'string') return importSlideDeck(imported);
    const setList = isPdfFileName(imported) ? vault.setPdfFiles : vault.setFiles;
    setList((current) => (current.includes(imported) ? current : [...current, imported].sort()));
    return imported;
  };

  const confirmGenerateQuiz = async (result: GenerateQuizDialogResult) => {
    if (quizJob.status === 'running') return;
    if (controller.isDirty) await controller.persistence.flush();

    const sourcePaths = result.sourcePaths;
    if (sourcePaths.length === 0) {
      window.alert('Select at least one source note.');
      return;
    }

    const primary = sourcePaths[0];
    const saveFolder = quizSaveFolder(primary, activeFolder);
    const takenPaths = [...vault.files];
    let titled = nextQuizTitle(result.title, saveFolder, takenPaths);
    let relative = joinNotePath(saveFolder, titled);
    if (!relative) return;

    // Close dialog immediately — generation continues in the background.
    setGenerateQuizOpen(false);
    if (onboarding && onboardingStep === 4) setOnboardingStep(5);
    const jobId = ++quizJobRef.current;
    setQuizJob({ status: 'running', title: titled });

    const recreate = result.sourceIntent === 'recreate';
    const quizSettings = result.settings;
    const types = [
      ...(quizSettings.mcqCount > 0 ? (['mcq'] as const) : []),
      ...(quizSettings.clozeCount > 0 ? (['cloze'] as const) : []),
      ...(quizSettings.openCount > 0 ? (['open'] as const) : []),
      ...(quizSettings.codeCount > 0 ? (['code'] as const) : []),
    ];

    try {
      // Split the budget per source so a long first source can't crowd out the
      // rest; reserve room for each "### File:" header and separator.
      const perSource = recreate ? Infinity : Math.floor(QUIZ_CONTEXT_CHARS / sourcePaths.length) - 200;
      const chunks: string[] = [];
      const sourceBodies: string[] = [];
      for (const path of sourcePaths) {
        const body = await loadSourceText(path, result.pageRanges[path] ?? '', perSource);
        sourceBodies.push(body);
        chunks.push(`### File: ${path}\n\n${body.trim()}`);
      }
      const noteContext = [recreate ? undefined : result.sourceQuizContext, chunks.join('\n\n-----\n\n')]
        .filter(Boolean)
        .join('\n\n-----\n\n');

      // Code questions are checked by running them, and some fail that check.
      // Ask for one spare when a runner is available so the requested count holds.
      const sandboxProviderId = settingsStore.get().sandboxProviderId;
      const sandboxReady =
        !recreate && quizSettings.codeCount > 0 && (await getSandboxStatus(sandboxProviderId)).available;
      const openAnswerRubric = buildOpenAnswerRubric(
        quizSettings.gradingStyle,
        quizSettings.customRubric,
      );

      const generated = await aiClient.generateQuiz({
        topic: titled.replace(/^Quiz\s+/, ''),
        noteContext: recreate ? noteContext : truncateNoteContext(noteContext, QUIZ_CONTEXT_CHARS),
        source: primary,
        sources: sourcePaths,
        ...(recreate ? {} : {
          types,
          mcqCount: quizSettings.mcqCount,
          clozeCount: quizSettings.clozeCount,
          openCount: quizSettings.openCount,
          codeCount: quizSettings.codeCount + (sandboxReady ? 1 : 0),
          difficulty: quizSettings.difficulty,
        }),
        customRubric: openAnswerRubric,
        autoComposition: true,
        sourceIntent: result.sourceIntent,
      });
      const verification = recreate
        ? { doc: verifyRecreatedQuiz(generated, sourceBodies), unverified: 0 }
        : await verifyCodeQuestions(generated, sandboxProviderId);
      const doc = verification.doc;
      if (!recreate) {
        // Models sometimes satisfy the requested composition twice. Enforce the
        // user's counts before saving so the quiz cannot silently grow.
        const limits = { mcq: quizSettings.mcqCount, cloze: quizSettings.clozeCount, open: quizSettings.openCount, code: quizSettings.codeCount };
        const used = { mcq: 0, cloze: 0, open: 0, code: 0 };
        doc.questions = doc.questions.filter((question) => {
          if (used[question.type] >= limits[question.type]) return false;
          used[question.type] += 1;
          return true;
        });
      }
      doc.source = primary;
      doc.rubric = openAnswerRubric;

      let createdPath = relative;
      if (canUseDiskVault(root)) {
        let created = '';
        let body = '';
        for (let attempt = 0; attempt < 50; attempt += 1) {
          doc.title = titled;
          body = quizDocumentToMarkdown(doc, titled);
          try {
            created = await vault.create(relative);
            break;
          } catch (error) {
            if (!isAlreadyExistsError(error) || attempt === 49) throw error;
            takenPaths.push(relative);
            titled = nextQuizTitle(result.title, saveFolder, takenPaths);
            relative = joinNotePath(saveFolder, titled);
            if (!relative) throw error;
          }
        }
        await vault.write(created, body);
        createdPath = created;
        setContents((prev) => ({ ...prev, [created]: body }));
        // Don't steal focus mid-edit — toast lets the user open it.
      } else {
        doc.title = titled;
        const body = quizDocumentToMarkdown(doc, titled);
        vault.setFiles((current) =>
          current.includes(relative)
            ? current
            : [...current, relative].sort((a, b) => a.localeCompare(b)),
        );
        const parent = parentDir(relative);
        if (parent) {
          vault.setFolders((current) => ensureFolderAncestors(current, parent));
        }
        setContents((prev) => ({ ...prev, [relative]: body }));
      }

      setNewQuizPaths((current) => (current.includes(createdPath) ? current : [...current, createdPath]));
      setQuizSourceScan((n) => n + 1);
      if (quizJobRef.current === jobId) {
        const keptCode = doc.questions.filter((question) => question.type === 'code').length;
        const note =
          !recreate && quizSettings.codeCount > 0 && keptCode < quizSettings.codeCount
            ? `${keptCode} of ${quizSettings.codeCount} code questions passed verification.`
            : verification.unverified > 0
              ? 'Code answers are unverified — start Docker to check them.'
              : undefined;
        setQuizJob({ status: 'done', title: titled, path: createdPath, note });
      }
    } catch (error) {
      console.error('Quiz generation failed', error);
      if (quizJobRef.current === jobId) {
        setQuizJob({
          status: 'error',
          title: titled,
          message:
            error instanceof Error
              ? error.message
              : 'Quiz generation failed. Check the Tutor AI settings / network and try again.',
        });
      }
    }
  };
  const openFromToast = async (path: string) => {
    if (controller.isDirty) await controller.persistence.flush();
    const body = await loadNoteBody(path);
    setContents((prev) => ({ ...prev, [path]: body }));
    setOpenTabs((tabs) => openNoteInTabs(tabs, path));
    setSelected(path);
    setTreeFocus({ kind: 'file', path });
    controller.loadContent(body);
  };

  /** Web only: save pending edits, then open the share dialog. */
  const requestShare = onShare
    ? async (target: ShareTarget) => {
        if (controller.isDirty) await controller.persistence.flush();
        onShare(target);
      }
    : undefined;
  const shareTreeItem = requestShare
    ? (path: string, kind: TreeItemKind) =>
        void requestShare(kind === 'folder' ? { kind: 'folder', path } : isQuizPath(path) ? { kind: 'quiz', path } : { kind: 'note', path })
    : undefined;

  const startReview = async (deck: Deck) => {
    if (controller.isDirty) await controller.persistence.flush();
    // Pick up edits to the open note that the debounce hasn't indexed yet.
    if (selected && editorPathRef.current === selected) reviewIndex.update(selected, controller.content);
    const cards = reviewIndex.all().filter(deckFilter(deck));
    const session = new ReviewSession(cards, review.store, review.scheduler, review.settings, Date.now());
    setReviewRun({ id: Date.now(), session, deck, paused: false });
    setLayout((current) => ({ ...current, focusMode: false }));
  };

  /** Jump from a card to the note it was written in; the review waits in the tab bar. */
  const openCardSource = (card: ReviewCard) => {
    if (!card.source.path) return;
    setReviewRun((current) => (current ? { ...current, paused: true } : current));
    if (card.source.path !== selected) select(card.source.path);
  };

  /** Cards with this path, with their vault-wide ids (as stored in review history). */
  const vaultCardsAt = (path: string) => reviewIndex.all().filter((c) => c.source.path === path);

  /** Edit a card kept in `.vault/cards.json`; history follows it to its new id. */
  const editLinkedCard = async (card: ReviewCard, edit: CardEdit): Promise<string | null> => {
    const uid = card.source.uid;
    const stored = uid ? review.linked.get(uid) : undefined;
    if (!uid || !stored) return 'That card no longer exists.';
    const result = linkedCardEdit(card, stored, edit);
    if (!result.ok) return result.error;
    const before = vaultCardsAt(stored.path).filter((c) => c.source.uid === uid);
    try {
      await review.linked.update(uid, result.input);
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not save the card.';
    }
    const cards = vaultCardsAt(stored.path);
    const migrations = pairCards(before, cards.filter((c) => c.source.uid === uid));
    review.store.rekey(migrations, cards);
    reviewRun?.session.rekey(migrations, cards);
    return null;
  };

  /** Rewrite a card in its note from the review screen, keeping its review history. */
  const editCard = async (card: ReviewCard, edit: CardEdit): Promise<string | null> => {
    if (card.source.origin === 'linked') return editLinkedCard(card, edit);
    const path = card.source.path;
    const isOpen = path === selected && editorPathRef.current === path;
    if (controller.isDirty) await controller.persistence.flush();
    let markdown: string;
    try {
      markdown = isOpen ? controller.content : canUseDiskVault(root) ? await VaultService.read(root, path) : await loadNoteBody(path);
    } catch {
      return 'Could not read the note.';
    }
    const result = applyCardEdit(markdown, card, edit);
    if (!result.ok) return result.error;
    if (canUseDiskVault(root)) {
      try {
        await VaultService.write(root, path, result.markdown);
      } catch (error) {
        return error instanceof Error ? error.message : 'Could not save the card.';
      }
    }
    setContents((prev) => ({ ...prev, [path]: result.markdown }));
    if (isOpen) {
      controller.loadContent(result.markdown);
      controller.markSaved();
      setEditorRevision((n) => n + 1);
    }
    reviewIndex.update(path, result.markdown);
    const cards = reviewIndex.note(path)?.cards ?? [result.card];
    review.store.rekey(result.migrations, cards);
    reviewRun?.session.rekey(result.migrations, cards);
    return null;
  };

  const deleteCard = async (card: ReviewCard): Promise<string | null> => {
    if (card.source.origin === 'linked') {
      try {
        if (card.source.uid) await review.linked.remove([card.source.uid]);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : 'Could not delete the card.';
      }
    }
    const path = card.source.path;
    const isOpen = path === selected && editorPathRef.current === path;
    if (controller.isDirty) await controller.persistence.flush();
    let markdown: string;
    try {
      markdown = isOpen ? controller.content : canUseDiskVault(root) ? await VaultService.read(root, path) : await loadNoteBody(path);
    } catch {
      return 'Could not read the note.';
    }
    const result = applyCardDelete(markdown, card);
    if (!result.ok) return result.error;
    if (canUseDiskVault(root)) {
      try {
        await VaultService.write(root, path, result.markdown);
      } catch (error) {
        return error instanceof Error ? error.message : 'Could not delete the card.';
      }
    }
    setContents((prev) => ({ ...prev, [path]: result.markdown }));
    if (isOpen) {
      controller.loadContent(result.markdown);
      controller.markSaved();
      setEditorRevision((n) => n + 1);
    }
    reviewIndex.update(path, result.markdown);
    return null;
  };

  /** Study Chat → note: at the caret (live editor) or appended to the end. */
  const insertFromChat = (markdown: string, target: ChatInsertTarget) => {
    const path = selected;
    const md = markdown.trim();
    if (!path || !md) return;
    const editor = editorRef.current;
    // An empty note has no caret to restore, so it takes the append path.
    if (target === 'cursor' && editor && controller.content.trim()) {
      editor.insertMarkdown(md);
      return;
    }
    const base = controller.content.replace(/\s+$/, '');
    const addition = preferOneLineDisplayMath(normalizePastedMathMarkdown(md));
    const next = base ? `${base}\n\n${addition}\n` : `${addition}\n`;
    controller.setContent(next);
    setContents((prev) => ({ ...prev, [path]: next }));
    setEditorRevision((n) => n + 1);
    requestAnimationFrame(() => {
      const wrap = document.querySelector<HTMLElement>('.editor-wrap');
      if (wrap) wrap.scrollTop = wrap.scrollHeight;
    });
  };

  const addFolderCard = async (input: LinkedCardInput, folder: string) => {
    if (!folder) throw new Error('Choose a folder for this card.');
    await review.linked.addToFolder(folder, input);
  };

  const addFolderCards = async (inputs: LinkedCardInput[], folder: string) => {
    if (!folder) throw new Error('Choose a folder for these cards.');
    await review.linked.addMany(inputs.map((input) => ({ path: '', input, folder })));
  };

  /**
   * One-time per vault: move app-written `## Flashcards` sections out of notes
   * into `.vault/cards.json`, recovering answers the old note syntax cut short.
   * Review history moves to each card's new id. Notes and review state are
   * backed up to `.vault/cards-migration-backup.json` first, and a note is left
   * alone if any card with history couldn't be matched.
   */
  const migrateFlashcardSections = async (vaultRoot: string) => {
    const { index, store, linked } = review;
    // Never save the editor from here: at startup it can still hold placeholder
    // text that isn't the open note. Only files read from disk are rewritten.

    const plans: Array<{ plan: NotePlan; beforeIds: string[] }> = [];
    const originals: Record<string, string> = {};
    for (const path of files) {
      if (!/\.md$/i.test(path) || isHiddenVaultFile(path) || isQuizPath(path)) continue;
      let markdown: string;
      try {
        markdown = await VaultService.read(vaultRoot, path);
      } catch {
        continue;
      }
      if (!/^\s{0,3}##\s+Flashcards\s*$/im.test(markdown)) continue;
      // The open note has unsaved edits: try again next time instead of racing them.
      if (path === selectedRef.current && controller.isDirty) return;
      const plan = planNoteMigration(path, markdown, linked.all());
      if (!plan) continue;
      // Index exactly what's on disk so ids line up with the plan.
      index.update(path, markdown);
      const beforeIds = vaultCardsAt(path).map((card) => card.id);
      const perNote = index.note(path)?.cards ?? [];
      const lost = plan.unpaired.filter((card) => {
        const at = perNote.findIndex((c) => c.id === card.id);
        return at >= 0 && store.get(beforeIds[at])?.sched;
      });
      if (plan.problem || lost.length || perNote.length !== plan.before.length || perNote.some((c, i) => c.id !== plan.before[i].id)) {
        console.warn(`[cards] left “${path}” as is:`, plan.problem ?? (lost.length ? 'cards with history had no match' : 'index out of date'));
        continue;
      }
      originals[path] = markdown;
      plans.push({ plan, beforeIds });
    }

    const now = Date.now();
    if (plans.length === 0) {
      await linked.markMigrated(now);
      return;
    }
    await writeVaultData(
      vaultRoot,
      '.vault/cards-migration-backup.json',
      JSON.stringify({ createdAt: now, notes: originals, srs: JSON.parse(store.snapshot()) }, null, 2),
    );

    // Cards first: if a note can't be rewritten, its cards are removed again.
    const created = await linked.addMany(
      plans.flatMap(({ plan }) => plan.inputs.map((input) => ({ path: plan.path, input }))),
      now,
    );
    let offset = 0;
    for (const { plan, beforeIds } of plans) {
      const mine = created.slice(offset, offset + plan.inputs.length);
      offset += plan.inputs.length;
      try {
        await VaultService.write(vaultRoot, plan.path, plan.markdown);
      } catch (error) {
        console.error(`[cards] could not rewrite “${plan.path}”; its cards stay in the note`, error);
        await linked.remove(mine.map((card) => card.uid));
        continue;
      }
      index.update(plan.path, plan.markdown);
      const uidFor = new Map(mine.map((card, i) => [pendingUid(i), card.uid]));
      const after = vaultCardsAt(plan.path);
      const lined =
        after.length === plan.after.length &&
        after.every((card, i) => card.kind === plan.after[i].kind && (card.source.uid ?? '') === (uidFor.get(plan.after[i].source.uid ?? '') ?? plan.after[i].source.uid ?? ''));
      if (!lined) {
        console.warn(`[cards] “${plan.path}”: cards didn’t line up; history will be matched by text instead`);
      } else {
        const froms = new Set(plan.pairs.map(([b]) => beforeIds[b]));
        const migrations = plan.pairs
          .map(([b, a]) => ({ from: beforeIds[b], to: after[a].id }))
          .filter(({ from, to }) => from === to || !store.get(to) || froms.has(to));
        store.rekey(migrations, after);
      }
      setContents((prev) => ({ ...prev, [plan.path]: plan.markdown }));
      if (plan.path === selectedRef.current && editorPathRef.current === plan.path && !controller.isDirty) {
        controller.loadContent(plan.markdown);
        controller.markSaved();
        setEditorRevision((n) => n + 1);
      }
    }
    store.flush();
    await linked.markMigrated(now);
  };

  const cardMigrationRoot = useRef<string | null>(null);
  useEffect(() => {
    if (!root || !canUseDiskVault(root)) return;
    const { index, store, linked } = review;
    if (!index.complete || !store.isLoaded || !linked.isWritable || linked.migratedAt !== undefined) return;
    if (cardMigrationRoot.current === root) return;
    // Wait until the editor shows the selected note (not startup placeholder text).
    if (selected && editorPathRef.current !== selected) return;
    cardMigrationRoot.current = root;
    void migrateFlashcardSections(root).catch((error) => console.error('[cards] moving Flashcards sections failed', error));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision covers index/store/linked loading
  }, [root, review.revision, selected, editorRevision]);

  const openCreateCards = () => {
    if (selected && isQuizPath(selected)) return;
    setCreateCardsOpen(true);
    setCreateCardsStandalone(false);
    setRightOpen(true);
    setLayout((current) => ({ ...current, focusMode: false }));
  };

  const openQuickCreate = () => {
    setCreateCardsStandalone(true);
    setCreateCardsOpen(true);
    setRightOpen(true);
    setLayout((current) => ({ ...current, focusMode: false }));
  };

  const createFolder = async () => {
    const name = await askText(
      activeFolder ? `New folder inside ${activeFolder}` : 'New folder name',
    );
    if (!name) return;
    const cleaned = name.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.split('/').some((part) => part === '..' || !part)) {
      return;
    }
    const relative = activeFolder ? `${activeFolder}/${cleaned}` : cleaned;

    if (canUseDiskVault(root) && canMkdir()) {
      try {
        const created = await vault.mkdir(relative);
        setActiveFolder(created);
        return;
      } catch (error) {
        console.error('Failed to create folder on disk', error);
        return;
      }
    }

    // Demo mode, or Electron without mkdir IPC yet — keep the tree usable.
    vault.setFolders((current) => ensureFolderAncestors(current, relative));
    setActiveFolder(relative);
  };

  const renameTreeItem = async (
    path: string,
    kind: TreeItemKind,
    nextName: string,
  ) => {
    const cleaned = nextName.trim();
    if (!cleaned) return;

    if (kind === 'folder') {
      const parent = parentDir(path);
      const target = joinFolderPath(parent, cleaned);
      if (!target || target === path) return;
      if (canUseDiskVault(root)) {
        try {
          const renamed = await vault.rename(path, target);
          renamePinnedPath(path, renamed, 'folder');
          void review.linked.renamePath(path, renamed, 'folder').catch((error) => console.error('[cards] could not relink cards', error));
          setContents((prev) => {
            const copy: Record<string, string> = {};
            for (const [key, value] of Object.entries(prev)) {
              if (key === path || key.startsWith(`${path}/`)) {
                copy[`${renamed}${key.slice(path.length)}`] = value;
              } else {
                copy[key] = value;
              }
            }
            return copy;
          });
          if (selected === path || selected.startsWith(`${path}/`)) {
            const nextSelected = `${renamed}${selected.slice(path.length)}`;
            setSelected(nextSelected);
          }
          setOpenTabs((tabs) => renamePathsInTabs(tabs, path, renamed));
          if (activeFolder === path || activeFolder.startsWith(`${path}/`)) {
            setActiveFolder(`${renamed}${activeFolder.slice(path.length)}`);
          }
          setTreeFocus({ kind: 'folder', path: renamed });
        } catch (error) {
          console.error('Failed to rename folder', error);
          window.alert(
            error instanceof Error ? error.message : 'Could not rename that folder.',
          );
        }
        return;
      }
      vault.setFolders((current) =>
        current
          .map((folder) => {
            if (folder === path) return target;
            if (folder.startsWith(`${path}/`)) return `${target}${folder.slice(path.length)}`;
            return folder;
          })
          .sort((a, b) => a.localeCompare(b)),
      );
      renamePinnedPath(path, target, 'folder');
      void review.linked.renamePath(path, target, 'folder').catch((error) => console.error('[cards] could not relink cards', error));
      vault.setFiles((current) =>
        current
          .map((file) =>
            file.startsWith(`${path}/`) ? `${target}${file.slice(path.length)}` : file,
          )
          .sort((a, b) => a.localeCompare(b)),
      );
      setContents((prev) => {
        const copy: Record<string, string> = {};
        for (const [key, value] of Object.entries(prev)) {
          if (key.startsWith(`${path}/`)) copy[`${target}${key.slice(path.length)}`] = value;
          else copy[key] = value;
        }
        return copy;
      });
      if (selected.startsWith(`${path}/`)) {
        setSelected(`${target}${selected.slice(path.length)}`);
      }
      setOpenTabs((tabs) => renamePathsInTabs(tabs, path, target));
      if (activeFolder === path || activeFolder.startsWith(`${path}/`)) {
        setActiveFolder(`${target}${activeFolder.slice(path.length)}`);
      }
      setTreeFocus({ kind: 'folder', path: target });
      return;
    }

    if (isDocumentFileName(path)) {
      const folder = parentDir(path);
      const target = cleaned.startsWith('@root/')
        ? cleaned.slice('@root/'.length)
        : cleaned.includes('/') ? cleaned : joinPdfPath(folder, cleaned, isSlideDeckFileName(path) ? '.pptx' : '.pdf');
      if (!target || target === path) return;
      if (canUseDiskVault(root)) {
        try {
          const renamed = await vault.rename(path, target);
          if (selected === path) setSelected(renamed);
          setOpenTabs((tabs) => renamePathsInTabs(tabs, path, renamed));
          setTreeFocus({ kind: 'file', path: renamed });
        } catch (error) {
          console.error('Failed to rename PDF', error);
          window.alert(
            error instanceof Error ? error.message : 'Could not rename that PDF.',
          );
        }
        return;
      }
      vault.setPdfFiles((current) =>
        current.map((f) => (f === path ? target : f)).sort(),
      );
      setTreeFocus({ kind: 'file', path: target });
      return;
    }

    const folder = parentDir(path);
    const target = cleaned.startsWith('@root/')
      ? cleaned.slice('@root/'.length)
      : cleaned.includes('/') ? cleaned : joinNotePath(folder, cleaned);
    if (!target || target === path) return;
    if (canUseDiskVault(root)) {
      try {
        const renamed = await vault.rename(path, target);
        renamePinnedPath(path, renamed, 'file');
        void review.linked.renamePath(path, renamed, 'file').catch((error) => console.error('[cards] could not relink cards', error));
        setContents((prev) => {
          const copy = { ...prev };
          copy[renamed] = copy[path] ?? controller.content;
          delete copy[path];
          return copy;
        });
        if (selected === path) setSelected(renamed);
        setOpenTabs((tabs) => renamePathsInTabs(tabs, path, renamed));
        setTreeFocus({ kind: 'file', path: renamed });
      } catch (error) {
        console.error('Failed to rename note', error);
        window.alert(
          error instanceof Error ? error.message : 'Could not rename that note.',
        );
      }
      return;
    }
    vault.setFiles((current) =>
      current.map((f) => (f === path ? target : f)).sort(),
    );
    renamePinnedPath(path, target, 'file');
    void review.linked.renamePath(path, target, 'file').catch((error) => console.error('[cards] could not relink cards', error));
    setContents((prev) => {
      const copy = { ...prev };
      copy[target] = copy[path] ?? controller.content;
      delete copy[path];
      return copy;
    });
    if (selected === path) setSelected(target);
    setOpenTabs((tabs) => renamePathsInTabs(tabs, path, target));
    setTreeFocus({ kind: 'file', path: target });
  };

  const deleteTreeItem = async (item: { kind: TreeItemKind; path: string }) => {
    const { kind, path } = item;
    if (!path) return;
    const label = kind === 'folder' ? path : noteTitle(path);
    const message =
      kind === 'folder'
        ? `Delete folder “${label}” and everything inside it?`
        : `Delete “${label}”?`;
    if (!window.confirm(message)) return;

    if (canUseDiskVault(root)) {
      try {
        await vault.delete(path);
      } catch (error) {
        console.error('Failed to delete', error);
        window.alert(
          error instanceof Error ? error.message : 'Could not delete that item.',
        );
        return;
      }
    } else if (kind === 'folder') {
      vault.setFolders((current) =>
        current.filter((folder) => folder !== path && !folder.startsWith(`${path}/`)),
      );
      vault.setFiles((current) =>
        current.filter((file) => file !== path && !file.startsWith(`${path}/`)),
      );
    } else {
      vault.setFiles((current) => current.filter((f) => f !== path));
    }

    removePinnedPath(path, kind);

    setContents((prev) => {
      const copy = { ...prev };
      if (kind === 'folder') {
        for (const key of Object.keys(copy)) {
          if (key === path || key.startsWith(`${path}/`)) delete copy[key];
        }
      } else {
        delete copy[path];
      }
      return copy;
    });

    if (kind === 'folder') {
      if (activeFolder === path || activeFolder.startsWith(`${path}/`)) {
        setActiveFolder('');
      }
      setOpenTabs((tabs) => tabs.filter((tab) => tab !== path && !tab.startsWith(`${path}/`)));
      if (selected === path || selected.startsWith(`${path}/`)) {
        const remaining = files.filter(
          (f) => f !== path && !f.startsWith(`${path}/`),
        );
        const next = remaining[0] ?? '';
        setSelected(next);
        if (next) setOpenTabs((tabs) => (tabs.length ? tabs : [next]));
      }
    } else {
      const tabs = openTabsRef.current;
      const nextTabs = closeNoteTab(tabs, path);
      if (selected === path) {
        const nextFromTabs = tabAfterClose(tabs, path);
        const remaining = files.filter((f) => f !== path);
        const next = nextFromTabs ?? remaining[0] ?? '';
        setSelected(next);
        setOpenTabs(next && !nextTabs.includes(next) ? openNoteInTabs(nextTabs, next) : nextTabs);
      } else {
        setOpenTabs(nextTabs);
      }
    }

    setTreeFocus(null);
  };

  const deleteSelected = async () => {
    const item = treeFocus ?? (selected ? { kind: 'file' as const, path: selected } : null);
    if (!item) return;
    await deleteTreeItem(item);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const meta = event.metaKey || event.ctrlKey;
      if (!meta || (event.key !== 'Backspace' && event.key !== 'Delete')) return;

      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        Boolean(target?.isContentEditable);
      if (typing) return;

      const item =
        treeFocus ?? (selected ? { kind: 'file' as const, path: selected } : null);
      if (!item?.path) return;

      const focusEl = (document.activeElement as HTMLElement | null) ?? target;
      const inTree = Boolean(focusEl?.closest?.('.sidebar, .file-tree'));
      if (!inTree && !treeFocus) return;

      event.preventDefault();
      void deleteTreeItem(item);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [treeFocus, selected]);

  const saved = !controller.isDirty;
  const reviewDueCount = review.due.newCount + review.due.learning + review.due.review;
  const reviewing = Boolean(reviewRun && !reviewRun.paused);
  useEffect(() => {
    if (!findOpen) {
      findRangesRef.current = [];
      setFindMatchCount(0);
      clearTextHighlights();
      return;
    }
    const root = document.querySelector<HTMLElement>('.editor-wrap');
    const ranges = root ? findTextRanges(root, findQuery) : [];
    findRangesRef.current = ranges;
    setFindMatchCount(ranges.length);
    const activeIndex = ranges.length ? Math.min(findIndex, ranges.length - 1) : 0;
    if (activeIndex !== findIndex) setFindIndex(activeIndex);
    applyTextHighlights(ranges, ranges[activeIndex]);
    return () => clearTextHighlights();
  }, [findOpen, findQuery, findIndex, selected, controller.content]);
  const moveFindMatch = (direction: number) => {
    const ranges = findRangesRef.current;
    if (!ranges.length) return;
    const index = (findIndex + direction + ranges.length) % ranges.length;
    setFindIndex(index);
    applyTextHighlights(ranges, ranges[index]);
    const root = document.querySelector<HTMLElement>('.editor-wrap');
    if (root) revealTextRange(root, ranges[index]);
  };
  const revealCurrentFindMatch = () => {
    const ranges = findRangesRef.current;
    if (!ranges.length) return;
    const index = Math.min(findIndex, ranges.length - 1);
    applyTextHighlights(ranges, ranges[index]);
    const root = document.querySelector<HTMLElement>('.editor-wrap');
    if (root) revealTextRange(root, ranges[index]);
  };
  const shellClass = [
    'app-shell',
    layout.focusMode ? 'focus-mode' : '',
    !layout.focusMode && !layout.sidebarOpen ? 'sidebar-collapsed' : '',
    !layout.focusMode && !layout.rightOpen ? 'right-collapsed' : '',
    !layout.focusMode && layout.rightOpen && createCardsOpen ? 'create-cards-open' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={shellClass}
      ref={appShellRef}
      style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <aside className="rail" aria-label="Primary">
        <IconButton
          type="button"
          className={
            rail === 'files' && layout.sidebarOpen && !layout.focusMode
              ? 'rail-button active'
              : 'rail-button'
          }
          size="2"
          variant="ghost"
          color="gray"
          highContrast
          aria-label="Files"
          title="Files"
          aria-pressed={rail === 'files' && layout.sidebarOpen && !layout.focusMode}
          onClick={() => selectRail('files')}
        >
          <FileTextIcon width={18} height={18} />
        </IconButton>
        <IconButton
          type="button"
          className={
            rail === 'review' && layout.sidebarOpen && !layout.focusMode
              ? 'rail-button rail-button-review active'
              : 'rail-button rail-button-review'
          }
          size="2"
          variant="ghost"
          color="gray"
          highContrast
          aria-label={`Review${reviewDueCount ? ` (${reviewDueCount} waiting)` : ''}`}
          title="Review flashcards"
          aria-pressed={rail === 'review' && layout.sidebarOpen && !layout.focusMode}
          onClick={() => {
            selectRail('review');
            void startReview(ALL_DECK);
          }}
        >
          <LayersIcon width={18} height={18} />
          {reviewDueCount > 0 ? (
            <span className="rail-badge">{reviewDueCount > 99 ? '99+' : reviewDueCount}</span>
          ) : null}
        </IconButton>
        <IconButton
          type="button"
          className="rail-button"
          size="2"
          variant="ghost"
          color="gray"
          highContrast
          aria-label="Generate quiz"
          title="Generate quiz"
          data-tour="generate-quiz"
          disabled={reviewing || (Boolean(selected) && isQuizPath(selected)) || generatingQuiz}
          onClick={createQuiz}
        >
          <ClipboardIcon width={18} height={18} />
        </IconButton>
        <div className="rail-spacer" />
        <IconButton
          type="button"
          className="rail-button"
          size="2"
          variant="ghost"
          color="gray"
          highContrast
          aria-label="Settings"
          title="Settings"
          onClick={() => setOverlay('settings')}
        >
          <GearIcon width={18} height={18} />
        </IconButton>
      </aside>

      <aside className="sidebar" aria-hidden={!layout.sidebarOpen || layout.focusMode}>
        {layout.sidebarOpen && !layout.focusMode ? (
          <div
            className="sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            onPointerDown={startSidebarResize}
            onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
          />
        ) : null}
        {rail === 'review' ? (
          <ReviewSidebar
            system={review}
            onStart={(deck) => void startReview(deck)}
            onCreate={openQuickCreate}
            onClose={() => setSidebarOpen(false)}
            onShare={
              requestShare
                ? (deck) => void requestShare({ kind: 'deck', deck, cards: review.cards, linkedCards: review.linked.all() })
                : undefined
            }
          />
        ) : (
          <>
            <div
              className="sidebar-heading sidebar-heading-minimal"
              onClick={(event) => {
                // Clicking the actions strip (not a button) targets vault root.
                if (event.target === event.currentTarget) setActiveFolder('');
              }}
            >
              <button
                type="button"
                className="sidebar-search-bar"
                aria-label="Search notes"
                title={`Search notes (${shortcut('P')})`}
                onClick={() => setOverlay('search')}
              >
                <MagnifyingGlassIcon width={14} height={14} />
                <span className="sidebar-search-label">Search</span>
                <span className="sidebar-search-kbd">{shortcut('P')}</span>
              </button>
              <Flex
                className="sidebar-heading-actions"
                gap="1"
                onClick={(event) => {
                  if (event.target === event.currentTarget) setActiveFolder('');
                }}
              >
                <IconButton
                  type="button"
                  size="2"
                  variant="ghost"
                  color="gray"
                  highContrast
                  aria-label={
                    noteTargetFolder ? `New note in ${noteTargetFolder}` : 'New note'
                  }
                  onClick={create}
                >
                  <PlusCircledIcon width={16} height={16} />
                </IconButton>
                <IconButton
                  type="button"
                  size="2"
                  variant="ghost"
                  color="gray"
                  highContrast
                  aria-label="New folder"
                  onClick={createFolder}
                >
                  <FilePlusIcon width={16} height={16} />
                </IconButton>
                <IconButton
                  type="button"
                  size="2"
                  variant="ghost"
                  color="gray"
                  highContrast
                  aria-label="Delete note"
                  onClick={deleteSelected}
                >
                  <TrashIcon width={15} height={15} />
                </IconButton>
              </Flex>
            </div>
            <FileTreeView
              files={[...files, ...pdfFiles]}
              folders={vault.folders}
              selected={selected}
              activeFolder={activeFolder}
              filterPaths={filterPaths}
              newPaths={newQuizPaths}
              quizStatus={quizStatus}
              pinnedPaths={pinnedNotes.vault === pinVault ? pinnedNotes.paths : []}
              onTogglePin={togglePinnedNote}
              onSelectFile={select}
              onSelectFolder={(path) => {
                setActiveFolder(path);
                setTreeFocus(path ? { kind: 'folder', path } : null);
              }}
              onRename={renameTreeItem}
              onDelete={(path, kind) => void deleteTreeItem({ path, kind })}
              onMove={(path, folder) => {
                const name = path.split('/').pop() ?? path;
                void renameTreeItem(path, 'file', folder ? `${folder}/${name}` : `@root/${name}`);
              }}
              onExportPdf={getBackend().capabilities.nativePdfExport ? (path) => void exportNotePdf(path) : undefined}
              onShare={shareTreeItem}
            />
          </>
        )}
        <div className="sidebar-footer">
          <span className={`sync-dot ${saved ? '' : 'unsaved'}`} />
          {saved ? 'All changes saved' : 'Unsaved changes'}
        </div>
      </aside>

      <main className="editor">
        <div className="tabs">
          {!layout.focusMode && (
            <IconButton
              type="button"
              className="tabs-collapse"
              size="2"
              variant="ghost"
              color="gray"
              highContrast
              aria-label={layout.sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
              onClick={() => setSidebarOpen(!layout.sidebarOpen)}
            >
              {layout.sidebarOpen ? (
                <ChevronLeftIcon width={16} height={16} />
              ) : (
                <ChevronRightIcon width={16} height={16} />
              )}
            </IconButton>
          )}
          <OpenTabsBar
            tabs={openTabs}
            selected={selected}
            previewTab={previewTab}
            dirtyPath={!saved ? selected : null}
            reviewLabel={reviewRun?.deck.label ?? null}
            reviewing={reviewing}
            onSelect={(path) => select(path, { preview: previewTab === path })}
            onPin={(path) => select(path)}
            onRename={(path, name) => void renameTreeItem(path, 'file', name)}
            onClose={closeOpenTab}
            onResumeReview={() =>
              setReviewRun((current) => (current ? { ...current, paused: false } : current))
            }
            onEndReview={() => setReviewRun(null)}
          />
          <div className="tab-spacer" />
          <Flex className="tabs-actions" align="center" gap="3" pr="3">
            <IconButton
              type="button"
              size="2"
              variant={layout.focusMode ? 'soft' : 'ghost'}
              color="gray"
              highContrast
              aria-label={layout.focusMode ? 'Exit focus mode (Esc)' : `Focus mode (${shortcutWithShift('F')})`}
              onClick={toggleFocusMode}
            >
              {layout.focusMode ? <ExitFullScreenIcon width={16} height={16} /> : <EnterFullScreenIcon width={16} height={16} />}
            </IconButton>
            {!layout.focusMode && (
              <IconButton
                type="button"
                size="2"
                variant="ghost"
                color="gray"
                highContrast
                aria-label={layout.rightOpen ? 'Hide right panel' : 'Show right panel'}
                onClick={() => setRightOpen(!layout.rightOpen)}
              >
                {layout.rightOpen ? (
                  <ChevronRightIcon width={16} height={16} />
                ) : (
                  <ChevronLeftIcon width={16} height={16} />
                )}
              </IconButton>
            )}
            {shareTreeItem && !reviewing && selected && /\.md$/i.test(selected) ? (
              <IconButton
                type="button"
                size="2"
                variant="ghost"
                color="gray"
                highContrast
                aria-label={isQuizPath(selected) ? 'Share quiz' : 'Share note'}
                title={isQuizPath(selected) ? 'Share quiz…' : 'Share note…'}
                onClick={() => shareTreeItem(selected, 'file')}
              >
                <Share1Icon width={16} height={16} />
              </IconButton>
            ) : null}
            {!reviewing && isQuizPath(selected) ? <QuizReviewToggle system={review} path={selected} /> : null}
            {!reviewing && !isQuizPath(selected) && selected ? (
              <Button
                size="1"
                highContrast
                disabled={generatingQuiz}
                loading={generatingQuiz}
                onClick={createQuiz}
              >
                <ClipboardIcon />
                Generate quiz
              </Button>
            ) : null}
          </Flex>
        </div>
        <div className="editor-split" ref={editorSplitRef}>
        <div className="editor-stage">
        <div className={`editor-wrap${isDocumentFileName(selected) ? ' pdf-editor-wrap' : ''}`}>
          {selected && findOpen ? (
            <div className="find-bar" role="search">
              <input
                ref={findInputRef}
                value={findQuery}
                placeholder="Find in file"
                aria-label="Find in current file"
                onChange={(event) => {
                  setFindQuery(event.target.value);
                  setFindIndex(0);
                }}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setFindOpen(false);
                  } else if (event.key === 'Tab') {
                    event.preventDefault();
                    revealCurrentFindMatch();
                  } else if (event.key === 'Enter') {
                    event.preventDefault();
                    moveFindMatch(event.shiftKey ? -1 : 1);
                  }
                }}
              />
              <span>{findMatchCount ? `${findIndex + 1} of ${findMatchCount}` : 'No matches'}</span>
              <button
                type="button"
                aria-label="Previous match"
                title="Previous match (Shift+Enter)"
                onClick={() => {
                  moveFindMatch(-1);
                }}
              >
                <ChevronUpIcon width={14} height={14} />
              </button>
              <button
                type="button"
                aria-label="Next match"
                title="Next match (Enter)"
                onClick={() => {
                  moveFindMatch(1);
                }}
              >
                <ChevronDownIcon width={14} height={14} />
              </button>
              <button type="button" onClick={() => setFindOpen(false)} aria-label="Close find">×</button>
            </div>
          ) : null}
          {reviewRun && !reviewRun.paused ? (
            <ReviewView
              key={reviewRun.id}
              session={reviewRun.session}
              deckLabel={reviewRun.deck.label}
              store={review.store}
              scheduler={review.scheduler}
              typeCloze={review.settings.typeCloze}
              onExit={() => setReviewRun(null)}
              onOpenSource={openCardSource}
              onEditCard={editCard}
              onDeleteCard={deleteCard}
              quizQuestionFor={(card) => {
                const markdown = reviewIndex.note(card.source.path)?.quizMarkdown;
                return markdown ? (quizQuestionForCard(markdown, card)?.question ?? null) : null;
              }}
            />
          ) : !selected && restoringVault && !root ? (
            <div className="vault-home-pending" aria-busy="true" />
          ) : !selected ? (
            <VaultHome
              recentPaths={recentFiles?.vaultRoot === pinVault ? recentFiles.paths : readRecentFiles(pinVault)}
              availablePaths={new Set([...files, ...pdfFiles].filter((path) => !isHiddenVaultFile(path)))}
              historyStore={quizHistory}
              activityStore={dailyActivity}
              vaultRoot={root ?? ''}
              onOpen={select}
              onCreate={() => void create()}
              onNewQuiz={createQuiz}
              onSearch={() => setOverlay('search')}
            />
          ) : isSlideDeckFileName(selected) ? (
            <DeckView path={selected} store={sourceStore} onCreateQuiz={createQuiz} />
          ) : isPdfFileName(selected) ? (
            <PdfView path={selected} vaultRoot={root} />
          ) : isQuizPath(selected) ? (
            <QuizShell
              documentPath={selected}
              historyStore={quizHistory}
              activityStore={dailyActivity}
              offlineMode={!isOnline}
              onAddQuestionToFlashcards={(questionId) => addQuizQuestionToFlashcards(selected, questionId)}
              isQuestionInFlashcards={(questionId) => isQuizQuestionInFlashcards(selected, questionId)}
              markdown={controller.content}
              client={aiClient}
              onChange={(value) => {
                controller.setContent(value);
                setContents((prev) => ({ ...prev, [selected]: value }));
              }}
              onBlur={() => void controller.persistence.flush()}
            />
          ) : (
            <>
              <WysiwygEditor
                ref={editorRef}
                className="wysiwyg"
                documentId={selected}
                vaultRoot={root ?? undefined}
                contentRevision={editorRevision}
                markdown={splitFrontmatter(controller.content).body}
                onChange={(value) => {
                  const current = controller.content;
                  const parsed = splitFrontmatter(current);
                  const metadata = parsed.raw
                    ? current.slice(0, current.length - parsed.body.length)
                    : '';
                  const updated = metadata + value;
                  controller.setContent(updated);
                  setContents((prev) => ({ ...prev, [selected]: updated }));
                }}
                onBlur={() => void controller.persistence.flush()}
              />
              <QuizFromNotePrompt
                markdown={controller.content}
                alreadyQuizzed={quizzedSources.has(notePathKey(selected))}
                onGenerate={createQuiz}
              />
            </>
          )}
        </div>
        <button
          type="button"
          className={aiChatOpen ? 'study-chat-launcher active' : 'study-chat-launcher'}
          aria-label={`Study chat (${shortcut('J')})`}
          title={`Study chat (${shortcut('J')})`}
          aria-pressed={aiChatOpen}
          onClick={() => selectRail('ai')}
        >
          <BrandLogo logo="triple-c" />
        </button>
        </div>
        {aiChatOpen ? (
          <>
            <div
              className="study-chat-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize chat"
              onPointerDown={startChatResize}
              onDoubleClick={() => setChatWidth(STUDY_CHAT_DEFAULT_WIDTH)}
            />
            <div className="study-chat-column" style={{ width: chatWidth }}>
              <Suspense fallback={null}>
                <StudyChatPane
                  client={aiClient}
                  notePath={selected}
                  noteContent={isDocumentFileName(selected) ? '' : controller.content}
                  vaultRoot={root}
                  sessions={chatSessions}
                  agentProviderId={agentProviderId}
                  agentModelId={agentModelId}
                  canInsert={Boolean(selected) && !isQuizPath(selected) && !isDocumentFileName(selected) && !reviewing}
                  onInsert={insertFromChat}
                  onClose={() => setAiChatOpen(false)}
                  seedPrompt={aiSeedPrompt}
                  onSeedConsumed={() => setAiSeedPrompt(null)}
                  pendingQuote={chatQuote}
                  onQuoteConsumed={() => setChatQuote(null)}
                  focusToken={chatFocusToken}
                  onBeforeAgentRun={async () => {
                    if (controller.isDirty) await controller.persistence.flush();
                  }}
                  onAfterAgentRun={async () => {
                    if (!root || !selected) return;
                    try {
                      const text = await VaultService.read(root, selected);
                      setContents((prev) => ({ ...prev, [selected]: text }));
                      controller.loadContent(text);
                      controller.markSaved();
                      setEditorRevision((n) => n + 1);
                    } catch {
                      // Watcher may still pick up the change.
                    }
                  }}
                />
              </Suspense>
            </div>
          </>
        ) : null}
        </div>
        <footer className="statusbar">
          {selected ? <><span>{controller.content.length} characters</span><span>•</span></> : null}
          <span>{root ? (getBackend().target === 'web' ? 'Saved to cloud' : 'Saved to disk') : 'In-memory demo'}</span>
          {!isOnline ? <span className="airplane-mode-status" role="status" aria-label="Airplane mode: offline"><span aria-hidden="true">✈</span> Airplane mode</span> : null}
          <span className="status-spacer" />
          {layout.focusMode ? <span>Focus mode · Esc to exit</span> : selected ? <span>{saved ? 'Saved' : 'Editing'}</span> : null}
          {accountSlot}
        </footer>
      </main>

      <aside className="right-panel" aria-hidden={!layout.rightOpen || layout.focusMode}>
        {createCardsOpen && (!selected || !isQuizPath(selected)) ? (
          <CreateCardsPanel
            client={aiClient}
            path={createCardsStandalone ? '' : selected || ''}
            folders={vault.folders}
            selectedFolder={activeFolder || parentDir(selected)}
            content={controller.content}
            onAdd={addFolderCard}
            onAddMany={addFolderCards}
            onClose={() => { setCreateCardsOpen(false); setCreateCardsStandalone(false); }}
          />
        ) : (
          <>
            {selected && !isQuizPath(selected) && !isDocumentFileName(selected) ? (
              <div className="panel-section">
                <NoteCardsPanel
                  system={review}
                  path={selected}
                  onReview={() => void startReview({ kind: 'note', label: noteTitle(selected), path: selected })}
                  onCreate={openCreateCards}
                />
              </div>
            ) : null}
            <div className="panel-section">
              <ProgressPanel store={quizHistory} activityStore={dailyActivity} folder={parentDir(selected)} />
            </div>
          </>
        )}
      </aside>

      {generateQuizOpen && (
        <Suspense fallback={null}>
          {selected && /\.md$/i.test(selected) ? (
            // A note is open: the original flow, building the quiz from that note.
            <GenerateQuizDialog
              files={files}
              pdfFiles={pdfFiles}
              existingSourceQuizzes={existingQuizSources}
              quizSourceIndexReady={quizSourceIndexReady}
              defaultSourcePath={selected}
              folderHint={(isQuizPath(selected) ? activeFolder : quizSaveFolder(selected, activeFolder)) || 'vault root'}
              defaultSettings={settingsStore.get().quiz}
              busy={false}
              onCancel={() => setGenerateQuizOpen(false)}
              onConfirm={(result) => void confirmGenerateQuiz(result)}
              onAnalyzeAuto={analyzeQuizSources}
            />
          ) : (
            // No note open: pick vault files or drop in slides/PDFs.
            <NewQuizDialog
              files={files}
              pdfFiles={pdfFiles}
              existingSourceQuizzes={existingQuizSources}
              quizSourceIndexReady={quizSourceIndexReady}
              defaultSourcePath={selected}
              folderHint={(selected ? quizSaveFolder(selected, activeFolder) : activeFolder) || 'vault root'}
              defaultSettings={settingsStore.get().quiz}
              busy={false}
              onCancel={() => setGenerateQuizOpen(false)}
              onConfirm={(result) => void confirmGenerateQuiz(result)}
              onAnalyzeAuto={analyzeQuizSources}
              onAddFile={addQuizSourceFile}
            />
          )}
        </Suspense>
      )}

      <div className="mv-toast-stack">
      {gradingJobs
        .filter((job) => job.path !== selected && !job.toastDismissed && (job.status === 'grading' || job.unseen))
        .map((job) => (
          <div key={job.path} className={`mv-toast mv-toast-${job.status === 'graded' ? 'done' : job.status}`} role="status" aria-live="polite">
            {job.status === 'grading' ? (
              <UpdateIcon width={16} height={16} className="mv-toast-spin" aria-hidden />
            ) : job.status === 'graded' ? (
              <ClipboardIcon width={16} height={16} aria-hidden />
            ) : null}
            <div className="mv-toast-body">
              <strong>
                {job.status === 'grading'
                  ? 'Grading quiz'
                  : job.status === 'graded'
                    ? `Quiz graded · ${job.report?.percent ?? 0}%`
                    : 'Grading failed'}
              </strong>
              <span>{job.status === 'error' ? job.error : job.title}</span>
            </div>
            {job.status !== 'grading' ? (
              <Button size="1" highContrast onClick={() => void openFromToast(job.path)}>
                {job.status === 'graded' ? 'View' : 'Open'}
              </Button>
            ) : null}
            <IconButton
              type="button"
              size="1"
              variant="ghost"
              color="gray"
              aria-label="Dismiss"
              onClick={() => quizGradingJobs.dismissToast(job.path)}
            >
              <Cross1Icon width={12} height={12} />
            </IconButton>
          </div>
        ))}
      {quizJob.status !== 'idle' && (
        <div
          className={`mv-toast mv-toast-${quizJob.status}`}
          role="status"
          aria-live="polite"
        >
          {quizJob.status === 'running' ? (
            <>
              <UpdateIcon width={16} height={16} className="mv-toast-spin" aria-hidden />
              <div className="mv-toast-body">
                <strong>Generating quiz</strong>
                <span>{quizJob.title}</span>
              </div>
            </>
          ) : null}
          {quizJob.status === 'done' ? (
            <>
              <ClipboardIcon width={16} height={16} aria-hidden />
              <div className="mv-toast-body">
                <strong>Quiz ready</strong>
                <span>{quizJob.title}</span>
                {quizJob.note ? <span>{quizJob.note}</span> : null}
              </div>
              <Button
                size="1"
                highContrast
                onClick={() => {
                  const path = quizJob.path;
                  setQuizJob({ status: 'idle' });
                  void openFromToast(path);
                }}
              >
                Open
              </Button>
            </>
          ) : null}
          {quizJob.status === 'error' ? (
            <>
              <div className="mv-toast-body">
                <strong>Quiz failed</strong>
                <span>{quizJob.message}</span>
              </div>
            </>
          ) : null}
          {quizJob.status !== 'running' ? (
            <IconButton
              type="button"
              size="1"
              variant="ghost"
              color="gray"
              aria-label="Dismiss"
              onClick={() => setQuizJob({ status: 'idle' })}
            >
              <Cross1Icon width={12} height={12} />
            </IconButton>
          ) : null}
        </div>
      )}
      </div>

      {onboarding && (
        <div
          className={`mv-overlay mv-onboarding-overlay ${
            onboardingStep === 2 ||
            onboardingStep === 1 ||
            (onboardingStep === 3 && aiChatOpen) ||
            onboardingStep === 4 ||
            onboardingStep === 5
              ? 'mv-onboarding-interactive'
              : ''
          }`}
          role="dialog"
          aria-modal="true"
          aria-label="Concrete getting started walkthrough"
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.preventDefault();
          }}
        >
          <ProductTour
            stepIndex={onboardingStep}
            canAdvance={walkthroughNoteCreated}
            onStepIndexChange={(nextStep) => {
              if (onboardingStep === 3 && nextStep === 4) setAiChatOpen(false);
              if (onboardingStep === 5 && nextStep === 6) {
                setRail('files');
                setLayout((current) => ({ ...current, sidebarOpen: true, focusMode: false }));
              }
              setOnboardingStep(nextStep);
            }}
            excludeWelcome={selected.toLowerCase().split('/').pop() === 'welcome.md'}
            seededReviewCards={seededReviewCards}
            targetOverride={
              onboardingStep === 3 && aiChatOpen
                ? '.study-chat-column'
                : onboardingStep === 4 && generateQuizOpen
                  ? '.generate-quiz-panel'
                  : onboardingStep === 5 && rail === 'review' && layout.sidebarOpen
                    ? '.srs-sidebar'
                    : undefined
            }
            onFinished={() => {
              localStorage.setItem('mv:onboarding-complete', '1');
              setOnboarding(false);
              setOnboardingStep(0);
            }}
          />
        </div>
      )}

      {overlay === 'search' && (
        <SearchPalette
          index={searchIndex}
          recentPaths={openTabs.filter((path) => path && path !== selected).reverse()}
          readNote={readNoteForSearch}
          onOpen={openSearchResult}
          onClose={() => setOverlay(null)}
        />
      )}

      {overlay === 'settings' && (
        <Suspense fallback={<div className="mv-settings-panel mv-settings-page" />}>
          <SettingsPanel
            store={settingsStore}
            vaultRoot={root}
            rubricCalibrationSampleCount={rubricCalibrationSamples.length}
            onEvaluateRubric={(rubric) => aiClient.gradeQuiz({
              quiz: {
                title: 'Rubric calibration',
                rubric,
                questions: rubricCalibrationSamples.map((sample) => sample.question),
              },
              responses: rubricCalibrationSamples.map((sample) => sample.response),
              rubric,
            })}
            onImportObsidian={getBackend().capabilities.diskImport ? () => { void importObsidianVault().then((imported) => { if (imported) setOverlay(null); }); } : undefined}
            onImportNotion={getBackend().capabilities.diskImport ? () => { void importNotionExport().then((imported) => { if (imported) setOverlay(null); }); } : undefined}
            onReplayOnboarding={ONBOARDING_ENABLED ? () => {
              setOverlay(null);
              setOnboardingStep(0);
              setWalkthroughNoteCreated(false);
              setOnboarding(true);
            } : undefined}
            onClose={() => setOverlay(null)}
          />
        </Suspense>
      )}

    </div>
  );
}
