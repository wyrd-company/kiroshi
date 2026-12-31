// A made-up model that speaks the API of Claude Code and plays back fixed steps. Everything between Claude
// Code, T3 Code and the plugins is real. Only what the model decides is not.
import { createServer } from "node:http";

/** The message, the title of its thread, the tools to call by the end of their names, and the answer. */
const PLANS = [
  {
    message: "Shorten the checkout, and record what we decide.",
    title: "Shorten the checkout",
    steps: [
      ["decisions_add", { text: "Ask for the address before the card" }],
      ["decisions_add", { text: "Ship the new checkout on Friday" }],
      ["bookmarks_add", { url: "https://github.com/orgs/acme/projects/4", title: "Release board", kind: "board" }],
      ["bookmarks_pin", { url: "https://github.com/orgs/acme/projects/4", pinned: true }],
      ["bookmarks_add", { url: "https://example.com/brief", title: "Design brief", kind: "document" }],
    ],
    answer: "The checkout asks for the address first now, and the old page leads to it.\n\nI recorded what we decided for everyone in this thread. Here is [a preview of the payment step](https://preview.example.com/pay).",
  },
  { message: "How many fields does the checkout form have?", title: "Shorten the checkout", steps: [], answer: "The form has nine fields today. Five of them ask for what we know already, so four are enough." },
  { message: "Why is the product search slow?", title: "Faster product search", steps: [], answer: "The search reads the whole catalog each time. An index makes it answer at once." },
  { message: "Send receipts by email.", title: "Receipts by email", steps: [], answer: "Receipts go out as soon as a payment is confirmed." },
];
const NONE = { title: "New thread", steps: [], answer: "Done." };
const STEP_MS = 1_200;
const usage = { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
let count = 0;

/** Claude Code asks what the person might write next. */
const isGuess = (said) => said.includes("SUGGESTION MODE") || said.includes("Predict the human user");

async function answer(body, response) {
  const said = JSON.stringify(body.messages);
  // The newest message decides.
  const plan = PLANS.map((each) => ({ each, at: said.lastIndexOf(each.message) })).filter(({ at }) => at >= 0).sort((a, b) => b.at - a.at)[0]?.each ?? NONE;
  const results = body.messages.flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter(({ type, tool_use_id }) => type === "tool_result" && tool_use_id.startsWith("toolu_stage"));
  // T3 Code asks for a thread's title, as the input of one tool.
  const asksForTitle = body.tools?.some((tool) => tool.name === "StructuredOutput");
  const step = asksForTitle ? (results.length === 0 ? ["StructuredOutput", { title: plan.title, needsRefinement: false }] : undefined) : isGuess(said) ? undefined : plan.steps[results.length];
  const name = step && body.tools?.find((tool) => tool.name.endsWith(step[0]))?.name;
  if (step && !name) console.error(`no tool ${step[0]} among ${body.tools?.map((tool) => tool.name)}`);
  if (step && !asksForTitle) await new Promise((done) => setTimeout(done, STEP_MS));
  const id = (count += 1);
  const block = name ? { type: "tool_use", id: `toolu_stage${id}`, name, input: {} } : { type: "text", text: "" };
  const text = isGuess(said) ? "" : plan.answer;
  const message = { id: `msg_${id}`, type: "message", role: "assistant", model: body.model, stop_sequence: null, usage };
  const stop = name ? "tool_use" : "end_turn";
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(JSON.stringify({ ...message, content: [name ? { ...block, input: step[1] } : { type: "text", text }], stop_reason: stop }));
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta: name ? { type: "input_json_delta", partial_json: JSON.stringify(step[1]) } : { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  if (request.method === "POST" && /\/messages(\?|$)/u.test(request.url)) return answer(JSON.parse(raw), response);
  response.writeHead(request.url.includes("count_tokens") ? 200 : 404, { "content-type": "application/json" });
  response.end('{"input_tokens":10}');
}).listen(4100, "127.0.0.1");
