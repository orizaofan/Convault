import { Component, ReactNode, Suspense } from "react";
import { url } from "../api";
import { tr } from "../i18n";

/** Keep navigation available when a route's code is delayed or its download fails. */
export default class RouteContent extends Component<{ children: ReactNode; home: boolean }, { failed: boolean; retrying: boolean }> {
  state = { failed: false, retrying: false };
  private retryRequest?: AbortController;

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentWillUnmount() {
    this.retryRequest?.abort();
    this.retryRequest = undefined;
  }

  private refresh = async () => {
    if (this.retryRequest) return;
    const request = new AbortController();
    this.retryRequest = request;
    this.setState({ retrying: true });
    // A stalled old bundle must not prevent navigation to a healthy deployment.
    const timeout = window.setTimeout(() => request.abort(), 5000);
    try {
      // WebKit can retain a failed dynamic import across a reload. Re-fetch the failed static
      // resources first. Older WebKit exposes a zero body size instead of the response status.
      const assets = new URL(url("/assets/"), location.origin).href;
      const entries = performance.getEntriesByType("resource") as (PerformanceResourceTiming & { responseStatus?: number })[];
      const failed = entries.filter(e => e.name.startsWith(assets) && /\.(js|css)(?:\?|$)/.test(e.name)
        && ((e.responseStatus ?? 0) >= 400 || (!e.responseStatus && e.encodedBodySize === 0)));
      await Promise.all([...new Set(failed.map(e => e.name))].map(async asset => {
        const response = await fetch(asset, { cache: "reload", signal: request.signal });
        if (response.ok) await response.arrayBuffer();
      }));
    } catch {
      // A fresh document may point to a newer deployment even when an old asset is unavailable.
    } finally {
      window.clearTimeout(timeout);
      if (this.retryRequest === request) window.location.reload();
    }
  };

  render() {
    const { children, home } = this.props;
    const back = !home && <a className="btn" href="#/">{tr("返回会话列表")}</a>;
    if (this.state.failed) {
      return (
        <div className="route-feedback">
          <strong role="alert">{tr("页面加载失败")}</strong>
          <div className="row">
            <button type="button" className="btn primary" onClick={this.refresh} disabled={this.state.retrying}>{this.state.retrying ? tr("加载中…") : tr("刷新")}</button>
            {back}
          </div>
        </div>
      );
    }
    return (
      <Suspense fallback={<div className="route-feedback"><span role="status">{tr("加载中…")}</span>{back}</div>}>
        {children}
      </Suspense>
    );
  }
}
