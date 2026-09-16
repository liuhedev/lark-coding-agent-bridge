import type { AgentEvent } from '../types';
import { log } from '../../core/logger';

export type PiFinishReason = 'failed' | 'interrupted' | 'timeout';

export interface ProtocolDriftState {
  unknownEvents: number;
  anomalies: number;
}

interface PiUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningOutputTokens?: number;
}

/**
 * Translates Pi's `--mode json` newline-delimited event stream
 * (see `packages/coding-agent/docs/json.md` in earendil-works/pi) into the
 * bridge's {@link AgentEvent} vocabulary.
 *
 * Wire events consumed:
 * - `session`         -> system (carries the session id + cwd)
 * - `message_update`  -> text / thinking deltas, or toolcall_start
 * - `message_end`     -> authoritative assistant message (final text fallback)
 * - `tool_execution_start` / `tool_execution_end` -> tool_use / tool_result
 * - `turn_end` / `agent_end` -> done (normal)
 * - `error`           -> non-terminal error (kept for the terminal message)
 *
 * Streaming policy mirrors the Claude adapter: text deltas are streamed as
 * progress, and only if a provider emits no `text_delta` at all do we fall back
 * to the full text carried by `message_end` / `turn_end` (so the answer is
 * never silently dropped).
 */
export class PiJsonlTranslator {
  private sessionId: string | undefined;
  private terminal = false;
  private lastNonTerminalError: string | undefined;
  private usage: PiUsage = {};
  private readonly drift: ProtocolDriftState = {
    unknownEvents: 0,
    anomalies: 0,
  };
  /** Text already streamed via `message_update`; guards against duplication. */
  private streamedText = '';

  translate(raw: unknown): AgentEvent[] {
    if (this.terminal) return [];
    if (!isRecord(raw) || typeof raw.type !== 'string') {
      this.drift.anomalies++;
      return [];
    }

    switch (raw.type) {
      case 'session':
        return this.translateSession(raw);
      case 'agent_start':
      case 'turn_start':
      case 'message_start':
        return [];
      case 'message_update':
        return this.translateMessageUpdate(raw);
      case 'message_end':
        return this.translateMessageEnd(raw);
      case 'tool_execution_start':
        return this.translateToolExecutionStart(raw);
      case 'tool_execution_end':
        return this.translateToolExecutionEnd(raw);
      case 'turn_end':
        return this.translateTurnEnd(raw);
      case 'agent_end':
        return this.translateAgentEnd();
      case 'error':
        return this.translateNonTerminalError(raw);
      default:
        this.drift.unknownEvents++;
        log.warn('pi-jsonl', 'unknown_event', { eventType: raw.type });
        return [];
    }
  }

  finish(reason: PiFinishReason = 'failed'): AgentEvent[] {
    if (this.terminal) return [];
    this.terminal = true;
    if (reason === 'failed') {
      const detail = this.lastNonTerminalError ? `: ${this.lastNonTerminalError}` : '';
      return [
        {
          type: 'error',
          message: truncate(`pi stream ended before a terminal event${detail}`, 4096),
          terminationReason: 'failed',
        },
      ];
    }
    return emitDone(this.usage, this.sessionId, reason);
  }

  fail(message: string): AgentEvent[] {
    if (this.terminal) return [];
    this.terminal = true;
    return [
      { type: 'error', message: truncate(message, 4096), terminationReason: 'failed' },
    ];
  }

  protocolDrift(): ProtocolDriftState {
    return { ...this.drift };
  }

  terminalEmitted(): boolean {
    return this.terminal;
  }

  private translateSession(raw: Record<string, unknown>): AgentEvent[] {
    const id = stringValue(raw.id ?? raw.sessionId);
    if (!id) {
      this.drift.anomalies++;
      return [];
    }
    this.sessionId = id;
    const cwd = stringValue(raw.cwd);
    return [
      {
        type: 'system',
        sessionId: id,
        ...(cwd ? { cwd } : {}),
      },
    ];
  }

  private translateMessageUpdate(raw: Record<string, unknown>): AgentEvent[] {
    const usage = recordValue(raw.usage);
    if (usage) {
      this.usage = {
        inputTokens: numberValue(usage.input_tokens ?? usage.inputTokens),
        outputTokens: numberValue(usage.output_tokens ?? usage.outputTokens),
        cachedInputTokens: numberValue(usage.cached_input_tokens ?? usage.cachedInputTokens),
        reasoningOutputTokens: numberValue(
          usage.reasoning_output_tokens ?? usage.reasoningOutputTokens,
        ),
      };
    }

    const asst = recordValue(raw.assistantMessageEvent);
    if (!asst) return [];
    const kind = stringValue(asst.type);
    if (kind === 'text_delta') {
      const delta = stringValue(asst.delta);
      if (delta) {
        this.streamedText += delta;
        return [{ type: 'text', delta }];
      }
      return [];
    }
    if (kind === 'thinking_delta') {
      const delta = stringValue(asst.delta);
      return delta ? [{ type: 'thinking', delta }] : [];
    }
    if (kind === 'toolcall_start') {
      const id = stringValue(asst.id);
      const name = stringValue(asst.toolName);
      if (!id || !name) {
        this.drift.anomalies++;
        return [];
      }
      return [{ type: 'tool_use', id, name, input: asst.args }];
    }
    return [];
  }

  private translateMessageEnd(raw: Record<string, unknown>): AgentEvent[] {
    const message = recordValue(raw.message);
    if (!message) return [];
    const text = messageText(message);
    if (text && !this.streamedText) {
      this.streamedText = text;
      return [{ type: 'final_text', content: text }];
    }
    return [];
  }

  private translateToolExecutionStart(raw: Record<string, unknown>): AgentEvent[] {
    const id = stringValue(raw.toolCallId);
    const name = stringValue(raw.toolName);
    if (!id || !name) {
      this.drift.anomalies++;
      return [];
    }
    return [{ type: 'tool_use', id, name, input: raw.args }];
  }

  private translateToolExecutionEnd(raw: Record<string, unknown>): AgentEvent[] {
    const id = stringValue(raw.toolCallId);
    if (!id) {
      this.drift.anomalies++;
      return [];
    }
    return [
      {
        type: 'tool_result',
        id,
        output: stringifyResult(raw.result),
        isError: raw.isError === true,
      },
    ];
  }

  private translateTurnEnd(raw: Record<string, unknown>): AgentEvent[] {
    this.terminal = true;
    const message = recordValue(raw.message);
    const text = message ? messageText(message) : undefined;
    if (text && !this.streamedText) {
      this.streamedText = text;
      return [
        { type: 'final_text', content: text },
        ...emitDone(this.usage, this.sessionId, 'normal'),
      ];
    }
    return emitDone(this.usage, this.sessionId, 'normal');
  }

  private translateAgentEnd(): AgentEvent[] {
    if (this.terminal) return [];
    this.terminal = true;
    return emitDone(this.usage, this.sessionId, 'normal');
  }

  private translateNonTerminalError(raw: Record<string, unknown>): AgentEvent[] {
    const message = errorMessage(raw, 'pi error');
    this.lastNonTerminalError = message;
    log.warn('pi-jsonl', 'error_event', { message: truncate(message, 500) });
    return [];
  }
}

function emitDone(
  usage: PiUsage,
  sessionId: string | undefined,
  reason: 'normal' | 'interrupted' | 'timeout',
): AgentEvent[] {
  const events: AgentEvent[] = [];
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  const cachedInputTokens = usage.cachedInputTokens;
  const reasoningOutputTokens = usage.reasoningOutputTokens;
  if (
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cachedInputTokens !== undefined ||
    reasoningOutputTokens !== undefined
  ) {
    events.push({
      type: 'usage',
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    });
  }
  events.push({ type: 'done', ...(sessionId ? { sessionId } : {}), terminationReason: reason });
  return events;
}

function messageText(message: Record<string, unknown>): string | undefined {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
}

function stringifyResult(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function errorMessage(raw: Record<string, unknown>, fallback: string): string {
  const nested = recordValue(raw.error);
  return (
    stringValue(raw.message) ??
    stringValue(nested?.message) ??
    stringValue(raw.error) ??
    fallback
  );
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
