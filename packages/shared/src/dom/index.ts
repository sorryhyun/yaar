/**
 * `@yaar/shared/dom` — DOM code the desktop and the scripts injected into app frames both
 * run (`src/iframe-scripts/`). The barrel (`@yaar/shared`) is imported by the server and
 * compiled without the DOM lib, so none of this is exported from there.
 *
 * Two rules for what goes in here. An element is recognised by `nodeType` or `tagName`,
 * never `instanceof`: the callers live in different realms, and an element of one is not
 * an instance of the other's class. And nothing runs at module scope beyond constants,
 * because in a frame that code runs again on every injection, ahead of the install guard.
 */
export { inlineFormState } from './form-state.js';
export { scrubForXml } from './xml-scrub.js';
export { editableHoldsText } from './editable.js';
export * from './touch-drag.js';
export * from './text-range.js';
export { isPublishedArtifact, outsideYaar } from './outside-yaar.js';
