import { describe, expect, it, beforeEach, vi, type Mock } from "vitest";

import {
  METAFIELD_KEY,
  METAFIELD_NAMESPACE,
  METAFIELD_TYPE,
  METAFIELD_VALUE,
  action,
} from "./app.products";

vi.mock("../shopify.server", () => ({
  authenticate: {
    admin: vi.fn(),
  },
}));

const mockAdminGraphql = vi.fn();
const { authenticate } = await import("../shopify.server");

beforeEach(() => {
  mockAdminGraphql.mockReset();
  (authenticate.admin as Mock).mockResolvedValue({
    admin: {
      graphql: mockAdminGraphql,
    },
  });
});

describe("products compliance action", () => {
  it("returns success when metafieldsSet completes without errors", async () => {
    const selectedIds = [
      "gid://shopify/Product/111",
      "gid://shopify/Product/222",
    ];

    mockAdminGraphql.mockResolvedValueOnce({
      json: async () => ({
        data: {
          metafieldsSet: {
            metafields: selectedIds.map((id) => ({
              owner: { id },
            })),
            userErrors: [],
          },
        },
        errors: [],
      }),
    });

    const formData = new FormData();
    formData.append("selectedIds", JSON.stringify(selectedIds));

    const request = {
      formData: async () => formData,
    } as unknown as Request;

    const response = await action({
      request,
      params: {},
      context: {},
    } as any);

    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.success).toBe(true);
    expect(payload.updatedIds).toEqual(selectedIds);

    const graphqlCall = mockAdminGraphql.mock.calls[0];
    expect(graphqlCall[0]).toContain("ProductsComplianceBulkWrite");
    expect(graphqlCall[1].variables.metafields).toEqual(
      selectedIds.map((id) => ({
        ownerId: id,
        namespace: METAFIELD_NAMESPACE,
        key: METAFIELD_KEY,
        type: METAFIELD_TYPE,
        value: METAFIELD_VALUE,
      })),
    );
  });
});
