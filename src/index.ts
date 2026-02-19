#!/usr/bin/env node
/**
 * Visualize Chat MCP Server
 *
 * Converts Claude conversations into Navigate Chat mindmap visualizations.
 * Works with Claude Desktop, Claude Web, and Claude Code CLI.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

// Mindmap schema for Navigate Chat (matches their MINDMAP_PROMPT exactly)
const MINDMAP_SCHEMA = `{
  "metadata": { "topic": "...", "contentType": "mindmap", "nodeCount": 0 },
  "nodes": [
    { "id": "root", "data": { "label": "Main Topic", "type": "root", "summary": "Central overview (2-3 sentences).", "hoverSummary": "Short one-liner." } },
    { "id": "cat1", "data": { "label": "Category", "type": "category", "summary": "Branch explanation (2-3 sentences).", "hoverSummary": "Short one-liner." } },
    { "id": "leaf1", "data": { "label": "Detail", "type": "leaf", "summary": "Specific fact (2-3 sentences).", "hoverSummary": "Short one-liner." } }
  ],
  "edges": [
    { "id": "e1", "source": "root", "target": "cat1", "type": "connects" },
    { "id": "e2", "source": "cat1", "target": "leaf1", "type": "connects" }
  ],
  "hierarchy": {
    "root": ["cat1"],
    "cat1": ["leaf1"]
  }
}`;

const VISUALIZE_PROMPT = `You are an expert Information Architect.

**Task:**
Analyze the ENTIRE conversation above and generate a structured hierarchical mind map.
The structure should be: Central Idea -> Major Categories -> Sub-categories -> Specific Details.
You may go up to 3-4 levels deep where appropriate.

**JSON Generation Rules (Strict):**
1. Output ONLY valid, raw JSON.
2. Do NOT use Markdown code blocks (no \`\`\`json).
3. Do NOT include any text before or after the JSON.
4. Ensure the JSON is parsable by standard libraries.

**Mind Map Logic:**
1. **Root:** The central topic of the conversation (1-4 words).
2. **Level 1 (Categories):** 4-6 distinct, high-level themes discussed.
3. **Level 2+ (Sub-categories/Leaves):** Break down into sub-categories. Reach 3-4 levels of depth where necessary.
4. **Leaves:** Final nodes should be specific examples, facts, or action items from the conversation.
5. **Labels:** Keep \`label\` short (1-4 words).
6. **Summaries:** Ensure "summary" fields are detailed and informative (2-3 sentences).

**Schema Requirements - Use this EXACT JSON structure:**
- \`type\` must be: "root", "category", or "leaf"
- Ensure \`hierarchy\` matches \`edges\`
- Every ID in \`edges\` and \`hierarchy\` MUST exist in \`nodes\`

\`\`\`json
${MINDMAP_SCHEMA}
\`\`\`

**Constraint Checklist:**
- Generate approximately 20-30 nodes total.
- Flexible depth (Root -> Category -> Sub-category -> Leaf).
- \`nodeCount\` in metadata must equal actual number of nodes.
- Each node needs: id, data.label, data.type, data.summary, data.hoverSummary

**Output:** Return ONLY valid JSON. No text before or after.

After generating, call the \`export_json\` tool to save the visualization.`;

/**
 * Get default output directory
 */
function getOutputDir(): string {
  return process.env.OUTPUT_DIR ||
    path.join(os.homedir(), '.visualize-chat', 'visualizations');
}

/**
 * Export visualization to JSON file
 */
async function exportJson(visualization: unknown, filename?: string): Promise<{ filePath: string; filename: string }> {
  const outputDir = getOutputDir();
  await fs.mkdir(outputDir, { recursive: true });

  // Generate filename
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const meta = visualization as { metadata?: { topic?: string } };
  const topic = meta?.metadata?.topic?.slice(0, 30).replace(/[^a-zA-Z0-9-_]/g, '_') || 'mindmap';
  const finalFilename = filename || `mindmap_${topic}_${timestamp}.json`;

  const filePath = path.join(outputDir, finalFilename);
  await fs.writeFile(filePath, JSON.stringify(visualization, null, 2), 'utf-8');

  return { filePath, filename: finalFilename };
}

/**
 * Push visualization to Navigate Chat API
 */
async function pushToNavigate(visualization: unknown): Promise<{ threadId: string }> {
  const baseUrl = process.env.NAVIGATE_CHAT_API_URL;
  const email = process.env.NAVIGATE_CHAT_EMAIL;
  const password = process.env.NAVIGATE_CHAT_PASSWORD;

  if (!baseUrl || !email || !password) {
    throw new Error('Missing NAVIGATE_CHAT_API_URL, NAVIGATE_CHAT_EMAIL, or NAVIGATE_CHAT_PASSWORD');
  }

  // Authenticate
  const authRes = await fetch(`${baseUrl}/api/users/login/access-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: email, password }),
  });

  if (!authRes.ok) {
    throw new Error(`Authentication failed: ${authRes.status}`);
  }

  const { access_token } = await authRes.json() as { access_token: string };

  // Create thread
  const threadRes = await fetch(`${baseUrl}/api/chat/new`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${access_token}`,
    },
    body: JSON.stringify({
      graph_id: 'agent',
      metadata: { source: 'visualize-chat-mcp' },
    }),
  });

  if (!threadRes.ok) {
    throw new Error(`Failed to create thread: ${threadRes.status}`);
  }

  const thread = await threadRes.json() as { thread_id: string };

  // Stream visualization
  const runRes = await fetch(`${baseUrl}/api/threads/${thread.thread_id}/runs/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${access_token}`,
    },
    body: JSON.stringify({
      input: { visualization: JSON.stringify(visualization) },
      stream_mode: 'values',
    }),
  });

  if (!runRes.ok) {
    throw new Error(`Failed to stream visualization: ${runRes.status}`);
  }

  return { threadId: thread.thread_id };
}

/**
 * Create and start the MCP server
 */
async function main() {
  const server = new Server(
    { name: 'visualize-chat', version: '1.0.0' },
    { capabilities: { tools: {}, prompts: {} } }
  );

  // List available prompts
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'visualize',
        description: 'Create a mindmap visualization of this conversation',
        arguments: [],
      },
    ],
  }));

  // Get prompt content
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (request.params.name === 'visualize') {
      return {
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: VISUALIZE_PROMPT },
          },
        ],
      };
    }
    throw new Error(`Unknown prompt: ${request.params.name}`);
  });

  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'export_json',
        description: 'Save visualization JSON to local file (~/.visualize-chat/visualizations/)',
        inputSchema: {
          type: 'object',
          properties: {
            visualization: {
              type: 'object',
              description: 'The mindmap visualization JSON object',
            },
            filename: {
              type: 'string',
              description: 'Optional custom filename',
            },
          },
          required: ['visualization'],
        },
      },
      {
        name: 'push_to_navigate',
        description: 'Push visualization to Navigate Chat API (requires env vars)',
        inputSchema: {
          type: 'object',
          properties: {
            visualization: {
              type: 'object',
              description: 'The mindmap visualization JSON object',
            },
          },
          required: ['visualization'],
        },
      },
    ],
  }));

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      if (name === 'export_json') {
        const { visualization, filename } = args as { visualization: unknown; filename?: string };
        const result = await exportJson(visualization, filename);
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }],
        };
      }

      if (name === 'push_to_navigate') {
        const { visualization } = args as { visualization: unknown };
        const result = await pushToNavigate(visualization);
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, ...result }, null, 2) }],
        };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: `Unknown tool: ${name}` }) }],
        isError: true,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: message }) }],
        isError: true,
      };
    }
  });

  // Start server
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Visualize Chat MCP server started');
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
