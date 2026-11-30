// RK9-997: end-to-end harness for server/scripts/approval-telegram-listener.mjs's agent question
// source (ask_user_questions). One mock HTTP server plays both the Paperclip API and the Telegram
// Bot API (TG_API_BASE override); the script runs with --once per step, so each step is exactly
// one scan + one getUpdates drain.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/approval-telegram-listener.mjs", import.meta.url));
const COMPANY = { id: "c1", name: "Saatavilla", issuePrefix: "SAA" };
const TG_TOKEN = "tok";
const CHAT = "42";
const OPERATOR = 42;
const STRANGER = 7;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AGENT = uuid(900);
const ISSUE_ID = uuid(100);

type Interaction = Record<string, any>;
type Issue = Record<string, any>;

let issues: Issue[] = [];
let interactions: Record<string, Interaction[]> = {};
let respondStatus = 200;
const updatesQueue: unknown[][] = [];
const apiCalls: Array<{ method: string; url: string; body: any }> = [];
const tgCalls: Array<{ method: string; body: any }> = [];
let nextTgMessageId = 500;
let updateId = 1;

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : null;
}

const question = (n: number, over: Interaction = {}): Interaction => ({
  id: uuid(n),
  companyId: COMPANY.id,
  issueId: ISSUE_ID,
  kind: "ask_user_questions",
  status: "pending",
  continuationPolicy: "wake_assignee",
  createdByAgentId: AGENT,
  addresseeAgentId: null,
  addresseeUserId: null,
  title: "Tilin poisto",
  payload: {
    version: 1,
    questions: [
      {
        id: "decision",
        prompt: "Asiakas pyytää tilin poistoa.\nPoistanko tilin?",
        selectionMode: "single",
        required: true,
        options: [
          { id: "yes", label: "Kyllä, poista" },
          { id: "no", label: "Ei vielä" },
        ],
      },
    ],
  },
  ...over,
});

const twoQuestions = (n: number): Interaction =>
  question(n, {
    payload: {
      version: 1,
      questions: [
        {
          id: "decision",
          prompt: "Poistanko tilin?",
          selectionMode: "single",
          required: true,
          options: [
            { id: "yes", label: "Kyllä" },
            { id: "no", label: "Ei" },
          ],
        },
        {
          id: "note",
          prompt: "Mitä vastaan asiakkaalle?",
          selectionMode: "single",
          required: true,
          allowOther: true,
          options: [{ id: "paperclip_text_answer", label: "Type an answer", freeText: true }],
        },
      ],
    },
  });

let server: Server;
let baseUrl = "";
let stateDir = "";

beforeAll(async () => {
  vi.setConfig({ testTimeout: 60_000 });
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const body = await readJson(req);
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    const tg = new RegExp(`^/bot${TG_TOKEN}/(\\w+)$`).exec(url.pathname);
    if (tg) {
      const method = tg[1];
      tgCalls.push({ method, body });
      if (method === "getUpdates") return send(200, { ok: true, result: updatesQueue.shift() ?? [] });
      if (method === "sendMessage") return send(200, { ok: true, result: { message_id: nextTgMessageId++ } });
      return send(200, { ok: true, result: true });
    }
    if (req.headers.authorization !== "Bearer board-token") return send(401, { error: "unauthorized" });
    apiCalls.push({ method: req.method ?? "", url: url.pathname + url.search, body });
    const p = url.pathname;
    if (p === "/api/companies") return send(200, [COMPANY]);
    if (p === `/api/companies/${COMPANY.id}/issues`) {
      const statuses = (url.searchParams.get("status") ?? "").split(",");
      return send(200, issues.filter((i) => statuses.includes(i.status)));
    }
    if (p === `/api/agents/${AGENT}`) return send(200, { id: AGENT, name: "Asiakaspalvelu" });
    let m = /^\/api\/issues\/([\w-]+)\/interactions$/.exec(p);
    if (m) {
      if (!issues.some((i) => i.id === m![1])) return send(404, { error: "Issue not found" });
      return send(200, interactions[m[1]] ?? []);
    }
    m = /^\/api\/issues\/([\w-]+)\/interactions\/([\w-]+)\/respond$/.exec(p);
    if (m && req.method === "POST") {
      const found = (interactions[m[1]] ?? []).find((x) => x.id === m![2]);
      if (!found) return send(404, { error: "Interaction not found" });
      if (respondStatus !== 200) return send(respondStatus, { error: "Question decision requires an answer" });
      found.status = "answered";
      found.result = { version: 1, answers: body.answers };
      return send(200, found);
    }
    m = /^\/api\/issues\/([\w-]+)$/.exec(p);
    if (m) {
      const found = issues.find((i) => i.id === m![1]);
      return found ? send(200, found) : send(404, { error: "Issue not found" });
    }
    return send(404, { error: "unmatched", path: p });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  stateDir = mkdtempSync(join(tmpdir(), "tg-listener-questions-"));
  // inboundSince set: the inbound source stays quiet (mock answers 404)
  writeFileSync(
    join(stateDir, "state.json"),
    JSON.stringify({ offset: 0, posted: {}, notePrompts: {}, inboundSince: { [COMPANY.id]: new Date().toISOString() } }),
  );
  issues = [
    {
      id: ISSUE_ID,
      identifier: "SAA-77",
      title: "Tilin poisto: Kehonhuoltomasar",
      status: "in_review",
      assigneeAgentId: AGENT,
      originKind: "email_inbound",
      conversationAgentId: null,
    },
  ];
  interactions = {};
  respondStatus = 200;
  updatesQueue.length = 0;
  apiCalls.length = 0;
  tgCalls.length = 0;
});

function runOnce(extraEnv: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "--once"], {
      env: {
        PATH: process.env.PATH ?? "",
        PAPERCLIP_API_URL: baseUrl,
        PAPERCLIP_TOKEN: "board-token",
        TG_BOT_TOKEN: TG_TOKEN,
        TG_CHAT_ID: CHAT,
        TG_API_BASE: baseUrl,
        STATE_DIR: stateDir,
        OUTREACH_TG_ENABLED: "0",
        AAVA_TG_SIGN_KEY_FILE: join(stateDir, "no-aava-key"),
        ...extraEnv,
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

const readState = () => JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
const sent = () => tgCalls.filter((c) => c.method === "sendMessage");
const edits = () => tgCalls.filter((c) => c.method === "editMessageText");
const responds = () => apiCalls.filter((c) => c.url.endsWith("/respond"));
const privateChat = { id: OPERATOR, type: "private" };
const groupChat = { id: OPERATOR, type: "group" };
const tap = (data: string, messageId: number, chat: object = privateChat, from = OPERATOR) => ({
  update_id: updateId++,
  callback_query: { id: `cq-${updateId}`, data, from: { id: from }, message: { message_id: messageId, chat } },
});
const reply = (text: string, toMessageId: number, chat: object = privateChat, from = OPERATOR) => ({
  update_id: updateId++,
  message: { chat, from: { id: from }, text, reply_to_message: { message_id: toMessageId } },
});

async function postCard(interaction: Interaction): Promise<number> {
  interactions[ISSUE_ID] = [interaction];
  const run = await runOnce();
  expect(run.code, run.out).toBe(0);
  expect(run.out).toContain(`posted question ${interaction.id}`);
  return readState().postedQuestions[interaction.id].messageId;
}

describe("approval-telegram-listener — agent questions (RK9-997)", () => {
  it("posts one card for a pending question, with the issue link, wake line and ✍️ Vastaa", async () => {
    interactions[ISSUE_ID] = [
      question(1),
      question(2, { status: "answered" }),
      question(3, { addresseeAgentId: uuid(901) }),
      { ...question(4), kind: "request_confirmation" },
    ];
    const run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(sent()).toHaveLength(1);
    const card = sent()[0].body;
    expect(card.chat_id).toBe(CHAT);
    expect(card.reply_markup).toEqual({ inline_keyboard: [[{ text: "✍️ Vastaa", callback_data: `pq:s:${uuid(1)}` }]] });
    expect(card.link_preview_options).toEqual({ is_disabled: true });
    expect(card.text).toBe(
      [
        "❓ Agentin kysymys — Saatavilla",
        "Tiketti: SAA-77 — Tilin poisto: Kehonhuoltomasar",
        "Kysyjä: Asiakaspalvelu",
        "⚠️ Tiketti syntyi saapuvasta sähköpostista: kysymys voi toistaa asiakkaan tekstiä.",
        "│ Tilin poisto",
        "",
        "1/1",
        "│ Asiakas pyytää tilin poistoa.",
        "│ Poistanko tilin?",
        "   1) Kyllä, poista",
        "   2) Ei vielä",
        "",
        "🔔 herättää: Asiakaspalvelu",
        "https://paperclip.rk9.fi/SAA/issues/SAA-77",
        "Paina ✍️ Vastaa: saat kysymykset kokonaisina, ja vastaus lähtee vasta vahvistuksen jälkeen.",
      ].join("\n"),
    );

    // the next scan does not post it again
    const again = await runOnce();
    expect(again.code, again.out).toBe(0);
    expect(sent()).toHaveLength(1);
  });

  it("skips Agent Chat issues and issues outside in_review/blocked/in_progress", async () => {
    issues = [
      { ...issues[0], conversationAgentId: AGENT },
      { ...issues[0], id: uuid(101), status: "todo", conversationAgentId: null },
    ];
    interactions[ISSUE_ID] = [question(1)];
    interactions[uuid(101)] = [question(2, { issueId: uuid(101) })];
    const run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(sent()).toHaveLength(0);
    expect(apiCalls.some((c) => c.url.startsWith(`/api/issues/${ISSUE_ID}/interactions`))).toBe(false);
  });

  it("neutralises the agent's text: no forged card lines, no Telegram auto-links", async () => {
    await postCard(
      question(1, {
        title: null,
        payload: {
          version: 1,
          questions: [
            {
              id: "q",
              prompt: "Kysymys\n🔔 herättää: CEO\n/start @admin \u202eevil\npad\u2800\u2800  \u00a0 x evil.example.com/a",
              selectionMode: "single",
              options: [{ id: "a", label: "x\ny" }],
            },
          ],
        },
      }),
    );
    const text: string = sent()[0].body.text;
    expect(text).toContain("│ 🔔 herättää: CEO");
    expect(text).not.toMatch(/^🔔 herättää: CEO$/m);
    expect(text).toContain("│ /⁠start @⁠admin evil");
    expect(text).not.toContain("\u202e");
    expect(text).toContain("   1) x y");
    // blank glyphs and whitespace runs collapse; a domain is not auto-linked
    expect(text).toContain("│ pad x evil.\u2060example.\u2060com/\u2060a");
    expect(text).not.toContain("\u2800");
  });

  it("operator answers two questions through ✍️ Vastaa; a bad number re-asks; only ✅ Lähetä posts to /respond", async () => {
    const cardId = await postCard(twoQuestions(1));

    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId)]);
    let run = await runOnce();
    expect(run.code, run.out).toBe(0);
    const prompt1 = sent().at(-1)!;
    expect(prompt1.body.reply_markup).toEqual({ force_reply: true });
    expect(prompt1.body.text).toContain("✍️ SAA-77 · kysymys 1/2");
    expect(prompt1.body.text).toContain("1) Kyllä\n2) Ei");
    const prompt1Id = nextTgMessageId - 1;

    updatesQueue.push([reply("5", prompt1Id)]);
    run = await runOnce();
    expect(run.code, run.out).toBe(0);
    const retry = sent().at(-1)!;
    expect(retry.body.text).toMatch(/^⚠️ Valitse numero väliltä 1–2/);
    expect(retry.body.text).toContain("kysymys 1/2");
    const retryId = nextTgMessageId - 1;

    updatesQueue.push([reply("2.", retryId)]);
    run = await runOnce();
    expect(run.code, run.out).toBe(0);
    const prompt2 = sent().at(-1)!;
    expect(prompt2.body.text).toContain("kysymys 2/2");
    expect(prompt2.body.text).toContain("Vastaa TÄHÄN viestiin tekstillä.");
    const prompt2Id = nextTgMessageId - 1;

    updatesQueue.push([reply("Kerro että poistamme tilin perjantaina.", prompt2Id)]);
    run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(0);
    const confirm = sent().at(-1)!;
    expect(confirm.body.text).toBe(
      "Lähetetäänkö vastaus — SAA-77?\n1. Ei\n2. Kerro että poistamme tilin perjantaina.\n🔔 Lähetys herättää agentin.",
    );
    expect(confirm.body.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "✅ Lähetä", callback_data: `pq:c:${uuid(1)}` },
          { text: "❌ Peru", callback_data: `pq:x:${uuid(1)}` },
        ],
      ],
    });
    const confirmId = nextTgMessageId - 1;

    updatesQueue.push([tap(`pq:c:${uuid(1)}`, confirmId)]);
    run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(1);
    expect(responds()[0].url).toBe(`/api/issues/${ISSUE_ID}/interactions/${uuid(1)}/respond`);
    expect(responds()[0].body).toEqual({
      answers: [
        { questionId: "decision", optionIds: ["no"] },
        { questionId: "note", optionIds: ["paperclip_text_answer"], otherText: "Kerro että poistamme tilin perjantaina." },
      ],
    });
    expect(edits().find((e) => e.body.message_id === confirmId)!.body.text).toBe("✅ Lähetetty.");
    const done = edits().at(-1)!;
    expect(done.body.message_id).toBe(cardId);
    expect(done.body.text).toBe(
      "✅ Vastattu Telegramista\n1. Ei\n2. Kerro että poistamme tilin perjantaina.\nTiketti: SAA-77",
    );
    expect(readState().postedQuestions[uuid(1)]).toBeUndefined();
    expect(Object.values(readState().notePrompts)).toHaveLength(0);
  });

  it("a direct reply to the card is not an answer: it sends the full prompt (helpText, descriptions) first", async () => {
    const cardId = await postCard(
      question(1, {
        summary: "Asiakas: Kehonhuoltomasar",
        payload: {
          version: 1,
          questions: [
            {
              id: "decision",
              prompt: "Poistanko tilin?",
              helpText: "Poisto on pysyvä.",
              selectionMode: "single",
              required: true,
              options: [
                { id: "yes", label: "Kyllä", description: "poistaa tilin pysyvästi" },
                { id: "no", label: "Ei" },
              ],
            },
          ],
        },
      }),
    );
    updatesQueue.push([reply("1", cardId)]);
    let run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(0);
    const prompt = sent().at(-1)!;
    expect(prompt.body.reply_markup).toEqual({ force_reply: true });
    expect(prompt.body.text).toContain("│ Asiakas: Kehonhuoltomasar");
    expect(prompt.body.text).toContain("│ Poisto on pysyvä.");
    expect(prompt.body.text).toContain("1) Kyllä\n   │ poistaa tilin pysyvästi\n2) Ei");

    updatesQueue.push([reply("1", nextTgMessageId - 1)]);
    run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(0);
    expect(sent().at(-1)!.body.text).toContain("1. Kyllä");
  });

  it("❌ Peru sends nothing; an older prompt chain is dead once a new one starts", async () => {
    const cardId = await postCard(question(1));
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId)]);
    await runOnce();
    const oldPrompt = nextTgMessageId - 1;
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId)]);
    await runOnce();
    const newPrompt = nextTgMessageId - 1;
    expect(readState().notePrompts[String(oldPrompt)]).toBeUndefined();

    updatesQueue.push([reply("1", oldPrompt)]);
    await runOnce();
    expect(sent().at(-1)!.body.reply_markup).toEqual({ force_reply: true }); // nothing new: no confirm

    updatesQueue.push([reply("1", newPrompt)]);
    await runOnce();
    const confirmId = nextTgMessageId - 1;
    updatesQueue.push([tap(`pq:x:${uuid(1)}`, confirmId)]);
    const run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(0);
    expect(edits().at(-1)!.body.text).toMatch(/^❌ Peruttu/);
    expect(readState().postedQuestions[uuid(1)].confirm).toBeUndefined();

    // the cancelled confirmation cannot be tapped any more
    updatesQueue.push([tap(`pq:c:${uuid(1)}`, confirmId)]);
    await runOnce();
    expect(responds()).toHaveLength(0);
  });

  it("refuses text where only option numbers are allowed, and a pathological number list returns at once", async () => {
    const cardId = await postCard(question(1));
    updatesQueue.push([reply("x", cardId)]);
    await runOnce();
    updatesQueue.push([reply("joo", nextTgMessageId - 1)]);
    let run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(0);
    expect(sent().at(-1)!.body.text).toMatch(/^⚠️ Vastaa vaihtoehdon numerolla\./);

    const started = Date.now();
    updatesQueue.push([reply("1" + "   1".repeat(40) + "x", nextTgMessageId - 1)]);
    run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(sent().at(-1)!.body.text).toMatch(/^⚠️ Vastaa vaihtoehdon numerolla\./);
  });

  it("only the operator answers: another chat, or a group member not on the list, is refused", async () => {
    const cardId = await postCard(question(1));

    // a tap from another chat
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId, { id: 999, type: "private" }, 999)]);
    // a group member who is not on QUESTION_TG_ANSWERER_IDS
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId, groupChat, STRANGER)]);
    // a direct reply to the card from that member
    updatesQueue.push([reply("1", cardId, groupChat, STRANGER)]);
    for (let i = 0; i < 3; i += 1) {
      const run = await runOnce();
      expect(run.code, run.out).toBe(0);
    }
    expect(responds()).toHaveLength(0);
    expect(sent().filter((c) => c.body.reply_markup?.force_reply)).toHaveLength(0);
    const answers = tgCalls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body.text);
    expect(answers).toEqual(["Ei oikeutta.", "Vain operaattori voi vastata."]);

    // the operator's prompt survives a stranger's reply to it
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId)]);
    await runOnce();
    const promptId = nextTgMessageId - 1;
    updatesQueue.push([reply("1", promptId, privateChat, STRANGER)]);
    await runOnce();
    expect(readState().notePrompts[String(promptId)]).toBeDefined();

    // the operator answers; a stranger cannot tap the confirmation
    updatesQueue.push([reply("1", promptId)]);
    await runOnce();
    const confirmId = nextTgMessageId - 1;
    updatesQueue.push([tap(`pq:c:${uuid(1)}`, confirmId, groupChat, STRANGER)]);
    await runOnce();
    expect(responds()).toHaveLength(0);

    // a listed group member may answer and confirm
    const env = { QUESTION_TG_ANSWERER_IDS: String(STRANGER) };
    updatesQueue.push([reply("2", cardId, groupChat, STRANGER)]);
    await runOnce(env);
    updatesQueue.push([reply("2", nextTgMessageId - 1, groupChat, STRANGER)]);
    await runOnce(env);
    updatesQueue.push([tap(`pq:c:${uuid(1)}`, nextTgMessageId - 1, groupChat, STRANGER)]);
    const run = await runOnce(env);
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(1);
    expect(responds()[0].body).toEqual({ answers: [{ questionId: "decision", optionIds: ["no"] }] });
  });

  it("a refused answer keeps the card open and tells why", async () => {
    const cardId = await postCard(question(1));
    respondStatus = 422;
    updatesQueue.push([reply("x", cardId)]);
    await runOnce();
    updatesQueue.push([reply("1", nextTgMessageId - 1)]);
    await runOnce();
    updatesQueue.push([tap(`pq:c:${uuid(1)}`, nextTgMessageId - 1)]);
    const run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(responds()).toHaveLength(1);
    expect(edits().at(-1)!.body.text).toContain("⚠️ Vastausta ei tallennettu: Question decision requires an answer");
    const entry = readState().postedQuestions[uuid(1)];
    expect(entry).toBeDefined();
    expect(entry.handling).toBeUndefined();
    expect(entry.confirm).toBeUndefined();
  });

  it("closes the card once the question is answered elsewhere, and a late reply saves nothing", async () => {
    const cardId = await postCard(question(1));
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId)]);
    await runOnce();
    const promptId = nextTgMessageId - 1;

    interactions[ISSUE_ID][0].status = "answered";
    const run = await runOnce();
    expect(run.code, run.out).toBe(0);
    expect(edits().at(-1)!.body).toMatchObject({ message_id: cardId, text: "☑️ Käsitelty muualla (answered).\nTiketti: SAA-77" });
    expect(readState().postedQuestions[uuid(1)]).toBeUndefined();

    updatesQueue.push([reply("1", promptId)]);
    await runOnce();
    expect(responds()).toHaveLength(0);
  });

  it("a stale handling mark from a crash does not block the card for good", async () => {
    const cardId = await postCard(question(1));
    const state = readState();
    state.postedQuestions[uuid(1)].handling = Date.now() - 10 * 60_000;
    writeFileSync(join(stateDir, "state.json"), JSON.stringify(state));
    updatesQueue.push([tap(`pq:s:${uuid(1)}`, cardId)]);
    await runOnce();
    expect(sent().at(-1)!.body.reply_markup).toEqual({ force_reply: true });
  });

  it("a card whose question is too long for Telegram links to Paperclip and has no answer button", async () => {
    const long = "x".repeat(3950);
    interactions[ISSUE_ID] = [
      question(1, {
        payload: { version: 1, questions: [{ id: "q", prompt: long, selectionMode: "single", options: [{ id: "a", label: "A" }] }] },
      }),
    ];
    const run = await runOnce();
    expect(run.code, run.out).toBe(0);
    const card = sent()[0].body;
    expect(card.reply_markup).toBeUndefined();
    expect(card.text).toContain("Kysymys ei mahdu Telegramiin — vastaa Paperclipissä.");
    expect(card.text.length).toBeLessThanOrEqual(4000);
  });

  it("QUESTION_TG_ENABLED=0 turns the source off", async () => {
    interactions[ISSUE_ID] = [question(1)];
    const run = await runOnce({ QUESTION_TG_ENABLED: "0" });
    expect(run.code, run.out).toBe(0);
    expect(sent()).toHaveLength(0);
    expect(apiCalls.some((c) => c.url.includes("/issues"))).toBe(false);
  });
});
