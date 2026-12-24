import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

type Point = [number, number];

// Only send a bounded outline. It is never a scene element or an undoable operation.
export function outline(api: ExcalidrawImperativeAPI): Point[] {
  const state = api.getAppState();
  const el = state.newElement || api.getSceneElements().find(e=>state.selectedElementIds[e.id]);
  if (!el) return [];
  const {x,y,width:w,height:h} = el;
  const point = (a:number,b:number):Point => [Math.round(a),Math.round(b)];
  if (el.type === "freedraw" || el.type === "arrow" || el.type === "line") {
    const step = Math.ceil(el.points.length/92);
    return el.points.filter((_,i)=>i%step === 0 || i === el.points.length-1).map(([a,b])=>point(x+a,y+b));
  }
  if (el.type === "ellipse") return Array.from({length:33},(_,i)=>
    point(x+w*(1+Math.cos(i*Math.PI/16))/2,y+h*(1+Math.sin(i*Math.PI/16))/2));
  if (el.type === "diamond") return [point(x+w/2,y),point(x+w,y+h/2),point(x+w/2,y+h),point(x,y+h/2),point(x+w/2,y)];
  return [point(x,y),point(x+w,y),point(x+w,y+h),point(x,y+h),point(x,y)];
}

export class Previews {
  private lines = new Map<string,{line:SVGPolylineElement; timer:number}>();
  constructor(private svg: SVGSVGElement) {}
  clear(peer:string) {
    const entry = this.lines.get(peer);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.line.remove();
    this.lines.delete(peer);
  }
  destroy() {
    for (const peer of this.lines.keys()) this.clear(peer);
  }
  show(peer:string, path:Point[], api:ExcalidrawImperativeAPI) {
    if (!path.length) return this.clear(peer);
    const {scrollX,scrollY,zoom} = api.getAppState();
    let entry = this.lines.get(peer);
    if (!entry) {
      const line = document.createElementNS("http://www.w3.org/2000/svg","polyline");
      this.svg.appendChild(line);
      entry = {line,timer:0};
      this.lines.set(peer,entry);
    }
    entry.line.setAttribute("points",path.map(([x,y])=>[(x+scrollX)*zoom.value,(y+scrollY)*zoom.value].join(",")).join(" "));
    clearTimeout(entry.timer);
    entry.timer = window.setTimeout(()=>this.clear(peer),1200);
  }
}
