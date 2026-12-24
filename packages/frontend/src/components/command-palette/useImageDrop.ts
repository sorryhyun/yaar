import { useCallback, useState, type ClipboardEvent, type DragEvent } from 'react';
import { useDesktopStore } from '@/store';
import { filterImageFiles } from '@/lib/uploadImage';

function readFilesAsDataUrls(files: File[]): Promise<string[]> {
  return Promise.all(
    files.map(
      (file) =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        }),
    ),
  );
}

/** Attaching images to the next message by dropping them on the bar or pasting them. */
export function useImageDrop() {
  const addAttachedImages = useDesktopStore((state) => state.addAttachedImages);
  const [isDragOver, setIsDragOver] = useState(false);

  const onPaste = useCallback(
    async (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const imageFiles = filterImageFiles(
        Array.from(e.clipboardData.items, (item) => item.getAsFile()).filter(
          (file): file is File => file !== null,
        ),
      );
      if (imageFiles.length === 0) return;
      e.preventDefault();
      const dataUrls = await readFilesAsDataUrls(imageFiles);
      addAttachedImages(dataUrls);
    },
    [addAttachedImages],
  );

  const onDragOver = useCallback((e: DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  }, []);

  const onDragLeave = useCallback(() => {
    setIsDragOver(false);
  }, []);

  const onDrop = useCallback(
    async (e: DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      const files = filterImageFiles(e.dataTransfer.files);
      if (files.length === 0) return;
      const dataUrls = await readFilesAsDataUrls(files);
      addAttachedImages(dataUrls);
    },
    [addAttachedImages],
  );

  return { isDragOver, onPaste, dropHandlers: { onDragOver, onDragLeave, onDrop } };
}
