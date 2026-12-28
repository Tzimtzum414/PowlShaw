import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/v3-client.css";
import { App } from "./App";
import { detectPlatform } from "./lib/platform";

document.documentElement.dataset.platform = detectPlatform();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
