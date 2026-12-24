import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installFileDropGuard } from "./dnd";
import { registerPwa } from "./pwa";
import { trackVisualViewport } from "./layout";
import "./styles.css";
import "./phoneSwipes.css";
import "./iosWorkspace.css";

installFileDropGuard();
registerPwa();

const root = document.getElementById("root")!;
const stopTracking = trackVisualViewport(root);
if (import.meta.hot && stopTracking) import.meta.hot.dispose(stopTracking);

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
