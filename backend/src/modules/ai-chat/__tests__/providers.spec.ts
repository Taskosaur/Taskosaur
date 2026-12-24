import { AiChatService } from '../ai-chat.service';

/** Which request each provider choice produces, and how its reply is read. */
describe('AiChatService providers', () => {
  const service = new AiChatService({} as any, {} as any) as any;
  const build = (apiUrl: string, chosen?: string, apiKey = '') =>
    service.buildProviderRequest({
      provider: service.detectProvider(apiUrl, chosen),
      apiUrl,
      apiKey,
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 10,
      temperature: 0,
    });

  it.each([
    ['http://192.168.1.5:8080', 'http://192.168.1.5:8080/v1/chat/completions'],
    ['http://192.168.1.5:8080/v1', 'http://192.168.1.5:8080/v1/chat/completions'],
    ['http://h/v1/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/openai/v1', 'http://h/openai/v1/chat/completions'],
  ])('sends an OpenAI-compatible %s to %s', (base, url) => {
    expect(build(base, 'openai-compatible').url).toBe(url);
  });

  it('sends a key to a self-hosted server only when there is one', () => {
    for (const chosen of ['openai-compatible', 'ollama', undefined]) {
      expect(build('http://192.168.1.5:8080/v1', chosen).headers.Authorization).toBeUndefined();
      expect(build('http://192.168.1.5:8080/v1', chosen, 'k').headers.Authorization).toBe(
        'Bearer k',
      );
    }
  });

  it('goes by the hostname unless a provider is chosen', () => {
    expect(service.detectProvider('http://10.0.0.2:11434')).toBe('ollama');
    expect(service.detectProvider('https://api.openai.com/v1', 'auto')).toBe('openai');
    expect(service.detectProvider('https://api.openai.com/v1', 'nonsense')).toBe('openai');
    expect(service.detectProvider('https://proxy.example.com', 'anthropic')).toBe('anthropic');
  });

  it('recognizes a model that has only reasoned so far', () => {
    const reply = (message: object, finish_reason = 'stop') => ({
      choices: [{ message, finish_reason }],
    });
    for (const field of ['reasoning', 'reasoning_content', 'thinking']) {
      expect(service.repliedWithReasoningOnly(reply({ content: '', [field]: 'hm' }))).toBe(true);
    }
    expect(service.repliedWithReasoningOnly(reply({ content: '' }, 'length'))).toBe(true);
    expect(service.repliedWithReasoningOnly(reply({ content: '' }))).toBe(false);
  });

  it('skips thinking blocks when reading the answer', () => {
    expect(
      service.parseProviderResponse('anthropic', {
        content: [{ type: 'thinking' }, { type: 'text', text: 'ok' }],
      }),
    ).toBe('ok');
    expect(
      service.parseProviderResponse('google', {
        candidates: [{ content: { parts: [{ text: 'hm', thought: true }, { text: 'ok' }] } }],
      }),
    ).toBe('ok');
  });
});
