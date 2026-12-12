import {
  attachmentBinary,
  attachmentHelperCommand,
  attachmentText,
} from './attachments';

const command = 'tau-internal-attachments-v1';
const uuid =
  '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const batchPattern = new RegExp(`^/${command} (${uuid})$`);
const chunkSize = 262144;

type Frame = Record<string, unknown>;
type EmitFrame = (runtimeId: string, frame: Frame) => Promise<void>;
interface ManifestFile {
  name: string;
  size: number;
  sha256: string;
}

export interface AttachmentTransferSnapshot {
  discoveries: number;
  chunks: number;
  bytes: number;
  pending: boolean;
  prompts: number;
  wire: string;
  files: { name: string; path: string; size: number; sha256: string }[];
}

/** A Pi-side protocol peer: validates copied bytes before issuing any paths. */
export class AttachmentTransferPeer {
  private runtimeId = '';
  private batchId = '';
  private promptId = '';
  private requestId = '';
  private index = -1;
  private offset = 0;
  private manifest: ManifestFile[] = [];
  private received: Uint8Array[] = [];
  private discoveryReady = false;
  private released = false;
  private state: AttachmentTransferSnapshot = {
    discoveries: 0,
    chunks: 0,
    bytes: 0,
    pending: false,
    prompts: 0,
    wire: '',
    files: [],
  };

  private readonly scenario: string;
  private readonly emit: EmitFrame;

  constructor(scenario: string, emit: EmitFrame) {
    this.scenario = scenario;
    this.emit = emit;
  }

  snapshot(): AttachmentTransferSnapshot {
    return structuredClone(this.state);
  }

  private require(value: unknown): asserts value {
    if (!value)
      throw new Error('Synthetic attachment protocol verification failed.');
  }

  private async input(): Promise<void> {
    this.requestId = `synthetic-attachment-input-${this.index}-${this.offset}`;
    await this.emit(this.runtimeId, {
      type: 'extension_ui_request',
      id: this.requestId,
      method: 'input',
      title: `${command}:${JSON.stringify({ batchId: this.batchId, sessionId: 'session-main', index: this.index, offset: this.offset })}`,
    });
  }

  async consume(
    runtimeId: string,
    request: Frame,
  ): Promise<{ handled: boolean; request: Frame }> {
    if (
      request.type === 'get_commands' &&
      typeof request.id === 'string' &&
      request.id.startsWith('tau-attachments-discover-')
    ) {
      this.require(
        new RegExp(`^tau-attachments-discover-${uuid}$`).test(request.id),
      );
      this.require(!this.batchId && !this.discoveryReady);
      this.state.discoveries++;
      this.discoveryReady = true;
      await this.emit(runtimeId, {
        type: 'response',
        id: request.id,
        command: 'get_commands',
        success: true,
        data: {
          commands:
            this.scenario === 'attachments-missing-helper'
              ? []
              : this.scenario === 'attachments-collision'
                ? [attachmentHelperCommand, attachmentHelperCommand]
                : this.scenario === 'attachments-wrong-provenance'
                  ? [
                      {
                        ...attachmentHelperCommand,
                        sourceInfo: {
                          path: '/fixture/untrusted/tau-reload.ts',
                        },
                      },
                    ]
                  : [attachmentHelperCommand],
        },
      });
      return { handled: true, request };
    }
    if (request.type === 'prompt' && typeof request.message === 'string') {
      const match = batchPattern.exec(request.message);
      if (match) {
        this.require(this.discoveryReady && !this.batchId);
        this.require(
          typeof request.id === 'string' &&
            new RegExp(`^tau-attachments-${uuid}$`).test(request.id),
        );
        this.runtimeId = runtimeId;
        this.batchId = match[1]!;
        this.promptId = request.id;
        await this.input();
        return { handled: true, request };
      }
      this.require(
        this.released &&
          this.state.pending === false &&
          runtimeId === this.runtimeId,
      );
      const text = attachmentText(this.scenario).trim();
      const suffix = `Attached files:\n${this.state.files.map((file) => file.path).join('\n')}`;
      const expected =
        (text ? text + (text === '/synthetic' ? ' ' : '\n\n') : '') + suffix;
      this.require(request.message === expected);
      this.require(this.state.prompts === 0);
      this.state.prompts++;
      this.state.wire = request.message;
      if (
        this.scenario === 'attachments-steer' ||
        this.scenario === 'attachments-follow-up'
      ) {
        await this.emit(runtimeId, {
          type: 'queue_update',
          steering:
            this.scenario === 'attachments-steer' ? [request.message] : [],
          followUp:
            this.scenario === 'attachments-follow-up' ? [request.message] : [],
        });
      }
      if (
        ![
          'attachments-command',
          'attachments-rejected',
          'attachments-steer',
          'attachments-follow-up',
        ].includes(this.scenario)
      ) {
        await this.emit(runtimeId, {
          type: 'message_end',
          message: { role: 'user', content: request.message },
        });
      }
      return {
        handled: false,
        request: { ...request, message: 'ATTACHMENT_WIRE_VERIFIED' },
      };
    }
    if (request.type === 'extension_ui_response') {
      this.require(
        runtimeId === this.runtimeId &&
          request.id === this.requestId &&
          typeof request.value === 'string',
      );
      const value = request.value;
      if (this.index === -1) {
        const manifest: unknown = JSON.parse(value);
        this.require(
          typeof manifest === 'object' &&
            manifest !== null &&
            'files' in manifest &&
            Array.isArray(manifest.files),
        );
        this.manifest = manifest.files as ManifestFile[];
        const expected = [attachmentBinary(), new Uint8Array()];
        this.require(this.manifest.length === expected.length);
        for (let index = 0; index < expected.length; index++) {
          const file = this.manifest[index]!;
          const bytes = expected[index]!;
          const digest = await crypto.subtle.digest(
            'SHA-256',
            new Uint8Array(bytes),
          );
          const hex = Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, '0'),
          ).join('');
          this.require(
            file.name === 'synthetic data.bin' &&
              file.size === bytes.length &&
              file.sha256 === hex,
          );
          this.received.push(new Uint8Array(bytes.length));
        }
        this.index = 0;
      } else {
        const raw = atob(value);
        const expectedSize = Math.min(
          chunkSize,
          this.manifest[this.index]!.size - this.offset,
        );
        this.require(raw.length === expectedSize && btoa(raw) === value);
        const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
        this.received[this.index]!.set(bytes, this.offset);
        this.offset += bytes.length;
        this.state.chunks++;
        this.state.bytes += bytes.length;
      }
      while (
        this.index < this.manifest.length &&
        this.offset === this.manifest[this.index]!.size
      ) {
        const bytes = this.received[this.index]!;
        const expected =
          this.index === 0 ? attachmentBinary() : new Uint8Array();
        this.require(
          bytes.length === expected.length &&
            bytes.every((byte, index) => byte === expected[index]),
        );
        this.index++;
        this.offset = 0;
      }
      if (this.index < this.manifest.length) await this.input();
      else this.state.pending = true;
      return { handled: true, request };
    }
    return { handled: false, request };
  }

  async release(): Promise<void> {
    this.require(this.state.pending && !this.released);
    this.released = true;
    const root =
      this.scenario === 'attachments-ssh'
        ? '/remote/tmp/tau-attachments-123-test01'
        : '/tmp/tau-attachments-123-test01';
    this.state.files = this.manifest.map((file, index) => ({
      ...file,
      name: `${index + 1}-synthetic_data.bin`,
      path: `${root}/${this.batchId}/${index + 1}-synthetic_data.bin`,
    }));
    const result = {
      batchId: this.batchId,
      sessionId: 'session-main',
      files: this.state.files,
      suffix: `Attached files:\n${this.state.files.map((file) => file.path).join('\n')}`,
    };
    await this.emit(this.runtimeId, {
      type: 'extension_ui_request',
      id: 'synthetic-attachment-status',
      method: 'setStatus',
      statusKey: command,
      statusText: JSON.stringify(
        this.scenario === 'attachments-bad-status'
          ? { ...result, suffix: 'invalid suffix' }
          : result,
      ),
    });
    // Upload completion is not admission: the separate user prompt still needs its own response.
    this.state.pending = false;
    await this.emit(this.runtimeId, {
      type: 'response',
      id: this.promptId,
      command: 'prompt',
      success: this.scenario !== 'attachments-helper-rejected',
    });
  }

  verify(): void {
    if (this.scenario === 'attachments-intake')
      this.require(this.state.discoveries === 0 && this.state.prompts === 0);
    else if (
      [
        'attachments-missing-helper',
        'attachments-collision',
        'attachments-wrong-provenance',
      ].includes(this.scenario)
    )
      this.require(
        this.state.discoveries === 1 &&
          !this.batchId &&
          this.state.prompts === 0,
      );
    else {
      this.require(
        this.released && this.state.chunks === 2 && this.state.bytes === 262149,
      );
      this.require(
        this.state.prompts ===
          ([
            'attachments-cancel',
            'attachments-bad-status',
            'attachments-helper-rejected',
          ].includes(this.scenario)
            ? 0
            : 1),
      );
    }
  }
}
