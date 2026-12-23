import { describe, it, expect } from "vitest";
import { FactorClient, FactorError } from "../src/client.js";
import { type Session } from "../src/session.js";
const session: Session = {
  version: 1,
  capturedAt: "2026-09-30T12:00:00Z",
  basePath: "/gw",
  headers: { authorization: "Bearer private-test-secret" },
  cookies: [],
};
function harness(
  options: {
    locked?: boolean;
    quota?: number;
    unchanged?: boolean;
    writeFailure?: boolean;
    readFailure?: boolean;
    status?: number;
    addOnQuantity?: number;
    noPlanId?: boolean;
    noProductId?: boolean;
    cartResponse?: unknown;
  } = {},
) {
  let saved = false;
  let boxSize = options.quota ?? 8;
  let choices = [
    { index: 1, quantity: 4 },
    { index: 2, quantity: 4 },
  ];
  const requests: { url: URL; method: string; body: unknown }[] = [];
  const client = new FactorClient({
    session: async () => session,
    now: () => Date.parse("2026-09-30T12:00:00Z"),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, method, body });
      if (options.status)
        return new Response("private error text", { status: options.status });
      if (saved && options.readFailure)
        throw new Error("private network diagnostic");
      let data: unknown;
      if (url.pathname.endsWith("/customers/me/subscriptions"))
        data = {
          items: [
            {
              id: 7,
              preset: "protein-plus",
              customer: { id: 9 },
              ...(options.noPlanId ? {} : { customerPlanId: "plan-test" }),
            },
          ],
        };
      else if (url.pathname.includes("/delivery_dates/"))
        data = {
          id: "2026-W40",
          subscriptionId: 7,
          deliveryDate: "2026-10-05",
          cutoffDate: "2026-10-01T23:59:00-04:00",
          allowedActions: { mealSwap: !options.locked },
          product: {
            handle: `CF-${boxSize}`,
            specs: { meals: boxSize, size: 1 },
          },
        };
      else if (url.pathname.endsWith("/my-deliveries/menu"))
        data = {
          week: "2026-W40",
          meals: [1, 2, 3].map((index) => ({
            index,
            recipe: options.noProductId
              ? {}
              : { shoppableProductId: `product-${index}` },
            selection: {
              quantity: choices.find((c) => c.index === index)?.quantity ?? 0,
            },
          })),
          addOns: {
            groups: [
              {
                addOns: [
                  { index: 90, selection: null },
                  {
                    index: 91,
                    selection: { oneOffQuantity: options.addOnQuantity ?? 0 },
                  },
                ],
              },
            ],
          },
        };
      else if (method === "POST" && url.pathname === "/gw/graphql") {
        if (options.writeFailure) throw new Error("private network diagnostic");
        if (options.cartResponse) return Response.json(options.cartResponse);
        if (!options.unchanged) {
          choices = body.variables.selection.map(
            (item: { productId: string; quantity: number }) => ({
              index: Number(item.productId.replace("product-", "")),
              quantity: item.quantity,
            }),
          );
          boxSize = choices.reduce((n, c) => n + c.quantity, 0);
        }
        saved = true;
        return Response.json(
          { data: { updateCart: { errors: [], seamlessDowngraded: false } } },
          { headers: { "content-type": "application/graphql-response+json" } },
        );
      } else if (method === "PUT") {
        if (options.writeFailure) throw new Error("private network diagnostic");
        if (!options.unchanged) choices = body.meals;
        saved = true;
        return new Response(null, { status: 204 });
      } else throw new Error("Unexpected test request");
      return Response.json(data);
    },
  });
  return { client, requests };
}
describe("Factor save protocol", () => {
  it("checks fresh server state, preserves add-ons, and verifies actual saved quantities", async () => {
    const { client, requests } = harness({ addOnQuantity: 1 });
    const result = await client.saveSelections("7", "2026-W40", [
      { index: 3, quantity: 8 },
    ]);
    expect(result).toMatchObject({
      saved: true,
      verified: true,
      selectedMeals: [{ index: 3, quantity: 8 }],
    });
    const writes = requests.filter((r) => r.method === "PUT");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.url.pathname).toBe("/gw/v1/carts/2026-W40");
    expect(writes[0]?.url.searchParams.get("country")).toBe("CF");
    expect(writes[0]?.url.searchParams.get("ignore_addons")).toBe("true");
    expect(writes[0]?.body).toEqual({
      meals: [{ index: 3, quantity: 8 }],
      extras: [],
    });
  });
  it("does not write a locked week, unknown quota, under/extra selections, or stale revision", async () => {
    for (const scenario of [{ locked: true }, { quota: 0 }]) {
      const { client, requests } = harness(scenario);
      await expect(
        client.saveSelections("7", "2026-W40", [{ index: 3, quantity: 8 }]),
      ).rejects.toMatchObject({
        code: scenario.locked ? "week_locked" : "quota_unknown",
      });
      expect(requests.some((r) => r.method !== "GET")).toBe(false);
    }
    const stale = harness();
    await expect(
      stale.client.saveSelections(
        "7",
        "2026-W40",
        [{ index: 3, quantity: 8 }],
        { expectedRevision: "0".repeat(64) },
      ),
    ).rejects.toMatchObject({ code: "stale_revision" });
    expect(stale.requests.some((r) => r.method !== "GET")).toBe(false);
    for (const count of [7, 9]) {
      const { client, requests } = harness();
      await expect(
        client.saveSelections("7", "2026-W40", [{ index: 3, quantity: count }]),
      ).rejects.toMatchObject({
        code: count < 8 ? "under_quota" : "extra_meals",
      });
      expect(requests.some((r) => r.method !== "GET")).toBe(false);
    }
  });
  it("resizes the week's box when an intentional selection does not fill it", async () => {
    for (const [quantity, flags] of [
      [9, { allowExtraMeals: true }],
      [7, { allowUnderQuota: true }],
    ] as const) {
      const { client, requests } = harness();
      expect(
        await client.saveSelections(
          "7",
          "2026-W40",
          [
            { index: 3, quantity: quantity - 1 },
            { index: 1, quantity: 1 },
          ],
          flags,
        ),
      ).toMatchObject({
        saved: true,
        verified: true,
        quota: { planned: quantity, selected: quantity, status: "filled" },
      });
      const writes = requests.filter((r) => r.method !== "GET");
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        method: "POST",
        body: {
          operationName: "UpdateCart",
          variables: {
            deliveryId: "2026-W40",
            planId: "plan-test",
            selection: [
              { productId: "product-1", quantity: 1, pairedWith: [] },
              {
                productId: "product-3",
                quantity: quantity - 1,
                pairedWith: [],
              },
            ],
          },
        },
      });
      expect(writes[0]?.url.pathname).toBe("/gw/graphql");
    }
  });
  it("sends no resize when add-ons are selected or a required ID is missing", async () => {
    for (const [options, code] of [
      [{ addOnQuantity: 1 }, "add_ons_selected"],
      [{ noPlanId: true }, "context_missing"],
      [{ noProductId: true }, "context_missing"],
    ] as const) {
      const { client, requests } = harness(options);
      await expect(
        client.saveSelections("7", "2026-W40", [{ index: 3, quantity: 9 }], {
          allowExtraMeals: true,
        }),
      ).rejects.toMatchObject({ code, writeMayHaveSucceeded: false });
      expect(requests.some((r) => r.method !== "GET")).toBe(false);
    }
  });
  it("never reports a rejected, lost, or unapplied resize as saved", async () => {
    for (const [options, code] of [
      [
        {
          cartResponse: {
            data: { updateCart: { errors: [{ type: "LIMIT_TEST" }] } },
          },
        },
        "cart_rejected",
      ],
      [
        { cartResponse: { data: null, errors: [{ message: "private" }] } },
        "cart_rejected",
      ],
      [{ cartResponse: { data: { updateCart: null } } }, "cart_rejected"],
      [{ writeFailure: true }, "network_error"],
      [{ unchanged: true }, "verification_failed"],
      [{ readFailure: true }, "verification_failed"],
    ] as const) {
      const { client, requests } = harness(options);
      await expect(
        client.saveSelections("7", "2026-W40", [{ index: 3, quantity: 9 }], {
          allowExtraMeals: true,
        }),
      ).rejects.toMatchObject({ code, writeMayHaveSucceeded: true });
      expect(requests.filter((r) => r.method !== "GET")).toHaveLength(1);
    }
  });
  it("no-ops identical absolute selections", async () => {
    const { client, requests } = harness();
    expect(
      await client.saveSelections("7", "2026-W40", [
        { index: 2, quantity: 4 },
        { index: 1, quantity: 4 },
      ]),
    ).toMatchObject({ changed: false, verified: true });
    expect(requests.some((r) => r.method !== "GET")).toBe(false);
  });
  it("never retries an uncertain write or falsely claims it saved", async () => {
    for (const options of [
      { writeFailure: true },
      { unchanged: true },
      { readFailure: true },
    ]) {
      const { client, requests } = harness(options);
      await expect(
        client.saveSelections("7", "2026-W40", [{ index: 3, quantity: 8 }]),
      ).rejects.toMatchObject({ writeMayHaveSucceeded: true });
      expect(requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    }
  });
  it("returns session guidance without returning server response bodies", async () => {
    const { client } = harness({ status: 403 });
    await expect(client.getSubscriptions()).rejects.toMatchObject({
      code: "auth_required",
    });
    try {
      await client.getSubscriptions();
    } catch (e) {
      expect(String(e)).not.toContain("private error text");
    }
  });
});

it("uses the captured Factor origin instead of sending apex cookies or tokens to www", async () => {
  const seen: string[] = [];
  const client = new FactorClient({
    session: async () => ({ ...session, origin: "https://factormeals.ca" }),
    now: () => 0,
    fetch: async (input, init) => {
      seen.push(String(input));
      expect(new Headers(init?.headers).get("origin")).toBe(
        "https://factormeals.ca",
      );
      return Response.json({ items: [] });
    },
  });
  await client.getSubscriptions();
  expect(seen[0]).toContain("https://factormeals.ca/gw/api/");
});
