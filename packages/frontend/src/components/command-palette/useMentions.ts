import { useCallback, useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useDesktopStore, type DesktopStore } from '@/store';

/** One `[appId, windowId, title]` triple per open app, first window wins. */
function selectAppWindowFields(state: DesktopStore): string[] {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const w of Object.values(state.windows)) {
    if (w.appId && !seen.has(w.appId)) {
      seen.add(w.appId);
      fields.push(w.appId, w.id, w.title);
    }
  }
  return fields;
}

export interface MentionTarget {
  appId: string;
  windowId: string;
  title: string;
}

export interface Mentions {
  /** Empty when the dropdown is closed. */
  matches: MentionTarget[];
  index: number;
  setIndex: (index: number) => void;
  select: (appId: string) => void;
  /** True when the open dropdown consumed the key, so it must not also send or interrupt. */
  handleKey: (e: KeyboardEvent) => boolean;
}

/** `@appId` completion over the open app windows. The input text stays the caller's. */
export function useMentions(
  input: string,
  setInput: (value: string) => void,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): Mentions {
  const [selected, setSelected] = useState(0);
  // Flattened to strings so `useShallow` can compare it: the `windows` map itself gets a
  // new identity on every mousemove of a window drag, and the palette is too big to
  // re-render at pointer rate for a list that only changes when an app opens or closes.
  const appWindowFields = useDesktopStore(useShallow(selectAppWindowFields));

  const appWindows = useMemo(() => {
    const result: MentionTarget[] = [];
    for (let i = 0; i < appWindowFields.length; i += 3) {
      const [appId, windowId, title] = appWindowFields.slice(i, i + 3);
      result.push({ appId, windowId, title });
    }
    return result;
  }, [appWindowFields]);

  // Only while the appId itself is being typed: a space ends the mention.
  const query = useMemo(() => {
    const match = input.match(/^@(\S*)$/);
    return match ? match[1] : null;
  }, [input]);

  const matches = useMemo(() => {
    if (query === null) return [];
    if (query === '') return appWindows;
    const q = query.toLowerCase();
    return appWindows.filter(
      (a) => a.appId.toLowerCase().includes(q) || a.title.toLowerCase().includes(q),
    );
  }, [query, appWindows]);

  // The list shortens without a keystroke when an app window closes under the open dropdown.
  const index = Math.max(0, Math.min(selected, matches.length - 1));

  const select = useCallback(
    (appId: string) => {
      setInput(`@${appId} `);
      setSelected(0);
      textareaRef.current?.focus();
    },
    [setInput, textareaRef],
  );

  const handleKey = useCallback(
    (e: KeyboardEvent): boolean => {
      if (matches.length === 0) return false;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelected((index + 1) % matches.length);
        return true;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelected((index - 1 + matches.length) % matches.length);
        return true;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        select(matches[index].appId);
        return true;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setInput('');
        return true;
      }
      return false;
    },
    [matches, index, select, setInput],
  );

  return { matches, index, setIndex: setSelected, select, handleKey };
}
