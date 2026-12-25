import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installFileDropGuard } from "./dnd";
import { registerPwa } from "./pwa";
import { loadLocale, locale } from "./i18n";
import { trackVisualViewport } from "./layout";
import "./styles.css";
import "./phoneSwipes.css";
import "./iosWorkspace.css";

installFileDropGuard();
registerPwa();

const root = document.getElementById("root")!;
const stopTracking = trackVisualViewport(root);
if (import.meta.hot && stopTracking) import.meta.hot.dispose(stopTracking);

const render = () => createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
// If the English texts cannot be fetched even on a second try, the Chinese ones are better than a blank page.
loadLocale(locale()).catch(() => loadLocale(locale())).then(render, render);
