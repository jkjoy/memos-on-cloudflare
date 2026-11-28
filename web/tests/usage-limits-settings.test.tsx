import { create } from "@bufbuild/protobuf";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UsageSection from "@/components/Settings/UsageSection";
import { UserUsageSchema } from "@/types/proto/api/user_service_pb";
import english from "../src/locales/en.json";

const MIB = 1024n * 1024n;

const mocks = vi.hoisted(() => ({ getUserUsage: vi.fn() }));

vi.mock("@/connect", () => ({
  userServiceClient: { getUserUsage: mocks.getUserUsage },
}));
vi.mock("@/hooks/useCurrentUser", () => ({ default: () => ({ name: "users/alice" }) }));
// Render the English copy, so the assertions read like the screen.
vi.mock("@/utils/i18n", () => ({
  useTranslate: () => (key: string, params?: Record<string, unknown>) => {
    const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], english);
    return typeof text === "string" ? text.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params?.[name])) : key;
  },
}));

const wrapper = ({ children }: PropsWithChildren) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => mocks.getUserUsage.mockReset());

describe("UsageSection", () => {
  it("is hidden when no limit applies", async () => {
    mocks.getUserUsage.mockResolvedValue(create(UserUsageSchema, { memoCount: 5n, limits: { memoCount: 0n } }));
    const { container } = render(<UsageSection />, { wrapper });
    await waitFor(() => expect(mocks.getUserUsage).toHaveBeenCalledWith({ name: "users/alice/usage" }));
    expect(container).toBeEmptyDOMElement();
  });

  it("shows usage against the limit set in effect", async () => {
    mocks.getUserUsage.mockResolvedValue(
      create(UserUsageSchema, {
        memoCount: 12n,
        storageBytes: 512n * MIB,
        limits: { memoCount: 1000n, storageBytes: 1024n * MIB },
        limitIndex: 1,
      }),
    );
    render(<UsageSection />, { wrapper });
    expect(await screen.findByText("Usage")).toBeInTheDocument();
    expect(screen.getByText("12 of 1,000")).toBeInTheDocument();
    expect(screen.getByText("512.0 MB of 1.0 GB")).toBeInTheDocument();
    expect(screen.queryByText("Largest file")).not.toBeInTheDocument();
  });
});
