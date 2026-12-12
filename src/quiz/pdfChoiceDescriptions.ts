import { OPENROUTER_MODEL_LUNA } from '../ai/openRouterModels';

export async function describePdfQuestionChoices(
  bytes: Uint8Array,
  pageNumber: number,
  questionNumber: string,
  question: string,
  chat: (request: AiChatCompletionsRequest) => Promise<AiChatCompletionsResult>,
  traceId: string,
): Promise<Record<string, string>> {
  const { GlobalWorkerOptions, getDocument } = await import('pdfjs-dist');
  if (!GlobalWorkerOptions.workerSrc) {
    GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
  }
  const task = getDocument({ data: bytes.slice() });
  let imageDataUrl: string;
  try {
    const page = await (await task.promise).getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 1500 / Math.max(base.width, base.height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    imageDataUrl = canvas.toDataURL('image/jpeg', 0.76);
    if (imageDataUrl.length > 340_000) imageDataUrl = canvas.toDataURL('image/jpeg', 0.5);
    if (imageDataUrl.length > 340_000) return {};
  } finally {
    await task.destroy();
  }

  const reply = await chat({
    backend: 'openrouter',
    model: OPENROUTER_MODEL_LUNA,
    operation: 'quiz_describe_pdf',
    traceId,
    temperature: 0,
    max_tokens: 2000,
    reasoning: { effort: 'low' },
    messages: [{
      role: 'user',
      content: [
        `Inspect only question ${questionNumber} on the attached PDF page.`,
        'Return a JSON object mapping visible answer letters (A, B, etc.) to short plain-text descriptions of the images those choices refer to.',
        'Match each answer letter to its printed panel or figure label before describing it. Start each description directly with what is visible, without repeating the label. Use comparable detail for every choice.',
        'For plots with a reference line, report where the low, middle, and high points sit relative to that line. Distinguish the data points from the reference line.',
        'Use only observations. Leave out conclusions, classifications, or wording that gives away the answer. Omit unreadable choices and ordinary text choices.',
        'Here is the extracted text for locating the question:',
        question,
      ].join('\n'),
      imageDataUrl,
    }],
  });
  const raw = reply.content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter(([label, value]) =>
    /^[A-Z]$/.test(label) && typeof value === 'string' && value.trim().length > 0 &&
    value.length <= 500 && !/[\r\n<>]/.test(value) && !/!?\[[^\]]*\]\(|data:|https?:\/\//i.test(value),
  ).map(([label, value]) => [label, value.trim()]));
}
