import fs from "node:fs";
import path from "node:path";
import { render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  chatUrl,
  ChatRouteContext,
  DEFAULT_CHAT_ROUTE_BASE,
  useChatRouteBase,
} from "@/features/chat/route-context";

const source = (relative: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relative), "utf8");

describe("chat workspace composition", () => {
  it("keeps the route as a small composition boundary", () => {
    const route = [
      source("app/(workspace)/chat/page.tsx"),
      source("app/(workspace)/chat/[sessionId]/page.tsx"),
    ].join("\n");
    expect(route).toMatch(/<ChatWorkspace/);
    expect(route).not.toMatch(
      /apiFetch|localStorage|useState|useEffect|modal/i,
    );
    expect(route.split("\n").length).toBeLessThan(20);
  });

  it("moves session resolution behind its route controller", () => {
    const core = source("features/chat/components/ChatCore.tsx");
    expect(core).toMatch(/useChatRouteSession/);
    expect(core).not.toMatch(/useParams|useRouter/);
  });

  it("keeps the /chat wrapper thin over the extracted core", () => {
    const wrapper = source("features/chat/components/ChatWorkspace.tsx");
    expect(wrapper).toMatch(/<ChatCore\s*\/>/);
    expect(wrapper).not.toMatch(/useChatRouteSession|useState|useEffect/);
  });
});

describe("chat route context", () => {
  it("defaults to /chat and keeps the legacy URL unchanged", () => {
    expect(DEFAULT_CHAT_ROUTE_BASE).toBe("/chat");
    const { result } = renderHook(() => useChatRouteBase());
    expect(result.current).toBe("/chat");
    expect(chatUrl(result.current)).toBe("/chat");
    expect(chatUrl(result.current, "/session/42")).toBe("/chat/session/42");
  });

  it("normalizes route bases and suffixes without double slashes", () => {
    expect(chatUrl("/classroom", "/session/42")).toBe("/classroom/session/42");
    expect(chatUrl("/classroom/", "/session/42")).toBe("/classroom/session/42");
    expect(chatUrl("classroom", "session/42")).toBe("/classroom/session/42");
    expect(chatUrl("/classroom", "")).toBe("/classroom");
    expect(chatUrl("/classroom", "/")).toBe("/classroom");
    expect(chatUrl(undefined, "s1")).toBe("/chat/s1");
  });

  it("exposes the classroom base to descendants and never builds /chat links", () => {
    function Probe() {
      const base = useChatRouteBase();
      return <a href={chatUrl(base, "/session/7")}>session</a>;
    }

    render(
      <ChatRouteContext.Provider value={{ routeBase: "/classroom" }}>
        <Probe />
      </ChatRouteContext.Provider>,
    );

    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("/classroom/session/7");
    expect(document.body.innerHTML).not.toContain("/chat");
  });
});
