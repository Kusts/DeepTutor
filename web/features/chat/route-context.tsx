"use client";

import { createContext, useContext } from "react";

/** Default navigation base for the conversation surface. */
export const DEFAULT_CHAT_ROUTE_BASE = "/chat";

export interface ChatRouteContextValue {
  routeBase: string;
}

/**
 * Carries the conversation's navigation base down to descendants.
 *
 * The default keeps every existing `/chat` consumer unchanged; `/classroom`
 * provides its own base so shared chat chrome never links back to `/chat`.
 */
export const ChatRouteContext = createContext<ChatRouteContextValue>({
  routeBase: DEFAULT_CHAT_ROUTE_BASE,
});

function normalizeRouteBase(routeBase: string | undefined): string {
  const trimmed = (routeBase ?? "").trim();
  if (!trimmed) return DEFAULT_CHAT_ROUTE_BASE;
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/, "") || DEFAULT_CHAT_ROUTE_BASE;
}

/**
 * Join a conversation route base with a suffix without double or missing
 * slashes. `chatUrl("/classroom", "/session/42")` → `/classroom/session/42`;
 * `chatUrl("/chat")` → `/chat` (byte-identical to the old literal).
 */
export function chatUrl(routeBase: string | undefined, suffix = ""): string {
  const base = normalizeRouteBase(routeBase);
  const cleanSuffix = suffix.trim().replace(/^\/+/, "");
  return cleanSuffix ? `${base}/${cleanSuffix}` : base;
}

/** Typed accessor for the conversation navigation base. */
export function useChatRouteBase(): string {
  return useContext(ChatRouteContext).routeBase;
}
