import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// Comments are not exposed by the Figma Plugin API, so this tool talks to the
// REST API directly (GET /v1/files/:key/comments) and only uses the plugin,
// when it is open on the same file, to attach node names and pages.

const FIGMA_API = 'https://api.figma.com/v1';
const ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');
const PLUGIN_TIMEOUT_MS = 4_000;
const REST_TIMEOUT_MS = 20_000;

export type BridgeCall = (type: string, payload: unknown, timeoutMs?: number) => Promise<unknown>;

interface GetCommentsArgs {
  file?: string;
  includeResolved?: boolean;
  nodeIds?: string[];
  maxThreads?: number;
  offset?: number;
}

interface RestComment {
  id: string;
  parent_id?: string;
  user?: { handle?: string };
  created_at: string;
  resolved_at?: string | null;
  message: string;
  order_id?: string | null;
  client_meta?: {
    x?: number;
    y?: number;
    node_id?: string | string[];
    node_offset?: { x: number; y: number };
  } | null;
  reactions?: Array<{ emoji: string }>;
}

interface NodeContext {
  name: string;
  type: string;
  pageId: string | null;
  pageName: string | null;
}

// Read on every call so a token added to .env works without restarting the server.
function readToken(): string {
  const fromEnv = process.env.FIGMA_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    for (const line of readFileSync(ENV_FILE, 'utf-8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?FIGMA_TOKEN\s*=\s*(.*?)\s*$/);
      const value = m?.[1].replace(/^(['"])(.*)\1$/, '$2').trim();
      if (value) return value;
    }
  } catch { /* no .env file */ }
  throw new Error(
    `No Figma token found. Add FIGMA_TOKEN=<token> to ${ENV_FILE} or set FIGMA_TOKEN in the MCP server env. ` +
    'Create a personal access token in Figma → Settings → Security with the file_comments:read scope.',
  );
}

export function parseFileKey(input: string): string {
  const s = input.trim();
  if (/^[A-Za-z0-9]{10,}$/.test(s)) return s;
  const m = s.match(/figma\.com\/[a-z]+\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/);
  if (m) return m[2] ?? m[1];
  throw new Error(`Could not find a Figma file key in "${input}". Pass a file URL or key.`);
}

async function fetchComments(fileKey: string, token: string): Promise<RestComment[]> {
  const res = await fetch(`${FIGMA_API}/files/${encodeURIComponent(fileKey)}/comments?as_md=true`, {
    headers: { 'X-Figma-Token': token },
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (res.ok) {
    const body = (await res.json()) as { comments?: RestComment[] };
    return body.comments ?? [];
  }

  const detail = (await res.text()).slice(0, 300);
  switch (res.status) {
    case 401:
      throw new Error(
        `Figma API 401: the token was rejected. Personal access tokens start with "figd_"; regenerate one in Figma → Settings → Security. (${detail})`,
      );
    case 403:
      throw new Error(
        `Figma API 403: the token is invalid or expired, lacks the file_comments:read scope, or your account can't open file ${fileKey}. (${detail})`,
      );
    case 404:
      throw new Error(`Figma API 404: file ${fileKey} not found. For a branch, pass the branch URL. (${detail})`);
    case 429:
      throw new Error(`Figma API rate limit hit; retry after ${res.headers.get('retry-after') ?? 'a while'}s.`);
    default:
      throw new Error(`Figma API ${res.status}: ${detail}`);
  }
}

async function getPluginFileKey(callBridge: BridgeCall): Promise<string | null> {
  const ctx = (await callBridge('get_file_context', {}, PLUGIN_TIMEOUT_MS)) as { fileKey?: string | null };
  return ctx.fileKey ?? null;
}

function countReactions(reactions?: Array<{ emoji: string }>): Record<string, number> | undefined {
  if (!reactions?.length) return undefined;
  const counts: Record<string, number> = {};
  for (const r of reactions) counts[r.emoji] = (counts[r.emoji] ?? 0) + 1;
  return counts;
}

function pinnedNodeId(c: RestComment): string | undefined {
  const id = c.client_meta?.node_id;
  return Array.isArray(id) ? id[0] : id;
}

export async function getComments(rawArgs: unknown, callBridge: BridgeCall): Promise<unknown> {
  const args = (rawArgs ?? {}) as GetCommentsArgs;
  const token = readToken();

  // Resolve the file: explicit arg first, otherwise ask the plugin which file it is open in.
  let pluginFileKey: string | null = null;
  let pluginError: string | undefined;
  try {
    pluginFileKey = await getPluginFileKey(callBridge);
  } catch (err) {
    pluginError = err instanceof Error ? err.message : String(err);
  }

  let fileKey: string;
  if (args.file) {
    fileKey = parseFileKey(args.file);
  } else if (pluginFileKey) {
    fileKey = pluginFileKey;
  } else {
    throw new Error(
      'Pass `file` (a Figma file URL or key). The plugin could not report which file is open' +
      (pluginError ? `: ${pluginError}` : ' (figma.fileKey is unavailable).'),
    );
  }

  const comments = await fetchComments(fileKey, token);

  // Group replies under their root comment.
  const roots = comments.filter(c => !c.parent_id);
  const repliesByRoot = new Map<string, RestComment[]>();
  for (const c of comments) {
    if (!c.parent_id) continue;
    const list = repliesByRoot.get(c.parent_id) ?? [];
    list.push(c);
    repliesByRoot.set(c.parent_id, list);
  }

  let threads = roots
    .filter(c => args.includeResolved || !c.resolved_at)
    .map(root => {
      const replies = (repliesByRoot.get(root.id) ?? [])
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      const lastActivityAt = replies.length ? replies[replies.length - 1].created_at : root.created_at;
      const meta = root.client_meta;
      return {
        id: root.id,
        number: root.order_id ?? undefined,
        author: root.user?.handle,
        createdAt: root.created_at,
        lastActivityAt,
        resolvedAt: root.resolved_at ?? undefined,
        message: root.message,
        nodeId: pinnedNodeId(root),
        node: undefined as NodeContext | null | undefined,
        offset: meta?.node_offset ?? (meta?.x !== undefined ? { x: meta.x, y: meta.y } : undefined),
        reactions: countReactions(root.reactions),
        replies: replies.map(r => ({
          id: r.id,
          author: r.user?.handle,
          createdAt: r.created_at,
          message: r.message,
          reactions: countReactions(r.reactions),
        })),
      };
    })
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));

  // Resolve pinned nodes (name, page, and whether they sit inside a requested node),
  // but only when the plugin is open on this same file: node IDs from another file
  // would resolve to unrelated nodes.
  const nodeFilter = args.nodeIds?.length ? new Set(args.nodeIds.map(id => id.replace('-', ':'))) : null;
  type ResolvedNodes = Record<string, (NodeContext & { within?: boolean }) | null>;
  let nodes: ResolvedNodes | null = null;
  let nodeContext: string;
  if (pluginFileKey === fileKey) {
    const ids = [...new Set(threads.map(t => t.nodeId).filter((id): id is string => !!id))];
    try {
      const payload = { nodeIds: ids, withinNodeIds: nodeFilter ? [...nodeFilter] : undefined };
      nodes = ((await callBridge('resolve_nodes', payload, PLUGIN_TIMEOUT_MS)) as { nodes: ResolvedNodes }).nodes;
      nodeContext = 'attached from the open plugin (node: null means the node no longer exists)';
    } catch (err) {
      nodeContext = `unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (pluginFileKey) {
    nodeContext = 'unavailable: the plugin is open on a different file';
  } else {
    nodeContext = `unavailable: ${pluginError ?? 'the plugin cannot report its file key'}`;
  }

  // nodeIds matches threads pinned to those nodes or anything inside them. Without
  // the plugin's tree (or with a plugin build that predates `within`) only exact pins match.
  let nodeFilterMode: 'subtree' | 'exact' | undefined;
  if (nodeFilter) {
    const resolved = nodes ? Object.values(nodes).filter(n => n) : [];
    nodeFilterMode = nodes && (resolved.length === 0 || resolved.some(n => n!.within !== undefined)) ? 'subtree' : 'exact';
    threads = threads.filter(t => t.nodeId && (nodeFilter.has(t.nodeId) || !!nodes?.[t.nodeId]?.within));
  }

  if (nodes) {
    for (const t of threads) {
      if (!t.nodeId) continue;
      const n = nodes[t.nodeId];
      t.node = n ? { name: n.name, type: n.type, pageId: n.pageId, pageName: n.pageName } : null;
    }
  }

  const totalThreads = threads.length;
  const offset = Math.max(0, args.offset ?? 0);
  const maxThreads = Math.max(1, args.maxThreads ?? 50);
  threads = threads.slice(offset, offset + maxThreads);

  return {
    fileKey,
    totalThreads,
    offset,
    returned: threads.length,
    hasMore: offset + threads.length < totalThreads,
    includeResolved: !!args.includeResolved,
    nodeFilter: nodeFilterMode,
    nodeContext,
    threads,
  };
}
