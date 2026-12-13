// Helpers for dragging local files into the page.

// True for a drag that carries files from the OS. During dragenter/dragover the file contents
// are protected, so dataTransfer.files is empty there; only types/items are reliable.
export function isFileDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types ?? []); // DOMStringList in older browsers
  if (types.includes("Files") || types.includes("application/x-moz-file")) return true;
  return Array.from(dt.items ?? []).some((i) => i.kind === "file");
}

// Must be called synchronously inside the drop handler. Folders are skipped and counted.
export function filesFromDrop(dt: DataTransfer): { files: File[]; skipped: number } {
  const items = Array.from(dt.items ?? []).filter((i) => i.kind === "file");
  if (items.length) {
    const files: File[] = [];
    let skipped = 0;
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.();
      const file = item.getAsFile();
      if (entry?.isDirectory || !file) skipped++;
      else files.push(file);
    }
    return { files, skipped };
  }
  return { files: Array.from(dt.files ?? []), skipped: 0 };
}

// Stops the browser from opening a file dropped outside a drop zone, which would navigate away
// and discard drafts and running uploads. Drop zones call preventDefault first; text drags pass.
export function installFileDropGuard(): () => void {
  const guard = (e: DragEvent) => {
    if (e.defaultPrevented || !isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
  };
  window.addEventListener("dragover", guard);
  window.addEventListener("drop", guard);
  return () => {
    window.removeEventListener("dragover", guard);
    window.removeEventListener("drop", guard);
  };
}
