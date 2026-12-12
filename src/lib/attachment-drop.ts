import { droppedFiles } from './attachment-input';

function installAttachmentDrop(options: {
  contains: (target: EventTarget | null) => boolean;
  enabled: () => boolean;
  highlight: (active: boolean) => void;
  attach: (files: File[]) => void;
  reject: (message: string) => void;
}): () => void {
  const listeners = new AbortController();
  const clear = (): void => options.highlight(false);
  function handle(event: DragEvent): void {
    const data = event.dataTransfer;
    if (!data) return;
    const files = data.types.includes('Files') || data.files.length > 0;
    if (!files && !data.types.includes('text/uri-list')) return;
    event.preventDefault();
    const allowed =
      files && options.enabled() && options.contains(event.target);
    if (event.type === 'dragover') {
      options.highlight(allowed);
      data.dropEffect = allowed ? 'copy' : 'none';
      return;
    }
    clear();
    if (!allowed) return;
    const incoming = droppedFiles(data);
    if (!incoming?.length)
      options.reject('Drop individual files, not folders or links.');
    else options.attach(incoming);
  }
  const { signal } = listeners;
  window.addEventListener('dragover', handle, { capture: true, signal });
  window.addEventListener('drop', handle, { capture: true, signal });
  window.addEventListener(
    'dragleave',
    (event) => {
      if (!options.contains(event.relatedTarget)) clear();
    },
    { signal },
  );
  window.addEventListener('dragend', clear, { signal });
  window.addEventListener('blur', clear, { signal });
  return () => {
    listeners.abort();
    clear();
  };
}

export default installAttachmentDrop;
