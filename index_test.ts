import test from "blue-tape";
import { Redis } from "ioredis";
import { promisify } from "node:util";
import { createClient } from "redis";
import RedisStore from "./";
import { Cookie } from "./testdata/cookie";
import * as redisSrv from "./testdata/server";

test("setup", redisSrv.connect);

test("defaults", async (t) => {
  let client = createClient({ url: `redis://localhost:${redisSrv.port}` });
  await client.connect();

  let store = new RedisStore({ client });

  t.ok(store.client, "stores client");
  t.equal(store.prefix, "sess:", "defaults to sess:");
  t.equal(store.ttl, 86400, "defaults to one day");
  t.equal(store.scanCount, 100, "defaults SCAN count to 100");
  t.equal(store.serializer, JSON, "defaults to JSON serialization");
  t.equal(store.disableTouch, false, "defaults to having `touch` enabled");
  t.equal(store.disableTTL, false, "defaults to having `ttl` enabled");
  await client.disconnect();
});

test("redis", async (t) => {
  let client = createClient({ url: `redis://localhost:${redisSrv.port}` });
  await client.connect();
  let store = new RedisStore({ client });
  await lifecycleTest(store, client, t);
  await client.disconnect();
});

test("ioredis", async (t) => {
  let client = new Redis(`redis://localhost:${redisSrv.port}`);
  let store = new RedisStore({ client });
  await lifecycleTest(store, client, t);
  client.disconnect();
});

test("ioredis with stringNumbers", async (t) => {
  let client = new Redis(`redis://localhost:${redisSrv.port}`, {
    stringNumbers: true,
  });
  await compareAndSetTest(client, t);
  client.disconnect();
});

test("teardown", redisSrv.disconnect);

async function lifecycleTest(
  store: RedisStore,
  client: any,
  t: test.Test,
): Promise<void> {
  const P = (f: any) => promisify(f).bind(store);
  let res = await P(store.clear)();

  let sess = { foo: "bar" };
  await P(store.set)("123", sess);

  res = await P(store.get)("123");
  t.same(res, sess, "store.get");

  let ttl = await client.ttl("sess:123");
  t.ok(ttl >= 86399, "check one day ttl");

  ttl = 60;
  let expires = new Date(Date.now() + ttl * 1000).toISOString();
  await P(store.set)("456", { cookie: { expires } });
  ttl = await client.ttl("sess:456");
  t.ok(ttl <= 60, "check expires ttl");

  ttl = 90;
  let expires2 = new Date(Date.now() + ttl * 1000).toISOString();
  await P(store.touch)("456", { cookie: { expires: expires2 } });
  ttl = await client.ttl("sess:456");
  t.ok(ttl > 60, "check expires ttl touch");

  res = await P(store.length)();
  t.equal(res, 2, "stored two keys length");

  res = await P(store.ids)();
  res.sort();
  t.same(res, ["123", "456"], "stored two keys ids");

  res = await P(store.all)();
  res.sort((a: any, b: any) => (a.id > b.id ? 1 : -1));
  t.same(
    res,
    [
      { id: "123", foo: "bar" },
      { id: "456", cookie: { expires } },
    ],
    "stored two keys data",
  );

  await P(store.destroy)("456");
  res = await P(store.length)();
  t.equal(res, 1, "one key remains");

  res = await P(store.clear)();

  res = await P(store.length)();
  t.equal(res, 0, "no keys remain");

  let count = 1000;
  await load(store, count);

  res = await P(store.length)();
  t.equal(res, count, "bulk count");

  await P(store.clear)();
  res = await P(store.length)();
  t.equal(res, 0, "bulk clear");

  expires = new Date(Date.now() + ttl * 1000).toISOString(); // expires in the future
  res = await P(store.set)("789", { cookie: { expires } });

  res = await P(store.length)();
  t.equal(res, 1, "one key exists (session 789)");

  expires = new Date(Date.now() - ttl * 1000).toISOString(); // expires in the past
  await P(store.set)("789", { cookie: { expires } });

  res = await P(store.length)();
  t.equal(res, 0, "no key remains and that includes session 789");

  await compareAndSetTest(client, t);
}

async function compareAndSetTest(client: any, t: test.Test): Promise<void> {
  let key = "sess:cas";
  let store = new RedisStore({ client });

  // Resolves to the error passed to the callback, undefined on success.
  let compareAndSet = (target: RedisStore, generation: string, sess: any) =>
    new Promise<any>((resolve) =>
      target.compareAndSet("cas", generation, sess, resolve),
    );

  let session = (generation: string, foo: string, expiresIn?: number) => ({
    cookie: expiresIn
      ? { expires: new Date(Date.now() + expiresIn * 1000).toISOString() }
      : {},
    __fastifySessionMetadata: { generation },
    foo,
  });
  let write = (sess: object) => client.set(key, JSON.stringify(sess));
  let read = async () => JSON.parse(await client.get(key));

  await write(session("a", "old"));
  let next = session("b", "new", 60);
  let err = await compareAndSet(store, "a", next);
  t.error(err, "matching generation succeeds");
  t.same(await read(), next, "matching generation is written");
  let ttl = await client.ttl(key);
  t.ok(ttl > 0 && ttl <= 60, "matching generation sets the ttl");

  await write({ cookie: {}, foo: "old" });
  next = session("cas", "new");
  err = await compareAndSet(store, "cas", next);
  t.error(err, "session without metadata uses the store id as generation");
  t.same(await read(), next, "session without metadata is written");

  let current = session("a", "old");
  await write(current);
  err = await compareAndSet(store, "b", session("b", "new"));
  t.equal(err?.code, "ENOENT", "other generation is ENOENT");
  t.same(await read(), current, "other generation is not written");

  err = await compareAndSet(store, "b", session("b", "new", -60));
  t.equal(err?.code, "ENOENT", "expired with other generation is ENOENT");
  t.same(await read(), current, "expired with other generation is kept");

  err = await compareAndSet(store, "a", session("a", "new", -60));
  t.error(err, "expired with matching generation succeeds");
  t.equal(await client.get(key), null, "expired session is removed");

  err = await compareAndSet(store, "a", session("a", "new"));
  t.equal(err?.code, "ENOENT", "missing session is ENOENT");
  t.equal(await client.get(key), null, "missing session is not created");

  await client.set(key, "not json");
  err = await compareAndSet(store, "a", session("a", "new"));
  t.ok(err instanceof SyntaxError, "other errors are passed through");

  await write(session("a", "old"));
  let noTTL = new RedisStore({ client, disableTTL: true });
  err = await compareAndSet(noTTL, "a", session("a", "new", 60));
  t.error(err, "disableTTL succeeds");
  t.equal(Number(await client.ttl(key)), -1, "disableTTL sets no ttl");

  let base64 = new RedisStore({
    client,
    serializer: {
      parse: async (s) => JSON.parse(Buffer.from(s, "base64").toString()),
      stringify: (s) => Buffer.from(JSON.stringify(s)).toString("base64"),
    },
  });
  next = session("b", "new");
  await client.set(
    key,
    base64.serializer.stringify(session("a", "old") as any),
  );
  err = await compareAndSet(base64, "a", next);
  t.error(err, "custom serializer succeeds");
  t.same(
    await base64.serializer.parse(await client.get(key)),
    next,
    "custom serializer is written",
  );

  // Runs `change` after compareAndSet has read the session, before it writes.
  let racing = (change: () => Promise<unknown>) =>
    new RedisStore({
      client,
      serializer: {
        parse: async (s) => {
          await change();
          return JSON.parse(s);
        },
        stringify: JSON.stringify,
      },
    });

  await write(session("a", "old"));
  let regenerated = session("b", "regenerated");
  let race = racing(() => write(regenerated));
  err = await compareAndSet(race, "a", session("a", "new"));
  t.equal(err?.code, "ENOENT", "regenerated before the write is ENOENT");
  t.same(await read(), regenerated, "regenerated session is not overwritten");

  await write(session("a", "old"));
  race = racing(() => client.del(key));
  err = await compareAndSet(race, "a", session("a", "new"));
  t.equal(err?.code, "ENOENT", "destroyed before the write is ENOENT");
  t.equal(await client.get(key), null, "destroyed session is not recreated");

  await write(session("a", "old"));
  let updates = 0;
  race = racing(async () => {
    updates++;
    await write(session("a", `update ${updates}`));
  });
  err = await compareAndSet(race, "a", session("a", "new"));
  t.ok(err && err.code !== "ENOENT", "gives up with an error, not ENOENT");
  t.same(
    await read(),
    session("a", `update ${updates}`),
    "giving up does not overwrite",
  );

  await write(session("a", "old"));
  let errors = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      compareAndSet(store, "a", session("a", `request ${i}`)),
    ),
  );
  t.same(errors.filter(Boolean), [], "concurrent updates all succeed");

  await client.del(key);
}

async function load(store: RedisStore, count: number) {
  let cookie = new Cookie();
  for (let sid = 0; sid < count; sid++) {
    cookie.expires = new Date(Date.now() + 1000);
    await store.set("s" + sid, { cookie: cookie as any });
  }
}
