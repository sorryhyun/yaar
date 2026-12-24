/**
 * Capture helper script for iframe self-capture.
 *
 * Injected into iframes so the parent can request a screenshot via postMessage.
 * Capture always aims to return a full "window screenshot" — the document as
 * rendered, with live canvas pixels composited in place:
 *   0. App-defined provider (`window.__yaarCaptureProvider`, wired from
 *      `defineApp({ onCapture })`) — the app decides what to return
 *   1. Composite screenshot: DOM via foreignObject SVG, with each <canvas>
 *      swapped for an <img> carrying its current pixels
 *   2. Fallback: largest <canvas> alone (only if the composite render fails)
 *
 * Supports hot-upgrade: if an older version was compiled into the HTML,
 * the frontend-injected newer version removes the old handler and takes over.
 *
 * Failure reasons. A response carrying `imageData: null` also carries a `reason`,
 * so "the canvas was tainted" stops being indistinguishable from "nothing is
 * listening" (the old bare null, which the parent could only wait out):
 *   'taint'           — toDataURL/drawImage threw; an external resource poisoned
 *                       the canvas. Deterministic; retrying cannot help.
 *   'img-load-error'  — the serialized SVG data URL failed to load as an image.
 *   'zero-size'       — the document had no layout box and no canvas to fall back to.
 *   'serialize-error' — XMLSerializer or the clone/inline pipeline threw.
 *   'no-provider'     — nothing in the window produced an image and no more
 *                       specific cause could be attributed (e.g. an app-defined
 *                       onCapture returned a non-image and the default path also
 *                       came back empty).
 * The reason field is what makes a null terminal for the parent — a bare null
 * from an older compiled-in handler stays ignorable. See iframe-bridge/capture.ts.
 *
 * Degraded successes. A capture can also *succeed* while omitting real content, and
 * silence there is worse than a failure: the caller gets a plausible picture and
 * believes it. Four ways that happens, all of them now reported in `degraded` on
 * the successful response:
 *   - the composite failed and the largest-canvas fallback rescued the pixels — the
 *     returned image is one canvas, not the window (this is the one that rendered an
 *     app's whole chrome as an empty dark box while the DOM held it)
 *   - a <canvas> could not be snapshotted (tainted or zero-size), so it composites blank
 *   - an <img> could not be inlined, so it composites as a transparent placeholder
 *   - a visible child frame (<iframe>, <frame>, <embed>, <object>) is in the page. An
 *     SVG-as-image loads nothing external and renders no nested browsing context, so
 *     every one of them composites as an empty box — the sandboxed user-content frame
 *     an app hosts came back as a blank window with no caveat (#182)
 * `degraded` is advisory text for whoever is looking at the image; its absence means
 * the composite believes it drew everything.
 */
import { APP_MSG } from '../app-protocol.js';
import { captureScale } from '../capture-scale.js';
import { inlineFormState, scrubForXml } from '../dom/index.js';

type FailureReason = 'taint' | 'img-load-error' | 'zero-size' | 'serialize-error' | 'no-provider';

export function respond(
  requestId: string,
  imageData: string | null,
  reason?: FailureReason,
  degraded?: string[],
): void {
  window.parent.postMessage(
    {
      type: APP_MSG.captureResponse,
      requestId: requestId,
      imageData: imageData,
      // Only attach a reason to failures — a successful response is unchanged.
      reason: imageData ? undefined : reason || 'no-provider',
      // Only attach to a success that knows it dropped something. An unqualified
      // success stays byte-identical to what it always was.
      degraded: imageData && degraded && degraded.length ? degraded : undefined,
    },
    '*',
  );
}

/**
 * Render an SVG/foreignObject to a canvas data URL, then call cb(dataUrl, reason).
 * On success the reason is undefined; on failure dataUrl is null and reason
 * names the cause.
 *
 * `scale` is image pixels per CSS pixel. The SVG is re-rendered at the canvas's
 * size rather than blown up after the fact, so above 1 this is real resolution —
 * which is the whole point on a phone-sized window. See `capture-scale.ts`.
 */
function svgToCanvas(
  svgStr: string,
  w: number,
  h: number,
  scale: number,
  cb: (dataUrl: string | null, reason?: FailureReason) => void,
): void {
  // Use data URL instead of blob URL — Chromium is less strict about
  // tainting canvas from data-URL SVGs than blob-URL SVGs.
  const dataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStr);
  const img = new Image();
  img.onload = () => {
    try {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      const ctx = c.getContext('2d')!;
      // Only the already-raster parts of the clone are resampled here; everything
      // else is drawn by the SVG renderer at the canvas's own resolution.
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, c.width, c.height);
      cb(c.toDataURL('image/webp', 0.9));
    } catch {
      // drawImage/toDataURL only throw here for a tainted (cross-origin) canvas.
      cb(null, 'taint');
    }
  };
  img.onerror = () => {
    cb(null, 'img-load-error');
  };
  img.src = dataUrl;
}

// The lookahead must swallow the quote/whitespace itself ([\s"']*), not sit after it:
// CSS spells data URIs as url("data:...") WITH double quotes, and a quote-first pattern
// (["']?(?!data:)) — or one with a separate \s* the engine can backtrack to zero — lets
// the lookahead pass at the quote and strips the very data-URI backgrounds we mean to keep.
const URL_NOT_DATA = /url\s*\(\s*(?![\s"']*data:)[^)]*\)/g;

export function stripExternalUrls(css: string): string {
  return css.replace(URL_NOT_DATA, 'none');
}

/**
 * Inline external resources in a cloned DOM tree so foreignObject renders
 * them correctly (external URLs are blocked inside SVG foreignObject).
 * Fetches each <img> src as a blob and replaces with a data URI.
 * After inlining, sanitizes ALL remaining external URLs to prevent canvas tainting.
 * Like inlineFormState, pairs original and clone elements by index — call it
 * before anything mutates the clone's element list.
 *
 * Resolves with a count of the images it had to blank out. Those become transparent
 * pixels in the output — a hole the viewer cannot distinguish from a blank region
 * the app meant to draw, so the count rides along to the response.
 */
function inlineResources(clone: Element, original: Element): Promise<number> {
  return new Promise((resolve) => {
    const tasks: Promise<void>[] = [];
    let dropped = 0;

    // Inline <img> elements by fetching through the iframe fetch proxy
    const origImgs = original.querySelectorAll<HTMLImageElement>('img[src]');
    const cloneImgs = clone.querySelectorAll('img[src]');
    for (let i = 0; i < origImgs.length && i < cloneImgs.length; i++) {
      ((cloneImg: Element, src: string) => {
        if (!src || src.startsWith('data:')) return;
        tasks.push(
          fetch(src)
            .then((r) => {
              return r.blob();
            })
            .then((blob) => {
              return new Promise<string | null>((res) => {
                const reader = new FileReader();
                reader.onloadend = () => {
                  res(reader.result as string | null);
                };
                reader.onerror = () => {
                  res(null);
                };
                reader.readAsDataURL(blob);
              });
            })
            .then((dataUri) => {
              if (dataUri) cloneImg.setAttribute('src', dataUri);
            })
            .catch(() => {
              /* skip failed resources */
            }),
        );
      })(cloneImgs[i], origImgs[i].src);
    }

    const after = () => {
      // Sanitize: strip ALL remaining external URLs to prevent canvas tainting.
      // Any <img> we couldn't inline gets a transparent pixel placeholder.
      const PIXEL =
        'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      const imgs = clone.querySelectorAll('img[src]');
      for (let i = 0; i < imgs.length; i++) {
        const s = imgs[i].getAttribute('src') || '';
        if (s && !s.startsWith('data:')) {
          imgs[i].setAttribute('src', PIXEL);
          dropped++;
        }
      }
      // Remove <link> stylesheets — an SVG-as-image loads no external
      // resource, so they would be dead weight in the serialized markup.
      const links = clone.querySelectorAll('link[rel="stylesheet"]');
      for (let i = links.length - 1; i >= 0; i--) links[i].remove();
      // Strip ALL url() except data: URIs from inline styles — any non-data
      // URL in foreignObject-as-image taints the canvas, even same-origin ones.
      const all = clone.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        try {
          const st = all[i].getAttribute('style');
          if (!st) continue;
          const kept = stripExternalUrls(st);
          if (kept !== st) all[i].setAttribute('style', kept);
        } catch {
          // A style that cannot be read or written stays as cloned.
        }
      }
      // Strip from <style> blocks too
      const styles = clone.querySelectorAll('style');
      for (let i = 0; i < styles.length; i++) {
        const css = styles[i].textContent || '';
        const kept = stripExternalUrls(css);
        if (kept !== css) styles[i].textContent = kept;
      }
      // Also strip src/href attributes that aren't data: URIs
      // (covers <source>, <video>, <audio>, <input type=image>, etc.)
      const srcEls = clone.querySelectorAll('[src]:not(script)');
      for (let i = 0; i < srcEls.length; i++) {
        const v = srcEls[i].getAttribute('src') || '';
        if (v && !v.startsWith('data:')) srcEls[i].removeAttribute('src');
      }
      resolve(dropped);
    };

    if (tasks.length === 0) {
      after();
      return;
    }
    Promise.all(tasks).then(after).catch(after);
  });
}

/**
 * Snapshot a live canvas to a data URL. Returns null on tainted/empty canvases.
 * WebGL canvases without preserveDrawingBuffer may snapshot blank — that is a
 * platform limitation shared with the old largest-canvas capture.
 */
function snapshotCanvas(c: HTMLCanvasElement): string | null {
  try {
    if (!c.width || !c.height) return null;
    return c.toDataURL('image/png');
  } catch {
    return null;
  }
}

/**
 * The style a swapped-in <img> needs to land where its <canvas> was.
 *
 * A canvas is the one element this pipeline does not clone — it is discarded and a
 * freshly created <img> takes its place, and `document.createElement('img')` carries
 * no class, no id, nothing the cloned <head><style> could match. Every other element
 * keeps its class-based styling for free through that stylesheet; the replacement
 * canvas is the single node in the document that cannot, so whatever it needs must be
 * written onto it here.
 *
 * The swap used to write only the *inline* cssText cloneNode had copied, on the stated
 * premise that "the inlined cssText already carries the canvas's layout box". That
 * holds exactly when the author positioned the canvas with a style="" attribute. For
 * the ordinary case — `.overlay { position: absolute; inset: 0 }` in a stylesheet —
 * none of it reached the <img>, which fell back to static positioning and flowed into
 * normal document flow: a selection mask or tracing guide drawn *below* the canvas it
 * covers, in a capture that otherwise looks right. Agents read app state off these
 * images, so a plausible wrong picture is the expensive kind (GitHub issue #88).
 *
 * A narrow allowlist of *computed* values, not a full enumeration: #73 ruled that out
 * for every node in the document, but a handful of properties on the few canvases in a
 * page is cheap, and these are the ones that decide where the box lands and how big it
 * is. Size comes from `offsetWidth`/`offsetHeight` with `box-sizing: border-box`
 * instead of the computed content-box width — an <img> given only a content width
 * measures narrower than the canvas it replaced whenever the canvas had a border, and
 * that shifts everything laid out beside it.
 */
export const CANVAS_SWAP_PROPS = [
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'z-index',
  'transform',
  'transform-origin',
  'display',
  'float',
  'vertical-align',
  'opacity',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'border-radius',
  'box-shadow',
  'clip-path',
  'mix-blend-mode',
];

export function styleSwappedImage(
  img: HTMLImageElement,
  origCanvas: HTMLCanvasElement,
  cloneCanvas: HTMLCanvasElement,
): void {
  // The inline style first: it is the clone's own style attribute, and the computed
  // values below are layered over it rather than replacing it, so a property nobody
  // listed still survives the swap.
  if (cloneCanvas.style && cloneCanvas.style.cssText) img.style.cssText = cloneCanvas.style.cssText;
  let cs: CSSStyleDeclaration;
  try {
    cs = window.getComputedStyle(origCanvas);
  } catch {
    return; // no layout to read (detached, or a shim without getComputedStyle)
  }
  if (!cs) return;
  for (let p = 0; p < CANVAS_SWAP_PROPS.length; p++) {
    const prop = CANVAS_SWAP_PROPS[p];
    const value = cs.getPropertyValue(prop);
    if (value) img.style.setProperty(prop, value);
  }
  // Reproduce the border box exactly, so neighbours are laid out as they live.
  if (origCanvas.offsetWidth || origCanvas.offsetHeight) {
    img.style.setProperty('box-sizing', 'border-box');
    img.style.setProperty('width', origCanvas.offsetWidth + 'px');
    img.style.setProperty('height', origCanvas.offsetHeight + 'px');
  }
}

/**
 * How many child frames in `root` the user can currently see.
 *
 * The composite cannot draw any of them: an SVG-as-image renders no nested browsing
 * context, and the src that would load one is stripped before serializing anyway. A
 * frame the user cannot see (display:none, visibility:hidden, zero-size — a hidden
 * bridge or analytics iframe) leaves no hole in the picture, so it is not counted.
 */
export function countVisibleFrames(root: Element): number {
  const frames = root.querySelectorAll('iframe, frame, embed, object');
  let n = 0;
  for (let i = 0; i < frames.length; i++) {
    try {
      const el = frames[i];
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) continue;
      n++;
    } catch {
      // Unmeasurable: not claimed as a hole.
    }
  }
  return n;
}

export function framesNote(n: number): string {
  return (
    n +
    ' nested frame(s) (<iframe>/<frame>/<embed>/<object>) not captured: ' +
    'each renders as an empty box in this image, whatever it shows on screen. The app ' +
    'can supply its own image via defineApp({ onCapture }).'
  );
}

/** Old tier-1 behavior, kept only as a last-resort fallback. */
function largestCanvasCapture(): string | null {
  const canvases = document.querySelectorAll('canvas');
  let largest: HTMLCanvasElement | null = null;
  let largestArea = 0;
  for (let i = 0; i < canvases.length; i++) {
    const area = canvases[i].width * canvases[i].height;
    if (area > largestArea) {
      largestArea = area;
      largest = canvases[i];
    }
  }
  return largest ? snapshotCanvas(largest) : null;
}

/**
 * The largest-canvas rescue, told honestly.
 *
 * When the composite fails, this may still produce pixels — but they are one
 * canvas, not the window: no app chrome, no overlay, no DOM-rendered region.
 * Returning that as a bare success is how a screenshot came back looking
 * plausible while omitting the very thing it was taken to check. So the rescue
 * either goes out labelled, or the original failure goes out as a failure.
 */
export function respondWithFallback(
  requestId: string,
  reason: FailureReason | undefined,
  notes: string[],
): void {
  let fb: string | null = null;
  try {
    fb = largestCanvasCapture();
  } catch {
    // No rescue: the composite's own reason goes out below.
  }
  if (!fb) {
    respond(requestId, null, reason);
    return;
  }
  respond(
    requestId,
    fb,
    undefined,
    notes.concat([
      'fallback:largest-canvas (' +
        reason +
        ') — this image is the largest <canvas> ' +
        'alone. Everything the DOM rendered around it is missing from this picture.',
    ]),
  );
}

/**
 * Default capture: full window screenshot. Clones the document, inlines live
 * form state and external resources, composites live canvas pixels in place,
 * then renders through the browser's native CSS engine via foreignObject SVG.
 */
export function defaultCapture(requestId: string): void {
  try {
    const docEl = document.documentElement;
    const w = docEl.clientWidth || docEl.scrollWidth;
    const h = docEl.clientHeight || docEl.scrollHeight;
    if (!(w > 0 && h > 0)) {
      // No layout box. The canvas fallback may still have pixels; if it doesn't,
      // the window simply has not been laid out yet.
      respondWithFallback(requestId, 'zero-size', []);
      return;
    }

    // Counted on the live document, before the clone (which has no layout to measure).
    let framesMissing = 0;
    try {
      framesMissing = countVisibleFrames(docEl);
    } catch {
      /* a note, never a failure */
    }

    const clone = docEl.cloneNode(true) as Element;
    // Order matters: inlineFormState/inlineResources pair original and clone
    // elements by index, so they must run while the clone is still an exact
    // mirror. Canvas swapping and script removal mutate the clone afterwards.
    //
    // Nothing inlines *computed* style, deliberately: style reaches the
    // foreignObject through the cloned <head><style>, which the SVG document
    // applies itself, custom properties and color-mix() included. A loop
    // assigning `clone.style.cssText = getComputedStyle(orig).cssText` sat
    // here and was worse than useless — CSSOM defines that getter as the empty
    // string on a computed declaration, so it wiped every inline `style`
    // attribute cloneNode had just copied. Enumerating the properties instead
    // reads non-empty, but that is ~500 of them per node in the serialized
    // SVG, and it freezes layout and re-applies transforms. Don't.
    inlineFormState(clone, docEl);
    inlineResources(clone, docEl)
      .then((imgsDropped) => {
        const notes: string[] = [];
        if (framesMissing > 0) notes.push(framesNote(framesMissing));
        if (imgsDropped > 0) {
          notes.push(
            imgsDropped +
              ' <img> element(s) could not be inlined and composite ' +
              'as transparent placeholders (an external URL would taint the canvas).',
          );
        }
        // Composite canvases: swap each cloned <canvas> for an <img> carrying
        // the live pixels — canvas content never survives cloneNode.
        const origCanvases = docEl.querySelectorAll('canvas');
        const cloneCanvases = clone.querySelectorAll('canvas');
        let canvasesBlank = 0;
        for (let i = 0; i < origCanvases.length && i < cloneCanvases.length; i++) {
          const data = snapshotCanvas(origCanvases[i]);
          if (!data) {
            // The cloned canvas stays, and it is empty — the region renders blank.
            // Silently, until now: this is indistinguishable from an app that drew
            // nothing there.
            canvasesBlank++;
            continue;
          }
          const img = document.createElement('img');
          img.src = data;
          const cc = cloneCanvases[i];
          // A created <img> inherits nothing — see styleSwappedImage for why the
          // cloned inline cssText alone is not the canvas's layout box.
          styleSwappedImage(img, origCanvases[i], cc);
          if (cc.parentNode) cc.parentNode.replaceChild(img, cc);
        }
        if (canvasesBlank > 0) {
          notes.push(
            canvasesBlank +
              ' <canvas> element(s) could not be snapshotted ' +
              '(tainted or zero-size) and render blank in this image.',
          );
        }
        // Remove scripts from clone (after index-paired passes)
        const scripts = clone.querySelectorAll('script');
        for (let i = scripts.length - 1; i >= 0; i--) scripts[i].remove();
        // Last mutation before serializing: markup the HTML parser tolerated
        // but XML rejects would otherwise fail the whole snapshot load.
        try {
          scrubForXml(clone);
        } catch {
          /* the markup may still load as it is */
        }

        let svg: string;
        try {
          const serializer = new XMLSerializer();
          const xhtml = serializer.serializeToString(clone);
          svg =
            '<svg xmlns="http://www.w3.org/2000/svg" width="' +
            w +
            '" height="' +
            h +
            '">' +
            '<foreignObject width="100%" height="100%">' +
            xhtml +
            '</foreignObject></svg>';
        } catch {
          respondWithFallback(requestId, 'serialize-error', notes);
          return;
        }
        svgToCanvas(svg, w, h, captureScale(w, h), (data, reason) => {
          // The canvas fallback can rescue the pixels, but not the picture: a
          // labelled success says which of the two arrived.
          if (data) {
            respond(requestId, data, undefined, notes);
            return;
          }
          respondWithFallback(requestId, reason, notes);
        });
      })
      .catch(() => {
        respondWithFallback(requestId, 'serialize-error', []);
      });
  } catch {
    respondWithFallback(requestId, 'serialize-error', []);
  }
}

function handler(e: MessageEvent): void {
  if (!e.data || e.data.type !== APP_MSG.captureRequest) return;
  const requestId = e.data.requestId;

  // Tier 0: app-defined capture provider (defineApp({ onCapture }) or a
  // directly assigned window.__yaarCaptureProvider). Must return a data-URL
  // image (string), sync or async; anything else falls back to the default.
  const provider = window.__yaarCaptureProvider;
  if (typeof provider === 'function') {
    try {
      Promise.resolve(provider())
        .then((data) => {
          if (typeof data === 'string' && data.indexOf('data:image/') === 0) {
            respond(requestId, data);
          } else {
            defaultCapture(requestId);
          }
        })
        .catch(() => {
          defaultCapture(requestId);
        });
      return;
    } catch {
      // fall through to default capture
    }
  }

  defaultCapture(requestId);
}

export function install(): void {
  // Hot-upgrade: remove previous handler so only the latest version responds
  if (window.__yaarCaptureHandler) {
    window.removeEventListener('message', window.__yaarCaptureHandler);
  }
  window.__yaarCaptureHandler = handler;
  window.__yaarCaptureInstalled = true;
  window.addEventListener('message', handler);
}
