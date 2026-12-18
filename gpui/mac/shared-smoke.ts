import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { parseAttachmentReferences } from '../../src/lib/attachment-references';

type ObjectValue = Record<string, unknown>;

function object(value: unknown): ObjectValue {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as ObjectValue;
}

function array(value: unknown): unknown[] {
  assert(Array.isArray(value));
  return value as unknown[];
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  return array(value)
    .map((value) => {
      const part = object(value);
      assert(part.type === 'text' && typeof part.text === 'string');
      return part.text;
    })
    .join('');
}

async function body(request: IncomingMessage): Promise<ObjectValue> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    assert(size <= 1024 * 1024);
    chunks.push(bytes);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
}

export default function sharedFixture(
  poison: string,
  temporary: string,
): {
  handle: (request: IncomingMessage, response: ServerResponse) => void;
  verify: () => void;
} {
  let requests = 0;
  let replies = 0;
  let calls = 0;
  let traffic = 0;
  let initialized = 0;
  let listed = 0;
  let failed = false;
  let nonce: string | undefined;
  const seen = new Set<string>();
  const stage = (
    value:
      | 'shared-mcp'
      | 'shared-model'
      | 'shared-call'
      | 'shared-result'
      | 'shared-read'
      | 'shared-rejected',
  ): void => {
    if (seen.has(value)) return;
    seen.add(value);
    console.log(`smoke: ${value}`);
  };
  const toolName = 'mcp__trial__probe';
  const callId = 'call_desktop_probe';
  const toolCall = {
    id: callId,
    type: 'function',
    function: { name: toolName, arguments: '{}' },
  };

  const readCall = {
    id: 'call_desktop_read',
    type: 'function',
    function: {
      name: 'read',
      arguments: JSON.stringify({ path: 'sample.txt' }),
    },
  };

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    assert(++traffic <= 32);
    assert(request.url === '/mcp' || request.url === '/v1/chat/completions');
    if (request.url === '/mcp' && request.method === 'GET') {
      response.writeHead(405);
      response.end();
      return;
    }
    assert(request.method === 'POST');
    const payload = await body(request);
    assert(!JSON.stringify(payload).includes(poison));
    if (request.url === '/mcp') {
      assert(request.headers.authorization === 'Bearer tau-fixture-mcp');
      assert(payload.jsonrpc === '2.0');
      if (payload.method === 'notifications/initialized') {
        assert(initialized && payload.id === undefined);
        response.writeHead(202);
        response.end();
        return;
      }
      assert(typeof payload.id === 'string' || typeof payload.id === 'number');
      let result: ObjectValue;
      if (payload.method === 'initialize') {
        const params = object(payload.params);
        assert(typeof params.protocolVersion === 'string');
        assert(++initialized <= 2);
        if (initialized === 2) assert(replies === 3);
        result = {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'trial', version: '1.0.0' },
        };
        stage('shared-mcp');
      } else if (payload.method === 'tools/list') {
        assert(++listed === initialized);
        result = {
          tools: [
            {
              name: 'probe',
              description: 'Synthetic probe',
              inputSchema: {
                type: 'object',
                properties: {},
                additionalProperties: false,
              },
            },
          ],
        };
      } else {
        assert(payload.method === 'tools/call' && initialized && listed);
        assert(requests === 1 && replies === 1 && calls === 0);
        const params = object(payload.params);
        assert(params.name === 'probe');
        assert.deepEqual(params.arguments, {});
        calls++;
        // Only actual tool traffic can reveal this challenge to the model.
        nonce = randomBytes(24).toString('hex');
        result = { content: [{ type: 'text', text: nonce }], isError: false };
        stage('shared-call');
      }
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      return;
    }

    requests++;
    assert(requests <= 3);
    assert(request.headers.authorization === 'Bearer tau-fixture-auth');
    assert(payload.model === 'tau-live' && payload.stream === true);
    const messages = array(payload.messages).map(object);
    const users = messages.filter((message) => message.role === 'user');
    assert(users.length === 2 && text(users[0]?.content) === 'Earlier prompt');
    const upload = parseAttachmentReferences(text(users[1]?.content));
    assert(upload?.text === 'Smoke prompt' && upload.files.length === 1);
    const file = upload.suffix.split('\n')[1]!;
    assert(file.startsWith(temporary + '/') && (await realpath(file)) === file);
    assert.equal(await readFile(file, 'utf8'), 'trial checkout content');
    const names = array(payload.tools).map(
      (value) => object(object(value).function).name,
    );
    assert(names.includes(toolName) && names.includes('read'));
    assert(
      !names.some((name) =>
        ['bash', 'write', 'edit', 'tool_search'].includes(String(name)),
      ),
    );
    assert(
      !names.some(
        (name) => typeof name === 'string' && name.startsWith('mcp__project__'),
      ),
    );
    const history = messages.filter(
      (message) => message.role !== 'system' && message.role !== 'developer',
    );
    assert.equal(history[1]?.role, 'assistant');
    assert.equal(text(history[1]?.content), 'Earlier reply');
    const conversation = history.slice(2);
    if (requests === 1) {
      assert(initialized === 1 && listed === 1 && calls === 0);
      assert.deepEqual(
        conversation.map((message) => message.role),
        ['user'],
      );
      stage('shared-model');
    } else {
      assert(calls === 1 && nonce !== undefined);
      assert.deepEqual(
        conversation.map((message) => message.role),
        requests === 2
          ? ['user', 'assistant', 'tool']
          : ['user', 'assistant', 'tool', 'assistant', 'tool'],
      );
      assert.deepEqual(conversation[1]?.tool_calls, [toolCall]);
      assert(conversation[2]?.tool_call_id === callId);
      assert(text(conversation[2]?.content) === nonce);
      stage('shared-result');
      if (requests === 3) {
        assert.deepEqual(conversation[3]?.tool_calls, [readCall]);
        assert(conversation[4]?.tool_call_id === readCall.id);
        assert(text(conversation[4]?.content) === 'trial checkout content');
        stage('shared-read');
      }
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    const delta = (value: ObjectValue, finish: string | null = null): void => {
      response.write(
        `data: ${JSON.stringify({ id: 'chatcmpl-desktop', object: 'chat.completion.chunk', created: 1700000000, model: 'tau-live', choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`,
      );
    };
    if (requests < 3) {
      const call = requests === 1 ? toolCall : readCall;
      delta({ role: 'assistant', tool_calls: [{ index: 0, ...call }] });
      delta({}, 'tool_calls');
    } else {
      delta({ role: 'assistant', content: '' });
      delta({ content: 'Smoke reply [sample](sample.txt)' });
      delta({}, 'stop');
    }
    response.end('data: [DONE]\n\n');
    replies++;
  }

  return {
    handle: (request, response): void => {
      void handle(request, response).catch(() => {
        failed = true;
        stage('shared-rejected');
        if (!response.headersSent) response.writeHead(400);
        response.end();
      });
    },
    verify: (): void => {
      assert(
        !failed &&
          initialized === 2 &&
          listed === 2 &&
          requests === 3 &&
          replies === 3 &&
          calls === 1,
        'Shared fixture check failed',
      );
    },
  };
}
