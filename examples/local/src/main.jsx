import { createEngine } from "paris-parquet";
import { ParisProvider } from "paris-parquet/react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";

const engine = createEngine();

createRoot(document.getElementById("root")).render(
  <ParisProvider engine={engine}>
    <App />
  </ParisProvider>,
);
