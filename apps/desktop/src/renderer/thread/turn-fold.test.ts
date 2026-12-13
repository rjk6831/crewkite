import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentEvent, ChatThreadRead } from '@crewkite/contracts';
import {
  initialThreadState as initialThread,
  liveSignals,
  reduceThread,
  threadItems,
} from './thread-state.ts';
import { applyEvent, blankTurn, replySource, runLabel, viewBlocks } from './turn-fold.ts';

// Claim: a turn's blocks read in the order they arrived, also when a client sends a later message
// under an item id it used before (H6).
test('a later message under a reused item id lands after the tool calls that came before it', () => {
  const turnId = 'trn_01M51M322B2AEBXD9MA74CBCFM';
  const events: AgentEvent[] = [
    { type: 'text.delta', turnId, itemId: 'm', text: 'I will read the files.' },
    { type: 'text.completed', turnId, itemId: 'm', text: 'I will read the files.' },
    { type: 'tool.started', turnId, callId: 'c1', kind: 'read', title: 'src/money.js', input: {} },
    { type: 'tool.completed', turnId, callId: 'c1', status: 'ok' },
    { type: 'text.delta', turnId, itemId: 'm', text: 'The total ' },
    { type: 'text.delta', turnId, itemId: 'm', text: 'rounds once.' },
    { type: 'text.completed', turnId, itemId: 'm', text: 'The total rounds once.' },
    // A repeat of the finished text changes nothing.
    { type: 'text.completed', turnId, itemId: 'm', text: 'The total rounds once.' },
    { type: 'text.completed', turnId, itemId: 'm', text: 'The total rounds once. So does tax.' },
  ];
  const view = events.reduce(applyEvent, blankTurn(turnId));
  assert.deepEqual(
    view.blocks.map((block) =>
      block.kind === 'text' ? `text:${block.text}` : `${block.kind}:${block.id}`,
    ),
    [
      'text:I will read the files.',
      'tool:tool:c1',
      'text:The total rounds once.',
      'text:The total rounds once. So does tax.',
    ],
  );
});

test('one open text item reads in paragraphs around the calls, live and on replay', () => {
  const turnId = 'trn_01M51M322B2AEBXD9MA74CBCFM';
  const first = 'I see changes worth making.';
  const answer = 'demo-shop handles orders.';
  const events: AgentEvent[] = [
    { type: 'text.delta', turnId, itemId: 'm', text: first },
    { type: 'tool.started', turnId, callId: 'd', kind: 'other', title: 'list_dir' },
    { type: 'tool.completed', turnId, callId: 'd', status: 'ok' },
    { type: 'tool.started', turnId, callId: 'r', kind: 'read', title: 'read_file' },
    { type: 'tool.completed', turnId, callId: 'r', status: 'ok' },
    { type: 'tool.started', turnId, callId: 's', kind: 'search', title: 'search_tool' },
    { type: 'tool.completed', turnId, callId: 's', status: 'ok' },
    { type: 'text.delta', turnId, itemId: 'm', text: 'demo-shop ' },
    { type: 'text.delta', turnId, itemId: 'm', text: 'handles orders.' },
  ];
  const live = events.reduce(applyEvent, blankTurn(turnId));
  assert.equal(replySource(live.blocks), `${first}\n\n${answer}`);
  for (const [stream, text, expected = answer] of [
    [events.slice(0, -2), answer],
    [events.slice(0, -2), first + answer],
    [events, answer],
    [
      [...events.slice(0, -2), { type: 'text.delta', turnId, itemId: 'm', text: 'orders.' }],
      answer,
    ],
    [events, 'Revised summary.\n\nDetails.', 'Revised summary.\n\nDetails.'],
    [events, first + answer],
    [events, [first, answer].join('\n\n')],
    [events, `${first}demo-shop handles payments.`, 'demo-shop handles payments.'],
  ] as const) {
    const complete = { type: 'text.completed', turnId, itemId: 'm', text } as const;
    const earlier = { ...complete, text: 'Earlier.' };
    for (const before of [[], [earlier]]) {
      const view = [...before, ...stream, complete, complete].reduce(applyEvent, blankTurn(turnId));
      assert.deepEqual(
        viewBlocks(view.blocks, true).map((block) =>
          block.kind === 'text' ? block.text : block.kind === 'run' ? runLabel(block) : block.id,
        ),
        [
          ...before.map((item) => item.text),
          first,
          'Read 1 file, listed 1 folder, searched once',
          expected,
        ],
      );
    }
  }

  const final = 'I would test discounts.';
  const three: AgentEvent[] = [
    ...events,
    { type: 'tool.started', turnId, callId: 'c', kind: 'command', title: 'Check tests' },
    { type: 'tool.completed', turnId, callId: 'c', status: 'ok' },
    { type: 'text.delta', turnId, itemId: 'm', text: 'I would test.' },
  ];
  for (const [stream, text] of [
    [three, [first, answer, final].join('\n\n')],
    [three, first + answer + final],
    [three.slice(0, -1), [first, answer, final].join('\n\n')],
    [three, `${first}${answer}\n\n${final}`],
  ] as const) {
    const complete = { type: 'text.completed', turnId, itemId: 'm', text } as const;
    const view = [...stream, complete, complete].reduce(applyEvent, blankTurn(turnId));
    assert.equal(replySource(view.blocks), [first, answer, final].join('\n\n'));
  }
  // A repeated completion must keep the same blocks, even if a punctuation
  // delta also matches the end of a later paragraph.
  const exact: AgentEvent[] = [
    { type: 'text.delta', turnId, itemId: 'm', text: 'I will check' },
    ...events.slice(1, 3),
    { type: 'text.delta', turnId, itemId: 'm', text: '.' },
    ...events.slice(3, 5),
    { type: 'text.delta', turnId, itemId: 'm', text: '\n\nThe total rounds once.' },
  ];
  const shown = exact.reduce(applyEvent, blankTurn(turnId));
  const order = (view: typeof shown) =>
    view.blocks.map((block) => (block.kind === 'text' ? block.text : block.id));
  const confirmed = applyEvent(shown, {
    type: 'text.completed',
    turnId,
    itemId: 'm',
    text: 'I will check.\n\nThe total rounds once.',
  });
  assert.deepEqual(order(confirmed), order(shown));

  const repeated = `Build passed. ${answer}`;
  for (const separator of ['', '\n\n']) {
    const parts = [first, answer, repeated];
    const stream: AgentEvent[] = [
      { type: 'text.delta', turnId, itemId: 'm', text: 'I see changes worth ' },
      ...three.slice(1, -1),
      { type: 'text.delta', turnId, itemId: 'm', text: repeated },
      { type: 'text.completed', turnId, itemId: 'm', text: parts.join(separator) },
    ];
    const view = stream.reduce(applyEvent, blankTurn(turnId));
    assert.equal(replySource(view.blocks), parts.join('\n\n'));
  }

  // Some providers put the separator in a delta. A final item can also supply the last
  // letters of the paragraph before the tool, when the following paragraph arrived intact.
  const paragraphs = [first, answer, final];
  for (const [chunks, text, endsWithTool = false] of [
    [[first, `\n\n${answer}`, final], `${first}\n\n${answer}${final}`],
    [[`${first}\r\n`, `\r\n${answer}\n`, `\n${final}`], `${first}\r\n\r\n${answer}\n\n${final}`],
    [[first.slice(0, -1), answer], first + answer],
    [[first.slice(0, -2), answer], first + answer],
    [['I see changes worth ', answer], first + answer],
    [['I see changes worth', answer], first + answer],
    [['I see changes', 'orders.'], [first, answer].join('\n\n')],
    [['I see changes', 'orders.', final], [first, answer, final].join('\r\n\r\n')],
    [[first, 'orders.'], first + answer],
    [[first, 'orders.'], first + answer, true],
    [[first, 'demo-shop handles payments.'], first + answer, true],
    [[first, 'demo-shop handles payments.'], [first, answer, final].join('\n\n'), true],
    [['I see room for changes.', answer], first + answer],
    [['I see room for changes.', answer], [first, answer].join(' ')],
    [[first, answer], [first, answer].join(' ')],
    [[first.slice(0, -2), answer], [first, answer].join(' ')],
    [['I see room for changes.', answer], [first, answer].join('\n\n')],
    [[first.slice(0, -2)], [first, answer].join('\n\n'), true],
    [[first.slice(0, -1)], first, true],
    [[first.slice(0, -1)], [first, answer].join('\n\n'), true],
    [[first, 'orders.'], first + answer + final, true],
    [[first, 'orders.', final], first + answer + final],
    [[first, 'orders.', final], [first, answer, final].join('\n\n')],
    [[first.slice(0, -2), `\n\n${answer}`, final], first + answer + final],
  ] as const) {
    const stream: AgentEvent[] = [];
    for (const [index, text] of chunks.entries()) {
      if (index > 0)
        stream.push({
          type: 'tool.started',
          turnId,
          callId: String(index),
          kind: 'read',
          title: 'Read',
        });
      stream.push({ type: 'text.delta', turnId, itemId: 'item', text });
    }
    if (endsWithTool)
      stream.push({ type: 'tool.started', turnId, callId: 'last', kind: 'read', title: 'Read' });
    const end = { type: 'text.completed', turnId, itemId: 'item', text } as const;
    const { blocks } = [...stream, end, end].reduce(applyEvent, blankTurn(turnId));
    const parts = paragraphs.slice(0, text === first ? 1 : text.endsWith(final) ? 3 : 2);
    assert.equal(replySource(blocks), parts.join('\n\n'));
    assert.deepEqual(
      blocks.flatMap((b) => (b.kind === 'text' ? [b.text.trim()] : [])),
      parts,
    );
  }
});

// Claim: once the controller says a turn stopped, its history shows no running tool and no ask
// with live buttons, also when the stream never delivered the turn's end.
test('a turn the controller reports stopped shows nothing running and no open ask', () => {
  const taskId = 'tsk_01M51M322B2AEBXD9MA74CBCFM';
  const turnId = 'trn_01M51M322B2AEBXD9MA74CBCFM';
  const stamp = '2026-11-04T10:00:00.000Z';
  const events: AgentEvent[] = [
    {
      type: 'turn.started',
      turnId,
      family: 'openai',
      model: 'm',
      effort: 'default',
      role: 'assistant',
    },
    { type: 'tool.started', turnId, callId: 'c1', kind: 'command', title: 'sleep 120', input: {} },
    {
      type: 'permission.requested',
      turnId,
      requestId: 'p1',
      callId: null,
      question: 'Run this command?',
      detail: '/bin/sleep 120',
      options: [{ id: 'once', label: 'Allow once', kind: 'allow-once' }],
    },
  ];
  const read: ChatThreadRead = {
    thread: {
      taskId,
      scratchReady: true,
      base: null,
      selection: null,
      permissionPolicy: 'ask',
      sessions: [],
      activeTurnId: null,
      autoHandoff: false,
      handoffMode: 'most-left',
      crew: null,
      flightMode: 'manual',
      crewChain: null,
      queued: [],
    },
    turns: [
      {
        id: turnId,
        taskId,
        sequence: 0,
        role: 'assistant',
        selection: { family: 'openai', model: 'm', effort: 'default' },
        userMessageId: 'msg_01M51M322B2AEBXD9MA74CBCFM',
        assistantMessageId: null,
        state: 'stopped',
        startedAt: stamp,
        endedAt: stamp,
        failure: null,
        handoffFrom: null,
        rules: null,
        designSystem: null,
        spend: null,
        stopReason: 'stopped',
      },
    ],
    messages: [],
    liveEvents: [],
    cursor: '20',
  };
  let state = reduceThread(initialThread(taskId), {
    type: 'events',
    events: events.map((payload, at) => ({
      type: 'agent.event',
      cursor: String(at + 10),
      taskId,
      payload,
    })),
  });
  state = reduceThread(state, { type: 'loaded', read });
  const items = threadItems(state);
  const found = items.find((item) => item.kind === 'turn');
  assert.ok(found?.kind === 'turn');
  const { turn } = found;
  assert.equal(turn.ended, true);
  assert.equal(turn.status, 'stopped');
  const tool = turn.blocks.find((block) => block.kind === 'tool');
  assert.equal(tool?.kind === 'tool' && tool.status, 'stopped');
  assert.equal(liveSignals(items).requests.size, 0);
});
