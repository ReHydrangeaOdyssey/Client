import {rustCore} from "../shared/rust-core.js";

function decoded(text) {
  const result = JSON.parse(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
function tree(node) {
  return {tag:node.tagName,text:node.textContent,
    children:[...node.children].map(tree)};
}
export function base64(text) {
  try { return rustCore().decode_plist_base64(text); }
  catch (error) { throw new Error(String(error)); }
}
export function parsePlist(bytes) {
  const array = new Uint8Array(bytes);
  if (new TextDecoder().decode(array.subarray(0,8)) === "bplist00")
    return decoded(rustCore().parse_binary_plist(array));
  const document = new DOMParser().parseFromString(new TextDecoder("utf-8",{fatal:true}).decode(bytes),"application/xml");
  if (document.querySelector("parsererror") || document.documentElement.tagName !== "plist"
      || document.documentElement.children.length !== 1) throw new Error("Invalid XML plist");
  return decoded(rustCore().parse_xml_plist_tree(JSON.stringify(tree(document.documentElement.firstElementChild))));
}
