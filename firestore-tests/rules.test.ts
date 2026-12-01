/**
 * firestore.rules tests. Each "accepts" case mirrors a write the app makes today
 * (src/features/chat/api.ts, src/features/agent/projects.ts); "rejects" cases are malformed,
 * oversized or foreign writes. Run with `bun run test` (needs Java for the emulator).
 */
import { readFileSync } from "node:fs";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
} from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const ME = "alice";
const OTHER = "bob";
const NOW = "2026-11-25T10:00:00.000Z";
const LATER = "2026-11-25T10:05:00.000Z";

let env: RulesTestEnvironment;

beforeAll(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8085").split(":");
  env = await initializeTestEnvironment({
    projectId: "demo-vard-rules",
    firestore: {
      rules: readFileSync(new URL("../firestore.rules", import.meta.url), "utf8"),
      host,
      port: Number(port),
    },
  });
});

afterAll(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
});

const asMe = (): Firestore => env.authenticatedContext(ME).firestore() as unknown as Firestore;
const asOther = (): Firestore =>
  env.authenticatedContext(OTHER).firestore() as unknown as Firestore;
const anon = (): Firestore => env.unauthenticatedContext().firestore() as unknown as Firestore;

/** Writes `data` at `path` with rules off, to set up a test. */
async function seed(path: string, data: Record<string, unknown>) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore() as unknown as Firestore, path), data);
  });
}

// ---- shapes the app writes ----

const conversation = () => ({
  title: "Fix the build",
  provider: "anthropic",
  model: "claude-opus-5-5",
  pinned: false,
  archived: false,
  created_at: NOW,
  updated_at: NOW,
});

const message = (over: Record<string, unknown> = {}) => ({
  role: "user",
  content: "hello",
  provider: null,
  model: null,
  input_tokens: null,
  output_tokens: null,
  created_at: NOW,
  ...over,
});

const project = () => ({
  name: "vard-ai",
  verify_command: null,
  command_allowlist: [],
  created_at: NOW,
  updated_at: NOW,
});

const task = (over: Record<string, unknown> = {}) => ({
  prompt: "Add a settings page",
  provider: "anthropic",
  model: "claude-opus-5-5",
  status: "planning",
  branch: null,
  plan: null,
  summary: null,
  diff_stat: null,
  steps: null,
  input_tokens: null,
  output_tokens: null,
  created_at: NOW,
  updated_at: NOW,
  ...over,
});

const CONV = `users/${ME}/conversations/c1`;
const PROJ = `users/${ME}/projects/p1`;
const TASK = `${PROJ}/tasks/t1`;

// ---------------------------------------------------------------------------

describe("access", () => {
  it("lets the owner read their data", async () => {
    await seed(CONV, conversation());
    await assertSucceeds(getDoc(doc(asMe(), CONV)));
    await assertSucceeds(getDocs(collection(asMe(), `users/${ME}/conversations`)));
  });

  it("blocks other users and signed-out clients", async () => {
    await seed(CONV, conversation());
    await assertFails(getDoc(doc(asOther(), CONV)));
    await assertFails(getDoc(doc(anon(), CONV)));
    await assertFails(setDoc(doc(asOther(), `users/${ME}/conversations/c2`), conversation()));
    await assertFails(deleteDoc(doc(asOther(), CONV)));
  });

  it("denies the user doc, unknown collections and top-level paths", async () => {
    await assertFails(setDoc(doc(asMe(), `users/${ME}`), { a: 1 }));
    await assertFails(getDoc(doc(asMe(), `users/${ME}`)));
    await assertFails(setDoc(doc(asMe(), `users/${ME}/settings/prefs`), { theme: "dark" }));
    await assertFails(setDoc(doc(asMe(), `users/${ME}/conversations/c1/extra/x`), { a: 1 }));
    await assertFails(setDoc(doc(asMe(), "public/x"), { a: 1 }));
  });
});

describe("conversations", () => {
  it("accepts createConversation", async () => {
    await assertSucceeds(addDoc(collection(asMe(), `users/${ME}/conversations`), conversation()));
  });

  it("accepts rename, pin and the updated_at bump from addMessage", async () => {
    await seed(CONV, conversation());
    const db = asMe();
    await assertSucceeds(updateDoc(doc(db, CONV), { title: "Renamed" }));
    await assertSucceeds(updateDoc(doc(db, CONV), { pinned: true }));
    await assertSucceeds(updateDoc(doc(db, CONV), { updated_at: LATER }));
  });

  it("accepts the addMessage batch (new message + conversation bump)", async () => {
    await seed(CONV, conversation());
    const db = asMe();
    const batch = writeBatch(db);
    batch.set(doc(collection(db, `${CONV}/messages`)), message());
    batch.update(doc(db, CONV), { updated_at: LATER });
    await assertSucceeds(batch.commit());
  });

  it("accepts deleteConversation", async () => {
    await seed(CONV, conversation());
    await seed(`${CONV}/messages/m1`, message());
    await assertSucceeds(deleteDoc(doc(asMe(), `${CONV}/messages/m1`)));
    await assertSucceeds(deleteDoc(doc(asMe(), CONV)));
  });

  it("rejects missing or unknown keys on create", async () => {
    const col = collection(asMe(), `users/${ME}/conversations`);
    const { pinned: _pinned, ...noPinned } = conversation();
    await assertFails(addDoc(col, noPinned));
    await assertFails(addDoc(col, { ...conversation(), evil: true }));
  });

  it("rejects wrong types and oversized titles", async () => {
    const col = collection(asMe(), `users/${ME}/conversations`);
    await assertFails(addDoc(col, { ...conversation(), title: 42 }));
    await assertFails(addDoc(col, { ...conversation(), pinned: "yes" }));
    await assertFails(addDoc(col, { ...conversation(), title: "x".repeat(201) }));
    await assertFails(addDoc(col, { ...conversation(), created_at: "yesterday" }));
    await assertFails(addDoc(col, { ...conversation(), model: { nested: true } }));
  });

  it("rejects bad updates and a changed created_at", async () => {
    await seed(CONV, conversation());
    const db = asMe();
    await assertFails(updateDoc(doc(db, CONV), { title: "x".repeat(201) }));
    await assertFails(updateDoc(doc(db, CONV), { archived: 1 }));
    await assertFails(updateDoc(doc(db, CONV), { extra: "field" }));
    await assertFails(updateDoc(doc(db, CONV), { created_at: LATER }));
  });
});

describe("messages", () => {
  const MSGS = `${CONV}/messages`;

  it("accepts user and assistant messages as addMessage writes them", async () => {
    const db = asMe();
    await assertSucceeds(setDoc(doc(db, `${MSGS}/m1`), message()));
    await assertSucceeds(
      setDoc(
        doc(db, `${MSGS}/m2`),
        message({
          role: "assistant",
          content: "hi there",
          provider: "anthropic",
          model: "claude-opus-5-5",
          input_tokens: 120,
          output_tokens: 48,
        }),
      ),
    );
  });

  it("accepts content up to 200,000 characters and rejects more", async () => {
    const db = asMe();
    await assertSucceeds(setDoc(doc(db, `${MSGS}/m1`), message({ content: "a".repeat(200_000) })));
    await assertFails(setDoc(doc(db, `${MSGS}/m2`), message({ content: "a".repeat(200_001) })));
  });

  it("rejects malformed messages", async () => {
    const db = asMe();
    const at = (id: string) => doc(db, `${MSGS}/${id}`);
    await assertFails(setDoc(at("a"), message({ role: "admin" })));
    await assertFails(setDoc(at("b"), message({ content: 5 })));
    await assertFails(setDoc(at("c"), message({ input_tokens: -1 })));
    await assertFails(setDoc(at("d"), message({ output_tokens: "lots" })));
    await assertFails(setDoc(at("e"), message({ extra: "x" })));
    const { model: _model, ...noModel } = message();
    await assertFails(setDoc(at("f"), noModel));
  });

  it("does not allow editing a saved message", async () => {
    await seed(`${MSGS}/m1`, message());
    await assertFails(updateDoc(doc(asMe(), `${MSGS}/m1`), { content: "rewritten" }));
  });
});

describe("projects", () => {
  it("accepts createProject and updateProject", async () => {
    const db = asMe();
    await assertSucceeds(addDoc(collection(db, `users/${ME}/projects`), project()));
    await seed(PROJ, project());
    await assertSucceeds(
      updateDoc(doc(db, PROJ), {
        verify_command: "bun run typecheck && bun test",
        command_allowlist: ["bun test", "git status"],
        updated_at: LATER,
      }),
    );
    await assertSucceeds(updateDoc(doc(db, PROJ), { verify_command: null, updated_at: LATER }));
  });

  it("accepts deleteProject (tasks, then project)", async () => {
    await seed(PROJ, project());
    await seed(TASK, task());
    const db = asMe();
    const batch = writeBatch(db);
    batch.delete(doc(db, TASK));
    await assertSucceeds(batch.commit());
    await assertSucceeds(deleteDoc(doc(db, PROJ)));
  });

  it("rejects malformed projects", async () => {
    const col = collection(asMe(), `users/${ME}/projects`);
    await assertFails(addDoc(col, { ...project(), path: "/Users/me/secret" }));
    await assertFails(addDoc(col, { ...project(), name: "n".repeat(201) }));
    await assertFails(addDoc(col, { ...project(), command_allowlist: "rm -rf /" }));
    await assertFails(
      addDoc(col, { ...project(), command_allowlist: Array.from({ length: 201 }, () => "x") }),
    );
    await assertFails(addDoc(col, { ...project(), verify_command: "v".repeat(50_001) }));
  });

  it("rejects a changed created_at", async () => {
    await seed(PROJ, project());
    await assertFails(updateDoc(doc(asMe(), PROJ), { created_at: LATER }));
  });
});

describe("tasks", () => {
  const TASKS = `${PROJ}/tasks`;

  it("accepts createTask, single and team", async () => {
    const db = asMe();
    await assertSucceeds(addDoc(collection(db, TASKS), task()));
    await assertSucceeds(addDoc(collection(db, TASKS), task({ mode: "team" })));
  });

  it("accepts every updateTask patch the agent store sends", async () => {
    await seed(TASK, task());
    const db = asMe();
    const ref = doc(db, TASK);
    await assertSucceeds(updateDoc(ref, { status: "acting", updated_at: LATER }));
    await assertSucceeds(updateDoc(ref, { status: "awaiting_plan_approval", updated_at: LATER }));
    await assertSucceeds(updateDoc(ref, { plan: "1. Read\n2. Edit", updated_at: LATER }));
    await assertSucceeds(
      updateDoc(ref, {
        status: "done",
        summary: "Added the page.",
        diff_stat: " 3 files changed, 120 insertions(+)",
        steps: 14,
        input_tokens: 52_000,
        output_tokens: 3_100,
        updated_at: LATER,
      }),
    );
    await assertSucceeds(
      updateDoc(ref, { status: "blocked", diff_stat: null, steps: null, updated_at: LATER }),
    );
  });

  it("accepts updates to an older task that has no mode field", async () => {
    await seed(TASK, task());
    await assertSucceeds(updateDoc(doc(asMe(), TASK), { status: "merged", updated_at: LATER }));
  });

  it("rejects malformed tasks", async () => {
    const col = collection(asMe(), TASKS);
    await assertFails(addDoc(col, task({ mode: "swarm" })));
    await assertFails(addDoc(col, task({ prompt: "p".repeat(200_001) })));
    await assertFails(addDoc(col, task({ status: "s".repeat(65) })));
    await assertFails(addDoc(col, task({ steps: "many" })));
    await assertFails(addDoc(col, task({ project_id: "p1" })));
    const { prompt: _prompt, ...noPrompt } = task();
    await assertFails(addDoc(col, noPrompt));
  });

  it("rejects bad task updates", async () => {
    await seed(TASK, task());
    const ref = doc(asMe(), TASK);
    await assertFails(updateDoc(ref, { summary: "s".repeat(50_001) }));
    await assertFails(updateDoc(ref, { plan: 42 }));
    await assertFails(updateDoc(ref, { created_at: LATER }));
    await assertFails(updateDoc(ref, { secret: "x" }));
  });
});
