// Generate the TypeScript client for remit_escrow from idl/remit_escrow.json.
//   npm run program:client
// Re-run after any program change (after `cargo run -p idl-gen`).
import { readFileSync } from "node:fs";
import { createFromRoot } from "codama";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";

const idl = JSON.parse(readFileSync(new URL("../idl/remit_escrow.json", import.meta.url), "utf8"));
const codama = createFromRoot(rootNodeFromAnchor(idl));
codama.accept(
  // renderers-js 1.6.x is the last line that targets @solana/kit 5, which
  // @privy-io/node and @solana-program/* require. 2.x emits kit 8 code.
  renderVisitor(new URL("../src/generated/remit-escrow", import.meta.url).pathname, {
    syncPackageJson: false, // never touch our package.json
  }),
);
console.log("generated src/generated/remit-escrow");
