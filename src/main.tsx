import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./style.css";

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("OpenCode Manager renderer error", error, info.componentStack);
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: 24, color: "#e6e8ec", background: "#0d0f12", minHeight: "100vh", fontFamily: "monospace" }}>
        <h2 style={{ fontFamily: "sans-serif" }}>OpenCode Manager: интерфейс упал</h2>
        <p style={{ fontFamily: "sans-serif", color: "#b6bdc8" }}>
          Полностью перезапустите приложение. Если ошибка повторяется — пришлите этот текст разработчику.
        </p>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "#f0b0a8" }}>
          {this.state.error.stack || String(this.state.error)}
        </pre>
      </div>
    );
  }
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
