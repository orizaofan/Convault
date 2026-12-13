// Tiny cross-view UI state flags kept outside lazy-loaded route/panel chunks so Vite can split
// Settings, SearchView, Library, NewConversation, ExportPanel, FileDrawer, and FileViewer cleanly.

let composerFocusNext = false;
export function requestComposerFocus(): void {
  composerFocusNext = true;
}
export function takeComposerFocus(): boolean {
  const v = composerFocusNext;
  composerFocusNext = false;
  return v;
}

let inviteFocusNext = false;
export function requestInviteFocus(): void {
  inviteFocusNext = true;
}
export function takeInviteFocus(): boolean {
  const v = inviteFocusNext;
  inviteFocusNext = false;
  return v;
}

const searchInvalidators = new Set<() => void>();
export function registerSearchCacheClear(fn: () => void): () => void {
  searchInvalidators.add(fn);
  return () => searchInvalidators.delete(fn);
}
export function forgetSearchResults(): void {
  for (const fn of searchInvalidators) fn();
}
