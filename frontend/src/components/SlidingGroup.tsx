import { type ReactNode, useLayoutEffect, useRef } from "react";

/** Keep the selection behind the native buttons. Labels, counts and fonts can change their widths. */
export default function SlidingGroup({ className, label, selected, children }: {
  className: string;
  label: string;
  selected: number;
  children: ReactNode;
}) {
  const track = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = track.current!;
    const buttons = root.querySelectorAll("button");
    const active = buttons[selected];
    if (!active || typeof ResizeObserver === "undefined") return;
    const place = () => {
      if (!active.offsetWidth) {
        root.removeAttribute("data-placed");
        return;
      }
      root.style.setProperty("--segment-x", active.offsetLeft + "px");
      root.style.setProperty("--segment-width", active.offsetWidth + "px");
      root.setAttribute("data-placed", "");
    };
    place();
    const observer = new ResizeObserver(place);
    buttons.forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [selected]);

  return <div ref={track} className={className + " sliding-group"} role="group" aria-label={label}>
    {children}
  </div>;
}
