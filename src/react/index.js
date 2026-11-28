// paris-parquet's React hooks, over its client (paris-parquet): one engine for the tree, given by ParisProvider.
//
//   <ParisProvider engine={engine}>
//     const orders = useParquet(store, "sales/orders/", { as: "orders" });
//     const q = useQuery("SELECT status, count(*) FROM orders GROUP BY status", { enabled: orders.status === "ready" });

export { ParisProvider, useEngine } from "./context.js";
export { useDiagnostics } from "./use-diagnostics.js";
export { useParquet } from "./use-parquet.js";
export { useQuery } from "./use-query.js";
export { useStoreList } from "./use-store-list.js";
export { useTables } from "./use-tables.js";
