import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { tools } from './tools.js';
import { getComments } from './comments.js';
import { BRIDGE_URL } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const BRIDGE_SCRIPT = join(__dirname, 'bridge.js');

async function isBridgeUp(): Promise<boolean> {
  try {
    const res = await fetch(`${BRIDGE_URL}/health`, {
      signal: AbortSignal.timeout(500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function spawnBridge(): void {
  const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

async function waitForBridge(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isBridgeUp()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Bridge daemon did not come up within ${timeoutMs}ms`);
}

async function ensureBridge(): Promise<void> {
  if (await isBridgeUp()) return;
  console.error('[figma-design] starting bridge daemon');
  spawnBridge();
  await waitForBridge(5_000);
}

async function callBridge(type: string, payload: unknown, timeoutMs?: number): Promise<unknown> {
  const res = await fetch(`${BRIDGE_URL}/commands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, payload }),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!res.ok) {
    throw new Error(`Bridge returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as { success: boolean; result?: unknown; error?: string };
  if (!body.success) {
    throw new Error(body.error || 'Bridge reported failure');
  }
  return body.result;
}

const mcpServer = new Server(
  { name: 'figma-design', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

function saveExportToDisk(
  result: { nodeId: string; name: string; format: string; size: number; data: string },
  outputPath?: string,
): { filePath: string; nodeId: string; name: string; format: string; size: number } {
  const ext = result.format.toLowerCase();
  const safeName = (result.name || 'export').replace(/[^a-zA-Z0-9_-]/g, '_');

  let filePath: string;
  if (outputPath) {
    filePath = outputPath;
  } else {
    const dir = join(tmpdir(), 'figma-design-exports');
    mkdirSync(dir, { recursive: true });
    filePath = join(dir, `${safeName}_${result.nodeId.replace(':', '-')}.${ext}`);
  }

  const buffer = Buffer.from(result.data, 'base64');
  writeFileSync(filePath, buffer);

  return {
    filePath,
    nodeId: result.nodeId,
    name: result.name,
    format: result.format,
    size: buffer.length,
  };
}

mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    if (name === 'get_comments') {
      const comments = await getComments(args, callBridge);
      return {
        content: [{ type: 'text', text: JSON.stringify(comments, null, 2) }],
      };
    }

    const result = await callBridge(name, args);

    // For export_node, handle the base64 result
    if (name === 'export_node' && result && typeof result === 'object' && 'data' in result) {
      const exportResult = result as { nodeId: string; name: string; format: string; size: number; data: string };
      const outputPath = (args as Record<string, unknown>)?.outputPath as string | undefined;

      // SVG: return inline if small enough, otherwise save to disk
      const SVG_INLINE_MAX = 100_000; // 100KB threshold
      if (exportResult.format === 'SVG' && !outputPath) {
        const svg = Buffer.from(exportResult.data, 'base64').toString('utf-8');
        if (svg.length <= SVG_INLINE_MAX) {
          return {
            content: [{ type: 'text', text: JSON.stringify({
              nodeId: exportResult.nodeId,
              name: exportResult.name,
              format: 'SVG',
              size: svg.length,
              svg,
            }, null, 2) }],
          };
        }
        // SVG too large for inline — fall through to save to disk
      }

      // Binary formats (PNG, JPG, PDF) or SVG with explicit outputPath: save to disk
      const saved = saveExportToDisk(exportResult, outputPath);
      return {
        content: [{ type: 'text', text: JSON.stringify(saved, null, 2) }],
      };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Error: ${message}` }],
      isError: true,
    };
  }
});

async function main(): Promise<void> {
  await ensureBridge();
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  console.error('[figma-design] MCP server running on stdio');
}

main().catch((err) => {
  console.error('[figma-design] fatal:', err);
  process.exit(1);
});
