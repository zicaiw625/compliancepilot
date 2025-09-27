import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
} from "react-router";
import {
  json,
  useFetcher,
  useLoaderData,
  useNavigate,
  useSearchParams,
} from "react-router";
import {
  AppProvider as PolarisAppProvider,
  Badge,
  Box,
  Card,
  Checkbox,
  DataTable,
  InlineStack,
  Page,
  Pagination,
  Text,
} from "@shopify/polaris";
import enTranslations from "@shopify/polaris/locales/en.json";
import { useAppBridge } from "@shopify/app-bridge-react";

import "@shopify/polaris/build/esm/styles.css";

import { authenticate } from "../shopify.server";

const PAGE_SIZE = 50;
export const METAFIELD_NAMESPACE = "gpsr";
export const METAFIELD_KEY = "producer_info";
export const METAFIELD_TYPE = "single_line_text_field";
export const METAFIELD_VALUE = "EU GPSR: manufacturer declared";

interface ProductRow {
  id: string;
  title: string;
  status: string;
  variantsCount: number;
  updatedAt: string;
}

interface LoaderData {
  products: ProductRow[];
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
  loaderError: string | null;
}

interface ActionData {
  success?: boolean;
  error?: string;
  updatedIds?: string[];
  failedIds?: string[];
}

const PRODUCTS_QUERY = `#graphql
  query ProductsComplianceList($first: Int, $after: String, $last: Int, $before: String) {
    products(first: $first, after: $after, last: $last, before: $before) {
      edges {
        cursor
        node {
          id
          title
          status
          variantsCount
          updatedAt
        }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }
`;

const METAFIELDS_SET_MUTATION = `#graphql
  mutation ProductsComplianceBulkWrite($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        owner {
          ... on Product {
            id
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const chunk = <T,>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }

  return chunks;
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const url = new URL(request.url);
  const after = url.searchParams.get("after");
  const before = url.searchParams.get("before");

  const variables: Record<string, string | number | null> = {};

  if (before) {
    variables.last = PAGE_SIZE;
    variables.before = before;
  } else {
    variables.first = PAGE_SIZE;
    if (after) {
      variables.after = after;
    }
  }

  const response = await admin.graphql(PRODUCTS_QUERY, { variables });
  const responseJson = await response.json();

  const edges = responseJson.data?.products?.edges ?? [];
  const pageInfo = responseJson.data?.products?.pageInfo ?? {
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: null,
    endCursor: null,
  };

  const products: ProductRow[] = edges.map((edge: any) => ({
    id: edge.node.id as string,
    title: edge.node.title as string,
    status: edge.node.status as string,
    variantsCount: typeof edge.node.variantsCount === "number"
      ? edge.node.variantsCount
      : Number(edge.node.variantsCount ?? 0),
    updatedAt: edge.node.updatedAt as string,
  }));

  const errorMessage = responseJson.errors
    ?.map((error: { message?: string }) => error.message)
    .filter(Boolean)
    .join("; ")
    ?? null;

  return json<LoaderData>({
    products,
    pageInfo,
    loaderError: errorMessage,
  });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const rawSelected = formData.get("selectedIds");

  let parsed: unknown = [];
  if (typeof rawSelected === "string") {
    try {
      parsed = JSON.parse(rawSelected);
    } catch (error) {
      return json<ActionData>(
        {
          success: false,
          error: "无法解析选中的商品。",
        },
        { status: 400 },
      );
    }
  }

  const selectedIds = Array.isArray(parsed)
    ? Array.from(new Set(parsed.filter((value): value is string => typeof value === "string" && value.trim() !== "")))
    : [];

  if (selectedIds.length === 0) {
    return json<ActionData>(
      {
        success: false,
        error: "请至少选择一个商品。",
      },
      { status: 400 },
    );
  }

  const metafieldInputs = selectedIds.map((id) => ({
    ownerId: id,
    namespace: METAFIELD_NAMESPACE,
    key: METAFIELD_KEY,
    type: METAFIELD_TYPE,
    value: METAFIELD_VALUE,
  }));

  const userErrors: string[] = [];
  const failedIds = new Set<string>();
  const updatedIds = new Set<string>();

  // Shopify metafieldsSet accepts up to 25 entries per call.
  for (const chunked of chunk(metafieldInputs, 25)) {
    const mutationResponse = await admin.graphql(METAFIELDS_SET_MUTATION, {
      variables: { metafields: chunked },
    });
    const mutationJson = await mutationResponse.json();

    const topLevelErrors = mutationJson.errors ?? [];
    if (topLevelErrors.length > 0) {
      topLevelErrors.forEach((error: { message?: string }) => {
        if (error?.message) {
          userErrors.push(error.message);
        }
      });
      chunked.forEach((metafield) => failedIds.add(metafield.ownerId));
      continue;
    }

    const metafields = mutationJson.data?.metafieldsSet?.metafields ?? [];
    const metafieldOwnerIds: string[] = metafields
      .map((metafield: any) => metafield?.owner?.id)
      .filter((ownerId: unknown): ownerId is string => typeof ownerId === "string");

    metafieldOwnerIds.forEach((ownerId) => updatedIds.add(ownerId));

    const mutationUserErrors = mutationJson.data?.metafieldsSet?.userErrors ?? [];
    if (mutationUserErrors.length > 0) {
      mutationUserErrors.forEach(
        (error: { message?: string; field?: string[] | null }) => {
          if (error?.message) {
            userErrors.push(error.message);
          }
        },
      );

      const successfulSet = new Set(metafieldOwnerIds);
      chunked
        .filter((metafield) => !successfulSet.has(metafield.ownerId))
        .forEach((metafield) => failedIds.add(metafield.ownerId));
    }
  }

  if (userErrors.length > 0) {
    return json<ActionData>(
      {
        success: false,
        error: Array.from(new Set(userErrors)).join("; "),
        failedIds: Array.from(failedIds),
        updatedIds: Array.from(updatedIds),
      },
      { status: 500 },
    );
  }

  metafieldInputs
    .map((input) => input.ownerId)
    .forEach((id) => updatedIds.add(id));

  return json<ActionData>({
    success: true,
    updatedIds: Array.from(updatedIds),
  });
};

const formatUpdatedAt = (isoString: string) => {
  try {
    const date = new Date(isoString);
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch (error) {
    return isoString;
  }
};

const statusTone = (status: string): "success" | "critical" | "attention" | "subdued" => {
  switch (status) {
    case "ACTIVE":
      return "success";
    case "DRAFT":
      return "subdued";
    case "ARCHIVED":
      return "critical";
    default:
      return "attention";
  }
};

export default function ProductsComplianceRoute() {
  const { products, pageInfo, loaderError } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionData>();
  const appBridge = useAppBridge();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const productIdsOnPage = useMemo(
    () => products.map((product) => product.id),
    [products],
  );

  useEffect(() => {
    setSelectedIds((current) =>
      current.filter((id) => productIdsOnPage.includes(id)),
    );
  }, [productIdsOnPage]);

  useEffect(() => {
    if (loaderError) {
      appBridge.toast.show(loaderError, { isError: true });
    }
  }, [loaderError, appBridge]);

  useEffect(() => {
    if (!fetcher.data) {
      return;
    }

    if (fetcher.data.success) {
      appBridge.toast.show(
        `已为 ${fetcher.data.updatedIds?.length ?? 0} 个商品写入合规模型。`,
      );
      setSelectedIds([]);
    } else if (fetcher.data.error) {
      appBridge.toast.show(fetcher.data.error, { isError: true });
    }
  }, [fetcher.data, appBridge]);

  const onToggleProduct = (productId: string, checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) {
        if (current.includes(productId)) {
          return current;
        }
        return [...current, productId];
      }

      return current.filter((id) => id !== productId);
    });
  };

  const onToggleAll = (checked: boolean) => {
    setSelectedIds((current) => {
      if (checked) {
        const next = new Set([...current, ...productIdsOnPage]);
        return Array.from(next);
      }

      const pageIds = new Set(productIdsOnPage);
      return current.filter((id) => !pageIds.has(id));
    });
  };

  const allSelectedOnPage =
    productIdsOnPage.length > 0 &&
    productIdsOnPage.every((id) => selectedIds.includes(id));
  const partiallySelectedOnPage =
    !allSelectedOnPage &&
    productIdsOnPage.some((id) => selectedIds.includes(id));

  const rows = products.map((product) => [
    <Checkbox
      key={`checkbox-${product.id}`}
      checked={selectedIds.includes(product.id)}
      label={`选择商品 ${product.title}`}
      labelHidden
      onChange={(newChecked) => onToggleProduct(product.id, newChecked)}
    />,
    <Text as="span" fontWeight="medium">
      {product.title}
    </Text>,
    <Badge tone={statusTone(product.status)}>{product.status}</Badge>,
    product.variantsCount,
    formatUpdatedAt(product.updatedAt),
  ]);

  const handlePagination = (direction: "next" | "previous") => {
    const params = new URLSearchParams(searchParams);
    params.delete("after");
    params.delete("before");

    if (direction === "next" && pageInfo.endCursor) {
      params.set("after", pageInfo.endCursor);
    }

    if (direction === "previous" && pageInfo.startCursor) {
      params.set("before", pageInfo.startCursor);
    }

    navigate({ search: params.toString() });
  };

  const isSubmitting =
    fetcher.state === "submitting" || fetcher.state === "loading";

  return (
    <PolarisAppProvider i18n={enTranslations}>
      <Page
        title="Products compliance"
        subtitle="查看并批量更新 GPSR 合规模型信息"
        primaryAction={{
          content: "写入合规模型",
          onAction: () => {
            const formData = new FormData();
            formData.append("selectedIds", JSON.stringify(selectedIds));
            fetcher.submit(formData, { method: "POST" });
          },
          disabled: selectedIds.length === 0 || isSubmitting,
          loading: isSubmitting,
        }}
      >
        <Card>
          <DataTable
            columnContentTypes={["text", "text", "text", "numeric", "text"]}
            headings={[
              <Checkbox
                key="select-all"
                label="选择当前页所有商品"
                labelHidden
                checked={allSelectedOnPage ? true : partiallySelectedOnPage ? "indeterminate" : false}
                onChange={(newChecked) => onToggleAll(Boolean(newChecked))}
              />,
              "标题",
              "状态",
              "变体数量",
              "更新时间",
            ]}
            rows={rows}
            footerContent={`${products.length} / ${PAGE_SIZE} 商品`}
          />
        </Card>
        <Box paddingBlockStart="400">
          <InlineStack align="center" gap="200">
            <Pagination
              hasPrevious={pageInfo.hasPreviousPage}
              onPrevious={() => handlePagination("previous")}
              hasNext={pageInfo.hasNextPage}
              onNext={() => handlePagination("next")}
            />
            <Text as="span" tone="subdued">
              已选 {selectedIds.length} 个商品
            </Text>
          </InlineStack>
        </Box>
      </Page>
    </PolarisAppProvider>
  );
}
