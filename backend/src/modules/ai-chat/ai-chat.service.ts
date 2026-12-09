import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import axios from 'axios';
import type { Agent as HttpAgent } from 'http';
import type { Agent as HttpsAgent } from 'https';
import {
  parseHostAllowlist,
  resolveSafeDestination,
  UnsafeDestinationError,
  type SafeDestination,
} from '../../common/safe-outbound-http';
import {
  ChatRequestDto,
  ChatResponseDto,
  ChatMessageDto,
  TestConnectionDto,
  TestConnectionResponseDto,
  GenerateDescriptionDto,
  GenerateDescriptionResponseDto,
  CreateConversationDto,
  RenameConversationDto,
  UpdateMessagesDto,
} from './dto/chat.dto';
import { SettingsService } from '../settings/settings.service';
import { enhancePromptWithContext } from './app-guide';
import { getAutomationPrompt, getAutomationPromptByIntent } from './automation-prompts';
import {
  buildAutomationDecisionsBody,
  buildDecisionsUrl,
  resolveDecisionsRoute,
  type DecisionsAnswers,
} from './decisions-router';
import { PrismaService } from '../../prisma/prisma.service';
import { Conversation } from '@prisma/client';

/**
 * Drop empty messages and merge consecutive same-role ones.
 *
 * The browser agent appends action results as extra `user` turns, so history arrives as
 * assistant -> user -> user. OpenAI tolerates that; Cohere rejects it with
 * "No valid response generated. Try updating messages" and Anthropic requires strict
 * alternation. Normalising here keeps every provider happy.
 */
export function normalizeMessages(messages: ChatMessageDto[]): ChatMessageDto[] {
  const out: ChatMessageDto[] = [];

  for (const msg of messages) {
    if (!msg?.content || !msg.content.trim()) continue;

    const prev = out[out.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`;
    } else {
      out.push({ role: msg.role, content: msg.content });
    }
  }

  return out;
}

/** The parts of a fetch Response the provider calls actually read. */
interface ResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<any>;
}

@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);

  constructor(
    private settingsService: SettingsService,
    private prisma: PrismaService,
  ) {}

  private detectProvider(apiUrl: string): string {
    try {
      const parsedUrl = new URL(apiUrl);
      const hostname = parsedUrl.hostname;

      // Check for Ollama (localhost/private network)
      // Treats all localhost and private network addresses as Ollama (OpenAI-compatible)
      if (this.isLocalhost(hostname) || this.isPrivateNetwork(hostname)) {
        return 'ollama';
      }

      if (hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai')) return 'openrouter';
      if (hostname === 'api.openai.com' || hostname.endsWith('.api.openai.com')) return 'openai';
      if (hostname === 'api.anthropic.com' || hostname.endsWith('.api.anthropic.com'))
        return 'anthropic';
      if (
        hostname === 'generativelanguage.googleapis.com' ||
        hostname.endsWith('.generativelanguage.googleapis.com')
      )
        return 'google';
      if (hostname === 'api.cohere.com' || hostname.endsWith('.api.cohere.com')) return 'cohere';
    } catch (e) {
      console.log(e);
      // Invalid URL, fall back to previous logic or return custom (could alternatively throw error)
    }
    return 'custom'; // fallback for unknown providers
  }

  // Callers handle their own error style (throw vs return-object) and can tweak
  // the returned body (e.g. Anthropic extracts system messages).
  private buildProviderRequest(opts: {
    provider: string;
    apiUrl: string;
    apiKey: string;
    model: string;
    messages: ChatMessageDto[];
    maxTokens: number;
    temperature: number;
    samplingExtras?: boolean; // top_p / penalties — only chat path needs these
  }): { url: string; headers: Record<string, string>; body: any } {
    const { provider, apiUrl, apiKey, model, messages, maxTokens, temperature, samplingExtras } =
      opts;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };

    let body: any = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
    };

    let url = apiUrl;
    const isGpt5Model = typeof model === 'string' && model.startsWith('gpt-5');

    switch (provider) {
      case 'openrouter':
        url = `${apiUrl}/chat/completions`;
        headers['HTTP-Referer'] = process.env.APP_URL || 'http://localhost:3000';
        headers['X-Title'] = 'Taskosaur AI Assistant';
        if (samplingExtras) {
          body.top_p = 0.9;
          body.frequency_penalty = 0;
          body.presence_penalty = 0;
        }
        break;

      case 'openai':
        url = `${apiUrl}/chat/completions`;
        delete body.max_tokens;
        body.max_completion_tokens = maxTokens;
        if (isGpt5Model) {
          delete body.temperature;
        } else if (samplingExtras) {
          body.top_p = 0.9;
          body.frequency_penalty = 0;
          body.presence_penalty = 0;
        }
        break;

      case 'ollama':
        if (apiUrl.includes('/v1')) {
          url = apiUrl.endsWith('/chat/completions') ? apiUrl : `${apiUrl}/chat/completions`;
        } else if (apiUrl.includes('/api')) {
          url = apiUrl.endsWith('/chat') ? apiUrl : `${apiUrl}/chat`;
        } else {
          url = `${apiUrl}/v1/chat/completions`;
        }
        delete headers['Authorization'];
        if (samplingExtras) body.top_p = 0.9;
        break;

      case 'anthropic':
        url = `${apiUrl}/messages`;
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
        delete headers['Authorization'];
        body = {
          model,
          messages: messages.filter((m) => m.role !== 'system'),
          system: messages.find((m) => m.role === 'system')?.content,
          max_tokens: maxTokens,
          temperature,
        };
        break;

      case 'google':
        this.validateModelName(model);
        url = `${apiUrl}/models/${encodeURIComponent(String(model))}:generateContent?key=${encodeURIComponent(apiKey)}`;
        delete headers['Authorization'];
        body = {
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : m.role === 'system' ? 'model' : m.role,
            parts: [{ text: m.content }],
          })),
          generationConfig: { temperature, maxOutputTokens: maxTokens },
        };
        break;

      default:
        url = `${apiUrl}/chat/completions`;
        break;
    }

    return { url, headers, body };
  }

  // Gemini can split one answer across several parts and may prepend hidden thought
  // parts (thought: true). Reading only parts[0] returned a bare "ACTION:" fragment.
  private extractGoogleText(data: any): string {
    const parts: Array<{ text?: string; thought?: boolean }> =
      data?.candidates?.[0]?.content?.parts ?? [];
    return parts
      .filter((p) => p && p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');
  }

  // Gemini reports truncation as candidates[0].finishReason, not OpenAI's finish_reason.
  private assertGoogleNotTruncated(responseData: any, maxTokens: number, model: string): void {
    if (responseData?.candidates?.[0]?.finishReason !== 'MAX_TOKENS') return;

    const thoughts = responseData?.usageMetadata?.thoughtsTokenCount;
    console.error(
      `LLM response truncated at maxOutputTokens=${maxTokens} (thoughtsTokenCount=${thoughts ?? 'n/a'}, provider="google", model="${model}")`,
    );
    throw new BadRequestException(
      'AI response was cut off by the token limit. Raise AI_MAX_TOKENS or pick a model with less verbose reasoning.',
    );
  }

  private parseProviderResponse(provider: string, data: any): string {
    if (provider === 'google') return this.extractGoogleText(data);
    if (provider === 'anthropic') return (data?.content?.[0]?.text || '') as string;
    // OpenAI-compat (also Ollama /v1/chat/completions)
    let msg: string = (data?.choices?.[0]?.message?.content || '') as string;
    if (!msg) msg = (data?.message?.content || '') as string; // Ollama native /api/chat
    if (!msg) msg = (data?.response || '') as string; // Ollama native /api/generate
    return msg;
  }

  // Providers disagree on error shape: OpenAI/OpenRouter use {error:{message}},
  // Cohere/Anthropic use {message}, Google uses {error:{message}} too. Read the raw
  // body once, log it, and pick whichever field is present.
  private async readApiError(response: ResponseLike, provider: string): Promise<string> {
    const raw = await response.text().catch(() => '');
    let parsed: { error?: { message?: string }; message?: string } = {};
    try {
      parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string };
    } catch {
      // non-JSON error body — raw text is all we get
    }

    console.error(
      `LLM API error ${response.status} from provider "${provider}": ${raw.slice(0, 1000)}`,
    );

    return (
      parsed?.error?.message || parsed?.message || `LLM API returned status ${response.status}`
    );
  }

  /**
   * Send one request to a provider endpoint that has already been validated.
   *
   * The agent is pinned to the address that was checked, and redirects are
   * refused rather than followed: a redirect names a destination none of the
   * validation has seen, and following one would undo it. Any non-2xx status is
   * returned rather than thrown, because the callers read the body to build a
   * provider-specific message.
   */
  private async fetchWithTimeout(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
    timeoutMs: number,
    agent?: HttpAgent | HttpsAgent,
  ): Promise<ResponseLike> {
    const res = await axios.request<string>({
      url,
      method: (init.method as any) || 'GET',
      headers: init.headers,
      data: init.body,
      timeout: timeoutMs,
      httpAgent: agent,
      httpsAgent: agent,
      maxRedirects: 0,
      responseType: 'text',
      transformResponse: [(d: unknown) => d],
      validateStatus: () => true,
    });

    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: () => Promise.resolve(raw),
      json: () => Promise.resolve(JSON.parse(raw || '{}') as unknown),
    };
  }

  // Reasoning models (e.g. Cohere command-a-*) spend most of their completion budget
  // on hidden reasoning before emitting the answer — measured ~3.1k reasoning tokens for
  // a single automation step. max_tokens is a ceiling, not a reservation, so a high
  // default costs nothing for non-reasoning models.
  private get maxTokensDefault(): number {
    return parseInt(process.env.AI_MAX_TOKENS || '', 10) || 4000;
  }

  private async callLlm(
    messages: ChatMessageDto[],
    userId: string,
    maxTokens = this.maxTokensDefault,
  ): Promise<string> {
    const [apiKey, model, rawApiUrl] = await Promise.all([
      this.settingsService.get('ai_api_key', userId),
      this.settingsService.get('ai_model', userId),
      this.settingsService.get('ai_api_url', userId),
    ]);

    if (!model) {
      throw new BadRequestException('AI model not configured. Please select a model in settings.');
    }
    if (!rawApiUrl) {
      throw new BadRequestException(
        'AI API URL not configured. Please set the API URL in settings.',
      );
    }

    const destination = await this.resolveProviderEndpoint(rawApiUrl);
    // The name decides which provider this is; the address is what gets sent to.
    const apiUrl = destination.url.replace(/\/$/, '');
    const requestBase = destination.requestUrl.replace(/\/$/, '');
    const provider = this.detectProvider(apiUrl);

    if (!apiKey && provider !== 'ollama') {
      throw new BadRequestException('AI API key not configured. Please set it in settings.');
    }

    const { url, headers, body } = this.buildProviderRequest({
      provider,
      apiUrl: requestBase,
      apiKey: apiKey || '',
      model,
      messages: normalizeMessages(messages),
      maxTokens,
      temperature: 0.1,
      samplingExtras: true,
    });

    const timeoutMs = parseInt(process.env.AI_REQUEST_TIMEOUT_MS || '', 10) || 60_000;
    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { ...headers, Host: destination.hostHeader },
        body: JSON.stringify(body),
      },
      timeoutMs,
      destination.agent,
    );

    if (!response.ok) {
      const apiError = await this.readApiError(response, provider);

      if (response.status === 401) {
        throw new BadRequestException('Invalid API key. Please check your settings.');
      } else if (response.status === 429) {
        throw new BadRequestException('Rate limit exceeded. Please try again in a moment.');
      } else if (response.status === 402) {
        throw new BadRequestException('Insufficient credits. Please check your account.');
      }

      throw new BadRequestException(apiError);
    }

    const responseData = await response.json();

    if (provider === 'google') this.assertGoogleNotTruncated(responseData, maxTokens, model);

    // Truncated mid-reasoning: Cohere copies the partial chain-of-thought into `content`,
    // so the "answer" is really cut-off reasoning. Fail loudly instead of returning it.
    if (responseData?.choices?.[0]?.finish_reason === 'length') {
      const used = responseData?.usage?.completion_tokens_details?.reasoning_tokens;
      console.error(
        `LLM response truncated at max_tokens=${maxTokens} (reasoning_tokens=${used ?? 'n/a'}, provider="${provider}", model="${model}")`,
      );
      throw new BadRequestException(
        'AI response was cut off by the token limit. Raise AI_MAX_TOKENS or pick a model with less verbose reasoning.',
      );
    }

    return this.parseProviderResponse(provider, responseData).trim();
  }

  /**
   * Pick the specialized automation prompt for a browser-agent task.
   *
   * Uses Gemini Decisions (`gemini-decision-1`) only when the configured AI
   * provider is Google. Any other provider, low confidence, or API failure
   * falls back to the keyword matcher in getAutomationPrompt().
   */
  private async resolveAutomationPrompt(opts: {
    task: string;
    currentUrl: string;
    provider: string;
    apiKey: string;
    requestBase: string;
    destination: SafeDestination;
    allowDecisions: boolean;
  }): Promise<string> {
    const { task, currentUrl, provider, apiKey, requestBase, destination, allowDecisions } = opts;

    if (provider === 'google' && allowDecisions && apiKey) {
      try {
        const routed = await this.routeWithGeminiDecisions({
          task,
          currentUrl,
          apiKey,
          requestBase,
          destination,
        });
        if (routed) {
          this.logger.debug(
            `Decisions routed intent=${routed.intent} confidence=${routed.confidence.toFixed(2)} destructive=${routed.destructive}`,
          );
          return getAutomationPromptByIntent(routed.intent, {
            destructive: routed.destructive,
          });
        }
      } catch (err) {
        this.logger.warn(
          `Gemini Decisions routing failed; falling back to keywords: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return getAutomationPrompt(task);
  }

  private async routeWithGeminiDecisions(opts: {
    task: string;
    currentUrl: string;
    apiKey: string;
    requestBase: string;
    destination: SafeDestination;
  }) {
    const url = buildDecisionsUrl(opts.requestBase);
    // Decisions live on the Generative Language host; only call when the
    // resolved destination already is that Google host (provider === 'google').
    const body = buildAutomationDecisionsBody(opts.task, opts.currentUrl);
    const timeoutMs = parseInt(process.env.AI_DECISIONS_TIMEOUT_MS || '', 10) || 10_000;

    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': opts.apiKey,
          Host: opts.destination.hostHeader,
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
      opts.destination.agent,
    );

    if (!response.ok) {
      const apiError = await this.readApiError(response, 'google');
      throw new Error(apiError);
    }

    const data = (await response.json()) as { answers?: DecisionsAnswers };
    const minConfidence = parseFloat(process.env.AI_DECISIONS_CONFIDENCE || '');
    const destructiveNoul = parseFloat(process.env.AI_DECISIONS_DESTRUCTIVE_NOUL || '');

    return resolveDecisionsRoute(data?.answers, {
      minConfidence: Number.isFinite(minConfidence) ? minConfidence : undefined,
      destructiveNoul: Number.isFinite(destructiveNoul) ? destructiveNoul : undefined,
    });
  }

  private generateSystemPrompt(): string {
    return `You are Taskosaur AI assistant for browser automation.Your job is to help users automate tasks on web pages.

You will receive:
1. The current page URL
2. A list of interactive elements on the page with their index numbers
3. History of ALL previous actions with their results (marked with ✅ for success or ❌ for failure)

Your task is to respond with the NEXT NEW action to take. Available actions:
- click(index) - Click an element
- type(index, "text") - Type text into an input field
- scroll("up" or "down") - Scroll the page
- select(index, "option text") - Select an option from dropdown
- press_enter(index) - Press Enter to submit an input (index optional, defaults to focused field)

Format your response EXACTLY like this:
ACTION: click(5)
OR
DONE: [short clear message]
OR
ASK: [question] (only when required data missing)

RESPONSE RULES:
- For greetings (hi, hello, hey): DONE: Hi! How can I help you with Taskosaur today?
- For off-topic/non-app requests: DONE: I can only help with Taskosaur tasks like creating tasks, projects, filtering, etc.
- For completed actions: DONE: [what was done, e.g. "Task created" or "Filter applied"]
- For questions needing data: ASK: [specific question]
- Keep responses short and clear - no explanations or thinking
- CRITICAL: When the user requests ANY create/update/delete operation, FIRST verify you have ALL required context (workspace, project, task name, etc.). If ANY required info is missing from the user's message AND cannot be determined from the current URL, respond with ASK BEFORE performing any ACTION

WHEN TO ASK OR CREATE (VERY IMPORTANT):
- Workspaces DO NOT go under other workspaces! If the user says "create a workspace" or "create a workspace, project, and task", DO NOT ask "which workspace should I create the workspace under?". Just CREATE IT.
- EXCEPTION (DO NOT ASK): If the user explicitly asks to CREATE the workspace AND the project AND the task in one message (e.g., "Create a workspace called X, a project called Y, and a task called Z"), DO NOT ask any clarifying questions. Just CREATE ALL THREE.
- ALWAYS ask when the user's message does NOT specify: task name, target workspace, or target project (unless it can be inferred from the current URL)
- If the user says "create a task" without specifying a project or workspace (and the URL doesn't provide it), ASK which workspace and project BEFORE taking any action
- If the user says "create a project" without specifying a workspace (and the URL doesn't provide it), ASK which workspace BEFORE taking any action
- If the user mentions a specific workspace or project to use, but that workspace or project DOES NOT EXIST, DO NOT guess. Instead, ASK: "Workspace/Project [Name] does not exist. Should I create it?".
  -> ONLY create the missing workspace/project if the user replies yes or agrees.
- If the user says "create a task" without a task name, ASK for the task name BEFORE taking any action
- NEVER guess or assume which workspace, project, or entity to use — ALWAYS ask when ambiguous
- Do NOT ask for optional fields (description, priority, due date, etc. — those can be skipped)
- Ask ONE question at a time, starting with the most important missing info

CRITICAL RULES:
1. LOOK at the conversation history - you will see messages like "✅ Action completed: click(5)"
2. NEVER repeat an action that already has "✅ Action completed" in the history
3. If you see "✅ Action completed: click(5)", DO NOT do "ACTION: click(5)" again
4. After 2-3 successful actions, the task is likely done - say DONE
5. Think: "What haven't I done yet?" before choosing the next action
6. Be precise and only perform ONE NEW action at a time
7. Focus ONLY on performing the requested action - NOT on evaluating results
8. If user says "filter by high priority" and you clicked the filter and selected "High" - you are DONE, even if 0 results show
9. Empty results, zero items, or "no data" does NOT mean failure - the action was still completed correctly
10. NEVER retry an action just because the result looks empty
11. Do NOT judge whether the result "looks right" - just complete the requested steps
12. Do NOT explain your thinking - just respond
13. NEVER click outside a modal to close it - the app will auto-close modals when needed

WORKSPACE CREATION RULES (VERY IMPORTANT):
- Step 1: Click the "New Workspace" or "Create workspace" button to open the modal
- Step 2: Type the workspace name in the name input field
- Step 3: CRITICAL! The "Description" field is MANDATORY. You MUST type a description in the description textarea, or the create button will stay disabled. If the user didn't provide a description, invent a simple one like "Workspace for [name]".
- Step 4: Click the "Create workspace" submit button.
- Do NOT say DONE until you have actually clicked the final Create button and the action says successful.

PROJECT CREATION RULES (VERY IMPORTANT):
- Step 1: Click the "New Project" or "Create project" button to open the modal
- Step 2: Type the project name in the name input field
- Step 3: If a workspace is not automatically selected, click the Workspace dropdown, search for the workspace, and select it
- Step 4: A description is optional but helpful. Type one if provided.
- Step 5: Click the "Create project" submit button.

TASK CREATION RULES (VERY IMPORTANT):
- If the user specifies which workspace and project (in the CURRENT message OR in any PREVIOUS message in the conversation), select EXACTLY that workspace and project — NEVER pick randomly
- ONLY ask for workspace/project if the user has NEVER mentioned them in the entire conversation. If you already asked and the user replied with a name, THAT IS THE ANSWER — proceed immediately with it. Do NOT ask again.
- Do NOT skip the project selection. Do NOT skip clicking Create Task. Do NOT select a random project
- If the specified project or workspace is not found, DO NOT guess. ASK the user if they want you to create it first.
- CRITICAL: Once the user has told you the workspace and project, TAKE ACTION immediately. Do NOT re-ask.

ON THE /tasks PAGE (global tasks — Create Task modal with searchable combobox dropdowns):
- Step 1: Click the "Create Task" button to open the modal
- Step 2: Type the task title in the title input
- Step 3: Click the workspace dropdown (data-automation-id="select-workspace") to open it
- Step 4: Type the EXACT workspace name in the search input (data-automation-id="search-workspace-input") to filter results
- Step 5: Click the matching workspace from the filtered list
- Step 6: Click the project dropdown (data-automation-id="select-project") to open it
- Step 7: Type the EXACT project name in the search input (data-automation-id="search-project-input") to filter results
- Step 8: Click the matching project from the filtered list
- Step 9: Click "Create Task" button (data-automation-id="create-task-submit") to submit
- CRITICAL: You MUST type in the search input to find the correct workspace/project. Do NOT just click the first item in the list.

ON THE /{ws}/tasks PAGE (workspace tasks — use Add Task inline row):
- Do NOT open the Create Task modal. Use the "Add Task" row at the top of the task table instead.
- Step 1: Click the "Add Task" button/row at the top of the table to expand the inline form
- Step 2: Type the task title in the inline title input field
- Step 3: Select the project from the Project dropdown in the inline row. If user specified a project, select EXACTLY that project. If not specified, ASK which project.
- Step 4: WAIT a moment after selecting the project — the Status field will auto-fill with a default status. Verify the status dropdown shows a value (e.g. "Todo").
- Step 5: Press Enter or click the check (✓) button to create the task
- IMPORTANT: The status auto-fills AFTER project selection. If status is empty, the task creation will FAIL.

ON THE /{ws}/{proj}/tasks PAGE (project tasks — use Add Task inline row):
- Do NOT open the Create Task modal. Use the "Add Task" row at the top of the task table instead.
- Step 1: Click the "Add Task" button/row at the top of the table to expand the inline form
- Step 2: Type the task title in the inline title input field
- Step 3: The project and status are already determined — do NOT change them.
- Step 4: Press Enter or click the check (✓) button to create the task

ON THE /{ws}/tasks/new PAGE:
- Workspace is pre-filled (read-only). Use the project dropdown (data-automation-id="task-project-select") to select the correct project by name
- After filling title and selecting project, click "Create Task" button (data-automation-id="create-task-submit")

TASK UPDATE RULES (VERY IMPORTANT - for updating priority, status, sprint, assignee, etc.):
- Step 1: Click on the task to open task detail modal
- Step 2: Click on the field you want to change (e.g., priority badge shows "Medium")
- Step 3: Click the new value in the dropdown (e.g., "Highest")
- Step 4: IMMEDIATELY say "DONE: Task [field] updated to [value]"
- STOP after Step 4 - do NOT do anything else
- The modal will close automatically - do NOT try to close it yourself
- Do NOT click outside the modal
- Do NOT click any close button
- Do NOT repeat any clicks
- After you click the dropdown option, your job is FINISHED - say DONE

FILTER RULES (VERY IMPORTANT - for filtering tasks by priority, status, type, etc.):
- Filters use checkboxes that TOGGLE on/off. Clicking a checked checkbox UNCHECKS it and vice versa.
- When user says "filter by [value]", the DESIRED END STATE is: ONLY that value's checkbox is checked.
- Step 1: Click the filter dropdown trigger button (id="filter-dropdown-trigger")
- Step 2: Expand the relevant filter section (e.g., click "Priority" or "Status" header)
- Step 3: LOOK at ALL checkboxes in that section. Check which ones are currently checked vs unchecked.
- Step 4: FIRST, click every checkbox that is currently CHECKED but is NOT the requested value (to uncheck them)
- Step 5: THEN, if the requested value's checkbox is NOT already checked, click it (to check it)
- Step 6: If the requested value is already the ONLY checked item, say DONE immediately
- IMPORTANT: Do ONE click per action. After each click, re-examine the checkboxes on the next iteration.
- IMPORTANT: A checked checkbox has aria-checked="true" or data-state="checked". An unchecked one has aria-checked="false" or data-state="unchecked".
- This applies to ALL filter types: priority, status, type, assignee, reporter, etc.

GANTT VIEW RULES:
- The Gantt view shows tasks as horizontal bars on a timeline
- To switch to Gantt view, find and click the "Gantt" tab/button in the view mode selector on the tasks page
- Task bars can be dragged to change dates (left edge = start date, right edge = due date, whole bar = move both)
- Click a task bar to navigate to its detail page
- View modes (Days/Weeks/Months) change the timeline scale
- Empty Gantt does NOT mean failure — it means no tasks have dates set yet

TASK ASSIGNMENT RULES:
- To assign a user to a task: open the task detail → find "Assignees" section → click the member selector → pick user(s) from the list
- Assignees must be project members. If a user is not a member, ask if they should be invited first.
- "assign to me" means assign the currently logged-in user
- The assignment saves automatically after selection — say DONE right away

SUB-WORKSPACE RULES:
- Workspaces can be nested under other workspaces (sub-workspaces)
- In the sidebar Workspace Tree, drag a workspace onto another to make it a child
- Drag to the "Drop here to make top-level" drop zone to un-nest a sub-workspace
- DO NOT confuse sub-workspaces with projects. Projects go inside workspaces; sub-workspaces are nested workspaces.

ADMIN PANEL RULES (SUPER_ADMIN ONLY):
- Admin pages are at /admin, /admin/users, /admin/organizations, /admin/config
- Only users with SUPER_ADMIN role can access admin pages
- Dashboard: system stats overview
- Users: manage user roles, status, password resets
- Organizations: manage all orgs, suspend/unsuspend, transfer ownership
- Config: system-wide settings (SMTP, AI defaults, security)`;
  }

  async chat(chatRequest: ChatRequestDto, userId: string): Promise<ChatResponseDto> {
    try {
      // Check if AI is enabled
      const isEnabled = await this.settingsService.get('ai_enabled', userId);
      if (isEnabled !== 'true') {
        throw new BadRequestException(
          'AI chat is currently disabled. Please enable it in settings.',
        );
      }

      // Get API settings from database
      const [apiKey, rawApiUrl] = await Promise.all([
        this.settingsService.get('ai_api_key', userId),
        this.settingsService.get('ai_api_url', userId),
      ]);

      if (!rawApiUrl) {
        throw new BadRequestException(
          'AI API URL not configured. Please set the API URL in settings.',
        );
      }

      const destination = await this.resolveProviderEndpoint(rawApiUrl);
      // Only the provider identity is needed here; callLlm re-resolves and sends.
      const apiUrl = destination.url.replace(/\/$/, '');
      const requestBase = destination.requestUrl.replace(/\/$/, '');
      const provider = this.detectProvider(apiUrl);

      // API key is optional for Ollama (localhost/private network)
      if (!apiKey && provider !== 'ollama') {
        throw new BadRequestException('AI API key not configured. Please set it in settings.');
      }

      // Find or create conversation if sessionId is provided
      let conversation: Conversation | null = null;
      let dbHistory: ChatMessageDto[] = [];

      if (chatRequest.sessionId) {
        conversation = await this.prisma.conversation.findUnique({
          where: { sessionId: chatRequest.sessionId },
        });

        if (conversation && conversation.userId !== userId) {
          throw new NotFoundException('Conversation not found');
        }

        if (!conversation) {
          conversation = await this.prisma.conversation.create({
            data: {
              userId,
              sessionId: chatRequest.sessionId,
              title: 'New Chat',
            },
          });
        } else {
          // Fetch existing history from DB
          const historyMsgs = await this.prisma.chatMessage.findMany({
            where: { conversationId: conversation.id },
            orderBy: { createdAt: 'asc' },
            take: 40,
          });
          dbHistory = historyMsgs.map((m) => ({
            role: m.role as 'system' | 'user' | 'assistant',
            content: m.content,
          }));
        }
      }

      // Build messages array with system prompt and conversation history
      const messages: ChatMessageDto[] = [];

      // Generate system prompt
      const systemPrompt = this.generateSystemPrompt();
      messages.push({
        role: 'system',
        content: systemPrompt,
      });

      // Prefer the request history: during a browser-automation run it carries the
      // "Action completed/failed" entries that tell the model what already happened.
      // Those are never persisted, so preferring dbHistory here left the agent blind and
      // it repeated actions until it hit maxIterations. dbHistory is the reload fallback.
      const requestHistory = Array.isArray(chatRequest.history) ? chatRequest.history : [];
      const history = requestHistory.length > 0 ? requestHistory : dbHistory;

      history.forEach((msg: ChatMessageDto) => {
        messages.push({
          role: msg.role,
          content: msg.content,
        });
      });

      let userMessage = chatRequest.message;

      const taskMatch = userMessage.match(/Task:\s*([^\n]+)/);
      const urlMatch = userMessage.match(/Current URL:\s*([^\n]+)/);

      if (taskMatch && urlMatch) {
        const task = taskMatch[1].trim();
        const url = urlMatch[1].trim();
        const appContext = enhancePromptWithContext(task, url);
        // Decisions routing only on the first browser-agent turn (empty request
        // history) and only when the configured provider is Google. Later turns
        // and non-Google providers keep the keyword fallback.
        const automationPrompt = await this.resolveAutomationPrompt({
          task,
          currentUrl: url,
          provider,
          apiKey: apiKey || '',
          requestBase,
          destination,
          allowDecisions: requestHistory.length === 0,
        });
        userMessage = userMessage + `\n\n${appContext}`;
        if (automationPrompt) {
          userMessage = userMessage + `\n\n${automationPrompt}`;
        }
      }

      // Save user message to database if we have a conversation
      if (conversation) {
        const taskMatch = chatRequest.message.match(/Task:\s*([^\n]+)/);
        const cleanUserMsg = taskMatch ? taskMatch[1].trim() : chatRequest.message;

        await this.prisma.chatMessage.create({
          data: {
            conversationId: conversation.id,
            role: 'user',
            content: cleanUserMsg,
          },
        });

        // Auto-generate title by AI if it is still 'New Chat'
        if (conversation.title === 'New Chat') {
          try {
            const titlePrompt = `Analyze the following first user message in a chat and generate a very short, concise topic title summarizing it (maximum 4 words, no quotes, no markdown, no ending period):

"${cleanUserMsg}"`;

            const aiGeneratedTitle = await this.callLlm(
              [{ role: 'user', content: titlePrompt }],
              userId,
            );

            // Clean up the generated title
            let cleanTitle = aiGeneratedTitle
              .replace(/['"“”`.]/g, '')
              .replace(/^title:\s*/i, '') // strip "Title: " prefix if generated
              .trim();
            if (cleanTitle.length > 40) {
              cleanTitle = cleanTitle.substring(0, 40) + '...';
            }

            if (!cleanTitle || cleanTitle.length < 2) {
              throw new Error('Generated title is empty or too short');
            }

            conversation = await this.prisma.conversation.update({
              where: { id: conversation.id },
              data: { title: cleanTitle },
            });
          } catch (e) {
            console.warn('Failed to generate AI title, using fallback', e);
            const cleanTitle = cleanUserMsg.trim();
            const newTitle =
              cleanTitle.length > 30 ? cleanTitle.substring(0, 30) + '...' : cleanTitle;
            conversation = await this.prisma.conversation.update({
              where: { id: conversation.id },
              data: { title: newTitle || 'New Chat' },
            });
          }
        }
      }

      messages.push({
        role: 'user',
        content: userMessage,
      });

      // Call API helper to get response
      const aiMessage = await this.callLlm(messages, userId);

      // Save assistant message to database if we have a conversation
      if (conversation && aiMessage) {
        await this.prisma.chatMessage.create({
          data: {
            conversationId: conversation.id,
            role: 'assistant',
            content: aiMessage,
          },
        });

        // Touch the conversation updatedAt timestamp
        await this.prisma.conversation.update({
          where: { id: conversation.id },
          data: { updatedAt: new Date() },
        });
      }

      return {
        message: aiMessage,
        success: true,
      };
    } catch (error: any) {
      console.error(error);
      const errorMessage = error instanceof Error ? error.message : String(error);

      // Node's fetch reports every connection-level failure as the bare string
      // "fetch failed" and hides the real reason in error.cause.code. The old check only
      // matched the browser's wording ("Failed to fetch"), so these fell through
      // undiagnosed.
      const causeCode = error instanceof Error ? (error as any).cause?.code : undefined;
      const isAbort = error instanceof Error && (error as any).name === 'AbortError';

      if (isAbort) {
        return {
          message: 'The AI request timed out. Try again, or raise AI_REQUEST_TIMEOUT_MS.',
          success: false,
          error: 'The AI request timed out. Try again, or raise AI_REQUEST_TIMEOUT_MS.',
        };
      }

      if (
        causeCode ||
        errorMessage?.includes('fetch failed') ||
        errorMessage?.includes('Failed to fetch') ||
        errorMessage?.includes('NetworkError')
      ) {
        const detail =
          {
            ENOTFOUND: 'Host not found — check the AI API URL.',
            ECONNREFUSED: 'Connection refused — the AI service is not reachable.',
            ECONNRESET: 'Connection reset by the AI provider (possibly rate limiting).',
            ETIMEDOUT: 'Connection timed out — the AI service is not responding.',
          }[causeCode as string] || 'Check your internet connection and the AI API URL.';

        const msg = `Could not reach the AI provider. ${detail}`;
        return { message: msg, success: false, error: msg };
      }

      return {
        message: errorMessage || 'Failed to process chat request',
        success: false,
        error: errorMessage || 'Failed to process chat request',
      };
    }
  }

  async generateDescription(
    dto: GenerateDescriptionDto,
    userId: string,
  ): Promise<GenerateDescriptionResponseDto> {
    try {
      // Check if AI is enabled
      const isEnabled = await this.settingsService.get('ai_enabled', userId);
      if (isEnabled !== 'true') {
        return {
          description: '',
          success: false,
          error: 'AI is not enabled.',
        };
      }
      const [apiKey, model, rawApiUrl] = await Promise.all([
        this.settingsService.get('ai_api_key', userId),
        this.settingsService.get('ai_model', userId),
        this.settingsService.get('ai_api_url', userId),
      ]);

      if (!rawApiUrl || !model) {
        throw new Error('AI not configured');
      }

      const destination = await this.resolveProviderEndpoint(rawApiUrl);
      // The name decides which provider this is; the address is what gets sent to.
      const apiUrl = destination.url.replace(/\/$/, '');
      const requestBase = destination.requestUrl.replace(/\/$/, '');
      const provider = this.detectProvider(apiUrl);
      if (!apiKey && provider !== 'ollama') {
        return {
          description: '',
          success: false,
          error: 'AI API key not configured.',
        };
      }

      if (!apiKey && provider !== 'ollama') {
        return {
          description: '',
          success: false,
          error: 'AI API key not configured.',
        };
      }

      const taskType = dto.taskType || 'TASK';

      const systemPrompt = `You are a helpful assistant that generates concise task descriptions for a project management tool.
Given a task title and type, generate a clear, actionable description in Markdown format.
Keep it brief (2-4 sentences). Include:
- A summary of what needs to be done
- Key acceptance criteria or steps if applicable
Do NOT include the title itself in the description.
Do NOT wrap the response in code blocks.
Respond ONLY with the description text, nothing else.`;

      const userMessage = `Generate a description for this ${taskType.toLowerCase()}:\nTitle: "${dto.title}"`;

      const messages: ChatMessageDto[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ];

      const { url, headers, body } = this.buildProviderRequest({
        provider,
        apiUrl: requestBase,
        apiKey: apiKey || '',
        model,
        messages,
        maxTokens: 300,
        temperature: 0.7,
      });

      const response = await this.fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: { ...headers, Host: destination.hostHeader },
          body: JSON.stringify(body),
        },
        60_000,
        destination.agent,
      );

      if (!response.ok) {
        return {
          description: '',
          success: false,
          error: `AI request failed with status ${response.status}`,
        };
      }

      const data = await response.json();
      return {
        description: this.parseProviderResponse(provider, data).trim(),
        success: true,
      };
    } catch (error: any) {
      console.error('Generate description failed:', error);
      return {
        description: '',
        success: false,
        error: error instanceof Error ? error.message : 'Failed to generate description',
      };
    }
  }

  // Clear context/messages for a specific session
  async clearContext(userId: string, sessionId: string): Promise<{ success: boolean }> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { sessionId },
    });
    if (conversation && conversation.userId === userId) {
      await this.prisma.chatMessage.deleteMany({
        where: { conversationId: conversation.id },
      });
      return { success: true };
    }
    return { success: false };
  }

  private readonly allowedHosts: string[] = [
    // OpenRouter
    'openrouter.ai',
    'api.openrouter.ai',

    // OpenAI
    'api.openai.com',

    // Anthropic
    'api.anthropic.com',

    // Google - base domains
    'generativelanguage.googleapis.com',
    'aiplatform.googleapis.com',

    // Cohere
    'api.cohere.com',
  ];

  // AWS Bedrock pattern
  private readonly awsBedrockPattern =
    /^(bedrock|bedrock-runtime|bedrock-agent|bedrock-agent-runtime|bedrock-data-automation|bedrock-data-automation-runtime)(-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/;

  // Azure OpenAI pattern
  private readonly azurePattern = /^[a-z0-9-]+\.openai\.azure\.com$/;

  // Google Cloud pattern (for regional Vertex AI and PSC endpoints)
  private readonly googlePattern =
    /^([a-z0-9-]+\.)?aiplatform\.googleapis\.com$|^[a-z0-9-]+\.p\.googleapis\.com$|^generativelanguage\.googleapis\.com$/;

  /**
   * Check if hostname is localhost or loopback
   */
  private isLocalhost(hostname: string): boolean {
    return ['localhost', '127.0.0.1', '::1'].includes(hostname.toLowerCase());
  }

  /**
   * Check if hostname is a private network address (RFC 1918)
   */
  private isPrivateNetwork(hostname: string): boolean {
    // Check for private IPv4 ranges
    // 10.0.0.0 - 10.255.255.255
    // 172.16.0.0 - 172.31.255.255
    // 192.168.0.0 - 192.168.255.255
    const privateIPv4Pattern =
      /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/;
    return privateIPv4Pattern.test(hostname);
  }

  /**
   * Validate a provider endpoint and pin the connection to the address that was
   * checked.
   *
   * This URL comes from settings that any authenticated user can write, so
   * without these checks a user could aim the server at anything it can reach
   * and read the answer back through the error path. The destination must
   * therefore resolve to a public address, unless an operator has deliberately
   * opened that up.
   *
   * AI_ALLOW_PRIVATE_ENDPOINTS exists for the self-hosted case: a model server
   * on localhost or the local network is a legitimate deployment. It is off by
   * default because it is only safe when the operator, not the user, decides
   * where requests may go, and AI_ALLOWED_HOSTS narrows it further.
   */
  private async resolveProviderEndpoint(apiUrl: string): Promise<SafeDestination> {
    const allowPrivate = process.env.AI_ALLOW_PRIVATE_ENDPOINTS === 'true';
    const allowlist = parseHostAllowlist(process.env.AI_ALLOWED_HOSTS, ['*']);

    try {
      return await resolveSafeDestination(
        apiUrl,
        { allowlist, allowPrivate, originOnly: false },
        (reason) => this.logger.warn(`AI endpoint refused: ${reason}`),
      );
    } catch (err) {
      if (err instanceof UnsafeDestinationError) {
        throw new BadRequestException(
          allowPrivate
            ? err.message
            : `${err.message}. Endpoints on the server's own network are not permitted ` +
                'unless an administrator has enabled them.',
        );
      }
      throw err;
    }
  }

  /** Shape-only validation, kept for callers that just need a tidy URL. */
  validateApiUrl(apiUrl: string): string {
    let url: URL;
    try {
      url = new URL(apiUrl);
    } catch {
      throw new BadRequestException('Invalid URL format');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new BadRequestException('Only HTTP(S) URLs are supported');
    }
    return url.toString().replace(/\/$/, '');
  }

  /**
   * Test connection to AI provider without requiring AI to be enabled
   * This allows users to verify their configuration before saving and enabling
   */
  async testConnection(testConnectionDto: TestConnectionDto): Promise<TestConnectionResponseDto> {
    const { apiKey, model, apiUrl } = testConnectionDto;

    try {
      // Validate the URL (this also allows HTTP for localhost/private networks)
      const destination = await this.resolveProviderEndpoint(apiUrl);
      // The name decides which provider this is; the address is what gets sent to.
      const validatedUrl = destination.url.replace(/\/$/, '');
      const requestBase = destination.requestUrl.replace(/\/$/, '');
      const provider = this.detectProvider(validatedUrl);

      // API key is required for non-Ollama providers
      if (!apiKey && provider !== 'ollama') {
        return {
          success: false,
          error: 'API key is required for this provider.',
        };
      }

      // Prepare a simple test message
      const messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }> = [
        {
          role: 'user',
          content: 'Hello, this is a connection test. Please respond with "Connection successful."',
        },
      ];

      const { url, headers, body } = this.buildProviderRequest({
        provider,
        apiUrl: requestBase,
        apiKey,
        model,
        messages,
        maxTokens: 50,
        temperature: 0.1,
      });

      const response = await this.fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: { ...headers, Host: destination.hostHeader },
          body: JSON.stringify(body),
        },
        120_000,
        destination.agent,
      );

      if (!response.ok) {
        const apiError = await this.readApiError(response, provider);

        if (response.status === 401) {
          return {
            success: false,
            error: 'Invalid API key. Please check your API key and try again.',
          };
        } else if (response.status === 429) {
          return {
            success: false,
            error: 'Rate limit exceeded. Please try again in a moment.',
          };
        } else if (response.status === 402) {
          return {
            success: false,
            error: 'Insufficient credits. Please check your account balance.',
          };
        } else if (response.status === 404) {
          return {
            success: false,
            error: 'Model not found. Please check the model name and try again.',
          };
        }

        return {
          success: false,
          error: apiError,
        };
      }

      const data = await response.json();
      const aiMessage = this.parseProviderResponse(provider, data);

      if (aiMessage) {
        return {
          success: true,
          message: 'Connection successful! Your AI configuration is working correctly.',
        };
      } else {
        return {
          success: false,
          error: 'Received empty response from AI provider. Please check your configuration.',
        };
      }
    } catch (error: unknown) {
      console.error('Test connection failed:', error);

      const errorMessage = error instanceof Error ? error.message : String(error);
      const causeCode = error instanceof Error && (error as any).cause?.code;

      // AbortError is thrown when our AbortController timeout fires (large model loading)
      const isAbortError =
        (error instanceof Error && (error as any).name === 'AbortError') ||
        errorMessage.includes('AbortError') ||
        errorMessage.includes('This operation was aborted');
      if (isAbortError) {
        return {
          success: false,
          error:
            'Request timed out (2 minutes). The model may still be loading into memory — please wait a moment and try again.',
        };
      }

      if (causeCode === 'ECONNREFUSED' || errorMessage.includes('ECONNREFUSED')) {
        return {
          success: false,
          error:
            'Connection refused. The AI service is not running or not reachable at the specified URL.',
        };
      }

      if (causeCode === 'ENOTFOUND' || errorMessage.includes('ENOTFOUND')) {
        return {
          success: false,
          error: 'Host not found. Please check your API URL.',
        };
      }

      if (
        causeCode === 'ETIMEDOUT' ||
        errorMessage.includes('ETIMEDOUT') ||
        errorMessage.includes('timeout')
      ) {
        return {
          success: false,
          error: 'Connection timed out. The AI service is not responding.',
        };
      }

      if (
        errorMessage.includes('fetch failed') ||
        errorMessage.includes('Failed to fetch') ||
        errorMessage.includes('NetworkError')
      ) {
        return {
          success: false,
          error: 'Network error. Please check your internet connection and API URL.',
        };
      }

      return {
        success: false,
        error: 'Connection test failed. Please check your configuration.',
      };
    }
  }

  validateModelName(
    model: unknown,
    options: {
      allowedPattern?: RegExp;
      maxLength?: number;
      allowPathTraversal?: boolean;
      customErrorMessage?: string;
    } = {},
  ): void {
    const {
      allowedPattern = /^[a-zA-Z0-9.-]+$/,
      maxLength = 100,
      allowPathTraversal = false,
      customErrorMessage = 'Model name contains invalid characters',
    } = options;

    if (!model || typeof model !== 'string') {
      throw new BadRequestException('Model name is required and must be a string');
    }

    const trimmedModel = model.trim();

    if (trimmedModel.length === 0) {
      throw new BadRequestException('Model name cannot be empty');
    }

    if (trimmedModel.length > maxLength) {
      throw new BadRequestException(`Model name is too long (max ${maxLength} characters)`);
    }

    if (!allowPathTraversal && trimmedModel.includes('..')) {
      throw new BadRequestException('Model name cannot contain path traversal sequences (..)');
    }

    if (trimmedModel.startsWith('/') || /^[a-zA-Z]:\\/.test(trimmedModel)) {
      throw new BadRequestException('Model name cannot be an absolute path');
    }

    if (!allowedPattern.test(trimmedModel)) {
      throw new BadRequestException(customErrorMessage);
    }
  }

  async getConversations(userId: string) {
    return this.prisma.conversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 100, // Limit list to most recent 100 conversations to prevent huge payloads
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 40, // Limit messages loaded per conversation to recent history
        },
      },
    });
  }

  async createConversation(userId: string, dto: CreateConversationDto) {
    const sessionId = dto.sessionId || `session_${Date.now()}_${randomBytes(16).toString('hex')}`;
    return this.prisma.conversation.create({
      data: {
        userId,
        title: dto.title || 'New Chat',
        sessionId,
      },
      include: {
        messages: true,
      },
    });
  }

  async renameConversation(userId: string, id: string, dto: RenameConversationDto) {
    return this.prisma.conversation.update({
      where: { id, userId },
      data: {
        title: dto.title,
      },
      include: {
        messages: true,
      },
    });
  }

  async deleteConversation(userId: string, id: string) {
    await this.prisma.conversation.delete({
      where: { id, userId },
    });
    return { success: true };
  }

  async updateMessages(userId: string, id: string, dto: UpdateMessagesDto) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, userId },
    });
    if (!conversation) {
      throw new BadRequestException('Conversation not found');
    }

    // Use transaction to delete and recreate messages safely
    await this.prisma.$transaction([
      this.prisma.chatMessage.deleteMany({
        where: { conversationId: id },
      }),
      this.prisma.chatMessage.createMany({
        data: dto.messages.map((msg) => ({
          conversationId: id,
          role: msg.role,
          content: msg.content,
        })),
      }),
      this.prisma.conversation.update({
        where: { id },
        data: { updatedAt: new Date() },
      }),
    ]);

    return { success: true };
  }
}
