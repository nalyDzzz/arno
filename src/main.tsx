// SPDX-License-Identifier: GPL-3.0-or-later
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { startServices } from "./app/services";
import "./styles/tokens.css";
import "./styles/global.css";

if (import.meta.env.VITE_RECTO_BENCH) void import("./lib/api/benchmark");

const stop = startServices();
import.meta.hot?.dispose(stop);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
