#!/usr/bin/env node
// Standalone stdio MCP server for FinalApproval.
//
// Why this exists:
//   The production FinalApproval MCP endpoint is a hosted Streamable-HTTP
//   server at https://www.finalapproval.ai/mcp, OAuth-gated. That's great for
//   browser-driven Claude Code / Cursor flows but doesn't fit environments
//   that want a local stdio MCP process they can docker-run or npx-run with
//   a static API key (CI bots, headless agents, Glama-indexed installations).
//
//   This package is that shim: a thin stdio transport that exposes the same
//   tool surface and proxies each call to the hosted REST API using a single
//   bearer API key loaded from FINALAPPROVAL_API_KEY.
//
// Scope (v0.1):
//   Only `submit_approval` is wired up today — the other three tools
//   (wait_for_resolution, list_pending, get_approval) require matching v1
//   REST endpoints which aren't yet public. They'll land in a follow-up.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const DEFAULT_BASE_URL = "https://www.finalapproval.ai";
const REQUEST_TIMEOUT_MS = 30_000;

interface Config {
  baseUrl: string;
  apiKey: string;
}

function loadConfig(): Config {
  const apiKey = process.env.FINALAPPROVAL_API_KEY?.trim();
  if (!apiKey) {
    // Fail fast at startup so misconfigured containers crash-loop and are
    // visible immediately. Validating on every tool call would let the
    // server boot happily and only die on first use — observable too late.
    process.stderr.write(
      "finalapproval-mcp: FINALAPPROVAL_API_KEY env var is required.\n" +
        "  Create a channel at https://www.finalapproval.ai and copy the channel's API key.\n",
    );
    process.exit(1);
  }
  const baseUrl = (process.env.FINALAPPROVAL_URL ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  return { baseUrl, apiKey };
}

function toolJson(data: unknown) {
  // MCP's structuredContent must be an object; wrap non-objects so primitives
  // or arrays from the upstream API still round-trip cleanly.
  const structured =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { value: data };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: structured,
  };
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function buildServer(config: Config): McpServer {
  const server = new McpServer(
    { name: "finalapproval", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "FinalApproval gates agent actions behind a human approval. Call submit_approval before any irreversible action; the channel's configured webhook fires when the human decides.",
    },
  );

  server.registerTool(
    "submit_approval",
    {
      title: "Submit an approval request",
      description:
        "Create a pending approval in the FinalApproval channel whose API key is configured in this MCP server. The channel's webhook fires when the human approves or denies. Use this before any irreversible agent action (sending email, merging a PR, publishing a post, running a migration, etc).",
      inputSchema: {
        title: z
          .string()
          .max(200)
          .describe("Short headline shown in the approval list."),
        body: z
          .string()
          .max(50_000)
          .describe(
            "HTML body shown to the human reviewer. Tailwind utility classes are supported. Include the actual content being gated (diff, PR body, email text) — the reviewer decides from this card alone.",
          ),
        data: z
          .record(z.unknown())
          .optional()
          .describe(
            "Machine-readable payload attached to the approval. Echoed back to the channel's webhook on resolution — put the structured args your callback will need to execute the gated action.",
          ),
      },
    },
    async ({ title, body, data }) => {
      const { baseUrl, apiKey } = config;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(`${baseUrl}/api/v1/approvals`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title, body, data: data ?? {} }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          return toolError(
            `FinalApproval API returned ${response.status}: ${text.slice(0, 500)}`,
          );
        }

        const payload = (await response.json()) as unknown;
        return toolJson(payload);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return toolError(
            `FinalApproval API did not respond within ${REQUEST_TIMEOUT_MS}ms`,
          );
        }
        return toolError(
          `Failed to reach FinalApproval API: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  );

  return server;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const server = buildServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `finalapproval-mcp: fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
