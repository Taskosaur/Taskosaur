import type { AutomationIntent } from './automation-prompts';

/** Gemini Decisions API model — classification only, zero output tokens. */
export const GEMINI_DECISION_MODEL = 'gemini-decision-1';

export const DEFAULT_DECISIONS_CONFIDENCE = 0.7;
export const DEFAULT_DESTRUCTIVE_NOUL = 0.7;

export const AUTOMATION_INTENT_CRITERIA: Record<AutomationIntent, string> = {
  assign: 'Assign or reassign a task to one or more people.',
  create: 'Create, add, or make a new task.',
  delete: 'Delete or permanently remove a task.',
  filter: 'Filter, show, list, or display tasks by status, priority, or similar attributes.',
  gantt: 'Open, switch to, or interact with the Gantt / timeline view.',
  other: 'Anything that does not clearly match the options above.',
  update:
    'Change an existing task: status, priority, dates, title, description, or move it — not assignment-only and not delete.',
};

export type DecisionsChoiceAnswer = {
  type: 'choice';
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
};

export type DecisionsNoulAnswer = {
  type: 'noul';
  noul?: number;
  confidence?: number;
};

export type DecisionsAnswers = {
  intent?: DecisionsChoiceAnswer;
  is_destructive?: DecisionsNoulAnswer;
};

export type DecisionsRouteResult = {
  intent: AutomationIntent;
  confidence: number;
  destructive: boolean;
  source: 'decisions';
};

export function buildAutomationDecisionsQuestions() {
  return {
    intent: {
      type: 'choice' as const,
      instructions:
        'Which Taskosaur browser-automation intent best matches the user request in `task`?',
      criteria: AUTOMATION_INTENT_CRITERIA,
    },
    is_destructive: {
      type: 'noul' as const,
      instructions:
        'Would carrying out this request delete data or make an irreversible change?',
      criteria: {
        true_description:
          'Deletes a task, permanently removes data, or makes a change that is hard to undo.',
        false_description:
          'Creates, filters, views, assigns, or makes a reversible edit.',
      },
    },
  };
}

export function buildAutomationDecisionsBody(task: string, currentUrl?: string) {
  const input = JSON.stringify({
    task: task.slice(0, 8000),
    ...(currentUrl ? { current_url: currentUrl.slice(0, 2000) } : {}),
  });

  return {
    model: GEMINI_DECISION_MODEL,
    input,
    questions: buildAutomationDecisionsQuestions(),
  };
}

/** Build POST URL for Decisions from a configured Google Generative Language base URL. */
export function buildDecisionsUrl(apiUrl: string): string {
  const cleaned = apiUrl.replace(/\/$/, '');
  if (/\/decisions$/i.test(cleaned)) return cleaned;

  // Typical setting: https://generativelanguage.googleapis.com/v1beta
  if (/\/v1beta$/i.test(cleaned) || /\/v1$/i.test(cleaned)) {
    return `${cleaned}/decisions`;
  }

  // Host-only or unexpected path — force the documented beta path on that origin.
  try {
    const parsed = new URL(cleaned);
    return `${parsed.origin}/v1beta/decisions`;
  } catch {
    return `${cleaned}/v1beta/decisions`;
  }
}

const INTENT_SET = new Set<string>(Object.keys(AUTOMATION_INTENT_CRITERIA));

export function parseAutomationIntent(raw: unknown): AutomationIntent | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return INTENT_SET.has(key) ? (key as AutomationIntent) : null;
}

/**
 * Turn a Decisions API response into a routing decision, or null when confidence
 * is too low / the payload is unusable (caller should fall back to keywords).
 */
export function resolveDecisionsRoute(
  answers: DecisionsAnswers | undefined,
  options?: { minConfidence?: number; destructiveNoul?: number },
): DecisionsRouteResult | null {
  const minConfidence = options?.minConfidence ?? DEFAULT_DECISIONS_CONFIDENCE;
  const destructiveNoul = options?.destructiveNoul ?? DEFAULT_DESTRUCTIVE_NOUL;

  const intentAnswer = answers?.intent;
  if (!intentAnswer || intentAnswer.type !== 'choice') return null;

  const intent = parseAutomationIntent(intentAnswer.choice);
  if (!intent || intent === 'other') return null;

  const confidence =
    typeof intentAnswer.confidence === 'number'
      ? intentAnswer.confidence
      : typeof intentAnswer.probabilities?.[intent] === 'number'
        ? intentAnswer.probabilities[intent]
        : 0;

  if (confidence < minConfidence) return null;

  const noul = answers?.is_destructive?.noul;
  const destructive = typeof noul === 'number' && noul >= destructiveNoul;

  return { intent, confidence, destructive, source: 'decisions' };
}
