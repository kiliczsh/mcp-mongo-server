import { test } from "bun:test";
import assert from "node:assert/strict";
import type { Db, MongoClient } from "mongodb";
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
