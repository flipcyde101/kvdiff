import { findByteLcp } from "../../src/diff/lcp.ts";
import { byteOffsetToJsonPath } from "../../src/diff/jsonpath.ts";
import { healRequestPayload } from "../../src/heal/canonicalize.ts";
import { Bytes } from "./bytes.js";

const $ = id => document.getElementById(id);
const element = (tag, value) => {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
};
const tool = name => ({type: "function", function: {name, parameters: {type:"object",properties:{}}}});
const tools = [tool("read_file"), tool("write_file")];
const make = list => JSON.stringify({model:"gpt-4o",tools:list,messages:[{role:"user",content:"Check the file."}]});
const examples = {openai:[make(tools),make([...tools].reverse())], ...FIXTURES};
const toolName = item => item.name ?? item.function.name;
let left, right, provider, order;

function compare(a, b, sort) {
  let prev = Bytes.from(a), next = Bytes.from(b);
  const notes = new Set();
  if (sort) {
    const [first, second] = [prev,next].map(raw => healRequestPayload(sort, raw, {sortTools:true}));
    for (const item of [first,second]) if (item.skipped) notes.add(item.skipped);
    if (!notes.size) {
      prev = first.body;
      next = second.body;
      notes.add(first.changes.length + second.changes.length ? "Sorted tool definitions." : "No tool order change applied.");
    } else notes.add("Showing the original pair.");
  }
  const {byteOffset: at} = findByteLcp(prev, next);
  const path = at === null ? "" : byteOffsetToJsonPath(at < next.length ? next : prev, at) ?? "Path unavailable";
  return {at, path, prev, next, notes:[...notes].join(" ")};
}

function showBytes(label, bytes, at) {
  const row = element("div","");
  const body = bytes.toString();
  const before = bytes.subarray(0,at).toString();
  const index = before.length;
  row.append(index > 16 ? "…" : "", body.slice(Math.max(0,index-16),index),
    element("mark",body[index] ?? "end"),body.slice(index+1,index+28),body.length>index+28?"…":"");
  $("tape").append(element("span",label),row);
}

// Show positions for the named synthetic tools only. Never echo user-supplied values.
function describeMoves(label, original, sorted) {
  const names = JSON.parse(original).tools.map(toolName);
  const moves = [];
  JSON.parse(sorted.toString()).tools.forEach((tool, i) => {
    const name = toolName(tool);
    const from = names.indexOf(name);
    if (from !== i) moves.push(name + " " + (from + 1) + " → " + (i + 1));
  });
  if (moves.length) $("moves").append(element("strong", label + " · " + moves.length + " tools moved"),
    element("p", moves.join(" · ")));
}

function reset() {
  provider=$("sample").value;
  [left,right]=examples[provider];
  if (provider==="gemini") right=left;
  order=JSON.parse(left).tools ?? [];
  $("heal").checked=false;
  $("change").textContent=({openai:"Swap tools",anthropic:"Reconnect MCP",gemini:"Change time"})[provider];
  $("shuffle").hidden=$("switch").hidden=!order.length;
  draw();
}

function draw(focus) {
  const list=$("order");
  list.replaceChildren();
  order.forEach((t,i) => {
    const li=element("li","");
    li.append(element("span",toolName(t)));
    for (const d of [-1,1]) {
      const button=element("button",d<0?"↑":"↓");
      button.type="button";
      button.disabled=!order[i+d];
      button.setAttribute("aria-label","Move "+toolName(t)+(d<0?" up":" down"));
      button.onclick=()=>{
        [order[i+d],order[i]]=[order[i],order[i+d]];
        draw({index:i+d,dir:d});
      };
      li.append(button);
    }
    list.append(li);
  });
  if (focus) {
    const buttons=list.children[focus.index].querySelectorAll("button");
    const preferred=buttons[focus.dir<0?0:1];
    (preferred.disabled ? [...buttons].find(el=>!el.disabled) : preferred).focus();
  }
  const sample=JSON.parse(right);
  if (order.length) sample.tools=order;
  else list.append(element("li",sample.systemInstruction.parts[0].text));
  const next=JSON.stringify(sample);
  const r=compare(left, next, $("heal").checked ? provider : "");
  const moves=$("moves");
  moves.replaceChildren();
  if ($("heal").checked && order.length) {
    for (const [label, raw, sorted] of [["Previous",left,r.prev],["Next",next,r.next]]) {
      if (raw!==sorted.toString()) describeMoves(label, raw, sorted);
    }
  }
  moves.hidden=!moves.childElementCount;
  const stable=r.at===null || r.path.startsWith("$.messages") || r.path.startsWith("$.contents");
  const time=provider==="gemini";
  const title=stable ? (time?"Time unchanged":"Tools match") : "Byte "+r.at.toLocaleString("en-US");
  $("result").replaceChildren(title,element("b",r.path || "Identical requests"));
  const length=Math.min(r.prev.length,r.next.length);
  const matched=r.at??length;
  $("position").firstElementChild.value=matched/length;
  $("position").lastElementChild.textContent=matched.toLocaleString("en-US")+" of "+length.toLocaleString("en-US")+" bytes match from the start";
  const data=examples[provider][2];
  const exact=Boolean(data && !stable && !$("heal").checked && JSON.stringify(sample)===examples[provider][1]);
  $("counters").hidden=!exact;
  $("counters").textContent=exact
    ? "Simulation · "+data.reads.toLocaleString("en-US")+" cached tokens"+(data.estimate>0?" · $"+data.estimate.toFixed(4)+" estimated loss":"")
    : "";
  $("tape").replaceChildren();
  if (r.at!==null) {
    showBytes("PREVIOUS",r.prev,r.at);
    showBytes("NEXT",r.next,r.at);
  }
  const detail=stable ? (r.at===null?"The request bytes match.":"Only the conversation changes, beginning at byte "+r.at.toLocaleString("en-US")+".") :
    time ? "The system timestamp changed before the conversation." : "Order changed before the messages. The same tools now have a different prefix.";
  $("note").textContent=(r.notes+" "+detail+" A byte comparison alone cannot prove a cache hit or miss.").trim();
}
$("sample").onchange=reset;
$("reset").onclick=reset;
$("change").onclick=()=>{
  right=examples[provider][1];
  order=JSON.parse(right).tools??[];
  draw();
  if(provider==="anthropic") $("order").scrollTop=$("order").children[9].offsetTop-$("order").children[0].offsetTop;
};
$("shuffle").onclick=()=>{
  const initial=order.map(toolName).join();
  for(let i=order.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [order[i],order[j]]=[order[j],order[i]];
  }
  if(order.map(toolName).join()===initial) order.reverse();
  draw();
};
$("heal").onchange=()=>draw();
$("diff").onclick=()=>{
  let requests=[];
  for (const id of ["before","after"]) {
    const raw=$(id).value;
    if(raw.length>262144 || Bytes.from(raw).length>262144) {
      $("custom").textContent="Reduce each request to 256 KiB or less, then compare again.";return;
    }
    try {
      const value=JSON.parse(raw);
      if (!value || typeof value!=="object" || Array.isArray(value)) throw Error();
      requests.push(raw);
    } catch {
      $("custom").textContent="Check the "+(id==="before"?"previous":"next")+" request. Enter a valid JSON object, then compare again.";
      $(id).focus();return;
    }
  }
  try {
    const {at,path,notes}=compare(...requests,$("provider").value);
    const reason=at===null?"Identical bytes. If cache usage fell, the cause is unknown.":"First change at byte "+at+" · "+path;
    $("custom").textContent=reason+" "+notes;
  } catch {
    $("custom").textContent="Could not compare this pair. Try a smaller example with sorting off.";
  }
};
for (const id of ["before","after","provider"]) $(id).oninput=()=>{$("custom").textContent="";};
$("clear").onclick=()=>{
  $("before").value=$("after").value=$("provider").value="";
  $("custom").textContent="Requests cleared.";$("before").focus();
};
$("copy").onclick=async()=>{
  try {
    await navigator.clipboard.writeText($("command").textContent);
    $("copy-status").textContent="Command copied.";
  } catch {
    const sel=getSelection();sel.selectAllChildren($("command"));
    $("copy-status").textContent="Copy unavailable. Copy the selected command manually.";
  }
};
for (const video of document.querySelectorAll("video")) {
  const msg=video.nextElementSibling;
  video.onerror=()=>{msg.hidden=false;};
  video.onloadeddata=()=>{msg.hidden=true;};
  video.onplay=()=>{for (const other of document.querySelectorAll("video")) if(other!==video) other.pause();};
  msg.querySelector("button").onclick=()=>{video.load();video.play().catch(()=>{msg.hidden=false;});};
}
reset();
