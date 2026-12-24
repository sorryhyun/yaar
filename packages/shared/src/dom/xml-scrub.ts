// XML 1.0 forbids C0 controls other than tab/LF/CR, plus U+FFFE/U+FFFF.
// Lone surrogates are handled separately (a paired one is a valid astral char).
// eslint-disable-next-line no-control-regex -- matching them is the point
const XML_BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const LONE_HIGH_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g;
// After lone highs are gone, every remaining high starts a valid pair — so a
// low is legitimate iff a high precedes it: keep pairs, drop bare lows.
const LOW_OR_PAIR = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uDC00-\uDFFF]/g;
// Conservative ASCII XML Name. No colon: a colon in a null-namespace node's
// qualified name is a fake prefix the serializer will emit unbound. Genuinely
// namespaced nodes (inline SVG, xlink:href) carry a real namespaceURI and are
// left alone — the serializer declares those bindings itself.
const VALID_XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const XHTML_NS = 'http://www.w3.org/1999/xhtml';

function cleanXmlText(s: string): string {
  return s
    .replace(XML_BAD_CHARS, '')
    .replace(LONE_HIGH_SURROGATE, '')
    .replace(LOW_OR_PAIR, (m) => (m.length === 2 ? m : ''));
}

/**
 * Make the clone XML-serializable. XMLSerializer does not guarantee
 * well-formed XML for an HTML-parsed tree, and the SVG-as-image load is an
 * XML parse — so markup the live DOM renders fine can still kill the whole
 * snapshot with 'img-load-error'. Scraped/pasted content is the usual source:
 *   - comments containing "--" (invalid in an XML comment)
 *   - fake-namespace elements like <o:p> from Word paste — serialized with an
 *     unbound prefix, an instant parse error
 *   - attribute names that are not XML Names (broken markup the HTML parser
 *     shrugs at), including unbound-prefix attributes like v:shapes
 *   - control characters outside the XML 1.0 range in text or attributes
 * Mutates only the clone; must run after the index-paired passes.
 */
export function scrubForXml(root: Element): void {
  // Comments render nothing and PIs don't exist in sane HTML — drop both.
  // Numeric whatToShow: NodeFilter is not a global in every DOM (happy-dom).
  const walker = document.createTreeWalker(root, 192 /* COMMENT | PI */, null);
  const junk: Node[] = [];
  while (walker.nextNode()) junk.push(walker.currentNode);
  for (const node of junk) node.parentNode?.removeChild(node);

  // Reverse order so an invalid element nested in another is unwrapped first.
  const els = root.querySelectorAll('*');
  for (let i = els.length - 1; i >= 0; i--) {
    const el = els[i];
    const ns = el.namespaceURI;
    if ((ns == null || ns === XHTML_NS) && !VALID_XML_NAME.test(el.nodeName || '')) {
      // Unwrap: keep the content, lose the unserializable tag.
      const parent = el.parentNode;
      if (!parent) continue;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
      continue;
    }
    const attrs = el.attributes;
    for (let j = attrs.length - 1; j >= 0; j--) {
      const a = attrs[j];
      try {
        if (a.namespaceURI == null && a.name !== 'xmlns' && !VALID_XML_NAME.test(a.name)) {
          el.removeAttributeNode(a);
        } else if (a.value) {
          const cleaned = cleanXmlText(a.value);
          if (cleaned !== a.value) a.value = cleaned;
        }
      } catch {
        // An attribute the DOM refuses to change stays; the rest are still scrubbed.
      }
    }
  }

  const textWalker = document.createTreeWalker(root, 4 /* SHOW_TEXT */, null);
  while (textWalker.nextNode()) {
    const t = textWalker.currentNode;
    const cleaned = cleanXmlText(t.nodeValue || '');
    if (cleaned !== t.nodeValue) t.nodeValue = cleaned;
  }
}
