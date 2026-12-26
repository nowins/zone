import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import { StartupShell } from "./components/StartupView";
import { applyMotionTokens } from "./motion/tokens";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { startLibraryRestore } from "./app/musicLibraryApi";
import "./styles.css";

applyMotionTokens();
if ("__ZONE_RESUME__" in window) startLibraryRestore();

const App = lazy(() => import("./App"));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <Suspense fallback={<StartupShell />}>
        <App />
      </Suspense>
    </AppErrorBoundary>
  </React.StrictMode>,
);
