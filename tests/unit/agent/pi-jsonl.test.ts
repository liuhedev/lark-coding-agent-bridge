import { describe, expect, it } from 'vitest';
import { PiJsonlTranslator } from '../../../src/agent/pi/jsonl.js';

describe('Pi JSONL translator', () => {
  it('translates session, text deltas, tool events, and normal completion', () => {
    const t = new PiJsonlTranslator();

    expect(
      t.translate({ type: 'session', version: 3, id: 'sess-1', cwd: '/repo', timestamp: '0' }),
    ).toEqual([{ type: 'system', sessionId: 'sess-1', cwd: '/repo' }]);

    expect(t.translate({ type: 'agent_start' })).toEqual([]);
    expect(t.translate({ type: 'turn_start' })).toEqual([]);

    expect(
      t.translate({
        type: 'message_update',
        usage: { input_tokens: 12, output_tokens: 34 },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hel' },
      }),
    ).toEqual([{ type: 'text', delta: 'Hel' }]);
    expect(
      t.translate({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'lo' },
      }),
    ).toEqual([{ type: 'text', delta: 'lo' }]);
    expect(
      t.translate({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hm...' },
      }),
    ).toEqual([{ type: 'thinking', delta: 'hm...' }]);

    expect(
      t.translate({
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'bash',
        args: { command: 'pwd' },
      }),
    ).toEqual([{ type: 'tool_use', id: 'tool-1', name: 'bash', input: { command: 'pwd' } }]);
    expect(
      t.translate({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        toolName: 'bash',
        result: '/repo\n',
        isError: false,
      }),
    ).toEqual([{ type: 'tool_result', id: 'tool-1', output: '/repo\n', isError: false }]);

    // message_end carries the authoritative full text; since deltas were
    // already streamed it must NOT duplicate them.
    expect(
      t.translate({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hello' }],
        },
      }),
    ).toEqual([]);

    expect(t.translate({ type: 'turn_end', message: { content: [] } })).toEqual([
      { type: 'usage', inputTokens: 12, outputTokens: 34 },
      { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
    ]);
  });

  it('falls back to the full text from message_end when no text_delta was streamed', () => {
    const t = new PiJsonlTranslator();
    expect(t.translate({ type: 'session', id: 's-1' })).toEqual([{ type: 'system', sessionId: 's-1' }]);
    expect(
      t.translate({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'first ' },
            { type: 'text', text: 'answer' },
          ],
        },
      }),
    ).toEqual([{ type: 'final_text', content: 'first answer' }]);
    expect(t.translate({ type: 'agent_end' })).toEqual([
      { type: 'done', sessionId: 's-1', terminationReason: 'normal' },
    ]);
  });

  it('emits usage + done on normal completion and includes session id', () => {
    const t = new PiJsonlTranslator();
    t.translate({ type: 'session', id: 's-9' });
    expect(
      t.translate({
        type: 'turn_end',
        message: { content: [] },
      }),
    ).toEqual([{ type: 'done', sessionId: 's-9', terminationReason: 'normal' }]);
  });

  it('reports a failure when the stream ends without a terminal event', () => {
    const t = new PiJsonlTranslator();
    t.translate({ type: 'session', id: 's-2' });
    expect(t.finish('failed')).toEqual([
      {
        type: 'error',
        message: 'pi stream ended before a terminal event',
        terminationReason: 'failed',
      },
    ]);
    // terminal: no further events accepted
    expect(t.translate({ type: 'message_end', message: { content: [] } })).toEqual([]);
  });

  it('includes the last error message in the terminal failure', () => {
    const t = new PiJsonlTranslator();
    t.translate({ type: 'error', message: 'model unavailable' });
    expect(t.finish('failed')).toEqual([
      {
        type: 'error',
        message: 'pi stream ended before a terminal event: model unavailable',
        terminationReason: 'failed',
      },
    ]);
  });

  it('emits interrupted done with a session id', () => {
    const t = new PiJsonlTranslator();
    t.translate({ type: 'session', id: 's-3' });
    expect(t.finish('interrupted')).toEqual([
      { type: 'done', sessionId: 's-3', terminationReason: 'interrupted' },
    ]);
  });

  it('emits usage tokens in the done sequence', () => {
    const t = new PiJsonlTranslator();
    t.translate({ type: 'session', id: 's-4' });
    t.translate({
      type: 'message_update',
      usage: { input_tokens: 7, output_tokens: 8, cached_input_tokens: 1, reasoning_output_tokens: 2 },
      assistantMessageEvent: { type: 'text_delta', delta: 'x' },
    });
    const events = t.translate({ type: 'turn_end', message: { content: [] } });
    expect(events).toEqual([
      {
        type: 'usage',
        inputTokens: 7,
        outputTokens: 8,
        cachedInputTokens: 1,
        reasoningOutputTokens: 2,
      },
      { type: 'done', sessionId: 's-4', terminationReason: 'normal' },
    ]);
  });

  it('ignores unknown events and counts protocol drift', () => {
    const t = new PiJsonlTranslator();
    t.translate({ type: 'queue_update' });
    t.translate({ notAnEvent: true });
    expect(t.protocolDrift()).toEqual({ unknownEvents: 1, anomalies: 1 });
  });
});
