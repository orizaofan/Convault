// Shared steps for the in-page confirmation dialog and the conversation's 会话操作 menu.

/** Answer the app's confirmation dialog. Returns { text, error }: the dialog's text, and the error it
 *  showed if the confirmed action failed (the dialog is then closed with 取消). */
export async function appDialog(page, answer = "accept") {
  const d = page.locator(".dialog[role=alertdialog]");
  await d.waitFor();
  const text = await d.innerText();
  if (answer !== "accept") {
    await d.locator(".dialog-cancel").click();
    await d.waitFor({ state: "detached" });
    return { text, error: null };
  }
  await d.locator(".dialog-confirm").click();
  const err = d.locator(".dialog-error");
  await Promise.race([d.waitFor({ state: "detached", timeout: 30000 }), err.waitFor({ timeout: 30000 })]);
  if (await err.count()) {
    const error = await err.innerText();
    await d.locator(".dialog-cancel").click();
    await d.waitFor({ state: "detached" });
    return { text, error };
  }
  return { text, error: null };
}

/** 重命名 / 归档 / 取消归档 / 删除会话 from the header's 会话操作 menu. */
export async function conversationAction(page, label) {
  await page.locator(".conv-header").getByRole("button", { name: "会话操作" }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

// The application CSP allows blob images but blocks fetching blob URLs.
// Observe the synthetic files at URL creation without changing that policy.
export async function observePreviewBlobs(page) {
  await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    const blobs = new Map();
    URL.createObjectURL = file => {
      const url = create(file);
      blobs.set(url, file);
      return url;
    };
    URL.revokeObjectURL = url => {
      blobs.delete(url);
      revoke(url);
    };
    window.previewBlob = url => blobs.get(url);
  });
}

// A playing GIF may use the local cache or the server view. Check its actual
// bytes, so a still thumbnail cannot satisfy the assertion on either path.
export async function showsOriginalGif(image, original) {
  const bytes = await image.evaluate(async img => {
    await img.decode();
    if (!img.naturalWidth) return null;
    const blob = window.previewBlob(img.src);
    if (blob) return [...new Uint8Array(await blob.arrayBuffer())];
    const response = await fetch(img.src);
    return response.ok ? [...new Uint8Array(await response.arrayBuffer())] : null;
  });
  return bytes !== null && Buffer.from(bytes).equals(original);
}

/** On phones the help topics are folded under the current one. */
export async function openHelpTopics(page) {
  const toggle = page.locator('.help-nav-toggle');
  await page.locator('.help-nav').waitFor();
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}
