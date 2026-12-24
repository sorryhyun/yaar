import type { Mentions } from './useMentions';
import styles from '@/styles/command-palette/CommandPalette.module.css';

export function MentionDropdown({ matches, index, setIndex, select }: Mentions) {
  if (matches.length === 0) return null;
  return (
    <div className={styles.mentionDropdown}>
      {matches.map((app, i) => (
        <button
          key={app.appId}
          className={styles.mentionItem}
          data-active={i === index}
          // On the press, not the click: by the click the textarea has lost its focus.
          onMouseDown={(e) => {
            e.preventDefault();
            select(app.appId);
          }}
          onMouseEnter={() => setIndex(i)}
        >
          <span className={styles.mentionAppId}>@{app.appId}</span>
          <span className={styles.mentionTitle}>{app.title}</span>
        </button>
      ))}
    </div>
  );
}
