import { useEffect, useRef, useState } from 'react';
import { Button, Heading, IconButton, SegmentedControl, Select, Text, TextArea, TextField } from '@radix-ui/themes';
import { CheckIcon, CopyIcon, Cross1Icon, LightningBoltIcon, PlusIcon, TrashIcon } from '@radix-ui/react-icons';
import type { AiClient } from '../ai/AiClient';
import { noteTitle } from '../vault/fileTree';
import {
  buildBasicFillPrompt,
  buildClozeFillPrompt,
  buildMcqFillPrompt,
  completeCardGeneration,
  parseClozeFillReply,
  parseFillReply,
  parseMcqOptionsReply,
} from './cardGeneration';
import { CHAT_CARD_PROMPT, parseChatCards } from './chatCardImport';
import { cleanLinkedInput, linkedInputProblem, type LinkedCardInput } from './LinkedCards';
import type { ParsedMcqOption } from './parseNoteCards';

type Mode = 'basic' | 'cloze' | 'mcq' | 'paste';

type Props = {
  client: AiClient;
  path: string;
  folders?: string[];
  selectedFolder?: string;
  content: string;
  /** Save a card linked to `path` (kept out of the note itself). */
  onAdd: (card: LinkedCardInput, folder: string) => void | Promise<void>;
  /** Save an imported batch together so a failed write never looks partly successful. */
  onAddMany: (cards: LinkedCardInput[], folder: string) => void | Promise<void>;
  onClose: () => void;
};

function blankOptions(): ParsedMcqOption[] {
  return [
    { text: '', correct: true },
    { text: '', correct: false },
    { text: '', correct: false },
  ];
}

function wait(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Create individual flashcards or import a batch into a folder. */
export function CreateCardsPanel({ client, path, content, folders = [], selectedFolder = '', onAdd, onAddMany, onClose }: Props) {
  const [mode, setMode] = useState<Mode>('basic');
  const [folder, setFolder] = useState(() => folders.includes(selectedFolder) ? selectedFolder : '');
  const [front, setFront] = useState('');
  const [back, setBack] = useState('');
  const [cloze, setCloze] = useState('');
  const [mcqPrompt, setMcqPrompt] = useState('');
  const [mcqOptions, setMcqOptions] = useState<ParsedMcqOption[]>(blankOptions);
  const [pasteText, setPasteText] = useState('');
  const [promptCopied, setPromptCopied] = useState(false);
  const [manualError, setManualError] = useState('');
  const [saving, setSaving] = useState(false);
  const [aiStatus, setAiStatus] = useState<'idle' | 'running' | 'done' | 'error'>('idle');
  const [aiError, setAiError] = useState('');
  const [statusOk, setStatusOk] = useState('');
  const statusTimer = useRef<number | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
    return () => {
      if (statusTimer.current !== null) window.clearTimeout(statusTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!promptCopied) return;
    const timer = window.setTimeout(() => setPromptCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [promptCopied]);

  const showOk = (message: string) => {
    setStatusOk(message);
    if (statusTimer.current !== null) window.clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => setStatusOk(''), 2500);
  };

  const clearFields = () => {
    setFront('');
    setBack('');
    setCloze('');
    setMcqPrompt('');
    setMcqOptions(blankOptions());
    setPasteText('');
  };

  const resetManual = (next: Mode) => {
    setMode(next);
    setManualError('');
    setAiError('');
    setStatusOk('');
    clearFields();
    setAiStatus('idle');
  };

  const addManual = async () => {
    if (saving) return;
    setManualError('');
    setAiError('');
    setStatusOk('');
    // Fields are saved as typed (blank lines, math, lists and all).
    const card = cleanLinkedInput(
      mode === 'basic'
        ? { kind: 'basic', front, back }
        : mode === 'cloze'
          ? { kind: 'cloze', text: cloze }
          : { kind: 'mcq', prompt: mcqPrompt, options: mcqOptions },
    );
    const problem = linkedInputProblem(card);
    if (problem) {
      setManualError(problem);
      return;
    }

    setSaving(true);
    try {
      // Keep the spinner visible even when the write is instant.
      await Promise.all([onAdd(card, folder), wait(450)]);
      clearFields();
      setAiStatus('idle');
      showOk('Card added');
    } catch (err) {
      setManualError(err instanceof Error ? err.message : 'Could not add the card.');
    } finally {
      setSaving(false);
    }
  };

  const copyChatPrompt = async () => {
    setManualError('');
    setStatusOk('');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(CHAT_CARD_PROMPT);
      setPromptCopied(true);
    } catch {
      window.prompt('Copy this chat prompt:', CHAT_CARD_PROMPT);
    }
  };

  const addImported = async () => {
    if (saving) return;
    setManualError('');
    setAiError('');
    setStatusOk('');

    let cards: LinkedCardInput[];
    try {
      cards = parseChatCards(pasteText);
    } catch (err) {
      setManualError(err instanceof Error ? err.message : 'Could not parse those cards. Check the Q:/A: format.');
      return;
    }

    setSaving(true);
    try {
      await Promise.all([onAddMany(cards, folder), wait(450)]);
      clearFields();
      showOk(`${cards.length} card${cards.length === 1 ? '' : 's'} added`);
    } catch (err) {
      setManualError(err instanceof Error ? err.message : 'Could not add the cards.');
    } finally {
      setSaving(false);
    }
  };

  const generate = async () => {
    setManualError('');
    setAiError('');
    setStatusOk('');
    setAiStatus('running');

    try {
      if (mode === 'basic') {
        const frontText = front.trim();
        const backText = back.trim();
        if (!frontText && !backText) {
          setAiStatus('error');
          setAiError('Type something in Front or Back first.');
          return;
        }
        if (frontText && backText) {
          setAiStatus('error');
          setAiError('Clear Front or Back so Generate knows which side to fill.');
          return;
        }
        const kind = frontText ? 'answer' : 'question';
        const reply = await completeCardGeneration(client, {
          prompt: buildBasicFillPrompt(kind, frontText || backText),
          context: content,
        });
        const filled = parseFillReply(reply);
        if (!filled) {
          setAiStatus('error');
          setAiError('Model returned an empty answer. Try again.');
          return;
        }
        if (kind === 'answer') {
          setBack(filled);
          showOk('Filled Back');
        } else {
          setFront(filled);
          showOk('Filled Front');
        }
        setAiStatus('done');
        return;
      }

      if (mode === 'cloze') {
        const draft = cloze.trim();
        if (!draft) {
          setAiStatus('error');
          setAiError('Type a rough idea or sentence first.');
          return;
        }
        const reply = await completeCardGeneration(client, {
          prompt: buildClozeFillPrompt(draft),
          context: content,
        });
        const filled = parseClozeFillReply(reply);
        if (!filled) {
          setAiStatus('error');
          setAiError('Model did not return a cloze with {{blanks}}. Try again.');
          return;
        }
        setCloze(filled);
        showOk('Filled cloze');
        setAiStatus('done');
        return;
      }

      const question = mcqPrompt.trim();
      if (!question) {
        setAiStatus('error');
        setAiError('Type the MCQ question first.');
        return;
      }
      const reply = await completeCardGeneration(client, {
        prompt: buildMcqFillPrompt(question),
        context: content,
      });
      const options = parseMcqOptionsReply(reply);
      if (options.length === 0) {
        setAiStatus('error');
        setAiError('Model did not return valid MCQ options. Try again.');
        return;
      }
      setMcqOptions(options);
      showOk(`Filled ${options.length} options`);
      setAiStatus('done');
    } catch (err) {
      setAiStatus('error');
      setAiError(err instanceof Error ? err.message : 'Card generation failed. Check OpenRouter in Settings.');
    }
  };

  const canGenerate =
    mode === 'basic'
      ? (Boolean(front.trim()) && !back.trim()) || (!front.trim() && Boolean(back.trim()))
      : mode === 'cloze'
        ? Boolean(cloze.trim())
        : Boolean(mcqPrompt.trim());

  return (
    <section className="srs-create-panel" aria-labelledby="srs-create-title">
      <header className="srs-create-header">
        <Heading as="h1" size="6" id="srs-create-title" ref={headingRef} tabIndex={-1}>
          Create flashcard
        </Heading>
        <IconButton type="button" size="2" variant="ghost" color="gray" aria-label="Close flashcard creator" onClick={onClose}>
          <Cross1Icon />
        </IconButton>
      </header>

      <div className="srs-create-body">
        <div className="srs-create-settings">
          <div className="srs-create-label">
            <span className="srs-create-caption">Card type</span>
            <SegmentedControl.Root aria-label="Card type" value={mode} onValueChange={(value) => resetManual(value as Mode)} size="2">
              <SegmentedControl.Item value="basic">Front / Back</SegmentedControl.Item>
              <SegmentedControl.Item value="cloze">Cloze</SegmentedControl.Item>
              <SegmentedControl.Item value="mcq">Multiple choice</SegmentedControl.Item>
              <SegmentedControl.Item value="paste">Paste</SegmentedControl.Item>
            </SegmentedControl.Root>
          </div>
          {folders.length ? (
            <label className="srs-create-label srs-create-destination">
              <span className="srs-create-caption">Destination folder</span>
              <Select.Root value={folder} onValueChange={setFolder}>
                <Select.Trigger aria-label="Card destination folder" placeholder="Choose a folder" />
                <Select.Content>{folders.map((item) => <Select.Item key={item} value={item}>{item}</Select.Item>)}</Select.Content>
              </Select.Root>
            </label>
          ) : null}
        </div>
        {path && mode !== 'paste' ? (
          <Text size="2" color="gray">AI can use “{noteTitle(path)}” as context.</Text>
        ) : null}
        {!folders.length ? (
          <Text size="2" color="gray" role="status">Create a folder in Files to save flashcards.</Text>
        ) : null}

        <div className="srs-create-form">
          {mode === 'basic' ? (
            <>
              <label className="srs-create-label">
                <span className="srs-create-caption">Front</span>
                <TextArea size="2" resize="vertical" rows={2} value={front} onChange={(e) => setFront(e.target.value)} placeholder="Question" />
              </label>
              <label className="srs-create-label">
                <span className="srs-create-caption">Back</span>
                <TextArea size="2" resize="vertical" rows={3} value={back} onChange={(e) => setBack(e.target.value)} placeholder="Answer" />
              </label>
            </>
          ) : null}
          {mode === 'cloze' ? (
            <label className="srs-create-label">
              <span className="srs-create-caption">Text</span>
              <TextArea
                size="2"
                resize="vertical"
                rows={4}
                value={cloze}
                onChange={(e) => setCloze(e.target.value)}
                placeholder="Rough idea, or The {{mitochondria}} produces ATP."
              />
            </label>
          ) : null}
          {mode === 'mcq' ? (
            <>
              <label className="srs-create-label">
                <span className="srs-create-caption">Question</span>
                <TextArea
                  size="2"
                  resize="vertical"
                  rows={2}
                  value={mcqPrompt}
                  onChange={(e) => setMcqPrompt(e.target.value)}
                  placeholder="Type the question — Generate fills the options"
                />
              </label>
              <div className="srs-create-options">
                {mcqOptions.map((option, index) => (
                  <div key={index} className="srs-create-option">
                    <input
                      type="checkbox"
                      checked={option.correct}
                      aria-label={`Mark option ${index + 1} correct`}
                      onChange={(e) =>
                        setMcqOptions((current) =>
                          current.map((row, i) => (i === index ? { ...row, correct: e.target.checked } : row)),
                        )
                      }
                    />
                    <TextField.Root
                      size="2"
                      value={option.text}
                      placeholder={`Option ${index + 1}`}
                      onChange={(e) =>
                        setMcqOptions((current) =>
                          current.map((row, i) => (i === index ? { ...row, text: e.target.value } : row)),
                        )
                      }
                    />
                    <IconButton
                      type="button"
                      size="1"
                      variant="ghost"
                      color="gray"
                      disabled={mcqOptions.length <= 2}
                      aria-label={`Remove option ${index + 1}`}
                      onClick={() => setMcqOptions((current) => current.filter((_, i) => i !== index))}
                    >
                      <TrashIcon />
                    </IconButton>
                  </div>
                ))}
                <Button
                  type="button"
                  size="1"
                  variant="soft"
                  color="gray"
                  onClick={() => setMcqOptions((current) => [...current, { text: '', correct: false }])}
                >
                  <PlusIcon />
                  Option
                </Button>
              </div>
            </>
          ) : null}
          {mode === 'paste' ? (
            <>
              <div className="srs-chat-prompt">
                <Text size="1" color="gray">
                  Generate basic, cloze, or MCQ cards in ChatGPT or Claude, then paste the reply below.
                </Text>
                <Button type="button" size="1" variant="soft" color="gray" onClick={() => void copyChatPrompt()}>
                  {promptCopied ? <CheckIcon /> : <CopyIcon />}
                  {promptCopied ? 'Prompt copied' : 'Copy chat prompt'}
                </Button>
              </div>
              <label className="srs-create-label">
                <span className="srs-create-caption">Formatted cards</span>
                <TextArea
                  size="2"
                  resize="vertical"
                  rows={12}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={'Q: What is active recall?\nA: Retrieving information from memory.\n\nCLOZE: The {{mitochondria}} produces ATP.\n\nMCQ: Which structure produces ATP?\nOPTION: Nucleus\nCORRECT: Mitochondria\nOPTION: Ribosome'}
                />
              </label>
              <Text size="1" color="gray" className="srs-paste-help">
                Use Q:/A: for basic cards, CLOZE: with {'{{answer}}'} for cloze cards, or MCQ: with OPTION:/CORRECT: choices. All cards go to the selected folder.
              </Text>
            </>
          ) : null}

          {manualError || aiError ? (
            <Text size="1" color="red">
              {manualError || aiError}
            </Text>
          ) : null}
          {statusOk && !manualError && !aiError ? (
            <div className="srs-create-success" role="status" aria-live="polite">
              <CheckIcon width={14} height={14} />
              <span>{statusOk}</span>
            </div>
          ) : null}

          <div className="srs-create-actions">
            {mode !== 'paste' ? (
              <Button
                size="2"
                variant="soft"
                color="gray"
                loading={aiStatus === 'running'}
                disabled={!canGenerate || aiStatus === 'running' || saving}
                onClick={() => void generate()}
              >
                <LightningBoltIcon />
                Generate
              </Button>
            ) : null}
            <Button
              highContrast
              size="2"
              loading={saving}
              disabled={saving || aiStatus === 'running' || folders.length === 0 || !folder || (mode === 'paste' && !pasteText.trim())}
              onClick={() => void (mode === 'paste' ? addImported() : addManual())}
            >
              {saving ? 'Adding…' : mode === 'paste' ? 'Parse & add cards' : 'Add card'}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
