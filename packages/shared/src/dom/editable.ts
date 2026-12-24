/**
 * Whether Shift+Arrow on `target` is text selection someone is doing. Shift+Arrow is
 * not a reserved combo: in a field with text in it, it extends the selection, and the
 * shell stepping monitors out from under that would be the surprise. An *empty* field
 * is different — there is nothing to select, and the palette's textarea is focused
 * most of the time on a desktop, so skipping every editable would mean the shortcut
 * almost never fired. An app frame's own script asks the same of its fields.
 */
export function editableHoldsText(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).tagName !== 'string') return false;
  const el = target as HTMLElement;
  if (el.isContentEditable) return (el.textContent ?? '') !== '';
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    return (el as HTMLInputElement | HTMLTextAreaElement).value !== '';
  }
  return el.tagName === 'SELECT';
}
