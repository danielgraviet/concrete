import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { createServer } from 'vite';
import { extractPdfPages } from '../electron/pdfText.cjs';

async function main() {
  const [path, modelOverride] = process.argv.slice(2);
  if (!path || extname(path).toLowerCase() !== '.pdf') {
    throw new Error('Usage: npm run quiz:recreate -- <file.pdf> [openrouter-model]');
  }

  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  });
  try {
    const [
      { buildPdfContext, cleanPdfPages, parsePageRange },
      { buildQuizRecreationUserPrompt, QUIZ_RECREATION_SYSTEM_PROMPT },
      { quizDocumentFromModelText },
      { verifyRecreatedQuiz },
      { quizDocumentToMarkdown },
      { OPENROUTER_MODEL_DEFAULT },
    ] = await Promise.all([
      vite.ssrLoadModule('/src/quiz/pdfContext.ts'),
      vite.ssrLoadModule('/src/ai/quizGenerationPrompt.ts'),
      vite.ssrLoadModule('/src/ai/quizDocumentFromModelText.ts'),
      vite.ssrLoadModule('/src/quiz/recreateQuiz.ts'),
      vite.ssrLoadModule('/src/quiz/guardrails.ts'),
      vite.ssrLoadModule('/src/ai/openRouterModels.ts'),
    ]);

    const output = await mkdtemp(join(tmpdir(), 'concrete-quiz-'));
    console.log(`Artifacts: ${output}`);
    const save = (name, contents) => writeFile(join(output, name), contents, { mode: 0o600 });

    const { pages, totalPages } = await extractPdfPages(await readFile(path), 500);
    await save('01-extracted.txt', pages.map((page, i) => `[p. ${i + 1}]\n${page}`).join('\n\n'));
    if (pages.length !== totalPages) throw new Error('The app can extract only the first 500 PDF pages.');

    const source = basename(path);
    const topic = basename(path, extname(path)).replace(/^Quiz\s+/i, '');
    const context = buildPdfContext(cleanPdfPages(pages), parsePageRange('', totalPages), Infinity);
    const model = modelOverride ?? OPENROUTER_MODEL_DEFAULT;
    const request = {
      model,
      messages: [
        { role: 'system', content: QUIZ_RECREATION_SYSTEM_PROMPT },
        { role: 'user', content: buildQuizRecreationUserPrompt({
          topic, source, noteContext: `### File: ${source}\n\n${context}`,
        }) },
      ],
      max_tokens: 16384,
      temperature: 0,
    };
    await save('02-request.json', JSON.stringify(request, null, 2) + '\n');

    if (!process.env.OPENROUTER_API_KEY) {
      try {
        process.loadEnvFile();
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const key = process.env.OPENROUTER_API_KEY?.trim();
    if (!key) throw new Error('Set OPENROUTER_API_KEY in the environment or the project .env.');

    console.log(`Sending ${totalPages} pages to ${model}…`);
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(180_000),
    });
    const raw = await response.text();
    await save('03-response.json', raw);
    if (!response.ok) throw new Error(`OpenRouter returned HTTP ${response.status}. See 03-response.json.`);
    const payload = JSON.parse(raw);
    const choice = payload.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('OpenRouter returned no quiz text.');
    await save('04-model-reply.md', content);
    if (choice.finish_reason === 'length') throw new Error('OpenRouter stopped at its output limit.');

    const title = `Quiz ${topic}`;
    const quiz = verifyRecreatedQuiz(quizDocumentFromModelText(content, title, true), [context]);
    quiz.title = title;
    quiz.source = source;
    await save(`${title}.md`, quizDocumentToMarkdown(quiz));
    console.log(`Verified ${quiz.questions.length} questions. Wrote ${title}.md.`);
  } finally {
    await vite.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
