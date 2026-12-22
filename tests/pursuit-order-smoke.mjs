import assert from "node:assert/strict";
import { sortPursuitRows } from "../scripts/pursuit-order.mjs";

const rows = [
  { name: "Zélia" },
  { name: "Árvore" },
  { name: "Bola" },
  { name: "Érico" },
  { name: "Cão" }
];

assert.deepEqual(
  sortPursuitRows(rows, "alphabetical").map(row => row.name),
  ["Árvore", "Bola", "Cão", "Érico", "Zélia"],
  "alphabetical ordering should ignore diacritics without removing ordinary letters"
);

assert.deepEqual(
  sortPursuitRows(rows, "narrative"),
  rows,
  "narrative ordering should preserve the supplied participant order"
);

console.log("PASS: pursuit participant ordering");
