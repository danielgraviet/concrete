import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Flex, Text } from '@radix-ui/themes';
import { CheckIcon, CopyIcon } from '@radix-ui/react-icons';
import { buildConcreteMcpPrompt, resolveNotesMcpUrl } from './concreteMcpPrompt';

type CopiedTarget = 'url' | 'prompt' | null;

/**
 * General settings tab: hosts Concrete's web-first Notes MCP endpoint and
 * the copyable onboarding prompt for external AI agents.
 */
export function GeneralSection({ notesApiUrl }: { notesApiUrl?: string }) {
  const mcpUrl = useMemo(
    () => resolveNotesMcpUrl(notesApiUrl ?? import.meta.env?.VITE_NOTES_API_URL),
    [notesApiUrl],
  );
  const prompt = useMemo(() => buildConcreteMcpPrompt(mcpUrl), [mcpUrl]);
  const [copied, setCopied] = useState<CopiedTarget>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  async function copyText(target: Exclude<CopiedTarget, null>, value: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(target);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied(null);
      setCopyError('Could not copy automatically. Select the text below and copy it.');
    }
  }

  return (
    <Flex direction="column" gap="3">
      <Flex direction="column" gap="1">
        <Text size="2" weight="medium">
          Concrete Notes MCP
        </Text>
        <Text size="1" color="gray">
          Connect external agents (ChatGPT, Claude, Codex, Cursor) to your Concrete cloud vault to
          read, summarize, add, edit, rename, and delete notes over remote MCP.
        </Text>
      </Flex>

      <Flex direction="column" gap="1">
        <Text size="1" weight="medium" color="gray">
          Remote MCP endpoint
        </Text>
        {mcpUrl ? (
          <div className="mv-mcp-url-row">
            <code>{mcpUrl}</code>
            <Button
              type="button"
              size="1"
              variant="soft"
              onClick={() => void copyText('url', mcpUrl)}
            >
              {copied === 'url' ? <CheckIcon /> : <CopyIcon />}
              {copied === 'url' ? 'Copied' : 'Copy URL'}
            </Button>
          </div>
        ) : (
          <Text size="1" color="gray">
            No remote Notes API URL is configured in this build (<code>VITE_NOTES_API_URL</code>).
          </Text>
        )}
      </Flex>

      <Flex direction="column" gap="2">
        <Flex align="center" justify="between" gap="3" wrap="wrap">
          <Flex direction="column" gap="1">
            <Text size="2" weight="medium">
              Agent onboarding prompt
            </Text>
            <Text size="1" color="gray">
              Paste this into an agent&apos;s instructions so it knows Concrete&apos;s tools, scopes,
              markdown card syntax, and error handling.
            </Text>
          </Flex>
          <Button
            type="button"
            size="1"
            variant="solid"
            onClick={() => void copyText('prompt', prompt)}
          >
            {copied === 'prompt' ? <CheckIcon /> : <CopyIcon />}
            {copied === 'prompt' ? 'Copied prompt' : 'Copy prompt'}
          </Button>
        </Flex>
        {copyError ? (
          <Text size="1" color="red">
            {copyError}
          </Text>
        ) : null}
        <textarea
          className="mv-mcp-prompt-box"
          readOnly
          value={prompt}
          aria-label="Concrete Notes MCP agent prompt"
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
      </Flex>
    </Flex>
  );
}
