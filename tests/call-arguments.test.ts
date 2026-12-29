import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Db, type MongoClient, ObjectId } from "mongodb";
import { handleCallToolRequest } from "../src/schemas/call.js";

/** Call a tool against a stub collection and record what reaches the driver. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  isReadOnlyMode = false,
) {
  const calls: unknown[][] = [];
  const cursor = {
    next: async () => null,
    close: async () => undefined,
    toArray: async () => [],
  };
  const collection = {
    collectionName: "books",
    dbName: "app",
    find: (...input: unknown[]) => {
      calls.push(input);
      return cursor;
    },
    aggregate: (...input: unknown[]) => {
      calls.push(input);
      return cursor;
    },
    updateMany: async (...input: unknown[]) => {
      calls.push(input);
      return { matchedCount: 0 };
    },
  };
  const result = await handleCallToolRequest({
    request: {
      method: "tools/call",
      params: { name, arguments: { collection: "books", ...args } },
    },
    client: {} as MongoClient,
    db: { databaseName: "app", collection: () => collection } as unknown as Db,
    isReadOnlyMode,
  });
  const [content] = result.content;
  return {
    calls,
    isError: result.isError === true,
    text: content.type === "text" ? content.text : "",
  };
}

test("server-side JavaScript is blocked in query projections", async () => {
  const projection = {
    nested: [{ x: { $function: { body: "f", args: [], lang: "js" } } }],
  };
  for (const isReadOnlyMode of [true, false]) {
    for (const explain of [undefined, "queryPlanner"]) {
      const { calls, isError, text } = await callTool(
        "query",
        { projection, explain, includeTotal: false },
        isReadOnlyMode,
      );
      assert.equal(isError, true);
      assert.match(text, /\$function.*disabled/);
      assert.equal(calls.length, 0);
    }
  }
  const allowed = await callTool("query", {
    projection: { title: 1 },
    includeTotal: false,
  });
  assert.equal(allowed.isError, false);
  assert.equal(allowed.calls.length, 1);
});

test("update requires an explicit filter object", async () => {
  const args = { update: { $set: { hit: 1 } }, multi: true };
  for (const filter of [undefined, null, "", "[]", "1", "null", "{", []]) {
    const { calls, isError, text } = await callTool("update", {
      ...args,
      filter,
    });
    assert.equal(isError, true, `accepted ${JSON.stringify(filter)}`);
    assert.match(text, /filter/i);
    assert.equal(calls.length, 0);
  }
  for (const filter of [{}, "{}"]) {
    const { calls } = await callTool("update", { ...args, filter });
    assert.deepEqual(calls[0][0], {});
  }
});

const hex = "675dbc255bd793b887b4db0a";
const id = new ObjectId(hex);
const iso = "2025-01-01T00:00:00Z";
const date = new Date(iso);

async function convertedFilter(
  filter: Record<string, unknown>,
  objectIdMode?: string,
) {
  const { calls } = await callTool("query", {
    filter,
    objectIdMode,
    includeTotal: false,
  });
  return calls[0][0];
}

test("ObjectId and date strings convert inside operators and arrays", async () => {
  const cases: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ _id: hex }, { _id: id }],
    [{ _id: { $in: [hex] } }, { _id: { $in: [id] } }],
    [{ _id: { $not: { $eq: hex } } }, { _id: { $not: { $eq: id } } }],
    [
      { $or: [{ _id: hex }, { at: { $gte: iso } }] },
      { $or: [{ _id: id }, { at: { $gte: date } }] },
    ],
    [
      { $and: [{ $or: [{ userId: { $ne: hex } }] }] },
      { $and: [{ $or: [{ userId: { $ne: id } }] }] },
    ],
    [{ at: { $in: [iso] } }, { at: { $in: [date] } }],
    // Unrelated fields and pattern operators keep their strings.
    [{ hash: { $in: [hex] } }, { hash: { $in: [hex] } }],
    [{ _id: { $regex: hex } }, { _id: { $regex: hex } }],
  ];
  for (const [filter, expected] of cases) {
    assert.deepEqual(await convertedFilter(filter), expected);
  }
});

test("objectIdMode applies inside operators and arrays", async () => {
  const filter = { $or: [{ _id: { $in: [hex] } }, { hash: hex, at: iso }] };
  assert.deepEqual(await convertedFilter(filter, "none"), {
    $or: [{ _id: { $in: [hex] } }, { hash: hex, at: date }],
  });
  assert.deepEqual(await convertedFilter(filter, "force"), {
    $or: [{ _id: { $in: [id] } }, { hash: id, at: date }],
  });
});

test("$dateFromString keeps its string input", async () => {
  const filter = {
    $expr: { $gte: ["$at", { $dateFromString: { dateString: iso } }] },
  };
  assert.deepEqual(await convertedFilter(filter), filter);
});

test("argument conversion limits nesting through arrays", async () => {
  let filter: Record<string, unknown> = { a: 1 };
  for (let depth = 0; depth < 5000; depth++) filter = { $and: [filter] };
  const { calls, isError, text } = await callTool("query", { filter });
  assert.equal(isError, true);
  assert.match(text, /maximum depth/);
  assert.equal(calls.length, 0);
});

test("ISODate notation converts to a date", async () => {
  for (const value of [`ISODate("${iso}")`, `ISODate('${iso}')`]) {
    assert.deepEqual(await convertedFilter({ at: { $gte: value } }), {
      at: { $gte: date },
    });
    assert.deepEqual(await convertedFilter({ at: { $in: [value] } }), {
      at: { $in: [date] },
    });
  }
  for (const value of ['ISODate("tomorrow")', "ISODate()"]) {
    assert.deepEqual(await convertedFilter({ at: value }), { at: value });
  }
});
