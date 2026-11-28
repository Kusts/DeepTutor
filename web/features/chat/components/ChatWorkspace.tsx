"use client";

import ChatCore from "@/features/chat/components/ChatCore";

/**
 * Thin wrapper for the `/chat` routes. Keeping the default route base here
 * means the extracted core stays byte-for-byte equivalent on `/chat` while
 * other surfaces can compose it with their own navigation base.
 */
export default function ChatWorkspace() {
  return <ChatCore />;
}
