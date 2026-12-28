/**
 * Tests database.rules.json against the Firebase emulator, using the app's own code to build and write games.
 * It never talks to a real project: the script stops unless the database host is local.
 *
 * Needs a recent Java (25+ with firebase-tools 16) and the root dependencies (`yarn`). From the root of the repository:
 *
 *   npx firebase-tools emulators:exec --only database --project demo-hanabi "npx bun scripts/testDatabaseRules.ts"
 */
import fs from "fs";
import path from "path";

const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST || "";
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error("Run this through `firebase emulators:exec`: no local emulator found");
}

const namespace = "demo-hanabi-rules-test";
process.env.NEXT_PUBLIC_FIREBASE_DATABASE_URL = `http://${host}?ns=${namespace}`;
delete process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
(globalThis as any).window = {};
console.debug = () => undefined;

const DAY = 24 * 60 * 60 * 1000;

async function rest(method: string, dbPath: string, body?: unknown, { admin = false, query = "" } = {}) {
  const response = await fetch(`http://${host}${dbPath}.json?ns=${namespace}${query}`, {
    method,
    headers: admin ? { Authorization: "Bearer owner" } : {},
    body: dbPath.startsWith("/.settings") ? (body as string) : JSON.stringify(body),
  });
  return { ok: response.ok, status: response.status, body: await response.json() };
}

// The app's list promises never settle when a read is refused: fail instead of hanging
setTimeout(() => {
  console.error("Timed out");
  process.exit(1);
}, 5 * 60 * 1000);

let passed = 0;
const failures: string[] = [];

async function check(name: string, run: () => Promise<boolean>) {
  let ok = false;
  let detail = "";
  try {
    ok = await run();
  } catch (e) {
    detail = ` (${e.message})`;
  }
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail}`);
  ok ? passed++ : failures.push(name);
}

async function main() {
  const { newGame, joinGame, commitAction, sendMessage, recreateGame, getStateAtTurn } = await import(
    "../src/lib/actions"
  );
  const {
    cleanState,
    fillEmptyValues,
    rebuildGame,
    GameMode,
    GameVariant,
    IGameHintsLevel,
    IGameStatus,
  } = await import("../src/lib/state");
  const db = await import("../src/lib/firebase");
  const { cheat } = await import("../src/lib/ai-cheater");
  const { play } = await import("../src/lib/ai");
  const { addOrReplaceReviewComment } = await import("../src/lib/reviewComments");
  const { readableUniqueId, uniqueId, generateShuffleSeed } = await import("../src/lib/id");

  const rules = fs.readFileSync(path.join(__dirname, "../database.rules.json"), "utf8");
  const loaded = await rest("PUT", "/.settings/rules", rules, { admin: true });
  if (!loaded.ok) throw new Error(`Rules rejected: ${JSON.stringify(loaded.body)}`);

  const create = (options = {}) =>
    newGame({
      id: readableUniqueId(),
      variant: GameVariant.CLASSIC,
      playersCount: 3,
      seed: generateShuffleSeed(),
      allowRollback: true,
      preventLoss: false,
      private: false,
      hintsLevel: IGameHintsLevel.DIRECT,
      turnsHistory: true,
      botsWait: 1000,
      colorBlindMode: false,
      gameMode: GameMode.NETWORK,
      ...options,
    });
  const fill = (game) => {
    while (game.players.length < game.options.playersCount) {
      game = joinGame(game, { id: uniqueId(), name: "Player", bot: false });
    }
    return game;
  };
  const start = (game) => ({ ...fill(game), status: IGameStatus.ONGOING, startedAt: Date.now() });
  const stored = async (id: string) => (await rest("GET", `/games/${id}`, undefined, { admin: true })).body;
  const seedGame = (id: string, value) => rest("PUT", `/games/${id}`, value, { admin: true });
  const allowed = (run: () => Promise<unknown>) => run().then(() => true);
  const denied = (run: () => Promise<unknown>) =>
    run().then(
      () => false,
      (e) => /permission_denied/i.test(`${e.code} ${e.message}`)
    );
  const restDenied = async (...args: Parameters<typeof rest>) => (await rest(...args)).status === 401;

  console.log("\n# Current game");
  for (const variant of Object.values(GameVariant)) {
    for (const playersCount of [2, 3, 4, 5]) {
      await check(`full game, every write: ${variant}, ${playersCount} players`, async () => {
        let game = create({ variant, playersCount });
        await db.updateGame(game);
        while (game.players.length < playersCount) {
          game = joinGame(game, { id: uniqueId(), name: "Zoé 🤖", bot: false });
          await db.updateGame(game);
        }
        game = start(game);
        await db.updateGame(game);
        while (game.status !== IGameStatus.OVER) {
          game = cheat(await db.loadGame(game.id));
          await db.updateGame(game);
        }
        return (await stored(game.id)).turnsHistory.length === game.turnsHistory.length;
      });
    }
  }
  await check("game played by the regular AI, long hint-heavy game", async () => {
    let game = start(create({ playersCount: 4 }));
    while (game.status !== IGameStatus.OVER) {
      game = play(game);
      await db.updateGame(game);
    }
    return true;
  });
  await check("tutorial game", () =>
    allowed(() =>
      db.updateGame(create({ seed: "tutorial", tutorial: true, botsWait: 2000, hintsLevel: "all", private: true }))
    )
  );
  await check("pass and play game", () =>
    allowed(() => db.updateGame(start(create({ gameMode: GameMode.PASS_AND_PLAY, botsWait: 0 }))))
  );

  let game = start(create());
  await db.updateGame(game);
  for (let i = 0; i < 6; i++) game = cheat(game);
  await db.updateGame(game);

  await check("chat", async () => {
    game = sendMessage(game, { id: uniqueId(), content: "Hello 👋\nthere", from: 1, turn: 6 });
    await db.updateGame(game);
    return (await stored(game.id)).messages.length === 1;
  });
  await check("review comment: add, replace, clear", async () => {
    const comment = (text) => ({ playerId: game.players[0].id, afterTurnNumber: 6, comment: text });
    for (const text of ["first", "second"]) {
      addOrReplaceReviewComment(game, comment(text));
      await db.updateGame(game);
    }
    const replaced = (await stored(game.id)).reviewComments;
    addOrReplaceReviewComment(game, comment(" "));
    await db.updateGame(game);
    return replaced.length === 1 && replaced[0].comment === "second" && !(await stored(game.id)).reviewComments;
  });
  await check("reaction: set and clear", async () => {
    await db.setReaction(game, game.players[0], "♻️");
    await db.setReaction(game, game.players[0], null);
    return !(await stored(game.id)).players[0].reaction;
  });
  await check("notification: set and clear", async () => {
    await db.setNotification(game, game.players[1], true);
    await db.setNotification(game, game.players[1], false);
    return (await stored(game.id)).players[1].notified === false;
  });
  await check("rollback", async () => {
    await db.updateGame({ ...getStateAtTurn(game, 3), reviewComments: [] });
    return (await stored(game.id)).turnsHistory.length === 3;
  });
  await check("rematch, then link from the old game", async () => {
    let over = start(create());
    while (over.status !== IGameStatus.OVER) over = cheat(over);
    await db.updateGame(over);
    const next = recreateGame(over);
    await db.updateGame(next);
    await db.updateGame({ ...over, nextGameId: next.id });
    return (await stored(over.id)).nextGameId === next.id;
  });
  await check("same deck again from the summary page (shortid)", async () => {
    const next = newGame({ ...game.options, id: uniqueId() });
    await db.updateGame(next);
    await db.updateGame({ ...(await db.loadGame(game.id)), nextGameId: next.id });
    return true;
  });
  await check("loading an unknown game returns nothing", async () => (await db.loadGame("Unknown")) === null);
  await check("live subscription to a game", async () => {
    const seen = await new Promise<any>((resolve) => db.subscribeToGame(game.id, resolve));
    return seen.id === game.id;
  });

  console.log("\n# Public games");
  const open = joinGame(create(), { id: uniqueId(), name: "Host", bot: false });
  const hidden = joinGame(create({ private: true }), { id: uniqueId(), name: "Host", bot: false });
  await db.updateGame(open);
  await db.updateGame(hidden);
  await check("list shows the open game, not the private one", async () => {
    const ids = ((await db.loadPublicGames()) as any[]).map((g) => g.id);
    return ids.includes(open.id) && !ids.includes(hidden.id);
  });
  await check("live list", async () => {
    const games = await new Promise<any[]>((resolve) => db.subscribeToPublicGames(resolve));
    return games.some((g) => g.id === open.id);
  });
  const range = (from: number) => `&orderBy="createdAt"&startAt=${from}`;
  await check("KNOWN GAP: every game, private ones included, can be listed by createdAt", async () => {
    const list = await rest("GET", "/games", undefined, { query: range(0) });
    return !!list.body[hidden.id];
  });

  console.log("\n# Older games and the ainabi script");
  const old = Date.now() - 400 * DAY;
  const legacy = (() => {
    let g: any = { ...start(create()), createdAt: old };
    for (let i = 0; i < 8; i++) g = cheat(g);
    return JSON.parse(JSON.stringify(g));
  })();
  await check("game stored with piles, hands and drawn cards can be continued", async () => {
    await seedGame(legacy.id, { ...legacy, history: [] });
    await db.updateGame(cheat(await db.loadGame(legacy.id)));
    const after = await stored(legacy.id);
    return after.turnsHistory.length === 9 && after.createdAt === old && !after.drawPile;
  });
  await check("game without variant or color blind mode can be continued", async () => {
    const { variant, colorBlindMode, ...options } = legacy.options;
    await seedGame("Bare-0", { ...cleanState(legacy), id: "Bare-0", options: { ...options, id: "Bare-0" } });
    await db.updateGame(cheat(await db.loadGame("Bare-0")));
    return true;
  });
  for (const id of ["-NaN", "-10", "o1c-4", "Bai_OHWcF", "KindOtterRed-12"]) {
    await check(`id ${id} still works`, async () => {
      await seedGame(id, { ...cleanState(legacy), id, options: { ...legacy.options, id } });
      await db.updateGame(await db.loadGame(id));
      return true;
    });
  }
  await check("extreme counters seen in production can be saved again", async () => {
    const id = "Extreme-0";
    const value = { ...cleanState(legacy), id, options: { ...legacy.options, id }, actionsLeft: -10 };
    value.tokens = { hints: 0, strikes: 5 };
    return (await seedGame(id, value)).ok && (await rest("PUT", `/games/${id}`, value)).ok;
  });
  await check("game with oversized texts stored before the rules can be continued", async () => {
    const id = "LongTexts-0";
    const long = cleanState(legacy);
    await seedGame(id, {
      ...long,
      id,
      options: { ...legacy.options, id, seed: "s".repeat(600) },
      players: long.players.map((player) => ({ ...player, name: "n".repeat(300) })),
      messages: [{ id: "a", content: "x".repeat(90000), from: 0, turn: 0 }],
    });
    // Added directly: with another seed, the recorded turns may not be playable
    const after = { ...(await stored(id)), synced: true };
    await db.updateGame({ ...after, currentPlayer: 0 });
    return (await stored(id)).currentPlayer === 0;
  });
  await check("ainabi: first write is already started, long reasoning", async () => {
    let g: any = newGame({ ...create({ playersCount: 4, seed: "demo-seed!", botsWait: 0 }).options, id: "AiGame-0" });
    for (let i = 0; i < 4; i++) g = joinGame(g, { id: `bot-${i}`, name: "Alice", bot: true, index: i });
    g = commitAction({ ...g, status: IGameStatus.ONGOING, startedAt: Date.now() }, cheat(g).turnsHistory[0].action);
    g.reviewComments.push({ afterTurnNumber: 0, playerId: "bot-0", comment: "x".repeat(11000) });
    g.createdAt -= 30 * 60 * 1000;
    return allowed(() => db.updateGame(g));
  });
  await check("a new game may take the id of a game older than 30 days", async () => {
    await seedGame("Reused", { ...cleanState(legacy), id: "Reused", options: { ...legacy.options, id: "Reused" } });
    return allowed(() => db.updateGame(create({ id: "Reused" })));
  });

  if (process.env.GAMES_SAMPLE) {
    // Optional: a JSON array of stored games, to replay their next write
    const sample = JSON.parse(fs.readFileSync(process.env.GAMES_SAMPLE, "utf8"));
    await check(`${sample.length} sampled games: save again, react, notify`, async () => {
      const bad = [];
      for (const value of sample) {
        await seedGame(value.id, value);
        const raw = await rest("PUT", `/games/${value.id}`, value);
        try {
          const loadedGame = rebuildGame(fillEmptyValues(value));
          await db.updateGame(loadedGame);
          if (loadedGame.players.length) {
            await db.setReaction(loadedGame, loadedGame.players[0], "👍");
            await db.setNotification(loadedGame, loadedGame.players[0], true);
          }
          if (!raw.ok) bad.push("raw");
        } catch (e) {
          bad.push(String(e.message).slice(0, 80));
        }
      }
      if (bad.length) throw new Error(`${bad.length} rejected: ${[...new Set(bad)].join(" | ")}`);
      return true;
    });
  }

  console.log("\n# Attacks");
  const target = `/games/${game.id}`;
  const valid = await stored(game.id);
  const before = JSON.stringify(await rest("GET", "/", undefined, { admin: true }));
  const attack = (name: string, ...args: Parameters<typeof rest>) => check(name, () => restDenied(...args));

  await attack("read everything", "GET", "/");
  await attack("list all ids (shallow)", "GET", "/", undefined, { query: "&shallow=true" });
  await attack("read /games", "GET", "/games");
  await attack("list game ids (shallow)", "GET", "/games", undefined, { query: "&shallow=true" });
  await attack("query by another field", "GET", "/games", undefined, { query: `&orderBy="$key"&startAt="A"` });
  await attack("wipe root", "DELETE", "/");
  await attack("replace root", "PUT", "/", { games: {} });
  await attack("wipe /games", "DELETE", "/games");
  await attack("replace /games", "PUT", "/games", { [game.id]: valid });
  await attack("wipe a game through a multi-path update", "PATCH", "/games", { [game.id]: null });
  await attack("wipe /games through a root update", "PATCH", "/", { games: null });
  await attack("write to another top-level path", "PUT", "/nuclei", { a: 1 });
  await attack("push into /games", "POST", "/games", { a: 1 });
  await attack("delete one game", "DELETE", target);
  await attack("junk instead of a game", "PUT", target, 123);
  for (const field of ["id", "status", "createdAt", "options", "tokens", "options/seed", "tokens/hints"]) {
    await attack(`delete ${field}`, "DELETE", `${target}/${field}`);
  }
  await attack("change createdAt", "PUT", `${target}/createdAt`, Date.now() + 1000);
  await attack("change id", "PUT", `${target}/id`, "Other");
  await attack("change seed", "PUT", `${target}/options/seed`, "other");
  await attack("change privacy", "PUT", `${target}/options/private`, true);
  await attack("unknown field in a game", "PUT", `${target}/junk`, "x");
  await attack("unknown field in options", "PUT", `${target}/options/junk`, "x");
  await attack("unknown field in a player", "PUT", `${target}/players/0/junk`, "x");
  await attack("sixth player", "PUT", `${target}/players/5`, { id: "a", name: "a" });
  await attack("reaction for a missing player", "PUT", `${target}/players/4/reaction`, "👍");
  await attack("reaction in a missing game", "PUT", "/games/Missing/players/0/reaction", "👍");
  await attack("object as a name", "PUT", `${target}/players/0/name`, { a: 1 });
  await attack("oversized name", "PUT", `${target}/players/0/name`, "x".repeat(201));
  await attack("oversized reaction", "PUT", `${target}/players/0/reaction`, "x".repeat(33));
  const message = { id: "a", content: "a", from: 0, turn: 0 };
  await attack("oversized message", "PUT", `${target}/messages/1`, { ...message, content: "x".repeat(5001) });
  await attack("message number 1001", "PUT", `${target}/messages/1000`, message);
  await attack("non-numeric message key", "PUT", `${target}/messages/abc`, message);
  await attack("oversized comment", "PUT", `${target}/reviewComments/0`, {
    playerId: "a",
    afterTurnNumber: 0,
    comment: "x".repeat(30001),
  });
  await attack("invalid turn", "PUT", `${target}/turnsHistory/3`, { action: { action: "cheat", from: 0 } });
  await attack("invalid status", "PUT", `${target}/status`, "hacked");
  const forged = (id: string, extra) => ({ ...valid, id, options: { ...valid.options, id }, ...extra });
  await attack(
    "new game dated in the future",
    "PUT",
    "/games/Future",
    forged("Future", { createdAt: Date.now() + 2 * DAY })
  );
  await attack("new game dated in the past", "PUT", "/games/Past", forged("Past", { createdAt: Date.now() - 2 * DAY }));
  await attack("new game under another id", "PUT", "/games/Mismatch", valid);
  await attack("new game with an oversized id", "PUT", `/games/${"x".repeat(65)}`, forged("x".repeat(65), {}));
  await check("a new game cannot replace a recent one", () => denied(() => db.updateGame(create({ id: game.id }))));
  await check("replay position 0 cannot overwrite a game", () =>
    denied(() => db.updateGame({ ...getStateAtTurn(game, 0), originalGame: JSON.parse(JSON.stringify(game)) }))
  );
  await check("the attacks changed nothing", async () => {
    return before === JSON.stringify(await rest("GET", "/", undefined, { admin: true }));
  });
  await check(
    "KNOWN GAP: anyone with the id can rewrite a game with valid data",
    async () => (await rest("PUT", `${target}/status`, "over")).ok
  );

  console.log(`\n${passed} passed, ${failures.length} failed`);
  failures.forEach((name) => console.log(`  - ${name}`));
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
