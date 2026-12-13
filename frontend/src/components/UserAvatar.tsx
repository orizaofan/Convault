import { type CSSProperties, useEffect, useState } from "react";
import { url } from "../api";

// Soft-tinted deterministic fallback hues (adaptive across light & dark themes via color-mix).
const HUES: readonly string[] = [
  "#1d9bf0",
  "#10a37f",
  "#8b5cf6",
  "#ea580c",
  "#e11d74",
  "#0d9488",
  "#dc2626",
  "#ca8a04",
];

function hueIndex(userId?: number | null, name?: string | null): number {
  const seed = userId != null ? `${userId}:${name ?? ""}` : (name ?? "?");
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % HUES.length;
}

export async function prepareAvatarUploadBlob(file: File): Promise<Blob> {
  if (file.size <= 160 * 1024 && (file.type === "image/webp" || file.type === "image/png" || file.type === "image/jpeg")) {
    return file;
  }
  if (typeof createImageBitmap !== "function") return file;
  try {
    const bmp = await createImageBitmap(file);
    try {
      const side = Math.min(bmp.width, bmp.height);
      if (side < 1) return file;
      const sx = Math.floor((bmp.width - side) / 2);
      const sy = Math.floor((bmp.height - side) / 2);
      const target = Math.min(256, side);
      const canvas = document.createElement("canvas");
      canvas.width = target;
      canvas.height = target;
      const ctx = canvas.getContext("2d");
      if (!ctx) return file;
      ctx.drawImage(bmp, sx, sy, side, side, 0, 0, target, target);
      const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.9));
      return out && out.size > 0 && out.size < file.size ? out : file;
    } finally {
      bmp.close();
    }
  } catch {
    return file;
  }
}

export default function UserAvatar({
  name,
  userId,
  avatarUrl,
  size = 32,
  className = "",
}: {
  name?: string | null;
  userId?: number | null;
  avatarUrl?: string | null;
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);

  const initial = (name || "?").trim().slice(0, 1).toUpperCase() || "?";
  const hue = HUES[hueIndex(userId, name)];
  const showImg = !!avatarUrl && !failed;
  const fontSize = Math.max(11, Math.round(size * 0.41));

  return (
    <span
      className={`user-avatar${showImg ? " has-img" : ""}${className ? ` ${className}` : ""}`}
      style={
        {
          width: size,
          height: size,
          fontSize,
          "--ua-hue": hue,
        } as CSSProperties
      }
      aria-hidden="true"
    >
      {showImg ? (
        <img
          src={url(avatarUrl!)}
          alt=""
          width={size}
          height={size}
          className="user-avatar-img"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        initial
      )}
    </span>
  );
}
