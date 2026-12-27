import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { tr } from "../i18n";
import { prefersFullMotion } from "../spring";
import Icon from "./Icon";

type Card = { x: number; y: number; width: number; turn: number; opacity: number };

function measure(root: HTMLElement): Card[] {
  return [...root.querySelectorAll<HTMLElement>(".thumb-wrap")].map((el) => {
    const box = el.getBoundingClientRect(); // a turned card keeps its centre
    const style = getComputedStyle(el);
    return {
      x: box.left + box.width / 2, y: box.top + box.height / 2,
      width: el.offsetWidth, turn: parseFloat(style.rotate) || 0, opacity: Number(style.opacity),
    };
  });
}

/** Pictures sent together: folded as cards in a pocket, or laid out side by side.
 *  Each card travels between its two places, so it is clear where the pictures come from. */
export default function ImageAlbum({ count, tiles, lead, reveal, phonePart, children }: {
  count: number;
  tiles: number;
  lead: number;
  reveal: string | null; // a linked picture must be visible
  phonePart?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(!!reveal);
  const [revealed, setRevealed] = useState(reveal);
  if (reveal !== revealed) {
    setRevealed(reveal);
    if (reveal) setOpen(true);
  }
  const root = useRef<HTMLDivElement>(null);
  const before = useRef<{ cards: Card[]; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = root.current, was = before.current;
    before.current = null;
    if (!el || !was || !prefersFullMotion()) return;
    const timing = { duration: 420, easing: "cubic-bezier(.22, 1.1, .36, 1)", fill: "backwards" as const };
    const cards = [...el.querySelectorAll<HTMLElement>(".thumb-wrap")];
    const motions = measure(el).flatMap((now, i) => {
      const from = was.cards[i];
      if (!from || !now.width || !from.width) return [];
      // `transform` applies inside the card's own `rotate`, so undo that turn before moving.
      return [cards[i].animate([
        { transform: `rotate(${-now.turn}deg) translate(${from.x - now.x}px, ${from.y - now.y}px) rotate(${from.turn}deg) scale(${from.width / now.width})`, opacity: from.opacity },
        // Cards from the back of the stack turn solid early, and fade only once they are nearly home.
        now.opacity >= from.opacity ? { opacity: now.opacity, offset: 0.2 } : { opacity: from.opacity, offset: 0.6 },
        { transform: "rotate(0deg) translate(0px, 0px) rotate(0deg) scale(1)", opacity: now.opacity },
      ], { ...timing, delay: i * 18 })];
    });
    motions.push(el.animate([{ height: `${was.height}px` }, { height: `${el.offsetHeight}px` }], { duration: 320, easing: "cubic-bezier(.22, 1, .36, 1)" }));
    return () => motions.forEach((m) => m.cancel());
  }, [open]);

  function toggle() {
    if (root.current) before.current = { cards: measure(root.current), height: root.current.offsetHeight };
    setOpen(!open);
  }

  return (
    <div ref={root} className="thumbs album" data-open={open || undefined} data-phone-part={phonePart}
      role="group" aria-label={tr("图片组，共 {n} 张", { n: count })}>
      <div className="album-tiles" data-count={tiles} data-lead={lead}>{children}</div>
      <button type="button" className="album-pocket" aria-expanded={open} onClick={toggle}>
        <span>{open ? tr("收起图片") : tr("{n} 张图片", { n: count })}</span>
        <Icon name="chevron" size={16} />
      </button>
    </div>
  );
}
