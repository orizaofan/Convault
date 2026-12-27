import { Component, ReactNode, RefObject } from "react";
import { prefersFullMotion } from "../spring";

type Place = { top: number; section?: string; state?: string };
type Places = Map<string, Place>;

const GLIDE = "cubic-bezier(.22, 1, .36, 1)";

/** Lets the eye follow a task when its state changes: a row that changes place glides there, a new row
 *  fades in, and the row whose state or group changed is marked once, then rests.
 *
 *  Rows carry data-motion-id and data-motion-state inside `container`; groups carry data-section.
 *  `signature` names what is shown and in which order. When `scope` changes (another search, another
 *  space) it is a different list, so nothing moves. */
export default class ListMotion extends Component<{
  container: RefObject<HTMLElement>; signature: string; scope?: string; children: ReactNode;
}> {
  private measure(): Places {
    const places: Places = new Map();
    const box = this.props.container.current;
    if (!box) return places;
    for (const row of box.querySelectorAll<HTMLElement>("[data-motion-id]")) {
      const rect = row.getBoundingClientRect();
      if (!rect.height) continue; // in a folded group
      places.set(row.dataset.motionId!, {
        top: rect.top,
        section: row.closest<HTMLElement>("[data-section]")?.dataset.section,
        state: row.dataset.motionState,
      });
    }
    return places;
  }

  // Called after render but before the page changes: the only moment the old places can still be read.
  getSnapshotBeforeUpdate(prev: Readonly<ListMotion["props"]>): Places | null {
    if (prev.signature === this.props.signature || prev.scope !== this.props.scope || !prefersFullMotion()) return null;
    return this.measure();
  }

  componentDidUpdate(_prev: unknown, _state: unknown, before: Places | null) {
    // The list restores its reading position in the same commit. Start after that, still before the paint.
    if (before?.size) queueMicrotask(() => this.play(before));
  }

  private play(before: Places) {
    const box = this.props.container.current;
    if (!box) return;
    const after = this.measure();
    for (const row of box.querySelectorAll<HTMLElement>("[data-motion-id]")) {
      const now = after.get(row.dataset.motionId!);
      if (!now) continue;
      const was = before.get(row.dataset.motionId!);
      if (!was) {
        row.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
        continue;
      }
      // A row from far away would only streak past: let it arrive from nearby.
      const shift = Math.max(-280, Math.min(280, was.top - now.top));
      if (Math.abs(shift) > 1) row.animate([{ translate: `0 ${shift}px` }, { translate: "0 0" }], { duration: 420, easing: GLIDE });
      if (was.state !== now.state || was.section !== now.section) {
        const mark = getComputedStyle(row).getPropertyValue("--row-mark").trim();
        // It passes over its neighbours, so it is opaque and above them until it arrives.
        if (mark) row.animate([{ backgroundColor: mark }, { backgroundColor: mark, offset: 0.45 }, {}], { duration: 1500, easing: "ease-out" });
        row.animate([{ zIndex: 1 }, { zIndex: 1 }], { duration: 420 });
        row.querySelector(".task-progress")?.animate(
          [{ scale: "1" }, { scale: "1.35", offset: 0.3 }, { scale: "1" }], { duration: 480, delay: 220, easing: GLIDE });
      }
    }
  }

  render() {
    return this.props.children;
  }
}
