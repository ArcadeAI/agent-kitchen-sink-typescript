import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { OpenAIFormattedTool } from "@gmail-agents/arcade";
import { OpenRouterAgent } from "./openrouter-agent.js";
import type { AgentEvent, AgentRunOptions, SessionState } from "./types.js";

type Request = { messages: Record<string, unknown>[] };

const originalFetch = globalThis.fetch;
const originalKey = process.env.OPENROUTER_API_KEY;
const requests: Request[] = [];
let replies: Record<string, unknown>[] = [];

const toolCall = (id: string, name: string) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify({ to: id }) },
});

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "test";
  requests.length = 0;
  globalThis.fetch = mock((_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const message = { role: "assistant", ...replies.shift() };
    return Promise.resolve(Response.json({ choices: [{ message }] }));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) {
    Reflect.deleteProperty(process.env, "OPENROUTER_API_KEY");
  } else {
    process.env.OPENROUTER_API_KEY = originalKey;
  }
});

function setup() {
  const send = mock((args: unknown) => Promise.resolve({ sent: args }));
  const read = mock(() => Promise.resolve("emails"));
  const tool = (
    name: string,
    needsApproval: boolean,
    execute: OpenAIFormattedTool["execute"]
  ): OpenAIFormattedTool => ({
    definition: {
      type: "function",
      function: { name, description: "", parameters: {} },
    },
    execute,
    needsApproval,
    qualifiedName: name.replace("_", "."),
  });
  // What the server keeps between requests
  let saved: SessionState = { currentStep: 0, stepData: {}, status: "active" };
  const events: AgentEvent[] = [];

  const run = (
    approvals?: AgentRunOptions["approvals"],
    messages = [{ role: "user" as const, content: "send them" }]
  ) => {
    const agent = new OpenRouterAgent();
    Object.assign(agent, {
      tools: [
        tool("Gmail_SendEmail", true, send),
        tool("Gmail_ListEmails", false, read),
      ],
    });
    return agent.runAgent(messages, "user-1", {
      sessionState: {
        ...structuredClone(saved),
        status: approvals ? "active" : saved.status,
      },
      persistState: (state) => {
        saved = JSON.parse(JSON.stringify(state));
        return Promise.resolve();
      },
      onEvent: (event) => {
        events.push(structuredClone(event));
      },
      approvals,
    });
  };
  const pendingIds = () =>
    (
      events.findLast((e) => e.type === "waiting_user_input")?.data
        ?.approvals as { rawItem: { callId: string } }[]
    ).map((a) => a.rawItem.callId);
  return { run, send, read, pendingIds, saved: () => saved };
}

describe("OpenRouterAgent approvals", () => {
  test("asks first, then continues with every tool result", async () => {
    const { run, send, read, pendingIds, saved } = setup();
    const toolCalls = [
      toolCall("a", "Gmail_SendEmail"),
      toolCall("b", "Gmail_ListEmails"),
      toolCall("c", "Gmail_SendEmail"),
    ];
    replies = [{ tool_calls: toolCalls }, { content: "done" }];

    expect((await run()).status).toBe("waiting_input");
    expect(pendingIds()).toEqual(["a", "c"]);
    expect(send).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);

    // Answering one keeps the other pending, without calling the model
    const second = await run([{ approvalId: "a", approved: true }]);
    expect(second.status).toBe("waiting_input");
    expect(pendingIds()).toEqual(["c"]);
    expect(send.mock.calls).toEqual([[{ to: "a" }]]);
    expect(requests).toHaveLength(1);

    const last = await run([{ approvalId: "c", approved: false }]);
    expect(last.content).toBe("done");
    expect(send).toHaveBeenCalledTimes(1);
    expect(saved().status).toBe("active");
    expect(saved().stepData.pausedConversation).toBeUndefined();

    const messages = requests[1]?.messages ?? [];
    expect(messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "tool",
    ]);
    expect(messages[2]?.tool_calls).toEqual(toolCalls);
    expect(
      messages.slice(-toolCalls.length).map((m) => m.tool_call_id)
    ).toEqual(["b", "a", "c"]);
    expect(messages.at(-1)?.content).toContain("rejected");
  });

  test("doesn't repeat a tool call when an approval is sent again", async () => {
    const { run, send } = setup();
    replies = [
      { tool_calls: [toolCall("a", "Gmail_SendEmail")] },
      { content: "done" },
    ];
    await run();
    await run([{ approvalId: "a", approved: true }]);

    await expect(run([{ approvalId: "a", approved: true }])).rejects.toThrow(
      "no longer pending"
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("leaves tool events without content out of the conversation", async () => {
    const { run } = setup();
    replies = [{ content: "hi" }];
    await run(undefined, [
      { role: "user", content: "hello" },
      { role: "user", content: "" },
    ]);
    expect(requests[0]?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
    ]);
  });
});
