import {
  buildAutomationDecisionsBody,
  buildDecisionsUrl,
  parseAutomationIntent,
  resolveDecisionsRoute,
  GEMINI_DECISION_MODEL,
} from '../decisions-router';
import {
  detectAutomationIntentByKeywords,
  getAutomationPromptByIntent,
  getAutomationPrompt,
} from '../automation-prompts';

describe('decisions-router', () => {
  describe('buildDecisionsUrl', () => {
    it('appends /decisions to a v1beta base URL', () => {
      expect(buildDecisionsUrl('https://generativelanguage.googleapis.com/v1beta')).toBe(
        'https://generativelanguage.googleapis.com/v1beta/decisions',
      );
    });

    it('does not double-append /decisions', () => {
      expect(
        buildDecisionsUrl('https://generativelanguage.googleapis.com/v1beta/decisions'),
      ).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    });

    it('forces /v1beta/decisions for a host-only URL', () => {
      expect(buildDecisionsUrl('https://generativelanguage.googleapis.com')).toBe(
        'https://generativelanguage.googleapis.com/v1beta/decisions',
      );
    });
  });

  describe('buildAutomationDecisionsBody', () => {
    it('uses gemini-decision-1 and includes task JSON', () => {
      const body = buildAutomationDecisionsBody('create a task called Fix login', 'https://app/ws/p/tasks');
      expect(body.model).toBe(GEMINI_DECISION_MODEL);
      expect(JSON.parse(body.input as string)).toEqual({
        task: 'create a task called Fix login',
        current_url: 'https://app/ws/p/tasks',
      });
      expect(body.questions.intent.type).toBe('choice');
      expect(body.questions.is_destructive.type).toBe('noul');
    });
  });

  describe('resolveDecisionsRoute', () => {
    it('returns null when confidence is below threshold', () => {
      expect(
        resolveDecisionsRoute(
          {
            intent: { type: 'choice', choice: 'create', confidence: 0.4 },
          },
          { minConfidence: 0.7 },
        ),
      ).toBeNull();
    });

    it('returns null for other / missing intent', () => {
      expect(
        resolveDecisionsRoute({
          intent: { type: 'choice', choice: 'other', confidence: 0.99 },
        }),
      ).toBeNull();
      expect(resolveDecisionsRoute(undefined)).toBeNull();
    });

    it('maps a confident choice and destructive noul', () => {
      const routed = resolveDecisionsRoute({
        intent: { type: 'choice', choice: 'delete', confidence: 0.91 },
        is_destructive: { type: 'noul', noul: 0.88, confidence: 0.88 },
      });
      expect(routed).toEqual({
        intent: 'delete',
        confidence: 0.91,
        destructive: true,
        source: 'decisions',
      });
    });

    it('does not mark destructive below threshold', () => {
      const routed = resolveDecisionsRoute({
        intent: { type: 'choice', choice: 'update', confidence: 0.8 },
        is_destructive: { type: 'noul', noul: 0.2, confidence: 0.8 },
      });
      expect(routed?.destructive).toBe(false);
    });
  });

  describe('parseAutomationIntent', () => {
    it('accepts known intents and rejects junk', () => {
      expect(parseAutomationIntent('Create')).toBe('create');
      expect(parseAutomationIntent('nope')).toBeNull();
    });
  });
});

describe('automation-prompts intent helpers', () => {
  it('detects create/delete/gantt via keywords', () => {
    expect(detectAutomationIntentByKeywords('Please create a new task for onboarding')).toBe(
      'create',
    );
    expect(detectAutomationIntentByKeywords('delete the task named Foo')).toBe('delete');
    expect(detectAutomationIntentByKeywords('switch to gantt view')).toBe('gantt');
  });

  it('returns empty prompt for other', () => {
    expect(getAutomationPromptByIntent('other')).toBe('');
  });

  it('appends destructive caution when requested', () => {
    const prompt = getAutomationPromptByIntent('delete', { destructive: true });
    expect(prompt).toContain('DESTRUCTIVE ACTION CAUTION');
    expect(prompt).toContain('ERROR HANDLING RULES');
  });

  it('getAutomationPrompt still works as keyword wrapper', () => {
    expect(getAutomationPrompt('filter tasks by high priority')).toContain('TASK FILTERING');
  });
});
