const path = require("node:path");
const core = require(path.resolve(process.argv[2]));
core.verify_core_contract();
console.log("Shared quest, PRNG and packed replay contracts passed on WASM");
