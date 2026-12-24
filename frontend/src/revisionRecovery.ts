import { Sha256 } from "./sha256";
import { createFileHasher } from "./sha256Worker";
import { scopedPrefix } from "./storageScope";

type Pending = {
  fileKey: string;
  sha256: string;
  attachmentId: string;
  messageId: string;
  expires: number;
};

// Shares the upload namespace so sign-out clears pending returns too.
// Keep no file contents or plaintext file names. A selection is only a
// candidate until its bytes match the previously verified upload.
export function revisionRecovery(conversationId: string, base: string, file: File) {
  const key = scopedPrefix("convault.upload.") + "pending-revisions";
  const identity = JSON.stringify([conversationId, base, file.name, file.size]);
  const fileKey = new Sha256().update(new TextEncoder().encode(identity)).hex();

  function read(): Pending[] {
    try {
      const entries = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (!Array.isArray(entries)) return [];
      return entries.filter(p => p?.expires > Date.now() && typeof p.fileKey === "string" &&
        typeof p.messageId === "string" && typeof p.attachmentId === "string" &&
        typeof p.sha256 === "string" && /^[a-f0-9]{64}$/.test(p.sha256));
    } catch {
      return [];
    }
  }

  function write(entries: Pending[]) {
    try {
      if (entries.length) localStorage.setItem(key, JSON.stringify(entries.slice(-32)));
      else localStorage.removeItem(key);
    } catch {
      // The open dialog still holds the same request if storage is blocked.
    }
  }

  return {
    async find() {
      if (!read().some(p => p.fileKey === fileKey)) return;
      const hasher = createFileHasher(file);
      try {
        const sha256 = await hasher.finish();
        return read().find(p => p.fileKey === fileKey && p.sha256 === sha256);
      } finally {
        hasher.close();
      }
    },
    save(messageId: string, attachmentId: string, sha256: string) {
      const entries = read().filter(p => p.fileKey !== fileKey || p.sha256 !== sha256);
      entries.push({ fileKey, messageId, attachmentId, sha256, expires: Date.now() + 86400000 });
      write(entries);
    },
    clear(messageId: string) {
      write(read().filter(p => p.messageId !== messageId));
    },
  };
}
