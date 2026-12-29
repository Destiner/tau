const TEXT_PREVIEW_LIMIT = 512 * 1024;

type FilePreviewKind = 'text' | 'image' | 'pdf' | 'video' | 'audio' | 'object';
type TextPreviewPresentation = 'source' | 'markdown';

interface TextFilePreviewType {
  kind: 'text';
  language?: string;
  mediaType: string;
  presentation: TextPreviewPresentation;
}

interface MediaFilePreviewType {
  kind: Exclude<FilePreviewKind, 'text'>;

  language?: string;
  mediaType: string;
}

type FilePreviewType = TextFilePreviewType | MediaFilePreviewType;

const TEXT_EXTENSIONS = new Map<string, string | undefined>([
  ['bash', 'bash'],
  ['cjs', 'javascript'],
  ['css', 'css'],
  ['csv', undefined],
  ['diff', 'diff'],
  ['go', 'go'],
  ['htm', 'html'],
  ['html', 'html'],
  ['ini', undefined],
  ['js', 'javascript'],
  ['json', 'json'],
  ['jsonl', 'json'],
  ['jsx', 'tsx'],
  ['log', undefined],
  ['markdown', 'markdown'],
  ['md', 'markdown'],
  ['mdx', 'markdown'],
  ['mjs', 'javascript'],
  ['patch', 'diff'],
  ['properties', undefined],
  ['py', 'python'],
  ['rs', 'rust'],
  ['sh', 'bash'],
  ['sql', undefined],
  ['toml', 'toml'],
  ['ts', 'typescript'],
  ['tsx', 'tsx'],
  ['txt', undefined],
  ['vue', 'vue'],
  ['xml', undefined],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['zsh', 'bash'],
]);

const MARKDOWN_EXTENSIONS = new Set(['markdown', 'md']);
const MARKDOWN_NAMES = new Set(['readme']);

const TEXT_NAMES = new Map<string, string | undefined>([
  ['dockerfile', 'bash'],
  ['gemfile', undefined],
  ['license', undefined],
  ['makefile', undefined],
  ['readme', 'markdown'],
  ['.editorconfig', undefined],
  ['.env', undefined],
  ['.gitattributes', undefined],
  ['.gitignore', undefined],
  ['.npmrc', undefined],
]);

const IMAGE_TYPES = new Map([
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['gif', 'image/gif'],
  ['ico', 'image/x-icon'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['svg', 'image/svg+xml'],
  ['webp', 'image/webp'],
]);

const VIDEO_TYPES = new Map([
  ['m4v', 'video/x-m4v'],
  ['mov', 'video/quicktime'],
  ['mp4', 'video/mp4'],
  ['ogv', 'video/ogg'],
  ['webm', 'video/webm'],
]);

const AUDIO_TYPES = new Map([
  ['aac', 'audio/aac'],
  ['flac', 'audio/flac'],
  ['m4a', 'audio/mp4'],
  ['mp3', 'audio/mpeg'],
  ['oga', 'audio/ogg'],
  ['ogg', 'audio/ogg'],
  ['wav', 'audio/wav'],
]);

function extension(filename: string): string {
  const index = filename.lastIndexOf('.');
  return index > 0 ? filename.slice(index + 1).toLowerCase() : '';
}

/** Classifies by the provided display name; file contents are never sniffed. */
function classifyFilePreview(filename: string): FilePreviewType {
  const name = filename.toLowerCase();
  const ext = extension(name);

  if (TEXT_NAMES.has(name)) {
    return {
      kind: 'text',
      language: TEXT_NAMES.get(name),
      mediaType: 'text/plain;charset=utf-8',
      presentation: MARKDOWN_NAMES.has(name) ? 'markdown' : 'source',
    };
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return {
      kind: 'text',
      language: TEXT_EXTENSIONS.get(ext),
      mediaType: 'text/plain;charset=utf-8',
      presentation: MARKDOWN_EXTENSIONS.has(ext) ? 'markdown' : 'source',
    };
  }
  const image = IMAGE_TYPES.get(ext);
  if (image) return { kind: 'image', mediaType: image };
  if (ext === 'pdf') return { kind: 'pdf', mediaType: 'application/pdf' };
  const video = VIDEO_TYPES.get(ext);
  if (video) return { kind: 'video', mediaType: video };
  const audio = AUDIO_TYPES.get(ext);
  if (audio) return { kind: 'audio', mediaType: audio };
  return { kind: 'object', mediaType: 'application/octet-stream' };
}

export { TEXT_PREVIEW_LIMIT, classifyFilePreview };
