import { createEngine } from "paris-parquet";
import { ParisProvider } from "paris-parquet/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import "./app.css";

/* the engine in its own Worker: decoding a large file never holds the page */
const engine = createEngine();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <ParisProvider engine={engine}>
      <App />
    </ParisProvider>
  </StrictMode>,
);
