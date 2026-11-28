// One engine for the app, in its own Worker, given to the tree by ParisProvider.
import { createEngine } from "paris-parquet";
import { ParisProvider } from "paris-parquet/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import "./app.css";

const engine = createEngine();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <ParisProvider engine={engine}>
      <App />
    </ParisProvider>
  </StrictMode>,
);
