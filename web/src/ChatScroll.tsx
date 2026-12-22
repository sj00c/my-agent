import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';

// scrollHeight and clientHeight are integers, but scrollTop can be fractional at non-default zoom.
const rounding = 1;

/** Key by conversation so a new transcript starts at the latest message. */
export function ChatScroll({ className, children, t }: { className: string; children: ReactNode; t: Translate }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);

  useLayoutEffect(() => {
    const box = viewport.current!;
    const bottom = () => box.scrollHeight - box.clientHeight;
    box.scrollTop = box.scrollHeight;
    let lastBottom = bottom();
    let lastHeight = box.clientHeight;
    let following = true;

    function sync() {
      const end = bottom();
      // A resize can arrive before the scroll event. Compare with the previous end so
      // new lines don't look like user movement, and never undo an upward scroll.
      // Zoom or a shrinking composer can clamp scrollTop before the next streamed line.
      const resized = box.clientHeight !== lastHeight;
      following = (resized && following) || box.scrollTop >= Math.min(lastBottom, end) - rounding;
      if (following && (resized || end > lastBottom)) box.scrollTop = box.scrollHeight;
      lastBottom = end;
      lastHeight = box.clientHeight;
      setAway(!following);
    }

    const observer = new ResizeObserver(sync);
    observer.observe(box);
    observer.observe(content.current!);
    box.addEventListener('scroll', sync);
    return () => {
      observer.disconnect();
      box.removeEventListener('scroll', sync);
    };
  }, []);

  return <>
    <div className={className} ref={viewport}>
      <div className="transcript-body" ref={content}>{children}</div>
    </div>
    {away && <div className="latest-anchor">
      <button type="button" className="jump-to-latest" onClick={() => {
        const box = viewport.current!;
        box.scrollTop = box.scrollHeight;
      }}><Icon name="arrow-down" size={14} />{t('최근 메시지', 'Latest message')}</button>
    </div>}
  </>;
}
