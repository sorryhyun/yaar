/**
 * Copy live form state onto the clone as attributes.
 *
 * cloneNode(true) copies attributes, not IDL properties. A value assigned in
 * JS (`input.value = x`, or a Solid/React `value=` binding, which is a
 * property assignment) never touches the `value` attribute, so the clone
 * serializes with its *default* — an app that fills its fields at mount
 * screenshots as a form of empty boxes while the live DOM is populated.
 * Same for textarea text, option selection, and checkbox/radio state.
 *
 * Index-paired against the original, so it must run while the clone is still
 * an exact mirror.
 */
export function inlineFormState(clone: Element, original: Element): void {
  // Only the tags handled below, so both trees pair on the same element set.
  const SEL = 'input, textarea, option';
  const originals = original.querySelectorAll(SEL);
  const clones = clone.querySelectorAll(SEL);
  for (let i = 0; i < originals.length && i < clones.length; i++) {
    // Per element: one hostile field costs its own value, not the whole picture.
    try {
      const o = originals[i];
      const c = clones[i];
      const tag = (o.tagName || '').toLowerCase();
      if (tag === 'input') {
        const input = o as HTMLInputElement;
        const type = (input.getAttribute('type') || input.type || 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
          // The attribute is defaultChecked; the property is the live state.
          if (input.checked) c.setAttribute('checked', '');
          else c.removeAttribute('checked');
        } else if (type === 'file') {
          // No settable serialization — the browser paints its own chrome.
          continue;
        } else if (type === 'password') {
          // Same pixels the browser draws (dots) without carrying the secret
          // into the serialized clone.
          c.setAttribute('value', '\u2022'.repeat((input.value || '').length));
        } else {
          c.setAttribute('value', input.value == null ? '' : String(input.value));
        }
      } else if (tag === 'textarea') {
        // A textarea renders its child text, not a value attribute.
        const { value } = o as HTMLTextAreaElement;
        c.textContent = value == null ? '' : String(value);
      } else if (tag === 'option') {
        // Carries which option the closed <select> displays.
        if ((o as HTMLOptionElement).selected) c.setAttribute('selected', '');
        else c.removeAttribute('selected');
      }
    } catch {
      // Left at whatever cloneNode copied.
    }
  }
}
