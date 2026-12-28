import {
  getToolsOpenAIFormatted,
  type OpenAIFormattedTool,
} from "@gmail-agents/arcade";
import OpenAI from "openai";
import { BaseAgent } from "./base-agent.js";
import type {
  AgentConfig,
  AgentEventCallback,
  AgentResponse,
  AgentResponseWithState,
  AgentRunOptions,
  Message,
  SessionState,
} from "./types.js";

/**
 * Pending tool call that requires approval
 */
type PendingToolCall = {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
};

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ToolMessage = OpenAI.Chat.Completions.ChatCompletionToolMessageParam;

/**
 * A conversation paused until the user answers every pending tool call. The
 * messages end with the assistant's tool calls and the results so far.
 */
type PausedConversation = {
  messages: ChatMessage[];
  pendingToolCalls: PendingToolCall[];
};

/**
 * OpenRouter agent configuration
 */
export interface OpenRouterAgentConfig extends AgentConfig {
  /** Toolkits to load from Arcade */
  toolkits?: string[];
  /** Individual tools to load from Arcade */
  tools?: string[];
  /** Maximum number of tools to load */
  toolLimit?: number;
  /** User ID for context and tool authorization */
  userId?: string;
}

/**
 * Raw agent implementation using OpenRouter via OpenAI SDK
 * Does not rely on @openai/agents library - implements tool calling manually
 */
export class OpenRouterAgent extends BaseAgent {
  private readonly openaiClient: OpenAI;
  // biome-ignore lint/style/useReadonlyClassProperties: tools are reassigned via external factory
  private tools: OpenAIFormattedTool[] = [];
  private readonly toolkits: string[];
  private readonly toolLimit: number;
  private readonly userId?: string;

  constructor(config: OpenRouterAgentConfig = {}) {
    super({
      ...config,
      model: config.model ?? "moonshotai/kimi-k2-thinking",
    });
    if (!process.env.OPENROUTER_API_KEY) {
      throw new Error("OPENROUTER_API_KEY environment variable is required");
    }

    this.toolkits = config.toolkits ?? [];
    this.toolLimit = config.toolLimit ?? 30;
    this.userId = config.userId;

    // Initialize OpenAI client with OpenRouter configuration
    const headers: Record<string, string> = {};
    if (process.env.OPENROUTER_HTTP_REFERER) {
      headers["HTTP-Referer"] = process.env.OPENROUTER_HTTP_REFERER;
    }
    if (process.env.OPENROUTER_X_TITLE) {
      headers["X-Title"] = process.env.OPENROUTER_X_TITLE;
    } else {
      headers["X-Title"] = "Gmail Agents";
    }

    this.openaiClient = new OpenAI({
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: "https://openrouter.ai/api/v1",
      defaultHeaders: Object.keys(headers).length > 0 ? headers : undefined,
    });
  }

  /**
   * Static factory method to create an OpenRouterAgent with tools initialized
   */
  static async create(
    config: OpenRouterAgentConfig = {}
  ): Promise<OpenRouterAgent> {
    const agent = new OpenRouterAgent(config);
    if (agent.userId && (agent.toolkits.length > 0 || config.tools)) {
      const tools = await getToolsOpenAIFormatted({
        toolkits: agent.toolkits,
        tools: config.tools,
        limit: agent.toolLimit,
        userId: agent.userId,
      });
      agent.tools = tools;
    }
    return agent;
  }

  /**
   * Build metadata from completion
   */
  private buildMetadata(
    completion: OpenAI.Chat.Completions.ChatCompletion
  ): AgentResponse["metadata"] {
    const metadata: AgentResponse["metadata"] = {
      model: this.config.model,
    };

    if (completion.usage) {
      metadata.tokensUsed =
        completion.usage.total_tokens || completion.usage.completion_tokens;
      if (completion.choices[0]?.finish_reason) {
        metadata.finishReason = completion.choices[0].finish_reason;
      }
    }

    return metadata;
  }

  /**
   * Convert messages to OpenAI format
   */
  private prepareMessages(
    messages: Message[]
  ): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
    // Tool events from earlier turns arrive as messages without any content
    return messages
      .filter((msg) => msg.content)
      .map((msg) => {
        if (msg.role === "user") {
          return { role: "user", content: msg.content };
        }
        if (msg.role === "assistant") {
          return { role: "assistant", content: msg.content };
        }
        if (msg.role === "system") {
          return { role: "system", content: msg.content };
        }
        return { role: "user", content: msg.content };
      });
  }

  /**
   * Get tools in OpenAI format
   */
  private getOpenAITools(): OpenAI.Chat.Completions.ChatCompletionTool[] {
    return this.tools.map((tool) => tool.definition);
  }

  /**
   * Find tool by name
   */
  private findTool(name: string): OpenAIFormattedTool | undefined {
    return this.tools.find(
      (t) => t.definition.function.name === name || t.qualifiedName === name
    );
  }

  /**
   * Process a conversation history and return the agent's response
   */
  async runAgent(
    messages: Message[],
    _userId: string,
    options?: AgentRunOptions
  ): Promise<AgentResponseWithState> {
    const { sessionState, persistState, onEvent, approvals } = options ?? {};
    const state = this.prepareSessionState(sessionState);

    try {
      if (approvals && approvals.length > 0) {
        return await this.resumeConversation(approvals, state, {
          persistState,
          onEvent,
        });
      }

      // A new message replaces a conversation that was waiting for approval
      state.stepData.pausedConversation = undefined;

      // Normal flow: prepare messages with system instruction
      const openaiMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
        [
          {
            role: "system",
            content: this.config.systemInstructions,
          },
          ...this.prepareMessages(messages),
        ];

      return await this.continueConversation(openaiMessages, state, {
        persistState,
        onEvent,
      });
    } catch (error) {
      return await this.handleAgentError(error, onEvent);
    }
  }

  /**
   * Continue conversation with OpenAI API
   */
  private async continueConversation(
    messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
    state: SessionState,
    options: {
      persistState?: (
        state: SessionState,
        status?: SessionState["status"]
      ) => Promise<void>;
      onEvent?: AgentEventCallback;
    }
  ): Promise<AgentResponseWithState> {
    const { persistState, onEvent } = options;

    const tools = this.getOpenAITools();
    const completion = await this.openaiClient.chat.completions.create({
      model: this.config.model,
      messages,
      temperature: this.config.temperature,
      max_tokens: this.config.maxTokens,
      tools: tools.length > 0 ? tools : undefined,
    });

    const assistantMessage = completion.choices[0]?.message;

    if (!assistantMessage) {
      throw new Error("No response from model");
    }

    // Check for tool calls
    if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
      const pendingToolCalls: PendingToolCall[] = [];
      const updatedMessages: ChatMessage[] = [
        ...messages,
        {
          role: "assistant",
          content: assistantMessage.content || null,
          tool_calls: assistantMessage.tool_calls,
        },
      ];

      for (const toolCall of assistantMessage.tool_calls) {
        const call = this.parseToolCall(toolCall);

        if (this.findTool(call.toolName)?.needsApproval) {
          pendingToolCalls.push(call);
        } else {
          updatedMessages.push(
            await this.executeToolCall(call, state, onEvent)
          );
        }
      }

      if (pendingToolCalls.length > 0) {
        return await this.pauseConversation(
          { messages: updatedMessages, pendingToolCalls },
          state,
          { persistState, onEvent }
        );
      }

      // All tools executed, continue conversation with results
      return await this.continueConversation(updatedMessages, state, {
        persistState,
        onEvent,
      });
    }

    // No tool calls - return final response
    const finalOutput = assistantMessage.content || "";
    const metadata = this.buildMetadata(completion);

    await this.emitEvent(onEvent, {
      type: "state_updated",
      state,
    });

    await this.persistStateIfNeeded(persistState, state);

    await this.emitEvent(onEvent, {
      type: "complete",
      state,
      data: {
        content: finalOutput,
        metadata,
      },
    });

    return {
      content: finalOutput,
      metadata,
      sessionState: state,
      status: state.status || "active",
    };
  }

  private parseToolCall(
    toolCall: OpenAI.Chat.Completions.ChatCompletionMessageToolCall
  ): PendingToolCall {
    if (toolCall.type !== "function") {
      return { id: toolCall.id, toolName: toolCall.type, arguments: {} };
    }

    let parsedArgs: Record<string, unknown> = {};
    try {
      parsedArgs = JSON.parse(toolCall.function.arguments);
    } catch {
      // Let the tool report the missing arguments to the model
    }
    return {
      id: toolCall.id,
      toolName: toolCall.function.name,
      arguments: parsedArgs,
    };
  }

  /**
   * Execute a tool call and return its result, or its error, for the model
   */
  private async executeToolCall(
    call: PendingToolCall,
    state: SessionState,
    onEvent?: AgentEventCallback
  ): Promise<ToolMessage> {
    await this.emitToolCallStarted(onEvent, {
      toolName: call.toolName,
      callId: call.id,
      arguments: call.arguments,
      state,
    });

    let result: unknown;
    try {
      const tool = this.findTool(call.toolName);
      if (!tool) {
        throw new Error(`Tool ${call.toolName} not found`);
      }
      result = await tool.execute(call.arguments);
    } catch (error) {
      result = {
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }

    await this.emitToolCallCompleted(onEvent, {
      toolName: call.toolName,
      result,
      callId: call.id,
      state,
    });

    return {
      role: "tool",
      tool_call_id: call.id,
      content: typeof result === "string" ? result : JSON.stringify(result),
    };
  }

  /**
   * Save the conversation and ask the user to approve the pending tool calls
   */
  private async pauseConversation(
    paused: PausedConversation,
    state: SessionState,
    options: Pick<AgentRunOptions, "persistState" | "onEvent">
  ): Promise<AgentResponseWithState> {
    state.stepData.pausedConversation = paused;
    state.status = "waiting_input";
    await this.persistStateIfNeeded(options.persistState, state);

    // Same format as the approval items from the OpenAI Agents SDK
    await this.emitWaitingInput(options.onEvent, {
      data: {
        approvals: paused.pendingToolCalls.map((call) => ({
          type: "tool_approval_item",
          rawItem: {
            type: "function_call",
            id: call.id,
            callId: call.id,
            name: call.toolName,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      },
      state,
      step: "waiting_input",
    });

    return {
      content: "Waiting for tool approval",
      metadata: {},
      sessionState: state,
      status: "waiting_input",
    };
  }

  /**
   * Apply the user's approvals. The model only gets the results once every
   * pending call has an answer, because it needs a result for each call.
   */
  private async resumeConversation(
    approvals: NonNullable<AgentRunOptions["approvals"]>,
    state: SessionState,
    options: Pick<AgentRunOptions, "persistState" | "onEvent">
  ): Promise<AgentResponseWithState> {
    const paused = state.stepData.pausedConversation as
      | PausedConversation
      | undefined;
    const decisions = new Map(
      approvals.map(({ approvalId, approved }) => [approvalId, approved])
    );
    const answered =
      paused?.pendingToolCalls.filter((call) => decisions.has(call.id)) ?? [];
    if (!paused || answered.length === 0) {
      throw new Error("This approval is no longer pending");
    }

    // Save the remaining calls before executing anything, so that answering
    // the same approval again can't repeat its side effects
    const remaining: PausedConversation = {
      messages: [...paused.messages],
      pendingToolCalls: paused.pendingToolCalls.filter(
        (call) => !decisions.has(call.id)
      ),
    };
    state.stepData.pausedConversation = remaining;
    await this.persistStateIfNeeded(options.persistState, state);

    for (const call of answered) {
      remaining.messages.push(
        decisions.get(call.id)
          ? await this.executeToolCall(call, state, options.onEvent)
          : {
              role: "tool",
              tool_call_id: call.id,
              content: "The user rejected this tool call.",
            }
      );
    }

    if (remaining.pendingToolCalls.length > 0) {
      return await this.pauseConversation(remaining, state, options);
    }

    state.stepData.pausedConversation = undefined;
    return await this.continueConversation(remaining.messages, state, options);
  }
}
