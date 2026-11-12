// The memory budget (docs/architecture.md, application): what a read costs before it happens, and whether a query fits,
// is divided into slices or is refused with its numbers. Other modules import from here only.

export { affordableGroups, BROWSER_OWN_MB, browserEngine, browserOwnBytes, budgetBytes, budgetRefused, bytesText, cellCost, chooseBudgetMB, chosenBudgetMB, defaultBudgetMB, fitColumns, fitFill, groupsAhead, groupsBytes, heldBytes, loadAllBytes, loadAllRefusal, MB, memoryCeiling, Refusal, rowsBytes, setBudgetMB, setMemoryCeiling, wantedBudgetBytes } from "./budget.js";
