import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ToolDefinition } from "@arcadeai/arcadejs/resources/tools/tools";
import { RunContext } from "@openai/agents";
import arcadeClient, { getToolsOpenAI } from "./index";

const attachments = {
  type: ["array", "null"],
  items: {
    type: "object",
    properties: { source: { type: "string" } },
    required: ["source"],
    additionalProperties: false,
  },
};
const execute = mock((_body: unknown) => Promise.resolve({ success: true }));

beforeEach(() => {
  spyOn(arcadeClient.tools, "get").mockResolvedValue({
    name: "SendEmail",
    qualified_name: "Gmail.SendEmail",
    fully_qualified_name: "Gmail.SendEmail@1.0.0",
    description: "Send an email",
    toolkit: { name: "Gmail" },
    input: {
      parameters: [
        {
          name: "attachments",
          required: false,
          value_schema: { val_type: "array", inner_val_type: "json" },
        },
      ],
    },
  } as ToolDefinition);
  spyOn(arcadeClient.tools.formatted, "get").mockResolvedValue({
    type: "function",
    function: {
      name: "Gmail_SendEmail",
      description: "Send an email",
      parameters: {
        type: "object",
        properties: { attachments },
        required: ["attachments"],
        additionalProperties: false,
      },
    },
  });
  spyOn(arcadeClient.tools, "execute").mockImplementation(
    execute as unknown as typeof arcadeClient.tools.execute
  );
});

afterEach(() => {
  mock.restore();
});

test("getToolsOpenAI keeps nested object schemas and approvals", async () => {
  const [tool] = await getToolsOpenAI({
    tools: ["Gmail.SendEmail"],
    userId: "user-1",
  });

  expect(tool?.strict).toBe(true);
  expect(tool?.parameters.properties).toEqual({ attachments });
  expect(await tool?.needsApproval(new RunContext(), {})).toBe(true);

  const input = { attachments: [{ source: "file:///a.pdf" }] };
  await tool?.invoke(new RunContext(), JSON.stringify(input));
  expect(execute).toHaveBeenCalledWith({
    tool_name: "Gmail_SendEmail",
    input,
    user_id: "user-1",
  });
});

test.each([
  ["read-only tools", { behavior: { read_only: true } }, false],
  ["tools that write", { behavior: { read_only: false } }, true],
  ["tools without a read-only flag", { behavior: {} }, true],
  ["tools without metadata", undefined, true],
])("approval for %s", async (_name, metadata, expected) => {
  const definition = await arcadeClient.tools.get("Gmail.SendEmail");
  spyOn(arcadeClient.tools, "get").mockResolvedValue({
    ...definition,
    metadata,
  });

  const [tool] = await getToolsOpenAI({
    tools: ["Gmail.SendEmail"],
    userId: "user-1",
  });
  expect(await tool?.needsApproval(new RunContext(), {})).toBe(expected);
});
