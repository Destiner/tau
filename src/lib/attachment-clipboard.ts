async function readClipboardImages(): Promise<File[]> {
  if (!navigator.clipboard?.read) return [];
  const items = await navigator.clipboard.read();
  const files: File[] = [];
  for (const item of items) {
    const type = item.types.find((value) =>
      /^image\/(png|jpeg|webp|gif|avif|bmp)$/.test(value),
    );
    if (!type) continue;
    const blob = await item.getType(type);
    files.push(
      new File(
        [blob],
        `Screenshot.${type === 'image/jpeg' ? 'jpg' : type.slice(6)}`,
        { type },
      ),
    );
  }
  return files;
}

export default readClipboardImages;
