/**
 * Drop-in replacement for transfer-baseline/fixture.ts that serves REAL, de-identified task
 * content (built by build-real-fixture.mjs, path in O2_REAL_FIXTURE).
 *
 * Exports the names scenarios.ts imports, with the same signatures and length semantics, so
 * the product scenario (request cadence, controller code, recovery core) runs unchanged:
 *  - buildFixture(): the real sessions and their real message rows. The busiest Claude Code
 *    task becomes the long task (fixtureId('tblong', 1)); the others become sidebar tasks
 *    (fixtureId('tbside', i)). Timestamps are shifted to the fixture epoch, keeping each
 *    task's real spacing.
 *  - zhProse / codeText: real prose / real tool output, cut to the requested length.
 *  - turnTools: real tool calls with their real full results.
 * Copied next to scenarios.ts only for the capture run; never committed to the product repo.
 */
import { readFileSync } from 'node:fs';
import { capToolResultTextForPersist } from '../../shared/toolResultPersistCap';

export const FIXTURE_EPOCH = Date.UTC(2026, 9, 1, 8, 0, 0);

export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function fixtureId(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(25 - prefix.length, '0')}`;
}

interface RealRow { id: string; clientId: string; role: string; content: unknown; toolUseId: string | null; agentMeta?: Record<string, unknown>; createdAt: number }
interface RealSession { source: string; title: string; preview: string; previewRole: string; agentKind: string; columns: Record<string, unknown>; rows: RealRow[] }
interface RealTool { toolName: string; input: Record<string, unknown>; result: string }
interface RealFixtureFile { suite: string; sessions: RealSession[]; pools: { prose: string[]; tools: RealTool[]; outputs: string[] } }

const fixturePath = process.env.O2_REAL_FIXTURE;
if (!fixturePath) throw new Error('O2_REAL_FIXTURE must point at a fixture built by build-real-fixture.mjs');
const REAL: RealFixtureFile = JSON.parse(readFileSync(fixturePath, 'utf8'));

const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)];

function cut(text: string, length: number): string {
  let out = text.slice(0, length);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/** Real text from `pool`, starting at a random offset, concatenated until `length` UTF-16 units. */
function realText(random: () => number, pool: readonly string[], length: number, joiner: string): string {
  let text = '';
  while (text.length < length) {
    const source = pick(random, pool);
    const start = source.length > 1 ? Math.floor(random() * Math.max(1, source.length - Math.min(source.length, length))) : 0;
    text += (text ? joiner : '') + source.slice(start);
  }
  return cut(text, length);
}

export function zhProse(random: () => number, chars: number): string {
  return realText(random, REAL.pools.prose, chars, '\n\n');
}

export function codeText(random: () => number, bytes: number): string {
  return realText(random, REAL.pools.outputs, bytes, '\n');
}

export interface FixtureMessageRow {
  id: string; clientId: string; sessionId: string; role: string; content: unknown;
  toolUseId: string | null; agentMeta?: Record<string, unknown>; createdAt: number;
}
export interface FixtureSessionRow {
  id: string; title: string; preview: string; messageCount: number; createdAt: number; updatedAt: number;
  columns?: Record<string, unknown>; tagIds?: string[];
}
export interface FixtureTool { toolName: string; input: Record<string, unknown>; result: string }
export interface TurnShape {
  userChars: number; thinkingChars: number; tools: number; toolResultBytes: number; largeResultBytes: number; answerChars: number;
}

export const LONG_TURN: TurnShape = { userChars: 160, thinkingChars: 600, tools: 5, toolResultBytes: 3 * 1024, largeResultBytes: 879 * 1024, answerChars: 900 };
export const SHORT_TURN: TurnShape = { userChars: 80, thinkingChars: 200, tools: 2, toolResultBytes: 1024, largeResultBytes: 0, answerChars: 300 };

/** Real tool calls with their real full results; the large slot keeps the scenario's size. */
export function turnTools(random: () => number, shape: TurnShape): FixtureTool[] {
  const tools: FixtureTool[] = [];
  for (let i = 0; i < shape.tools; i++) {
    const tool = pick(random, REAL.pools.tools);
    tools.push({ toolName: tool.toolName, input: structuredClone(tool.input), result: tool.result });
  }
  if (shape.largeResultBytes > 0) {
    const tool = pick(random, REAL.pools.tools);
    tools.push({ toolName: tool.toolName, input: structuredClone(tool.input), result: codeText(random, shape.largeResultBytes) });
  }
  return tools;
}

export const LONG_SESSION_ID = fixtureId('tblong', 1);
export const SIDEBAR_SESSIONS = REAL.sessions.length;
export const LARGE_SIDEBAR_SESSIONS = REAL.sessions.length;
export const LONG_SESSION_TURNS = 1;
export const SHORT_SESSION_TURNS = 1;

export interface SidebarFixture { sessions: FixtureSessionRow[]; messages: FixtureMessageRow[] }

export function buildFixture(): SidebarFixture {
  const ordered = [...REAL.sessions];
  const longIndex = ordered.reduce((best, s, i) => (s.agentKind === 'cc' && (best < 0 || s.rows.length > ordered[best].rows.length) ? i : best), -1);
  if (longIndex < 0) throw new Error('real fixture has no Claude Code task for the long task');
  ordered.unshift(...ordered.splice(longIndex, 1));
  const sessions: FixtureSessionRow[] = [];
  const messages: FixtureMessageRow[] = [];
  ordered.forEach((real, index) => {
    const id = index === 0 ? LONG_SESSION_ID : fixtureId('tbside', index);
    const updatedAt = FIXTURE_EPOCH - index * 3_600_000;
    const lastAt = Math.max(...real.rows.map((r) => r.createdAt));
    const firstAt = Math.min(...real.rows.map((r) => r.createdAt));
    const shift = updatedAt - 1_000 - lastAt;
    for (const row of real.rows) {
      const content = row.role === 'tool_result' && typeof row.content === 'string' ? capToolResultTextForPersist(row.content) : row.content;
      messages.push({ id: row.id, clientId: row.clientId, sessionId: id, role: row.role, content, toolUseId: row.toolUseId,
        ...(row.agentMeta ? { agentMeta: row.agentMeta } : {}), createdAt: row.createdAt + shift });
    }
    sessions.push({
      id, title: real.title, preview: real.preview, messageCount: real.rows.length,
      createdAt: firstAt + shift - 1_000, updatedAt,
      columns: { ...real.columns, listPreviewRole: real.previewRole, lastActivityAt: updatedAt, lastTurnEndedAt: updatedAt - 1_000 },
    });
  });
  return { sessions, messages };
}
