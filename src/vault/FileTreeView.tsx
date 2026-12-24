import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Button, ContextMenu, Dialog, IconButton, Text } from '@radix-ui/themes';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardIcon,
  FileTextIcon,
  ArchiveIcon,
  PinTopIcon,
} from '@radix-ui/react-icons';
import { buildFileTree, isDocumentFileName, isQuizFileName, isSlideDeckFileName, noteTitle } from './fileTree';
import { PdfFileIcon } from './PdfFileIcon';
import type { VaultFolderNode, VaultTreeNode } from './types';

export type TreeItemKind = 'file' | 'folder';

/** Status pill on a file row: freshly generated, or a quiz grading in the background. */
export type TreeBadge = 'new' | 'grading' | 'graded';

const BADGE_LABELS: Record<TreeBadge, string> = { new: 'New', grading: 'Grading', graded: 'Graded' };

/** Paths with a badge, until the user opens them. */
const BadgesContext = createContext<ReadonlyMap<string, TreeBadge>>(new Map());
const PinnedNotesContext = createContext<{
  paths: ReadonlySet<string>;
  toggle: (path: string) => void;
}>({ paths: new Set(), toggle: () => undefined });
const ArchivedFoldersContext = createContext<{
  paths: ReadonlySet<string>;
  toggle: (path: string) => void;
}>({ paths: new Set(), toggle: () => undefined });
/** "Share…" in the context menus; absent when sharing is unavailable (desktop). */
const ShareContext = createContext<((path: string, kind: TreeItemKind) => void) | undefined>(undefined);
const MoveContext = createContext<((path: string) => void) | undefined>(undefined);

type FileTreeViewProps = {
  files: string[];
  folders?: string[];
  selected: string;
  /** Currently targeted folder for new notes/folders (`''` = vault root). */
  activeFolder: string;
  /** @deprecated Unused — vault root label row was removed for a minimal sidebar. */
  vaultLabel?: string;
  filterPaths?: string[] | null;
  /** Files to badge as new until the user opens them. */
  newPaths?: string[];
  /** Quizzes grading in the background, or graded and not yet opened. */
  quizStatus?: Record<string, 'grading' | 'graded'>;
  pinnedPaths?: string[];
  onTogglePin?: (path: string) => void;
  archivedFolders?: string[];
  onToggleArchiveFolder?: (path: string) => void;
  onSelectFile: (path: string, options?: { preview?: boolean }) => void;
  onSelectFolder: (path: string) => void;
  onRename: (path: string, kind: TreeItemKind, nextName: string) => void | Promise<void>;
  onDelete: (path: string, kind: TreeItemKind) => void | Promise<void>;
  onMove: (path: string, folder: string) => void | Promise<void>;
  /** Present for markdown files. Omitted when PDF export is unavailable. */
  onExportPdf?: (path: string) => void | Promise<void>;
  /** Adds "Share…" to note and folder menus (web only). */
  onShare?: (path: string, kind: TreeItemKind) => void;
};

function InlineRenameInput({
  initialValue,
  onCommit,
  onCancel,
}: {
  initialValue: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialValue);
  const committed = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const finish = (next: string | null) => {
    if (committed.current) return;
    committed.current = true;
    const trimmed = next?.trim() ?? '';
    if (!trimmed || trimmed === initialValue) onCancel();
    else onCommit(trimmed);
  };

  return (
    <input
      ref={ref}
      className="tree-rename-input"
      value={value}
      aria-label="Rename"
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          finish(value);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          finish(null);
        }
      }}
      onBlur={() => finish(value)}
    />
  );
}

function FolderBranch({
  node,
  depth,
  selected,
  activeFolder,
  expanded,
  renaming,
  onToggle,
  onSelectFile,
  onSelectFolder,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onDelete,
  onExportPdf,
}: {
  node: VaultFolderNode;
  depth: number;
  selected: string;
  activeFolder: string;
  expanded: Set<string>;
  renaming: { path: string; kind: TreeItemKind } | null;
  onToggle: (path: string) => void;
  onSelectFile: (path: string, options?: { preview?: boolean }) => void;
  onSelectFolder: (path: string) => void;
  onStartRename: (path: string, kind: TreeItemKind) => void;
  onCommitRename: (path: string, kind: TreeItemKind, nextName: string) => void;
  onCancelRename: () => void;
  onDelete: (path: string, kind: TreeItemKind) => void;
  onExportPdf?: (path: string) => void | Promise<void>;
}) {
  const skipFocusRestore = useRef(false);
  const isOpen = expanded.has(node.path);
  const isActive = activeFolder === node.path;
  const isRenaming = renaming?.kind === 'folder' && renaming.path === node.path;
  const badges = useContext(BadgesContext);
  const onShare = useContext(ShareContext);
  const archivedFolders = useContext(ArchivedFoldersContext);
  const isArchived = archivedFolders.paths.has(node.path);
  const hasNewInside =
    !isOpen && [...badges.keys()].some((path) => path.startsWith(`${node.path}/`));

  return (
    <div className="tree-branch">
      <ContextMenu.Root>
        <ContextMenu.Trigger>
          <div
            className={`folder-row ${isActive ? 'active-folder' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            tabIndex={0}
            role="treeitem"
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes('text/plain')) event.preventDefault();
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const source = event.dataTransfer.getData('text/plain');
              if (source) onCommitRename(source, 'file', `${node.path}/${source.split('/').pop()}`);
            }}
            aria-selected={isActive}
            onClick={() => {
              // The whole folder row is a disclosure control; keep selecting
              // the folder as the target for new notes while toggling it.
              onSelectFolder(node.path);
              onToggle(node.path);
            }}
            onKeyDown={(event) => {
              if (isRenaming) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                onSelectFolder(node.path);
                onStartRename(node.path, 'folder');
              } else if (event.key === 'F2') {
                event.preventDefault();
                onSelectFolder(node.path);
                onStartRename(node.path, 'folder');
              }
            }}
          >
            <IconButton
              type="button"
              size="1"
              variant="ghost"
              color="gray"
              highContrast
              aria-label={isOpen ? 'Collapse folder' : 'Expand folder'}
              onClick={(event) => {
                event.stopPropagation();
                onToggle(node.path);
              }}
            >
              {isOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}
            </IconButton>
            <div className="folder-select">
              <ArchiveIcon width={15} height={15} />
              {isRenaming ? (
                <InlineRenameInput
                  initialValue={node.name}
                  onCommit={(next) => onCommitRename(node.path, 'folder', next)}
                  onCancel={onCancelRename}
                />
              ) : (
                <Text size="2" as="span">
                  {node.name}
                </Text>
              )}
              {hasNewInside ? <span className="new-dot" aria-label="Contains a new or graded quiz" /> : null}
            </div>
          </div>
        </ContextMenu.Trigger>
        <ContextMenu.Content
          size="1"
          variant="soft"
          onCloseAutoFocus={(event) => {
            if (skipFocusRestore.current) {
              event.preventDefault();
              skipFocusRestore.current = false;
            }
          }}
        >
          <ContextMenu.Item
            onSelect={() => {
              skipFocusRestore.current = true;
              onSelectFolder(node.path);
              requestAnimationFrame(() => onStartRename(node.path, 'folder'));
            }}
          >
            Rename
          </ContextMenu.Item>
          {onShare ? <ContextMenu.Item onSelect={() => onShare(node.path, 'folder')}>Share…</ContextMenu.Item> : null}
          <ContextMenu.Item onSelect={() => archivedFolders.toggle(node.path)}>
            {isArchived ? 'Unarchive folder' : 'Archive folder'}
          </ContextMenu.Item>
          <ContextMenu.Separator />
          <ContextMenu.Item
            color="red"
            onSelect={() => void onDelete(node.path, 'folder')}
          >
            Delete
          </ContextMenu.Item>
        </ContextMenu.Content>      </ContextMenu.Root>
      {isOpen
        ? node.children.map((child) => (
            <TreeNode
              key={`${child.type}:${child.path}`}
              node={child}
              depth={depth + 1}
              selected={selected}
              activeFolder={activeFolder}
              expanded={expanded}
              renaming={renaming}
              onToggle={onToggle}
              onSelectFile={onSelectFile}
              onSelectFolder={onSelectFolder}
              onStartRename={onStartRename}
              onCommitRename={onCommitRename}
              onCancelRename={onCancelRename}
              onDelete={onDelete}
              onExportPdf={onExportPdf}
            />
          ))
        : null}
    </div>
  );
}

function TreeNode({
  node,
  depth,
  selected,
  activeFolder,
  expanded,
  renaming,
  onToggle,
  onSelectFile,
  onSelectFolder,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onDelete,
  onExportPdf,
}: {
  node: VaultTreeNode;
  depth: number;
  selected: string;
  activeFolder: string;
  expanded: Set<string>;
  renaming: { path: string; kind: TreeItemKind } | null;
  onToggle: (path: string) => void;
  onSelectFile: (path: string, options?: { preview?: boolean }) => void;
  onSelectFolder: (path: string) => void;
  onStartRename: (path: string, kind: TreeItemKind) => void;
  onCommitRename: (path: string, kind: TreeItemKind, nextName: string) => void;
  onCancelRename: () => void;
  onDelete: (path: string, kind: TreeItemKind) => void;
  onExportPdf?: (path: string) => void | Promise<void>;
}) {
  const skipFocusRestore = useRef(false);
  if (node.type === 'folder') {
    return (
      <FolderBranch
        node={node}
        depth={depth}
        selected={selected}
        activeFolder={activeFolder}
        expanded={expanded}
        renaming={renaming}
        onToggle={onToggle}
        onSelectFile={onSelectFile}
        onSelectFolder={onSelectFolder}
        onStartRename={onStartRename}
        onCommitRename={onCommitRename}
        onCancelRename={onCancelRename}
        onDelete={onDelete}
        onExportPdf={onExportPdf}
      />
    );
  }

  const isSelected = selected === node.path;
  const isQuiz = isQuizFileName(node.name);
  const isPdf = isDocumentFileName(node.name);
  const isRenaming = renaming?.kind === 'file' && renaming.path === node.path;
  const label = noteTitle(node.path);
  const badge = useContext(BadgesContext).get(node.path);
  const pinnedNotes = useContext(PinnedNotesContext);
  const isPinned = pinnedNotes.paths.has(node.path);
  const onShare = useContext(ShareContext);
  const openMove = useContext(MoveContext);

  return (
    <div className="tree-file-container">
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        <button
          type="button"
          className={`file-row ${isSelected ? 'selected' : ''} ${isQuiz ? 'quiz-file' : ''} ${isPdf ? 'pdf-file' : ''}`}
          draggable={!isRenaming}
          onDragStart={(event) => {
            event.dataTransfer.setData('text/plain', node.path);
            event.dataTransfer.effectAllowed = 'move';
          }}
          style={{ paddingLeft: 28 + depth * 14 }}
          onClick={() => onSelectFile(node.path, { preview: true })}
          onDoubleClick={() => onSelectFile(node.path)}
          onKeyDown={(event) => {
            if (isRenaming) return;
            if (event.key === 'Enter' || event.key === 'F2') {
              event.preventDefault();
              onSelectFile(node.path);
              onStartRename(node.path, 'file');
            }
          }}
        >
          {isQuiz ? (
            <ClipboardIcon width={14} height={14} className="quiz-file-icon" />
          ) : isPdf ? (
            <PdfFileIcon kind={isSlideDeckFileName(node.name) ? 'slides' : 'pdf'} />
          ) : (
            <FileTextIcon width={14} height={14} />
          )}
          {isRenaming ? (
            <InlineRenameInput
              initialValue={label}
              onCommit={(next) => onCommitRename(node.path, 'file', next)}
              onCancel={onCancelRename}
            />
          ) : (
            <Text size="2" as="span" className="file-row-label">
              {label}
            </Text>
          )}
          {isPinned ? <PinTopIcon className="pinned-note-icon" aria-label="Pinned to top" /> : null}
          {badge ? <span className={`new-badge ${badge}`}>{BADGE_LABELS[badge]}</span> : null}
        </button>
      </ContextMenu.Trigger>
      <ContextMenu.Content
        size="1"
        variant="soft"
        onCloseAutoFocus={(event) => {
          if (skipFocusRestore.current) {
            event.preventDefault();
            skipFocusRestore.current = false;
          }
        }}
      >
        <ContextMenu.Item
          onSelect={() => {
            skipFocusRestore.current = true;
            onSelectFile(node.path);
            requestAnimationFrame(() => onStartRename(node.path, 'file'));
          }}
        >
          Rename
        </ContextMenu.Item>
        {!isPdf && onExportPdf ? (
          <ContextMenu.Item onSelect={() => void onExportPdf(node.path)}>
            Export as PDF
          </ContextMenu.Item>
        ) : null}
        {/\.md$/i.test(node.name) ? (
          <ContextMenu.Item onSelect={() => pinnedNotes.toggle(node.path)}>
            <PinTopIcon width={14} height={14} />
            {isPinned ? 'Unpin from top' : 'Pin to top'}
          </ContextMenu.Item>
        ) : null}
        {openMove ? <ContextMenu.Item onSelect={() => openMove(node.path)}>Move to…</ContextMenu.Item> : null}
        {onShare && /\.md$/i.test(node.name) ? (
          <ContextMenu.Item onSelect={() => onShare(node.path, 'file')}>Share…</ContextMenu.Item>
        ) : null}
        <ContextMenu.Separator />
        <ContextMenu.Item
          color="red"
          onSelect={() => void onDelete(node.path, 'file')}
        >
          Delete
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
    </div>
  );
}

function filterTree(node: VaultFolderNode, allowed: Set<string>): VaultFolderNode {
  const children: VaultTreeNode[] = [];
  for (const child of node.children) {
    if (child.type === 'file') {
      if (allowed.has(child.path)) children.push(child);
      continue;
    }
    const next = filterTree(child, allowed);
    const hasAllowedDescendant = next.children.length > 0;
    if (hasAllowedDescendant) children.push(next);
  }
  return { ...node, children };
}

/**
 * Split a full tree into active nodes and archived folder branches. Nested
 * archived folders are extracted once (if a parent is already archived, its
 * subtree stays under that parent).
 */
function partitionArchived(
  node: VaultFolderNode,
  archivedSet: ReadonlySet<string>,
): { active: VaultFolderNode; archived: VaultFolderNode[] } {
  if (archivedSet.size === 0) return { active: node, archived: [] };
  const archived: VaultFolderNode[] = [];
  const walk = (folder: VaultFolderNode): VaultFolderNode => {
    const children: VaultTreeNode[] = [];
    for (const child of folder.children) {
      if (child.type === 'folder') {
        if (archivedSet.has(child.path)) {
          archived.push(child);
          continue;
        }
        children.push(walk(child));
      } else {
        children.push(child);
      }
    }
    return { ...folder, children };
  };
  const active = walk(node);
  archived.sort((a, b) => a.path.localeCompare(b.path));
  return { active, archived };
}

export function FileTreeView({
  files,
  folders = [],
  selected,
  activeFolder,
  filterPaths = null,
  newPaths,
  quizStatus,
  pinnedPaths = [],
  onTogglePin,
  archivedFolders = [],
  onToggleArchiveFolder,
  onSelectFile,
  onSelectFolder,
  onRename,
  onDelete,
  onMove,
  onExportPdf,
  onShare,
}: FileTreeViewProps) {
  const pinnedPathSet = useMemo(() => new Set(pinnedPaths), [pinnedPaths]);
  const archivedSet = useMemo(() => new Set(archivedFolders), [archivedFolders]);
  const { activeTree, archivedNodes } = useMemo(() => {
    const full = buildFileTree(files, folders, pinnedPathSet);
    const { active, archived } = partitionArchived(full, archivedSet);
    if (!filterPaths) return { activeTree: active, archivedNodes: archived };
    const allowed = new Set(filterPaths);
    const filteredArchived = archived
      .map((branch) => filterTree(branch, allowed))
      .filter((branch) => branch.children.length > 0);
    return { activeTree: filterTree(active, allowed), archivedNodes: filteredArchived };
  }, [files, folders, filterPaths, pinnedPathSet, archivedSet]);

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [movingPath, setMovingPath] = useState<string | null>(null);
  const [moveFolder, setMoveFolder] = useState('');
  const [renaming, setRenaming] = useState<{ path: string; kind: TreeItemKind } | null>(
    null,
  );
  useEffect(() => {
    if (!activeFolder) return;
    setExpanded((current) => {
      const next = new Set(current);
      const parts = activeFolder.split('/');
      for (let i = 1; i <= parts.length; i += 1) {
        next.add(parts.slice(0, i).join('/'));
      }
      return next;
    });
  }, [activeFolder]);

  const badges = useMemo(() => {
    const map = new Map<string, TreeBadge>();
    for (const path of newPaths ?? []) map.set(path, 'new');
    for (const [path, status] of Object.entries(quizStatus ?? {})) map.set(path, status);
    return map;
  }, [newPaths, quizStatus]);
  const newPathSet = useMemo(() => new Set(badges.keys()), [badges]);

  // Reveal items that become new while running, so the badge is visible. Ones
  // already new at launch stay collapsed (folders start closed).
  const seenNewRef = useRef(newPathSet);
  useEffect(() => {
    const fresh = [...newPathSet].filter((path) => !seenNewRef.current.has(path));
    seenNewRef.current = newPathSet;
    if (fresh.length === 0) return;
    setExpanded((current) => {
      const next = new Set(current);
      for (const path of fresh) {
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i += 1) next.add(parts.slice(0, i).join('/'));
      }
      return next;
    });
  }, [newPathSet]);

  const toggle = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const commitRename = (path: string, kind: TreeItemKind, nextName: string) => {
    setRenaming(null);
    void onRename(path, kind, nextName);
  };
  const openMove = (path: string) => { setMovingPath(path); setMoveFolder(''); };

  const showArchivedExpanded = archivedOpen || Boolean(filterPaths && archivedNodes.length > 0);

  return (
    <div
      className="file-tree"
      role="tree"
      onClick={(event) => {
        // Empty sidebar / tree chrome → create target is vault root.
        if (event.target === event.currentTarget) onSelectFolder('');
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('text/plain')) event.preventDefault();
      }}
      onDrop={(event) => {
        event.preventDefault();
        const source = event.dataTransfer.getData('text/plain');
        if (source) commitRename(source, 'file', `@root/${source.split('/').pop() ?? source}`);
      }}
    >
      <ShareContext.Provider value={onShare}>
      <MoveContext.Provider value={openMove}>
      <BadgesContext.Provider value={badges}>
        <ArchivedFoldersContext.Provider value={{ paths: archivedSet, toggle: onToggleArchiveFolder ?? (() => undefined) }}>
        <PinnedNotesContext.Provider value={{ paths: pinnedPathSet, toggle: onTogglePin ?? (() => undefined) }}>
        {activeTree.children.map((child) => (
          <TreeNode
            key={`${child.type}:${child.path}`}
            node={child}
            depth={0}
            selected={selected}
            activeFolder={activeFolder}
            expanded={expanded}
            renaming={renaming}
            onToggle={toggle}
            onSelectFile={onSelectFile}
            onSelectFolder={onSelectFolder}
            onStartRename={(path, kind) => setRenaming({ path, kind })}
            onCommitRename={commitRename}
            onCancelRename={() => setRenaming(null)}
            onDelete={onDelete}
            onExportPdf={onExportPdf}
          />
        ))}
        {archivedNodes.length > 0 ? (
          <div className="tree-archived-section">
            <button
              type="button"
              className="tree-archived-toggle"
              aria-expanded={showArchivedExpanded}
              onClick={() => setArchivedOpen((open) => !open)}
            >
              {showArchivedExpanded ? <ChevronDownIcon width={13} height={13} /> : <ChevronRightIcon width={13} height={13} />}
              <ArchiveIcon width={13} height={13} />
              <span>Archived</span>
            </button>
            {showArchivedExpanded ? (
              <div className="tree-archived-list">
                {archivedNodes.map((branch) => (
                  <TreeNode
                    key={`archived:${branch.path}`}
                    node={branch}
                    depth={0}
                    selected={selected}
                    activeFolder={activeFolder}
                    expanded={expanded}
                    renaming={renaming}
                    onToggle={toggle}
                    onSelectFile={onSelectFile}
                    onSelectFolder={onSelectFolder}
                    onStartRename={(path, kind) => setRenaming({ path, kind })}
                    onCommitRename={commitRename}
                    onCancelRename={() => setRenaming(null)}
                    onDelete={onDelete}
                    onExportPdf={onExportPdf}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        </PinnedNotesContext.Provider>
        </ArchivedFoldersContext.Provider>
      </BadgesContext.Provider>
      </MoveContext.Provider>
      </ShareContext.Provider>
      <Dialog.Root open={Boolean(movingPath)} onOpenChange={(open) => { if (!open) setMovingPath(null); }}>
        <Dialog.Content maxWidth="420px" aria-describedby={undefined}>
          <Dialog.Title>Move file</Dialog.Title>
          <Dialog.Description size="2" mb="3">Choose a destination folder.</Dialog.Description>
          <label className="tree-move-label">Destination
            <select value={moveFolder} onChange={(event) => setMoveFolder(event.target.value)}>
              <option value="">Vault root</option>
              {[...folders].sort((a, b) => a.localeCompare(b)).map((folder) => <option key={folder} value={folder}>{folder}</option>)}
            </select>
          </label>
          <div className="tree-move-actions">
            <Button variant="soft" onClick={() => setMovingPath(null)}>Cancel</Button>
            <Button onClick={() => { if (movingPath) void onMove(movingPath, moveFolder); setMovingPath(null); }}>Move</Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
